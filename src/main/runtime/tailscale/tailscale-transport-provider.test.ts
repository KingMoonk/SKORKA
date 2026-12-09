import { describe, expect, it, vi } from 'vitest'
import type {
  AuthenticatedRuntimeChannel,
  AuthenticatedRuntimeChannelEvents
} from '../../../shared/remote-runtime/control/remote-runtime-authenticated-channel'
import type { PairedRuntimeConnection } from '../../../shared/remote-runtime/pairing/paired-runtime-connection'
import type { RemoteTransportStatus } from '../../../shared/remote-runtime/transport'
import { createTailscaleTransportProvider } from './tailscale-transport-provider'
import type {
  TailscaleLocalApiClient,
  TailscaleRawStatus,
  TailscaleStatusSnapshot
} from './tailscale-localapi-client'

const CONNECTED_RAW: TailscaleRawStatus = {
  BackendState: 'Running',
  MagicDNSSuffix: 'tail1234.ts.net',
  Self: {
    ID: 'nSelf',
    HostName: 'desktop-win',
    DNSName: 'desktop-win.tail1234.ts.net.',
    UserID: 1001,
    TailscaleIPs: ['100.64.0.10', 'fd7a:115c:a1e0::10'],
    Online: true
  },
  Peer: {
    p1: {
      ID: 'nMac1',
      HostName: 'macbook',
      DNSName: 'macbook.tail1234.ts.net.',
      UserID: 1001,
      TailscaleIPs: ['100.64.0.20', 'fd7a:115c:a1e0::20'],
      Online: true
    },
    p2: {
      ID: 'nBoxA',
      HostName: 'worker',
      DNSName: 'worker-a.tail1234.ts.net.',
      UserID: 1001,
      TailscaleIPs: ['100.64.0.21'],
      Online: false
    },
    p3: {
      ID: 'nBoxB',
      HostName: 'worker',
      DNSName: 'worker-b.tail1234.ts.net.',
      UserID: 1001,
      TailscaleIPs: ['100.64.0.22'],
      Online: true
    }
  },
  User: {
    '1001': { ID: 1001, LoginName: 'alice@example.com' }
  }
}

const SAMPLE_CONNECTION: PairedRuntimeConnection = {
  endpoint: 'ws://MacBook.tail1234.ts.net.:45123',
  hostPublicKeyB64: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
  credential: { kind: 'token', deviceToken: 'tok-secret-1' },
  pairedDeviceId: 'dev-1'
}

const DUMMY_EVENTS: AuthenticatedRuntimeChannelEvents = {
  onTransportOpen: () => {},
  onAuthenticating: () => {},
  onAuthenticated: () => {},
  onText: () => {},
  onBinary: () => {},
  onAnswer: () => {},
  onClosed: () => {}
}

function createFakeChannel(): AuthenticatedRuntimeChannel {
  return {
    state: () => 'open',
    sendText: () => true,
    sendBinary: () => true,
    close: () => {}
  }
}

describe('tailscale-transport-provider', () => {
  it('transitions connected -> tailnet_down -> connected, pausing openChannel cleanly while down', async () => {
    let currentSnapshot: TailscaleStatusSnapshot = {
      state: 'connected',
      backendState: 'Running',
      source: 'localapi',
      raw: CONNECTED_RAW,
      observedAtMs: 1_000
    }
    const watchCallbacks: ((snapshot: TailscaleStatusSnapshot) => void)[] = []
    const stopWatchSpy = vi.fn()

    const localApi: TailscaleLocalApiClient = {
      fetchStatus: vi.fn(async () => currentSnapshot),
      whois: vi.fn(async () => null),
      watchIpnHealth: vi.fn((cb) => {
        watchCallbacks.push(cb)
        return stopWatchSpy
      }),
      dispose: vi.fn()
    }

    const openDirectChannel = vi.fn(
      (_conn: PairedRuntimeConnection, _cfg: { clientCapabilities: readonly string[] }) =>
        (_events: AuthenticatedRuntimeChannelEvents) => ({
          ok: true as const,
          channel: createFakeChannel()
        })
    )

    const provider = createTailscaleTransportProvider({
      localApi,
      openDirectChannel
    })

    const observed: RemoteTransportStatus[] = []
    const unsubscribe = provider.subscribeStatus((next) => {
      observed.push(next)
    })

    // 1. Initial healthy snapshot via getStatus().
    const initial = await provider.getStatus()
    expect(initial.state).toBe('connected')
    expect(initial.mode).toBe('full')
    expect(initial.activePeers).toBe(2)
    expect(initial.lastHealthyAtMs).toBe(1_000)

    // openChannel resolves MagicDNS on ws:// to the peer's tailnet IP and delegates preserving credentials.
    const openedConnected = provider.openChannel(SAMPLE_CONNECTION, ['cap.a'])(DUMMY_EVENTS)
    expect(openedConnected.ok).toBe(true)
    expect(openDirectChannel).toHaveBeenCalledTimes(1)
    expect(openDirectChannel).toHaveBeenLastCalledWith(
      {
        ...SAMPLE_CONNECTION,
        endpoint: 'ws://100.64.0.20:45123'
      },
      { clientCapabilities: ['cap.a'], liveness: undefined }
    )

    // Preserve MagicDNS hostname on wss:// so TLS SNI stays valid.
    const wssConn: PairedRuntimeConnection = {
      ...SAMPLE_CONNECTION,
      endpoint: 'wss://MacBook.tail1234.ts.net.:45123'
    }
    const openedWss = provider.openChannel(wssConn, ['cap.a'])(DUMMY_EVENTS)
    expect(openedWss.ok).toBe(true)
    expect(openDirectChannel).toHaveBeenLastCalledWith(
      {
        ...wssConn,
        endpoint: 'wss://macbook.tail1234.ts.net:45123'
      },
      { clientCapabilities: ['cap.a'], liveness: undefined }
    )

    // 2. Tailnet goes down -> mode degrades to local_only and openChannel fails cleanly without throwing.
    currentSnapshot = {
      state: 'tailnet_down',
      backendState: 'Stopped',
      source: 'localapi',
      raw: { BackendState: 'Stopped' },
      detail: 'Tailscale stopped',
      observedAtMs: 2_000
    }
    watchCallbacks[0]?.(currentSnapshot)

    expect(provider.getCurrentStatus().state).toBe('tailnet_down')
    expect(provider.getCurrentStatus().mode).toBe('local_only')
    expect(provider.getCurrentStatus().activePeers).toBe(0)
    expect(provider.getCurrentStatus().recoverableAction).toBe('start_tailscale')

    const pausedOpen = provider.openChannel(SAMPLE_CONNECTION, ['cap.a'])(DUMMY_EVENTS)
    expect(pausedOpen.ok).toBe(false)
    if (!pausedOpen.ok) {
      expect(pausedOpen.error.code).toBe('tailnet_down')
      expect(pausedOpen.error.data).toMatchObject({
        transport: 'tailscale',
        state: 'tailnet_down',
        mode: 'local_only',
        recoverableAction: 'start_tailscale'
      })
    }
    expect(openDirectChannel).toHaveBeenCalledTimes(2)

    // 3. Tailnet recovers -> openChannel resumes cleanly.
    currentSnapshot = {
      state: 'connected',
      backendState: 'Running',
      source: 'localapi',
      raw: CONNECTED_RAW,
      observedAtMs: 3_000
    }
    watchCallbacks[0]?.(currentSnapshot)

    expect(provider.getCurrentStatus().state).toBe('connected')
    expect(provider.getCurrentStatus().mode).toBe('full')
    expect(provider.getCurrentStatus().lastHealthyAtMs).toBe(3_000)

    const resumedOpen = provider.openChannel(SAMPLE_CONNECTION, ['cap.a'])(DUMMY_EVENTS)
    expect(resumedOpen.ok).toBe(true)
    expect(openDirectChannel).toHaveBeenCalledTimes(3)

    expect(observed.map((s) => s.state)).toEqual(['connected', 'tailnet_down', 'connected'])

    unsubscribe()
    expect(stopWatchSpy).toHaveBeenCalledTimes(1)
    provider.dispose()
    expect(provider.getCurrentStatus().state).toBe('disabled')
  })

  it('resolves peers by MagicDNS, CGNAT IPv4, Tailscale IPv6, nodeId, and unique short hostname', async () => {
    const localApi: TailscaleLocalApiClient = {
      fetchStatus: vi.fn(async () => ({
        state: 'connected' as const,
        backendState: 'Running',
        source: 'localapi' as const,
        raw: CONNECTED_RAW,
        observedAtMs: 1_000
      })),
      whois: vi.fn(async () => null),
      watchIpnHealth: vi.fn(() => () => {}),
      dispose: vi.fn()
    }
    const provider = createTailscaleTransportProvider({ localApi })

    expect((await provider.resolvePeerByAddress('MacBook.tail1234.ts.net.'))?.nodeId).toBe('nMac1')
    expect(
      (await provider.resolvePeerByAddress('ws://macbook.tail1234.ts.net:45123'))?.nodeId
    ).toBe('nMac1')
    expect((await provider.resolvePeerByAddress('100.64.0.20'))?.nodeId).toBe('nMac1')
    expect((await provider.resolvePeerByAddress('::ffff:100.64.0.20'))?.nodeId).toBe('nMac1')
    expect((await provider.resolvePeerByAddress('FD7A:115C:A1E0::20'))?.nodeId).toBe('nMac1')
    expect((await provider.resolvePeerByAddress('nMac1'))?.nodeId).toBe('nMac1')
    expect((await provider.resolvePeerByAddress('macbook'))?.nodeId).toBe('nMac1')

    // Ambiguous short hostname shared by p2 and p3 must return null instead of guessing.
    expect(await provider.resolvePeerByAddress('worker')).toBeNull()
    expect((await provider.resolvePeerByAddress('worker-b'))?.nodeId).toBe('nBoxB')

    expect(await provider.getAdvertisedEndpoints()).toEqual([
      'desktop-win.tail1234.ts.net',
      '100.64.0.10',
      'fd7a:115c:a1e0::10'
    ])
  })
})
