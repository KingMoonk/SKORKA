import { describe, expect, it } from 'vitest'
import {
  canResumeRemoteReconnects,
  createInitialRemoteTransportStatus,
  deriveRecoverableAction,
  deriveTransportDegradationMode,
  isLocalSessionUnaffected,
  isTailnetHardDown,
  isTransportHealthy,
  reduceRemoteTransportStatus,
  shouldPauseRemoteReconnects,
  type TailnetHealthState,
  type TailnetSelfIdentity
} from './index'

const SAMPLE_SELF: TailnetSelfIdentity = {
  nodeId: 'node-self-1',
  dnsName: 'devbox.tail1234.ts.net',
  tailnetIps: ['100.64.0.10', 'fd7a:115c:a1e0::10'],
  userLogin: 'alice@example.com',
  userDisplayName: 'Alice',
  tailnetName: 'tail1234.ts.net',
  backendState: 'Running'
}

describe('remote-transport-status', () => {
  describe('degradation mode and reconnect pause predicates', () => {
    it('degrades hard-down states to local_only and pauses remote reconnects', () => {
      const hardDownStates: readonly TailnetHealthState[] = [
        'tailnet_down',
        'tailnet_not_installed',
        'logged_out'
      ]

      for (const state of hardDownStates) {
        expect(isTailnetHardDown(state), state).toBe(true)
        expect(shouldPauseRemoteReconnects(state), state).toBe(true)
        expect(deriveTransportDegradationMode(state), state).toBe('local_only')
        expect(deriveTransportDegradationMode(state, { localRuntimeAvailable: false }), state).toBe(
          'offline'
        )
      }

      expect(deriveRecoverableAction('tailnet_down')).toBe('start_tailscale')
      expect(deriveRecoverableAction('logged_out')).toBe('login_tailscale')
      expect(deriveRecoverableAction('tailnet_not_installed')).toBe('install_tailscale')
      expect(deriveRecoverableAction('peer_unreachable')).toBe('check_peer')
      expect(deriveRecoverableAction('connected')).toBeUndefined()
      expect(deriveRecoverableAction('reconnecting')).toBeUndefined()
      expect(deriveRecoverableAction('disabled')).toBeUndefined()
    })

    it('keeps remote reconnects active during connected, reconnecting, and peer_unreachable', () => {
      expect(deriveTransportDegradationMode('connected')).toBe('full')
      expect(deriveTransportDegradationMode('connected', { localRuntimeAvailable: false })).toBe(
        'full'
      )

      for (const activeState of ['connected', 'reconnecting', 'peer_unreachable'] as const) {
        expect(isTailnetHardDown(activeState), activeState).toBe(false)
        expect(shouldPauseRemoteReconnects(activeState), activeState).toBe(false)
      }

      expect(isTailnetHardDown('disabled')).toBe(false)
      expect(shouldPauseRemoteReconnects('disabled')).toBe(true)
      expect(deriveTransportDegradationMode('disabled')).toBe('local_only')
    })
  })

  describe('state-machine reducer transitions', () => {
    it('transitions connected -> tailnet_down -> reconnecting -> connected without disrupting local sessions', () => {
      const initial = createInitialRemoteTransportStatus()
      expect(initial).toEqual({
        state: 'disabled',
        mode: 'local_only',
        activePeers: 0,
        lastHealthyAtMs: null
      })
      expect(isLocalSessionUnaffected(initial)).toBe(true)
      expect(shouldPauseRemoteReconnects(initial.state)).toBe(true)

      const connected = reduceRemoteTransportStatus(initial, {
        type: 'health_updated',
        state: 'connected',
        nowMs: 1_000,
        self: SAMPLE_SELF,
        activePeers: 3
      })
      expect(connected).toEqual({
        state: 'connected',
        mode: 'full',
        self: SAMPLE_SELF,
        activePeers: 3,
        lastHealthyAtMs: 1_000
      })
      expect(isTransportHealthy(connected)).toBe(true)
      expect(canResumeRemoteReconnects(initial, connected)).toBe(true)

      const down = reduceRemoteTransportStatus(connected, {
        type: 'health_updated',
        state: 'tailnet_down',
        nowMs: 2_000,
        detail: 'tailscaled daemon stopped'
      })
      expect(down).toEqual({
        state: 'tailnet_down',
        mode: 'local_only',
        self: SAMPLE_SELF,
        activePeers: 0,
        lastHealthyAtMs: 1_000,
        detail: 'tailscaled daemon stopped',
        recoverableAction: 'start_tailscale'
      })
      expect(isTransportHealthy(down)).toBe(false)
      expect(isLocalSessionUnaffected(down)).toBe(true)
      expect(shouldPauseRemoteReconnects(down.state)).toBe(true)
      expect(canResumeRemoteReconnects(connected, down)).toBe(false)

      const reconnecting = reduceRemoteTransportStatus(down, {
        type: 'health_updated',
        state: 'reconnecting',
        nowMs: 3_000
      })
      expect(reconnecting).toEqual({
        state: 'reconnecting',
        mode: 'local_only',
        self: SAMPLE_SELF,
        activePeers: 0,
        lastHealthyAtMs: 1_000
      })
      expect(canResumeRemoteReconnects(down, reconnecting)).toBe(true)
      expect(shouldPauseRemoteReconnects(reconnecting.state)).toBe(false)

      const recovered = reduceRemoteTransportStatus(reconnecting, {
        type: 'health_updated',
        state: 'connected',
        nowMs: 4_000,
        activePeers: 2
      })
      expect(recovered).toEqual({
        state: 'connected',
        mode: 'full',
        self: SAMPLE_SELF,
        activePeers: 2,
        lastHealthyAtMs: 4_000
      })
      expect(isTransportHealthy(recovered)).toBe(true)
    })

    it('clears self identity when tailscale is not installed or disabled', () => {
      const connected = reduceRemoteTransportStatus(createInitialRemoteTransportStatus(), {
        type: 'health_updated',
        state: 'connected',
        nowMs: 1_000,
        self: SAMPLE_SELF,
        activePeers: 1
      })

      const notInstalled = reduceRemoteTransportStatus(connected, {
        type: 'health_updated',
        state: 'tailnet_not_installed',
        nowMs: 2_000
      })
      expect(notInstalled.self).toBeUndefined()
      expect(notInstalled.activePeers).toBe(0)
      expect(notInstalled.mode).toBe('local_only')
      expect(notInstalled.recoverableAction).toBe('install_tailscale')

      const disabled = reduceRemoteTransportStatus(connected, {
        type: 'disabled',
        detail: 'turned off in settings'
      })
      expect(disabled.self).toBeUndefined()
      expect(disabled.activePeers).toBe(0)
      expect(disabled.lastHealthyAtMs).toBe(1_000)
      expect(disabled.recoverableAction).toBeUndefined()
    })

    it('prevents peer_unreachable and peers_updated from overriding a hard-down tailnet', () => {
      const loggedOut = reduceRemoteTransportStatus(createInitialRemoteTransportStatus(), {
        type: 'health_updated',
        state: 'logged_out',
        nowMs: 1_000,
        activePeers: 5
      })
      expect(loggedOut.activePeers).toBe(0)
      expect(loggedOut.recoverableAction).toBe('login_tailscale')

      const afterPeerError = reduceRemoteTransportStatus(loggedOut, {
        type: 'peer_unreachable',
        detail: 'peer timeout'
      })
      expect(afterPeerError).toBe(loggedOut)

      const afterPeersUpdate = reduceRemoteTransportStatus(loggedOut, {
        type: 'peers_updated',
        activePeers: 4
      })
      expect(afterPeersUpdate).toBe(loggedOut)
    })

    it('recovers from peer_unreachable when active peers become reachable again', () => {
      const connected = reduceRemoteTransportStatus(createInitialRemoteTransportStatus(), {
        type: 'health_updated',
        state: 'connected',
        nowMs: 1_000,
        self: SAMPLE_SELF,
        activePeers: 1
      })

      const unreachable = reduceRemoteTransportStatus(connected, {
        type: 'peer_unreachable',
        detail: 'host timed out'
      })
      expect(unreachable.state).toBe('peer_unreachable')
      expect(unreachable.mode).toBe('local_only')
      expect(unreachable.recoverableAction).toBe('check_peer')
      expect(shouldPauseRemoteReconnects(unreachable.state)).toBe(false)

      const backOnline = reduceRemoteTransportStatus(unreachable, {
        type: 'peers_updated',
        activePeers: 2,
        nowMs: 5_000
      })
      expect(backOnline.state).toBe('connected')
      expect(backOnline.mode).toBe('full')
      expect(backOnline.activePeers).toBe(2)
      expect(backOnline.lastHealthyAtMs).toBe(5_000)
      expect(backOnline.recoverableAction).toBeUndefined()
    })

    it('reports offline mode for remote-only clients without a local runtime', () => {
      const mobileOptions = { localRuntimeAvailable: false }
      const initial = createInitialRemoteTransportStatus({
        state: 'tailnet_down',
        ...mobileOptions
      })
      expect(initial.mode).toBe('offline')
      expect(isLocalSessionUnaffected(initial)).toBe(false)
      expect(initial.recoverableAction).toBe('start_tailscale')

      const connected = reduceRemoteTransportStatus(
        initial,
        { type: 'health_updated', state: 'connected', nowMs: 2_000, activePeers: 1 },
        mobileOptions
      )
      expect(connected.mode).toBe('full')
      expect(isTransportHealthy(connected)).toBe(true)
    })
  })
})
