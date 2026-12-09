import type { TailnetSelfIdentity } from './remote-transport-contract'

export type TailnetHealthState =
  | 'connected'
  | 'reconnecting'
  | 'tailnet_down'
  | 'tailnet_not_installed'
  | 'logged_out'
  | 'peer_unreachable'
  | 'disabled'

export type TransportDegradationMode = 'full' | 'local_only' | 'offline'

export type RemoteTransportRecoverableAction =
  | 'start_tailscale'
  | 'login_tailscale'
  | 'install_tailscale'
  | 'check_peer'

export type RemoteTransportStatus = {
  state: TailnetHealthState
  mode: TransportDegradationMode
  self?: TailnetSelfIdentity
  activePeers: number
  lastHealthyAtMs: number | null
  detail?: string
  recoverableAction?: RemoteTransportRecoverableAction
}

export type TransportDegradationOptions = {
  /** False on remote-only clients (such as Mobile) that have no local runtime fallback. */
  localRuntimeAvailable?: boolean
}

export type RemoteTransportStatusEvent =
  | {
      type: 'health_updated'
      state: TailnetHealthState
      nowMs: number
      self?: TailnetSelfIdentity
      activePeers?: number
      detail?: string
    }
  | {
      type: 'peers_updated'
      activePeers: number
      nowMs?: number
    }
  | {
      type: 'peer_unreachable'
      detail?: string
    }
  | {
      type: 'disabled'
      detail?: string
    }

const HARD_DOWN_STATES = new Set<TailnetHealthState>([
  'tailnet_down',
  'tailnet_not_installed',
  'logged_out'
])

const PAUSE_RECONNECT_STATES = new Set<TailnetHealthState>([
  'tailnet_down',
  'tailnet_not_installed',
  'logged_out',
  'disabled'
])

function sanitizePeerCount(count: number | undefined): number {
  if (count === undefined || !Number.isFinite(count) || count <= 0) {
    return 0
  }
  return Math.trunc(count)
}

function buildStatus(fields: {
  state: TailnetHealthState
  mode: TransportDegradationMode
  self?: TailnetSelfIdentity
  activePeers: number
  lastHealthyAtMs: number | null
  detail?: string
  recoverableAction?: RemoteTransportRecoverableAction
}): RemoteTransportStatus {
  return {
    state: fields.state,
    mode: fields.mode,
    activePeers: fields.activePeers,
    lastHealthyAtMs: fields.lastHealthyAtMs,
    ...(fields.self !== undefined ? { self: fields.self } : {}),
    ...(fields.detail !== undefined && fields.detail.length > 0 ? { detail: fields.detail } : {}),
    ...(fields.recoverableAction !== undefined
      ? { recoverableAction: fields.recoverableAction }
      : {})
  }
}

export function isTailnetHardDown(state: TailnetHealthState): boolean {
  return HARD_DOWN_STATES.has(state)
}

export function shouldPauseRemoteReconnects(state: TailnetHealthState): boolean {
  return PAUSE_RECONNECT_STATES.has(state)
}

export function deriveTransportDegradationMode(
  state: TailnetHealthState,
  options?: TransportDegradationOptions
): TransportDegradationMode {
  if (state === 'connected') {
    return 'full'
  }
  return options?.localRuntimeAvailable === false ? 'offline' : 'local_only'
}

export function deriveRecoverableAction(
  state: TailnetHealthState
): RemoteTransportRecoverableAction | undefined {
  switch (state) {
    case 'tailnet_down':
      return 'start_tailscale'
    case 'logged_out':
      return 'login_tailscale'
    case 'tailnet_not_installed':
      return 'install_tailscale'
    case 'peer_unreachable':
      return 'check_peer'
    case 'connected':
    case 'reconnecting':
    case 'disabled':
      return undefined
  }
}

export function isTransportHealthy(status: RemoteTransportStatus): boolean {
  return status.state === 'connected' && status.mode === 'full'
}

export function isLocalSessionUnaffected(status: RemoteTransportStatus): boolean {
  return status.mode !== 'offline'
}

export function canResumeRemoteReconnects(
  previous: RemoteTransportStatus,
  next: RemoteTransportStatus
): boolean {
  return shouldPauseRemoteReconnects(previous.state) && !shouldPauseRemoteReconnects(next.state)
}

export function createInitialRemoteTransportStatus(
  options?: TransportDegradationOptions & {
    state?: TailnetHealthState
    detail?: string
  }
): RemoteTransportStatus {
  const state = options?.state ?? 'disabled'
  return buildStatus({
    state,
    mode: deriveTransportDegradationMode(state, options),
    activePeers: 0,
    lastHealthyAtMs: null,
    detail: options?.detail,
    recoverableAction: deriveRecoverableAction(state)
  })
}

export function reduceRemoteTransportStatus(
  previous: RemoteTransportStatus,
  event: RemoteTransportStatusEvent,
  options?: TransportDegradationOptions
): RemoteTransportStatus {
  switch (event.type) {
    case 'health_updated': {
      const nextState = event.state
      const paused = shouldPauseRemoteReconnects(nextState)
      const activePeers = paused ? 0 : sanitizePeerCount(event.activePeers ?? previous.activePeers)
      const lastHealthyAtMs =
        nextState === 'connected' && Number.isFinite(event.nowMs)
          ? event.nowMs
          : previous.lastHealthyAtMs
      const clearsIdentity = nextState === 'tailnet_not_installed' || nextState === 'disabled'
      const self = 'self' in event ? event.self : clearsIdentity ? undefined : previous.self

      return buildStatus({
        state: nextState,
        mode: deriveTransportDegradationMode(nextState, options),
        self,
        activePeers,
        lastHealthyAtMs,
        detail: event.detail,
        recoverableAction: deriveRecoverableAction(nextState)
      })
    }

    case 'peers_updated': {
      if (shouldPauseRemoteReconnects(previous.state)) {
        return previous.activePeers === 0 ? previous : { ...previous, activePeers: 0 }
      }
      const activePeers = sanitizePeerCount(event.activePeers)
      if (previous.state === 'peer_unreachable' && activePeers > 0) {
        const lastHealthyAtMs =
          event.nowMs !== undefined && Number.isFinite(event.nowMs)
            ? event.nowMs
            : previous.lastHealthyAtMs
        return buildStatus({
          state: 'connected',
          mode: deriveTransportDegradationMode('connected', options),
          self: previous.self,
          activePeers,
          lastHealthyAtMs
        })
      }
      return { ...previous, activePeers }
    }

    case 'peer_unreachable': {
      // Never mask a hard-down or disabled tailnet behind a single peer-unreachable error.
      if (shouldPauseRemoteReconnects(previous.state)) {
        return previous
      }
      return buildStatus({
        state: 'peer_unreachable',
        mode: deriveTransportDegradationMode('peer_unreachable', options),
        self: previous.self,
        activePeers: previous.activePeers,
        lastHealthyAtMs: previous.lastHealthyAtMs,
        detail: event.detail,
        recoverableAction: deriveRecoverableAction('peer_unreachable')
      })
    }

    case 'disabled': {
      return buildStatus({
        state: 'disabled',
        mode: deriveTransportDegradationMode('disabled', options),
        activePeers: 0,
        lastHealthyAtMs: previous.lastHealthyAtMs,
        detail: event.detail
      })
    }
  }
}
