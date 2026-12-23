import { randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { basename } from 'node:path'
import type { TailnetPeerIdentity } from '../../../../shared/remote-runtime/transport'
import { readStoreAttachment } from '../../../native-chat/agent-session-attachments/agent-session-attachment-committed'
import type { AgentSessionAttachmentStore } from '../../../native-chat/agent-session-attachments/agent-session-attachment-store'
import { DEFAULT_WS_PORT } from '../../../runtime/rpc/server/runtime-rpc-pairing-types'
import { getActiveTailscaleTransport } from '../../../runtime/tailscale'
import type {
  PeerApprovalDecision,
  PeerApprovalRequest,
  PeerMessagingSecurityContext
} from '../../../security/peer-messaging'
import { stageLocalFileIntoAttachmentStore } from '../../media/peer-media-protocol'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function bufferChunk(chunk: unknown): Buffer {
  if (typeof chunk === 'string') {
    return Buffer.from(chunk)
  }
  if (Buffer.isBuffer(chunk)) {
    return chunk
  }
  if (chunk instanceof Uint8Array) {
    return Buffer.from(chunk)
  }
  throw new Error('peer attachment upload chunk was not bytes')
}

function readJsonString(value: unknown, key: string): string | undefined {
  if (!isRecord(value)) {
    return undefined
  }
  const field = value[key]
  return typeof field === 'string' && field.length > 0 ? field : undefined
}

export type PeerSendTarget = {
  nodeId?: string
  dnsName?: string
  userLogin?: string
  address?: string
  port?: number
  endpoint?: string
}

export type PeerSendInput = {
  target: PeerSendTarget
  text: string
  targetSessionId?: string
  attachments?: readonly string[]
  subject?: string
  messageId?: string
}

export type PeerSendResult = {
  sent: boolean
  decision: 'allowed' | 'approved' | 'denied' | 'rate_limited'
  reason?: string
  remoteDelivery?: string
  messageId?: string
  attachmentCount: number
}

/** The test token goes only to this machine: a substring match would also send it to "localhost.example.com". */
function isLoopbackEndpoint(baseUrl: string): boolean {
  try {
    const host = new URL(baseUrl).hostname.toLowerCase()
    return host === 'localhost' || host === '[::1]' || /^127(?:\.\d{1,3}){3}$/.test(host)
  } catch {
    return false
  }
}

function resolvePeerEndpointUrl(
  target: PeerSendTarget,
  discoveredPeers: readonly TailnetPeerIdentity[]
): { baseUrl: string; matchedPeer?: TailnetPeerIdentity } {
  const matchedPeer = discoveredPeers.find(
    (peer) =>
      (target.nodeId && peer.nodeId === target.nodeId) ||
      (target.dnsName && peer.dnsName.toLowerCase() === target.dnsName.toLowerCase()) ||
      (target.userLogin && peer.userLogin?.toLowerCase() === target.userLogin.toLowerCase()) ||
      (target.address && peer.tailnetIps.includes(target.address))
  )
  if (target.endpoint) {
    return { baseUrl: target.endpoint.replace(/\/+$/, ''), matchedPeer }
  }
  const host = target.address ?? matchedPeer?.tailnetIp ?? target.dnsName
  if (!host) {
    throw new Error('unable to resolve tailnet target address or endpoint')
  }
  // The peer's /peer-messaging route rides its runtime server, so that server's port is the default.
  const port = target.port ?? DEFAULT_WS_PORT
  const formattedHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host
  return { baseUrl: `http://${formattedHost}:${port}`, matchedPeer }
}

export async function sendPeerMessageOverTailnet(
  input: PeerSendInput,
  deps: {
    getStore: () => AgentSessionAttachmentStore | null
    getSecurity: () => PeerMessagingSecurityContext | null
    requestApproval: (request: PeerApprovalRequest) => Promise<PeerApprovalDecision>
    fetchFn: typeof fetch
  }
): Promise<PeerSendResult> {
  const security = deps.getSecurity()
  const discovered = await (getActiveTailscaleTransport()?.discoverPeers() ?? Promise.resolve([]))
  const { baseUrl, matchedPeer } = resolvePeerEndpointUrl(input.target, discovered)

  const peerLogin =
    matchedPeer?.userLogin ??
    input.target.userLogin ??
    input.target.dnsName ??
    input.target.nodeId ??
    'unknown'
  const peerNode = matchedPeer?.nodeId ?? input.target.nodeId
  const peerDnsName = matchedPeer?.dnsName ?? input.target.dnsName
  const localAttachments = input.attachments ?? []
  const attachmentNames = localAttachments.map((filePath) => basename(filePath))
  const auditBase = {
    direction: 'outbound' as const,
    peerLogin,
    peerNode,
    peerDnsName,
    targetSession: input.targetSessionId,
    attachmentNames,
    messagePreview: input.text
  }

  let decision: 'allowed' | 'approved' = 'allowed'
  if (security) {
    const cfg = security.policy.getConfig()
    const allowlisted = security.policy.isPeerAllowlisted({
      userLogin: peerLogin,
      tags: matchedPeer?.tags
    })
    if (cfg.outboundMode === 'always_confirm' || !allowlisted) {
      const approval = await deps.requestApproval({
        kind: 'peer_outbound',
        peerLogin,
        peerDisplayName: matchedPeer?.userDisplayName,
        peerDnsName,
        peerNodeId: peerNode,
        summary: `Send message${localAttachments.length > 0 ? ` (${localAttachments.length} attachment${localAttachments.length === 1 ? '' : 's'})` : ''} to ${peerLogin}${peerDnsName ? ` (${peerDnsName})` : ''}?`,
        detail: input.text.slice(0, 240),
        allowRemember: true
      })
      if (!approval.approved) {
        await security.audit.record({
          ...auditBase,
          decision: 'denied',
          reason: 'outbound-approval-denied',
          attachmentCount: localAttachments.length
        })
        return {
          sent: false,
          decision: 'denied',
          reason: 'outbound send was not approved',
          attachmentCount: 0
        }
      }
      decision = 'approved'
      if (approval.rememberPeer) {
        await security.policy.rememberPeer(peerLogin)
      }
    }
  }

  const extraHeaders: Record<string, string> = {}
  const testToken = security?.policy.getConfig().localTestToken
  if (testToken && isLoopbackEndpoint(baseUrl)) {
    extraHeaders['X-Orca-Peer-Test-Token'] = testToken
  }

  const remoteAttachmentPaths: string[] = []
  if (localAttachments.length > 0) {
    const store = deps.getStore()
    for (const sourcePath of localAttachments) {
      let filePath = sourcePath
      let fileName = basename(sourcePath)
      if (store) {
        const existing = await Promise.resolve(readStoreAttachment(store.rootDir, sourcePath))
        if (existing.kind === 'ok') {
          fileName = existing.name
        } else {
          const staged = await stageLocalFileIntoAttachmentStore(store, sourcePath)
          filePath = staged.path
          fileName = staged.name
        }
      }
      const chunks: Buffer[] = []
      for await (const chunk of createReadStream(filePath)) {
        chunks.push(bufferChunk(chunk))
      }
      const uploadRes = await deps.fetchFn(`${baseUrl}/peer-messaging/upload`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          'X-Orca-Attachment-Name': fileName,
          ...extraHeaders
        },
        body: Buffer.concat(chunks)
      })
      if (uploadRes.status === 429) {
        await security?.audit.record({
          ...auditBase,
          decision: 'rate_limited',
          reason: 'remote-upload-rate-limited',
          attachmentCount: localAttachments.length
        })
        return {
          sent: false,
          decision: 'rate_limited',
          reason: 'remote peer rate-limited attachment upload',
          attachmentCount: remoteAttachmentPaths.length
        }
      }
      if (!uploadRes.ok) {
        throw new Error(`peer attachment upload failed with status ${uploadRes.status}`)
      }
      const uploadedPath = readJsonString(await uploadRes.json(), 'path')
      if (!uploadedPath) {
        throw new Error('peer attachment upload response missing path')
      }
      remoteAttachmentPaths.push(uploadedPath)
    }
  }

  const messageId = input.messageId ?? randomUUID()
  const deliverRes = await deps.fetchFn(`${baseUrl}/peer-messaging/deliver`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...extraHeaders },
    body: JSON.stringify({
      messageId,
      text: input.text,
      ...(input.targetSessionId ? { targetSessionId: input.targetSessionId } : {}),
      ...(input.subject ? { subject: input.subject } : {}),
      ...(remoteAttachmentPaths.length > 0 ? { attachments: remoteAttachmentPaths } : {})
    })
  })

  if (deliverRes.status === 429) {
    await security?.audit.record({
      ...auditBase,
      decision: 'rate_limited',
      reason: 'remote-deliver-rate-limited',
      attachmentCount: remoteAttachmentPaths.length
    })
    return {
      sent: false,
      decision: 'rate_limited',
      reason: 'remote peer rate-limited message delivery',
      attachmentCount: remoteAttachmentPaths.length
    }
  }

  if (!deliverRes.ok) {
    const errBody = await deliverRes.text().catch(() => '')
    await security?.audit.record({
      ...auditBase,
      decision: 'denied',
      reason: `remote-status-${deliverRes.status}`,
      attachmentCount: remoteAttachmentPaths.length
    })
    return {
      sent: false,
      decision: 'denied',
      reason: errBody || `remote peer rejected delivery (${deliverRes.status})`,
      attachmentCount: remoteAttachmentPaths.length
    }
  }

  const deliveredBody: unknown = await deliverRes.json()
  const remoteDelivery = readJsonString(deliveredBody, 'delivery')
  const deliveredMessageId = readJsonString(deliveredBody, 'messageId')
  await security?.audit.record({
    ...auditBase,
    decision,
    reason: remoteDelivery,
    attachmentCount: remoteAttachmentPaths.length
  })
  return {
    sent: true,
    decision,
    remoteDelivery,
    messageId: deliveredMessageId ?? messageId,
    attachmentCount: remoteAttachmentPaths.length
  }
}
