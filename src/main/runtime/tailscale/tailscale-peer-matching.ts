import type { PairedRuntimeConnection } from '../../../shared/remote-runtime/pairing/paired-runtime-connection'
import { RemoteRuntimeClientError } from '../../../shared/remote-runtime/remote-runtime-client-error'
import {
  extractTailnetAddressFromEndpoint,
  normalizeMagicDnsName,
  parseTailnetAddress,
  type RemoteTransportStatus,
  type TailnetPeerIdentity
} from '../../../shared/remote-runtime/transport'

export function createTailnetPausedError(status: RemoteTransportStatus): RemoteRuntimeClientError {
  const details = {
    pairingStage: 'connect' as const,
    data: {
      transport: 'tailscale',
      state: status.state,
      mode: status.mode,
      ...(status.recoverableAction ? { recoverableAction: status.recoverableAction } : {}),
      ...(status.detail ? { detail: status.detail } : {})
    }
  }
  switch (status.state) {
    case 'tailnet_down':
      return new RemoteRuntimeClientError(
        'tailnet_down',
        'Tailscale is stopped or disconnected. Start Tailscale to connect remote peers; local sessions remain available.',
        details
      )
    case 'logged_out':
      return new RemoteRuntimeClientError(
        'tailnet_logged_out',
        'Tailscale is logged out. Sign in to Tailscale to connect remote peers; local sessions remain available.',
        details
      )
    case 'tailnet_not_installed':
      return new RemoteRuntimeClientError(
        'tailnet_not_installed',
        'Tailscale is not installed or unavailable on this machine. Install Tailscale to connect remote peers; local sessions remain available.',
        details
      )
    case 'disabled':
    case 'connected':
    case 'reconnecting':
    case 'peer_unreachable':
      return new RemoteRuntimeClientError(
        'tailnet_disabled',
        'Tailscale transport is disabled; local sessions remain available.',
        details
      )
  }
}

export function remoteTransportStatusEquals(
  a: RemoteTransportStatus,
  b: RemoteTransportStatus
): boolean {
  if (
    a.state !== b.state ||
    a.mode !== b.mode ||
    a.activePeers !== b.activePeers ||
    a.lastHealthyAtMs !== b.lastHealthyAtMs ||
    a.detail !== b.detail ||
    a.recoverableAction !== b.recoverableAction
  ) {
    return false
  }
  if (a.self === b.self) {
    return true
  }
  if (!a.self || !b.self) {
    return false
  }
  return (
    a.self.nodeId === b.self.nodeId &&
    a.self.dnsName === b.self.dnsName &&
    a.self.backendState === b.self.backendState &&
    a.self.userLogin === b.self.userLogin &&
    a.self.tailnetName === b.self.tailnetName &&
    a.self.tailnetIps.length === b.self.tailnetIps.length &&
    a.self.tailnetIps.every((ip, index) => ip === b.self?.tailnetIps[index])
  )
}

function extractBareHostForShortMatch(input: string): string | null {
  const trimmed = input.trim()
  if (trimmed.length === 0) {
    return null
  }
  let host = trimmed
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    try {
      host = new URL(trimmed).hostname
    } catch {
      return null
    }
  } else {
    const colonIndex = trimmed.indexOf(':')
    if (colonIndex !== -1 && !trimmed.includes(':', colonIndex + 1)) {
      host = trimmed.slice(0, colonIndex)
    }
  }
  const cleaned = host
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '')
    .toLowerCase()
  return cleaned.length > 0 && !cleaned.includes('.') && !cleaned.includes(':') ? cleaned : null
}

export function matchTailnetPeerByAddress(
  peers: readonly TailnetPeerIdentity[],
  address: string
): TailnetPeerIdentity | null {
  const trimmed = address.trim()
  if (trimmed.length === 0 || peers.length === 0) {
    return null
  }
  const parsed = extractTailnetAddressFromEndpoint(trimmed) ?? parseTailnetAddress(trimmed)
  if (parsed) {
    const matched =
      parsed.kind === 'magic_dns'
        ? peers.find((peer) => peer.dnsName === parsed.normalized)
        : peers.find((peer) => peer.tailnetIps.includes(parsed.normalized))
    if (matched) {
      return matched
    }
  }
  const byNodeId = peers.find((peer) => peer.nodeId === trimmed)
  if (byNodeId) {
    return byNodeId
  }
  const shortHost = extractBareHostForShortMatch(trimmed)
  if (!shortHost) {
    return null
  }
  const shortMatches = peers.filter((peer) => {
    const peerHostname = peer.hostname.trim().toLowerCase()
    const peerDnsLabel = peer.dnsName.split('.', 1)[0]?.toLowerCase() ?? ''
    return peerHostname === shortHost || (peerDnsLabel.length > 0 && peerDnsLabel === shortHost)
  })
  return shortMatches.length === 1 ? (shortMatches[0] ?? null) : null
}

function stripDefaultSlash(url: URL): string {
  const formatted = url.toString()
  return url.pathname === '/' && !url.search && !url.hash ? formatted.replace(/\/$/, '') : formatted
}

export function resolveTailnetConnectionEndpoint(
  connection: PairedRuntimeConnection,
  peers: readonly TailnetPeerIdentity[]
): PairedRuntimeConnection {
  let url: URL
  try {
    url = new URL(connection.endpoint)
  } catch {
    return connection
  }
  const rawHost = url.hostname.replace(/^\[|\]$/g, '')
  const normalizedMagicDns = normalizeMagicDnsName(rawHost)

  // Preserve MagicDNS hostnames on wss:// so TLS SNI and certificate verification stay intact.
  if (url.protocol === 'wss:') {
    if (normalizedMagicDns && rawHost !== normalizedMagicDns) {
      url.hostname = normalizedMagicDns
      return { ...connection, endpoint: stripDefaultSlash(url) }
    }
    return connection
  }

  const parsedTailnet = parseTailnetAddress(rawHost)
  if (parsedTailnet && (parsedTailnet.kind === 'ipv4' || parsedTailnet.kind === 'ipv6')) {
    const formattedHost =
      parsedTailnet.kind === 'ipv6' ? `[${parsedTailnet.normalized}]` : parsedTailnet.normalized
    if (url.hostname !== formattedHost) {
      url.hostname = formattedHost
      return { ...connection, endpoint: stripDefaultSlash(url) }
    }
    return connection
  }

  const matchedPeer = matchTailnetPeerByAddress(peers, rawHost)
  if (matchedPeer && matchedPeer.tailnetIp) {
    url.hostname = matchedPeer.tailnetIp.includes(':')
      ? `[${matchedPeer.tailnetIp}]`
      : matchedPeer.tailnetIp
    return { ...connection, endpoint: stripDefaultSlash(url) }
  }
  if (normalizedMagicDns && rawHost !== normalizedMagicDns) {
    url.hostname = normalizedMagicDns
    return { ...connection, endpoint: stripDefaultSlash(url) }
  }
  return connection
}
