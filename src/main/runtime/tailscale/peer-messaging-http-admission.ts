import { timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  isTailnetIp,
  type TailnetAdmissionIdentity
} from '../../../shared/remote-runtime/transport'
import type {
  PeerApprovalCallback,
  PeerApprovalThrottle,
  PeerAuditLog,
  PeerMessagingPolicyStore,
  ThrottledPeerApprovalDecision
} from '../../security/peer-messaging'
import { getActiveTailscaleTransport } from './active-tailscale-transport'

export type AdmittedPeerSender = Readonly<{
  login: string
  displayName?: string
  nodeId?: string
  dnsName?: string
  tailnetIp?: string
  tags?: readonly string[]
  isSelfOwner: boolean
  verifiedBy: 'tailscale-whois' | 'local-test-token'
}>

export type PeerHttpAdmissionDeps = {
  policy: PeerMessagingPolicyStore
  audit: PeerAuditLog
  resolveSocketPeer?: (
    remoteAddress: string,
    remotePort: number
  ) => Promise<TailnetAdmissionIdentity | null>
  requestApproval?: PeerApprovalCallback | null
  approvals?: PeerApprovalThrottle
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function bufferChunk(chunk: unknown): Buffer {
  if (typeof chunk === 'string' || chunk instanceof Uint8Array) {
    return Buffer.from(chunk)
  }
  throw new Error('peer message body chunk was not bytes')
}

function isLoopbackAddress(address: string | undefined): boolean {
  const normalized = address?.trim().toLowerCase() ?? ''
  return (
    normalized === '127.0.0.1' ||
    normalized === '::1' ||
    normalized === '::ffff:127.0.0.1' ||
    normalized.startsWith('127.') ||
    normalized.startsWith('::ffff:127.')
  )
}

export function headerValue(req: IncomingMessage, name: string): string | undefined {
  const raw = req.headers[name.toLowerCase()]
  const value = Array.isArray(raw) ? raw[0] : raw
  const trimmed = typeof value === 'string' ? value.trim() : ''
  return trimmed.length > 0 ? trimmed : undefined
}

function tokensEqual(candidate: string | undefined, expected: string | undefined): boolean {
  if (!candidate || !expected) {
    return false
  }
  const a = Buffer.from(candidate, 'utf8')
  const b = Buffer.from(expected, 'utf8')
  if (a.byteLength !== b.byteLength) {
    return false
  }
  return timingSafeEqual(a, b)
}

export function writeJson(
  res: ServerResponse,
  status: number,
  body: Record<string, unknown>,
  extraHeaders?: Record<string, string>
): void {
  if (res.writableEnded) {
    return
  }
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(Buffer.byteLength(payload)),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders
  })
  res.end(payload)
}

export async function readBoundedJsonBody(
  req: IncomingMessage,
  maxBytes: number
): Promise<
  { ok: true; value: Record<string, unknown> } | { ok: false; status: number; error: string }
> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = bufferChunk(chunk)
    total += buf.byteLength
    if (total > maxBytes) {
      return { ok: false, status: 413, error: 'request body too large' }
    }
    chunks.push(buf)
  }
  try {
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (!isRecord(parsed)) {
      return { ok: false, status: 400, error: 'request body must be a JSON object' }
    }
    return { ok: true, value: parsed }
  } catch {
    return { ok: false, status: 400, error: 'invalid JSON body' }
  }
}

export async function writeWebResponseToNode(
  webResponse: Response,
  res: ServerResponse,
  headOnly: boolean
): Promise<void> {
  const headers: Record<string, string> = {}
  webResponse.headers.forEach((value, key) => {
    headers[key] = value
  })
  if (!headers['x-content-type-options']) {
    headers['x-content-type-options'] = 'nosniff'
  }
  res.writeHead(webResponse.status, headers)
  if (headOnly || !webResponse.body) {
    res.end()
    return
  }
  const reader = webResponse.body.getReader()
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) {
        break
      }
      if (res.destroyed || res.writableEnded) {
        await reader.cancel().catch(() => {})
        break
      }
      if (!res.write(value)) {
        await new Promise<void>((resolve) => res.once('drain', resolve))
      }
    }
  } finally {
    if (!res.writableEnded) {
      res.end()
    }
  }
}

export async function admitSocketPeer(
  req: IncomingMessage,
  deps: PeerHttpAdmissionDeps
): Promise<
  { ok: true; sender: AdmittedPeerSender } | { ok: false; status: number; reason: string }
> {
  const remoteAddress = req.socket.remoteAddress ?? ''
  const remotePort = req.socket.remotePort ?? 0
  const config = deps.policy.getConfig()

  if (isLoopbackAddress(remoteAddress)) {
    const providedToken = headerValue(req, 'x-orca-peer-test-token')
    if (!tokensEqual(providedToken, config.localTestToken)) {
      await deps.audit.record({
        direction: 'inbound',
        peerLogin: 'loopback',
        decision: 'denied',
        reason: 'missing-or-invalid-local-test-token'
      })
      return {
        ok: false,
        status: 403,
        reason: 'loopback requests require a valid local test token'
      }
    }
    const login = headerValue(req, 'x-orca-test-peer-login') ?? 'local-test'
    const displayName = headerValue(req, 'x-orca-test-peer-name')
    const nodeId = headerValue(req, 'x-orca-test-peer-node') ?? 'local-test-node'
    const dnsName = headerValue(req, 'x-orca-test-peer-dns') ?? 'localhost'
    const isSelfOwner = headerValue(req, 'x-orca-test-peer-self') === '1'
    const rawTags = headerValue(req, 'x-orca-test-peer-tags')
    const tags = rawTags
      ? rawTags
          .split(',')
          .map((tag) => tag.trim())
          .filter(Boolean)
      : undefined
    return enforcePeerPolicy(
      {
        login,
        ...(displayName ? { displayName } : {}),
        nodeId,
        dnsName,
        tailnetIp: '127.0.0.1',
        ...(tags?.length ? { tags } : {}),
        isSelfOwner,
        verifiedBy: 'local-test-token'
      },
      deps
    )
  }

  if (!isTailnetIp(remoteAddress)) {
    await deps.audit.record({
      direction: 'inbound',
      peerLogin: remoteAddress || 'unknown',
      decision: 'denied',
      reason: 'non-tailnet-source-ip'
    })
    return {
      ok: false,
      status: 403,
      reason: 'peer messaging requires a verified tailnet source IP'
    }
  }

  const resolvePeer =
    deps.resolveSocketPeer ??
    ((addr, port) =>
      getActiveTailscaleTransport()?.resolveSocketPeer(addr, port) ?? Promise.resolve(null))
  const identity = await resolvePeer(remoteAddress, remotePort).catch(() => null)
  if (!identity || identity.verifiedBy !== 'tailscale-whois') {
    await deps.audit.record({
      direction: 'inbound',
      peerLogin: identity?.userLogin ?? remoteAddress,
      peerNode: identity?.nodeId,
      peerDnsName: identity?.dnsName,
      decision: 'denied',
      reason: 'tailscale-whois-unverified'
    })
    return { ok: false, status: 403, reason: 'tailscale whois verification failed' }
  }

  return enforcePeerPolicy(
    {
      login: identity.userLogin ?? identity.nodeId ?? remoteAddress,
      ...(identity.nodeId ? { nodeId: identity.nodeId } : {}),
      ...(identity.dnsName ? { dnsName: identity.dnsName } : {}),
      ...(identity.tailnetIp ? { tailnetIp: identity.tailnetIp } : {}),
      ...(identity.tags?.length ? { tags: identity.tags } : {}),
      isSelfOwner: identity.isSelfOwner,
      verifiedBy: 'tailscale-whois'
    },
    deps
  )
}

async function enforcePeerPolicy(
  sender: AdmittedPeerSender,
  deps: PeerHttpAdmissionDeps
): Promise<
  { ok: true; sender: AdmittedPeerSender } | { ok: false; status: number; reason: string }
> {
  const peer = { userLogin: sender.login, tags: sender.tags, isSelfOwner: sender.isSelfOwner }
  if (deps.policy.isPeerAllowlisted(peer)) {
    return { ok: true, sender }
  }

  const requestApproval =
    deps.policy.getConfig().inboundMode === 'approve_unlisted' ? deps.requestApproval : null
  if (requestApproval) {
    const request = {
      kind: 'peer_inbound' as const,
      peerLogin: sender.login,
      peerDisplayName: sender.displayName,
      peerDnsName: sender.dnsName,
      peerNodeId: sender.nodeId,
      summary: `Allow inbound peer message from ${sender.login}${sender.dnsName ? ` (${sender.dnsName})` : ''}?`,
      allowRemember: true
    }
    const decision: ThrottledPeerApprovalDecision = deps.approvals
      ? await deps.approvals.ask(request, requestApproval)
      : await requestApproval(request)
    if (decision.throttled) {
      // Not written to the audit file: a refused sender could otherwise fill the disk by retrying.
      return {
        ok: false,
        status: 429,
        reason: 'an approval for this sender is open or was refused'
      }
    }
    if (decision.approved) {
      if (decision.rememberPeer) {
        await deps.policy.rememberPeer(sender.login)
      }
      return { ok: true, sender }
    }
  }

  await deps.audit.record({
    direction: 'inbound',
    peerLogin: sender.login,
    peerNode: sender.nodeId,
    peerDnsName: sender.dnsName,
    decision: 'denied',
    reason: requestApproval ? 'unlisted-peer-approval-denied' : 'sender-not-in-allowlist'
  })
  return {
    ok: false,
    status: 403,
    reason: requestApproval ? 'sender was not approved' : 'sender is not on the peer allowlist'
  }
}
