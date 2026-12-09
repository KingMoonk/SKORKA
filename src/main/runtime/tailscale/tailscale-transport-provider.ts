import { directRuntimeChannelOpener } from '../../../shared/remote-runtime/control/remote-runtime-direct-authenticated-channel'
import type { AuthenticatedRuntimeChannelOpener } from '../../../shared/remote-runtime/control/remote-runtime-authenticated-channel'
import type { PairedRuntimeConnection } from '../../../shared/remote-runtime/pairing/paired-runtime-connection'
import type { RemoteRuntimeSocketLivenessOptions } from '../../../shared/remote-runtime/remote-runtime-socket-liveness'
import {
  createInitialRemoteTransportStatus,
  reduceRemoteTransportStatus,
  shouldPauseRemoteReconnects,
  type RemoteTransportProvider,
  type RemoteTransportStatus,
  type TailnetAdmissionIdentity,
  type TailnetHealthState,
  type TailnetPeerIdentity,
  type TransportDegradationOptions
} from '../../../shared/remote-runtime/transport'
import {
  createTailscaleIdentityProvider,
  parseTailnetPeers,
  type TailscaleIdentityProvider
} from './tailscale-identity-provider'
import {
  createTailscaleLocalApiClient,
  type TailscaleLocalApiClient,
  type TailscaleStatusSnapshot,
  type WatchIpnHealthOptions
} from './tailscale-localapi-client'
import {
  createTailnetPausedError,
  matchTailnetPeerByAddress,
  remoteTransportStatusEquals,
  resolveTailnetConnectionEndpoint
} from './tailscale-peer-matching'

export type DirectChannelOpenerFactory = (
  connection: PairedRuntimeConnection,
  config: {
    clientCapabilities: readonly string[]
    liveness?: RemoteRuntimeSocketLivenessOptions
  }
) => AuthenticatedRuntimeChannelOpener

export type TailscaleTransportProviderOptions = {
  localApi?: TailscaleLocalApiClient
  identityProvider?: TailscaleIdentityProvider
  degradation?: TransportDegradationOptions
  initialState?: TailnetHealthState
  watchOptions?: WatchIpnHealthOptions
  autoWatchOnSubscribe?: boolean
  liveness?: RemoteRuntimeSocketLivenessOptions
  openDirectChannel?: DirectChannelOpenerFactory
  now?: () => number
}

export type TailscaleTransportProvider = RemoteTransportProvider & {
  readonly kind: 'tailscale'
  getCurrentStatus(): RemoteTransportStatus
  getAdvertisedEndpoints(): Promise<string[]>
  applyStatusSnapshot(snapshot: TailscaleStatusSnapshot): RemoteTransportStatus
  dispose(): void
}

export function createTailscaleTransportProvider(
  options: TailscaleTransportProviderOptions = {}
): TailscaleTransportProvider {
  const ownsLocalApi = !options.localApi
  const localApi = options.localApi ?? createTailscaleLocalApiClient()
  const identityProvider = options.identityProvider ?? createTailscaleIdentityProvider(localApi)
  const openDirectChannel = options.openDirectChannel ?? directRuntimeChannelOpener
  const autoWatchOnSubscribe = options.autoWatchOnSubscribe ?? true
  const now = options.now ?? Date.now

  let status = createInitialRemoteTransportStatus({
    ...options.degradation,
    state: options.initialState ?? 'reconnecting'
  })
  let peers: TailnetPeerIdentity[] = []
  let hasFetchedSnapshot = false
  let disposed = false
  let stopWatch: (() => void) | null = null
  const listeners = new Set<(next: RemoteTransportStatus) => void>()

  function emitStatus(next: RemoteTransportStatus): void {
    if (remoteTransportStatusEquals(status, next)) {
      return
    }
    status = next
    for (const listener of Array.from(listeners)) {
      try {
        listener(status)
      } catch {
        // Isolate listener failures so one bad subscriber cannot break health updates.
      }
    }
  }

  function applyStatusSnapshot(snapshot: TailscaleStatusSnapshot): RemoteTransportStatus {
    if (disposed) {
      return status
    }
    hasFetchedSnapshot = true
    const selfContext = identityProvider.updateFromStatus(snapshot.raw)
    const parsedPeers = shouldPauseRemoteReconnects(snapshot.state)
      ? []
      : parseTailnetPeers(snapshot.raw)
    peers = parsedPeers
    const activePeers = parsedPeers.filter((peer) => peer.online).length

    const nextStatus = reduceRemoteTransportStatus(
      status,
      {
        type: 'health_updated',
        state: snapshot.state,
        nowMs: snapshot.observedAtMs || now(),
        self: selfContext?.self,
        activePeers,
        detail: snapshot.detail
      },
      options.degradation
    )
    emitStatus(nextStatus)
    return status
  }

  function ensureWatching(): void {
    if (disposed || !autoWatchOnSubscribe || stopWatch || listeners.size === 0) {
      return
    }
    stopWatch = localApi.watchIpnHealth((snapshot) => {
      applyStatusSnapshot(snapshot)
    }, options.watchOptions)
  }

  function stopWatching(): void {
    if (stopWatch) {
      stopWatch()
      stopWatch = null
    }
  }

  async function getStatus(): Promise<RemoteTransportStatus> {
    if (disposed) {
      return status
    }
    return applyStatusSnapshot(await localApi.fetchStatus())
  }

  function subscribeStatus(listener: (next: RemoteTransportStatus) => void): () => void {
    if (disposed) {
      return () => {}
    }
    listeners.add(listener)
    ensureWatching()
    return () => {
      listeners.delete(listener)
      if (listeners.size === 0) {
        stopWatching()
      }
    }
  }

  async function discoverPeers(): Promise<readonly TailnetPeerIdentity[]> {
    if (disposed) {
      return []
    }
    applyStatusSnapshot(await localApi.fetchStatus())
    return peers
  }

  async function resolvePeerByAddress(address: string): Promise<TailnetPeerIdentity | null> {
    if (disposed || address.trim().length === 0) {
      return null
    }
    if (!hasFetchedSnapshot) {
      await discoverPeers()
    }
    const matched = matchTailnetPeerByAddress(peers, address)
    if (matched) {
      return matched
    }
    await discoverPeers()
    return matchTailnetPeerByAddress(peers, address)
  }

  async function resolveSocketPeer(
    remoteAddress: string,
    remotePort: number
  ): Promise<TailnetAdmissionIdentity | null> {
    if (disposed) {
      return { verifiedBy: 'unverified', isSelfOwner: false }
    }
    return identityProvider.resolveSocketPeer(remoteAddress, remotePort)
  }

  async function getAdvertisedEndpoints(): Promise<string[]> {
    const current = await getStatus()
    if (shouldPauseRemoteReconnects(current.state) || !current.self) {
      return []
    }
    const endpoints: string[] = []
    if (current.self.dnsName) {
      endpoints.push(current.self.dnsName)
    }
    for (const ip of current.self.tailnetIps) {
      if (ip) {
        endpoints.push(ip)
      }
    }
    return endpoints
  }

  function openChannel(
    connection: PairedRuntimeConnection,
    clientCapabilities: readonly string[]
  ): AuthenticatedRuntimeChannelOpener {
    return (events) => {
      if (disposed || shouldPauseRemoteReconnects(status.state)) {
        return { ok: false, error: createTailnetPausedError(status) }
      }
      const resolvedConnection = resolveTailnetConnectionEndpoint(connection, peers)
      return openDirectChannel(resolvedConnection, {
        clientCapabilities,
        liveness: options.liveness
      })(events)
    }
  }

  function dispose(): void {
    if (disposed) {
      return
    }
    disposed = true
    stopWatching()
    peers = []
    emitStatus(
      reduceRemoteTransportStatus(
        status,
        { type: 'disabled', detail: 'Tailscale transport provider disposed.' },
        options.degradation
      )
    )
    listeners.clear()
    if (ownsLocalApi) {
      localApi.dispose()
    }
  }

  return {
    kind: 'tailscale',
    getStatus,
    getCurrentStatus: () => status,
    subscribeStatus,
    discoverPeers,
    resolvePeerByAddress,
    resolveSocketPeer,
    getAdvertisedEndpoints,
    applyStatusSnapshot,
    openChannel,
    dispose
  }
}
