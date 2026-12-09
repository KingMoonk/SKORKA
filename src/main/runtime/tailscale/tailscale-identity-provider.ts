import {
  isTailnetIp,
  normalizeMagicDnsName,
  normalizeTailnetIp,
  type TailnetAdmissionIdentity,
  type TailnetPeerIdentity,
  type TailnetSelfIdentity
} from '../../../shared/remote-runtime/transport'
import {
  formatTailscaleWhoisAddr,
  type TailscaleLocalApiClient,
  type TailscaleRawPeer,
  type TailscaleRawStatus,
  type TailscaleWhoisResult
} from './tailscale-localapi-client'

const GO_ZERO_TIME_PREFIX = '0001-01-01'
const TAGGED_DEVICES_LOGIN = 'tagged-devices'
const DEFAULT_SELF_CACHE_TTL_MS = 30_000

export type TailnetSelfOwnershipContext = {
  userId?: string
  userLogin?: string
  self?: TailnetSelfIdentity
}

export type TailscaleIdentityProviderOptions = {
  selfCacheTtlMs?: number
  now?: () => number
}

export type TailscaleIdentityProvider = {
  updateFromStatus(raw: TailscaleRawStatus | null): TailnetSelfOwnershipContext | null
  getSelfIdentity(): Promise<TailnetSelfIdentity | null>
  resolveSocketPeer(remoteAddress: string, remotePort: number): Promise<TailnetAdmissionIdentity>
}

function normalizeOptionalString(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined
  }
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function normalizeUserId(value: number | string | undefined): string | undefined {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value > 0 ? String(value) : undefined
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return trimmed.length > 0 && trimmed !== '0' ? trimmed : undefined
  }
  return undefined
}

function normalizeIsoTimestamp(value: unknown): string | undefined {
  const text = normalizeOptionalString(value)
  return text && !text.startsWith(GO_ZERO_TIME_PREFIX) ? text : undefined
}

function normalizeDnsName(value: unknown): string {
  const raw = normalizeOptionalString(value)
  if (!raw) {
    return ''
  }
  return normalizeMagicDnsName(raw) ?? raw.replace(/\.+$/, '').toLowerCase()
}

function normalizeTailnetIps(rawIps: readonly string[] | undefined): string[] {
  if (!Array.isArray(rawIps) || rawIps.length === 0) {
    return []
  }
  const ipv4: string[] = []
  const ipv6: string[] = []
  const seen = new Set<string>()
  for (const entry of rawIps) {
    if (typeof entry !== 'string') {
      continue
    }
    const normalized = normalizeTailnetIp(entry.split('/', 1)[0] ?? '')
    if (!normalized || seen.has(normalized)) {
      continue
    }
    seen.add(normalized)
    ;(normalized.includes(':') ? ipv6 : ipv4).push(normalized)
  }
  return [...ipv4, ...ipv6]
}

function normalizeTags(rawTags: readonly string[] | undefined): string[] {
  if (!Array.isArray(rawTags) || rawTags.length === 0) {
    return []
  }
  const seen = new Set<string>()
  const result: string[] = []
  for (const tag of rawTags) {
    const trimmed = normalizeOptionalString(tag)
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed)
      result.push(trimmed)
    }
  }
  return result
}

function resolvePeerNodeId(peer: TailscaleRawPeer): string {
  return (
    normalizeOptionalString(peer.ID) ??
    normalizeOptionalString(peer.PublicKey) ??
    normalizeOptionalString(peer.HostName) ??
    ''
  )
}

export function parseTailnetSelfIdentity(
  status: TailscaleRawStatus | null | undefined
): TailnetSelfIdentity | null {
  const self = status?.Self
  if (!self) {
    return null
  }
  const userId = normalizeUserId(self.UserID)
  const userProfile = userId ? status.User?.[userId] : undefined
  const userLogin = normalizeOptionalString(userProfile?.LoginName)
  const userDisplayName = normalizeOptionalString(userProfile?.DisplayName)
  const tailnetName =
    normalizeOptionalString(status.CurrentTailnet?.Name) ??
    normalizeOptionalString(status.MagicDNSSuffix) ??
    normalizeOptionalString(status.CurrentTailnet?.MagicDNSSuffix)

  return {
    nodeId: resolvePeerNodeId(self),
    dnsName: normalizeDnsName(self.DNSName),
    tailnetIps: normalizeTailnetIps(self.TailscaleIPs),
    ...(userLogin ? { userLogin } : {}),
    ...(userDisplayName ? { userDisplayName } : {}),
    ...(tailnetName ? { tailnetName } : {}),
    backendState: normalizeOptionalString(status.BackendState) ?? 'NoState'
  }
}

export function extractSelfOwnershipContext(
  status: TailscaleRawStatus | null | undefined
): TailnetSelfOwnershipContext | null {
  const selfIdentity = parseTailnetSelfIdentity(status)
  if (!selfIdentity || !status?.Self) {
    return null
  }
  const userId = normalizeUserId(status.Self.UserID)
  return {
    ...(userId ? { userId } : {}),
    ...(selfIdentity.userLogin ? { userLogin: selfIdentity.userLogin } : {}),
    self: selfIdentity
  }
}

export function parseTailnetPeers(
  status: TailscaleRawStatus | null | undefined
): TailnetPeerIdentity[] {
  const rawPeers = status?.Peer
  if (!rawPeers || typeof rawPeers !== 'object') {
    return []
  }
  const peers: TailnetPeerIdentity[] = []
  for (const rawPeer of Object.values(rawPeers)) {
    if (!rawPeer || typeof rawPeer !== 'object') {
      continue
    }
    const nodeId = resolvePeerNodeId(rawPeer)
    const tailnetIps = normalizeTailnetIps(rawPeer.TailscaleIPs)
    const dnsName = normalizeDnsName(rawPeer.DNSName)
    if (!nodeId && tailnetIps.length === 0 && !dnsName) {
      continue
    }
    const hostname =
      normalizeOptionalString(rawPeer.HostName) ??
      (dnsName ? dnsName.split('.', 1)[0] : '') ??
      nodeId
    const userId = normalizeUserId(rawPeer.UserID)
    const userProfile = userId ? status.User?.[userId] : undefined
    const userLogin = normalizeOptionalString(userProfile?.LoginName)
    const userDisplayName = normalizeOptionalString(userProfile?.DisplayName)
    const tags = normalizeTags(rawPeer.Tags)
    const os = normalizeOptionalString(rawPeer.OS)
    const lastSeenIso = normalizeIsoTimestamp(rawPeer.LastSeen)
    const keyExpiryIso = normalizeIsoTimestamp(rawPeer.KeyExpiry)
    peers.push({
      nodeId,
      dnsName,
      tailnetIp: tailnetIps[0] ?? '',
      tailnetIps,
      ...(userLogin ? { userLogin } : {}),
      ...(userDisplayName ? { userDisplayName } : {}),
      ...(userId ? { userId } : {}),
      ...(tags.length > 0 ? { tags } : {}),
      hostname,
      ...(os ? { os } : {}),
      online: rawPeer.Online === true,
      ...(lastSeenIso ? { lastSeenIso } : {}),
      ...(keyExpiryIso ? { keyExpiryIso } : {})
    })
  }
  return peers
}

export function classifyTailnetWhoisAdmission(
  whois: TailscaleWhoisResult | null | undefined,
  selfContext: TailnetSelfOwnershipContext | null | undefined,
  remoteAddress?: string
): TailnetAdmissionIdentity {
  const normalizedRemoteIp = remoteAddress
    ? (normalizeTailnetIp(remoteAddress) ?? undefined)
    : undefined
  if (!whois || (!whois.Node && !whois.UserProfile)) {
    return {
      verifiedBy: 'unverified',
      isSelfOwner: false,
      ...(normalizedRemoteIp ? { tailnetIp: normalizedRemoteIp } : {})
    }
  }
  const node = whois.Node ?? undefined
  const userProfile = whois.UserProfile ?? undefined
  const nodeId =
    normalizeOptionalString(node?.StableID) ??
    (node?.ID !== undefined && node?.ID !== null ? String(node.ID) : undefined)
  const dnsName = normalizeDnsName(node?.Name) || undefined
  const tailnetIp = normalizedRemoteIp ?? normalizeTailnetIps(node?.Addresses)[0]
  const tags = normalizeTags(node?.Tags)
  const userLogin = normalizeOptionalString(userProfile?.LoginName)
  const peerUserId = normalizeUserId(node?.User ?? userProfile?.ID)

  return {
    verifiedBy: 'tailscale-whois',
    isSelfOwner: evaluateSelfOwnership(tags, userLogin, peerUserId, selfContext),
    ...(userLogin ? { userLogin } : {}),
    ...(nodeId ? { nodeId } : {}),
    ...(dnsName ? { dnsName } : {}),
    ...(tailnetIp ? { tailnetIp } : {}),
    ...(tags.length > 0 ? { tags } : {})
  }
}

function evaluateSelfOwnership(
  tags: readonly string[],
  peerUserLogin: string | undefined,
  peerUserId: string | undefined,
  selfContext: TailnetSelfOwnershipContext | null | undefined
): boolean {
  // Tagged devices are owned by ACL tags, never by an individual user.
  const peerLoginLower = peerUserLogin?.toLowerCase()
  if (tags.length > 0 || peerLoginLower === TAGGED_DEVICES_LOGIN || !selfContext) {
    return false
  }
  const selfLoginLower = selfContext.userLogin?.toLowerCase()
  if (selfLoginLower && peerLoginLower) {
    if (selfLoginLower !== peerLoginLower) {
      return false
    }
    return !(selfContext.userId && peerUserId && selfContext.userId !== peerUserId)
  }
  return Boolean(selfContext.userId && peerUserId && selfContext.userId === peerUserId)
}

export function createTailscaleIdentityProvider(
  client: TailscaleLocalApiClient,
  options: TailscaleIdentityProviderOptions = {}
): TailscaleIdentityProvider {
  const selfCacheTtlMs = options.selfCacheTtlMs ?? DEFAULT_SELF_CACHE_TTL_MS
  const now = options.now ?? Date.now
  let cachedSelf: { context: TailnetSelfOwnershipContext | null; updatedAtMs: number } | null = null

  function updateFromStatus(raw: TailscaleRawStatus | null): TailnetSelfOwnershipContext | null {
    const context = extractSelfOwnershipContext(raw)
    cachedSelf = { context, updatedAtMs: now() }
    return context
  }

  async function ensureSelfContext(): Promise<TailnetSelfOwnershipContext | null> {
    if (cachedSelf && now() - cachedSelf.updatedAtMs < selfCacheTtlMs) {
      return cachedSelf.context
    }
    try {
      const snapshot = await client.fetchStatus()
      return updateFromStatus(snapshot.raw)
    } catch {
      return cachedSelf?.context ?? null
    }
  }

  async function resolveSocketPeer(
    remoteAddress: string,
    remotePort: number
  ): Promise<TailnetAdmissionIdentity> {
    if (!isTailnetIp(remoteAddress) || !formatTailscaleWhoisAddr(remoteAddress, remotePort)) {
      return { verifiedBy: 'unverified', isSelfOwner: false }
    }
    const normalizedIp = normalizeTailnetIp(remoteAddress) ?? undefined
    try {
      const [whoisResult, selfContext] = await Promise.all([
        client.whois(remoteAddress, remotePort),
        ensureSelfContext()
      ])
      return classifyTailnetWhoisAdmission(whoisResult, selfContext, normalizedIp)
    } catch {
      return {
        verifiedBy: 'unverified',
        isSelfOwner: false,
        ...(normalizedIp ? { tailnetIp: normalizedIp } : {})
      }
    }
  }

  return {
    updateFromStatus,
    getSelfIdentity: async () => (await ensureSelfContext())?.self ?? null,
    resolveSocketPeer
  }
}
