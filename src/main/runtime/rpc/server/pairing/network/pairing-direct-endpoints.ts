import { isIP } from 'node:net'
import {
  extractTailnetAddressFromEndpoint,
  isTailnetIp,
  type TailnetAddressMatch
} from '../../../../../../shared/remote-runtime/transport'
import { resolveAdvertisedPairingEndpoint } from './pairing-endpoint'
import {
  getPairingNetworkInterfaces,
  pinnedListenerAddress,
  type DefaultRouteInterfaceLookup
} from './pairing-network-interfaces'
import { getWindowsDefaultRouteInterfaceNames } from './windows-default-route-interfaces'

// The route lookup only ranks adapters; addresses are read fresh so a moved one shows at once.
const DEFAULT_ROUTE_CACHE_MS = 30_000
const MAX_DIRECT_ENDPOINTS = 64

export type PairingDirectEndpointsOptions = {
  tailscaleEndpoints?: () => Promise<readonly string[]>
}

/**
 * Every direct endpoint the live listener answers on, in the QR's preference order. Phones ask on
 * each connect, and on Windows with Hyper-V the default-route lookup spawns PowerShell, so that
 * lookup is shared while in flight and reused briefly.
 */
export function createPairingDirectEndpointsReader(
  readBoundEndpoint: () => string | null,
  lookup: DefaultRouteInterfaceLookup = getWindowsDefaultRouteInterfaceNames,
  now: () => number = Date.now,
  options?: PairingDirectEndpointsOptions
): () => Promise<string[]> {
  const sharedLookup = shareDefaultRouteLookup(lookup, now)
  return async () => {
    const boundEndpoint = readBoundEndpoint()
    return boundEndpoint
      ? listDirectEndpoints(boundEndpoint, sharedLookup, options).catch(() => [])
      : []
  }
}

function shareDefaultRouteLookup(
  lookup: DefaultRouteInterfaceLookup,
  now: () => number
): DefaultRouteInterfaceLookup {
  type CachedLookup = { names: Promise<ReadonlySet<string> | null>; settledAt: number | null }
  let cached: CachedLookup | null = null
  return () => {
    if (
      cached &&
      (cached.settledAt === null || now() - cached.settledAt < DEFAULT_ROUTE_CACHE_MS)
    ) {
      return cached.names
    }
    const entry: CachedLookup = { names: lookup().catch(() => null), settledAt: null }
    void entry.names.then(() => {
      entry.settledAt = now()
    })
    cached = entry
    return entry.names
  }
}

function listenerAcceptsTailnetMatch(
  boundHost: string,
  pinned: string | undefined,
  match: TailnetAddressMatch
): boolean {
  if (match.kind === 'magic_dns') {
    return true
  }
  const canonicalBound =
    isIP(boundHost) === 6 ? new URL(`http://[${boundHost}]`).hostname.slice(1, -1) : boundHost
  if (pinned !== undefined) {
    const canonicalPinned =
      isIP(pinned) === 6 ? new URL(`http://[${pinned}]`).hostname.slice(1, -1) : pinned
    return match.normalized === canonicalPinned
  }
  const listenerFamily = isIP(canonicalBound)
  if (listenerFamily === 6 && /^[0:]+$/.test(canonicalBound)) {
    return true
  }
  if (listenerFamily === 6 && canonicalBound.startsWith('::ffff:')) {
    return match.kind === 'ipv4'
  }
  return listenerFamily === (match.kind === 'ipv6' ? 6 : 4)
}

async function resolveTailscaleDirectEndpoints(
  boundEndpoint: string,
  boundHost: string,
  pinned: string | undefined,
  readTailscaleEndpoints: (() => Promise<readonly string[]>) | undefined
): Promise<string[]> {
  if (!readTailscaleEndpoints) {
    return []
  }
  const rawEndpoints = await readTailscaleEndpoints().catch(() => [] as readonly string[])
  const resolved: string[] = []
  for (const raw of rawEndpoints) {
    if (typeof raw !== 'string') {
      continue
    }
    const match = extractTailnetAddressFromEndpoint(raw)
    if (!match || !listenerAcceptsTailnetMatch(boundHost, pinned, match)) {
      continue
    }
    const rewritten = resolveAdvertisedPairingEndpoint(boundEndpoint, match.normalized)
    if (rewritten.ok) {
      resolved.push(rewritten.endpoint)
    }
  }
  return resolved
}

function appendUniqueEndpoints(
  target: string[],
  seen: Set<string>,
  candidates: readonly string[]
): void {
  for (const endpoint of candidates) {
    if (target.length >= MAX_DIRECT_ENDPOINTS) {
      return
    }
    const key = endpoint.toLowerCase()
    if (!seen.has(key)) {
      seen.add(key)
      target.push(endpoint)
    }
  }
}

async function listDirectEndpoints(
  boundEndpoint: string,
  lookup: DefaultRouteInterfaceLookup,
  options?: PairingDirectEndpointsOptions
): Promise<string[]> {
  const boundHost = new URL(boundEndpoint).hostname.replace(/^\[|\]$/g, '')
  const pinned = pinnedListenerAddress(boundHost)
  if (pinned !== undefined) {
    if (!pinned) {
      return []
    }
    if (!isTailnetIp(pinned) || !options?.tailscaleEndpoints) {
      return [boundEndpoint]
    }
    const endpoints: string[] = []
    const seen = new Set<string>()
    const tailscaleEndpoints = await resolveTailscaleDirectEndpoints(
      boundEndpoint,
      boundHost,
      pinned,
      options.tailscaleEndpoints
    )
    appendUniqueEndpoints(endpoints, seen, tailscaleEndpoints)
    appendUniqueEndpoints(endpoints, seen, [boundEndpoint])
    return endpoints
  }

  // Bridges stay listed (ranked last): the list says which addresses are still this host's, not which to pair.
  const [tailscaleEndpoints, interfaces] = await Promise.all([
    resolveTailscaleDirectEndpoints(
      boundEndpoint,
      boundHost,
      undefined,
      options?.tailscaleEndpoints
    ),
    getPairingNetworkInterfaces(boundHost, lookup)
  ])
  const endpoints: string[] = []
  const seen = new Set<string>()
  appendUniqueEndpoints(endpoints, seen, tailscaleEndpoints)
  for (const { address } of interfaces) {
    if (endpoints.length >= MAX_DIRECT_ENDPOINTS) {
      break
    }
    const resolved = resolveAdvertisedPairingEndpoint(boundEndpoint, address)
    if (resolved.ok) {
      appendUniqueEndpoints(endpoints, seen, [resolved.endpoint])
    }
  }
  return endpoints
}
