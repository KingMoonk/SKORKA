import { afterEach, describe, expect, it, vi } from 'vitest'
import type { OrcaRuntimeService } from '../../runtime/orca-runtime'
import type { OrcaRuntimeRpcServer } from '../../runtime/rpc/server/runtime-rpc'
import type { AuthenticatedRuntimeChannelEvents } from '../../../shared/remote-runtime/control/remote-runtime-authenticated-channel'
import type { PairedRuntimeConnection } from '../../../shared/remote-runtime/pairing/paired-runtime-connection'
import { runtimeRelayEndpoint } from '../../../shared/remote-runtime/pairing/runtime-relay-endpoint'
import type {
  RemoteTransportStatus,
  TailnetSelfIdentity
} from '../../../shared/remote-runtime/transport'
import type { TailscaleRawStatus, TailscaleStatusSnapshot } from './tailscale-localapi-client'
import type * as TailscaleLocalApiClientModule from './tailscale-localapi-client'
import type * as RelayAuthenticatedChannel from '../../../shared/remote-runtime/control/remote-runtime-relay-authenticated-channel'

const SELF: TailnetSelfIdentity = {
  nodeId: 'nDesktop',
  dnsName: 'desktop.tail.ts.net',
  tailnetIps: ['100.64.1.2'],
  backendState: 'Running'
}

const CONNECTED_RAW: TailscaleRawStatus = {
  BackendState: 'Running',
  Self: {
    ID: 'nDesktop',
    DNSName: 'desktop.tail.ts.net.',
    TailscaleIPs: ['100.64.1.2'],
    Online: true
  }
}

const CONNECTED_SNAPSHOT: TailscaleStatusSnapshot = {
  state: 'connected',
  backendState: 'Running',
  source: 'localapi',
  raw: CONNECTED_RAW,
  observedAtMs: 5_000
}

const DOWN_SNAPSHOT: TailscaleStatusSnapshot = {
  state: 'tailnet_down',
  backendState: 'Stopped',
  source: 'none',
  raw: null,
  detail: 'Tailscale is not running',
  observedAtMs: 6_000
}

type StubRelayHost = {
  ensureLive: () => void
  accountChanged: () => void
  signOutStarted: () => void
  fence: () => void
  stop: () => void
}

const harness = vi.hoisted(() => {
  const snapshot: { current: TailscaleStatusSnapshot } = {
    current: {
      state: 'connected',
      backendState: 'Running',
      source: 'localapi',
      raw: {
        BackendState: 'Running',
        Self: {
          ID: 'nDesktop',
          DNSName: 'desktop.tail.ts.net.',
          TailscaleIPs: ['100.64.1.2'],
          Online: true
        }
      },
      observedAtMs: 5_000
    }
  }
  const send = vi.fn()
  const constructed: string[] = []
  const state: {
    isQuitting: boolean
    mainWindow: { webContents: { send: typeof send } }
    core: {
      relayHost: StubRelayHost | null
      desktopRelayStatus: { status: 'offline' | 'online'; cellUrl?: string }
      runtime: null
    }
  } = {
    isQuitting: false,
    mainWindow: { webContents: { send } },
    core: {
      relayHost: null,
      desktopRelayStatus: { status: 'offline' },
      runtime: null
    }
  }
  return {
    snapshot,
    send,
    constructed,
    state,
    powerOn: vi.fn(),
    localApi: {
      fetchStatus: vi.fn(async () => snapshot.current),
      whois: vi.fn(async () => null),
      watchIpnHealth: vi.fn(() => () => {}),
      dispose: vi.fn()
    }
  }
})

vi.mock('electron', () => ({
  app: { getVersion: () => '1.0.0', getPath: () => 'user-data' },
  powerMonitor: { on: harness.powerOn }
}))

vi.mock('../../startup/main-process-state', () => ({
  mainProcessState: harness.state
}))

vi.mock('../../window/app-window-routing', () => ({
  sendToAllFullWindows: harness.send
}))

vi.mock('../../startup/cloud-startup/main-process-connector-startup', () => ({
  isMainProcessCloudFenced: () => false
}))

vi.mock('../mobile-cloud-relay/desktop-relay-service', () => ({
  DesktopRelayService: class DesktopRelayService {
    constructor() {
      harness.constructed.push('DesktopRelayService')
    }
  }
}))

vi.mock('../mobile-cloud-relay/relay-host-install', () => ({
  installRelayHost: () => {
    harness.constructed.push('installRelayHost')
    return {
      stop() {},
      fence() {},
      ensureLive() {},
      accountChanged() {},
      signOutStarted() {}
    }
  }
}))

vi.mock('../push/desktop-push-service', () => ({
  DesktopPushService: {
    create: () => {
      harness.constructed.push('DesktopPushService')
      return { start() {}, stop() {} }
    }
  }
}))

vi.mock('./tailscale-localapi-client', async (importOriginal) => {
  const actual = await importOriginal<typeof TailscaleLocalApiClientModule>()
  return {
    ...actual,
    createTailscaleLocalApiClient: () => harness.localApi
  }
})

vi.mock(
  '../../../shared/remote-runtime/control/remote-runtime-relay-authenticated-channel',
  async (importOriginal) => {
    const actual = await importOriginal<typeof RelayAuthenticatedChannel>()
    return {
      ...actual,
      relayRuntimeChannelOpener: (...args: Parameters<typeof actual.relayRuntimeChannelOpener>) => {
        harness.constructed.push('relayRuntimeChannelOpener')
        return actual.relayRuntimeChannelOpener(...args)
      }
    }
  }
)

const EVENTS: AuthenticatedRuntimeChannelEvents = {
  onTransportOpen: () => {},
  onAuthenticating: () => {},
  onAuthenticated: () => {},
  onText: () => {},
  onBinary: () => {},
  onAnswer: () => {},
  onClosed: () => {}
}

function isRuntimeRpc(value: unknown): value is OrcaRuntimeRpcServer {
  return typeof value === 'object' && value !== null
}

function isRuntimeService(value: unknown): value is OrcaRuntimeService {
  return typeof value === 'object' && value !== null
}

function unusedRpc(): OrcaRuntimeRpcServer {
  const value: unknown = {}
  if (!isRuntimeRpc(value)) {
    throw new Error('missing runtime rpc')
  }
  return value
}

function unusedRuntime(): OrcaRuntimeService {
  const value: unknown = {}
  if (!isRuntimeService(value)) {
    throw new Error('missing runtime')
  }
  return value
}

function connection(endpoint: string): PairedRuntimeConnection {
  return {
    endpoint,
    hostPublicKeyB64: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
    credential: { kind: 'token', deviceToken: 'device-token' },
    pairedDeviceId: 'device-1'
  }
}

afterEach(async () => {
  const { disposeActiveTailscaleTransport } = await import('./active-tailscale-transport')
  disposeActiveTailscaleTransport()
  harness.snapshot.current = CONNECTED_SNAPSHOT
  harness.constructed.length = 0
  harness.send.mockClear()
  harness.powerOn.mockClear()
  harness.localApi.fetchStatus.mockClear()
  harness.localApi.dispose.mockClear()
  harness.state.core.relayHost = null
  delete process.env.ORCA_ENABLE_CLOUD_PUSH
})

describe('tailscale relay replacement', () => {
  it('starts the desktop and orcad transports without constructing the cloud relay', async () => {
    const { startMainProcessRelayService } =
      await import('../../startup/cloud-startup/main-process-relay-startup')
    const { createOrcadRelay } = await import('../../orcad/orcad-relay')
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {})
    startMainProcessRelayService(unusedRpc())
    await vi.waitFor(() => {
      expect(harness.send).toHaveBeenCalledWith(
        'tailscale:transportStatusChanged',
        expect.objectContaining({ state: 'connected', mode: 'full' })
      )
    })
    expect(harness.send).toHaveBeenCalledWith(
      'mobile:relayStatusChanged',
      expect.objectContaining({ status: 'online', cellUrl: 'desktop.tail.ts.net' })
    )
    expect(harness.powerOn).toHaveBeenCalledWith('resume', expect.any(Function))
    const host = harness.state.core.relayHost
    expect(host).toBeTruthy()
    host!.ensureLive()
    expect(harness.localApi.fetchStatus.mock.calls.length).toBeGreaterThan(1)
    host!.stop()
    expect(harness.localApi.dispose).toHaveBeenCalled()

    const cleanups: ((state: { failed: boolean }) => void)[] = []
    const relay = createOrcadRelay((cleanup) => {
      cleanups.push(cleanup)
    })
    relay.start(unusedRpc())
    await vi.waitFor(() => {
      expect(errorLog).toHaveBeenCalledWith('[orcad] tailscale connected (full)')
    })
    relay.accountChanged()
    relay.signOutStarted()
    await cleanups[0]?.({ failed: false })
    expect(harness.constructed).not.toContain('DesktopRelayService')
    expect(harness.constructed).not.toContain('installRelayHost')
    errorLog.mockRestore()
  })

  it('refuses relay endpoints and dials tailnet endpoints through the active transport', async () => {
    const { controlLinkOptions } =
      await import('../../ipc/runtime-environments/connections/runtime-environment-relay-link')
    const { createTailscaleTransportProvider } = await import('./tailscale-transport-provider')
    const { setActiveTailscaleTransport } = await import('./active-tailscale-transport')
    const openDirectChannel = vi.fn(
      () => () =>
        ({
          ok: true as const,
          channel: {
            state: () => 'open' as const,
            sendText: () => true,
            sendBinary: () => true,
            close: () => {}
          }
        }) as const
    )
    const provider = createTailscaleTransportProvider({
      localApi: harness.localApi,
      openDirectChannel
    })
    const openChannel = vi.spyOn(provider, 'openChannel')
    setActiveTailscaleTransport(provider)
    await provider.getStatus()

    const relayed = controlLinkOptions(
      'env-relay',
      connection(
        runtimeRelayEndpoint({
          v: 1,
          directorUrl: 'https://relay.test',
          cellUrl: 'https://cell.test',
          assignmentEpoch: 1,
          relayHostId: 'H'.repeat(16),
          e2eeFraming: 2,
          inviteToken: 'I'.repeat(43),
          inviteExpiresAt: 4_102_444_800_000
        })
      )
    )
    expect(relayed.openChannel!([])(EVENTS)).toMatchObject({
      ok: false,
      error: {
        code: 'relay_one_link_off',
        message: 'Orca Cloud Relay is disabled; re-pair over Tailscale MagicDNS or tailnet IP.'
      }
    })
    expect(harness.constructed).not.toContain('relayRuntimeChannelOpener')

    const tailnet = controlLinkOptions(
      'env-tailnet',
      connection('wss://macbook.tail1234.ts.net:45123')
    )
    expect(tailnet.openChannel!([])(EVENTS).ok).toBe(true)
    expect(openChannel).toHaveBeenCalled()
    expect(openDirectChannel).toHaveBeenCalled()
  })

  it('fails a tailnet dial cleanly while Tailscale is down and leaves local links alone', async () => {
    harness.snapshot.current = DOWN_SNAPSHOT
    const { controlLinkOptions } =
      await import('../../ipc/runtime-environments/connections/runtime-environment-relay-link')
    const { createTailscaleTransportProvider } = await import('./tailscale-transport-provider')
    const { setActiveTailscaleTransport } = await import('./active-tailscale-transport')
    const provider = createTailscaleTransportProvider({ localApi: harness.localApi })
    setActiveTailscaleTransport(provider)
    const status = await provider.getStatus()
    expect(status).toMatchObject({ state: 'tailnet_down', mode: 'local_only' })

    const opened = provider.openChannel(
      connection('wss://macbook.tail1234.ts.net:45123'),
      []
    )(EVENTS)
    expect(opened).toMatchObject({
      ok: false,
      error: {
        code: 'tailnet_down',
        data: {
          mode: 'local_only',
          state: 'tailnet_down',
          recoverableAction: 'start_tailscale'
        }
      }
    })
    const again = await provider.getStatus()
    expect(again.mode).toBe('local_only')

    const local = controlLinkOptions('env-lan', connection('ws://192.168.1.20:45123'))
    expect(local.openChannel).toBeUndefined()
    expect(local.binaryChannels).toBe(false)
  })

  it('skips cloud push startup unless ORCA_ENABLE_CLOUD_PUSH is 1', async () => {
    delete process.env.ORCA_ENABLE_CLOUD_PUSH
    const { startDesktopPushService } =
      await import('../../startup/cloud-startup/main-process-push-startup')
    const { startOrcadDesktopPushService } =
      await import('../../orcad/host-runtime/orcad-desktop-push')
    startDesktopPushService(unusedRpc())
    startOrcadDesktopPushService(unusedRuntime(), unusedRpc())
    await Promise.resolve()
    expect(harness.constructed).not.toContain('DesktopPushService')
  })

  it('maps tailscale health onto the relay badge and prefers advertised tailnet endpoints', async () => {
    const { mapTailscaleStatusToRelayDetail, setActiveTailscaleTransport } =
      await import('./active-tailscale-transport')
    const { createTailscaleTransportProvider } = await import('./tailscale-transport-provider')
    const base: RemoteTransportStatus = {
      state: 'reconnecting',
      mode: 'local_only',
      self: SELF,
      activePeers: 0,
      lastHealthyAtMs: null
    }
    expect(mapTailscaleStatusToRelayDetail({ ...base, state: 'connected', mode: 'full' })).toEqual({
      status: 'online',
      cellUrl: 'desktop.tail.ts.net'
    })
    expect(mapTailscaleStatusToRelayDetail(base)).toEqual({
      status: 'connecting',
      cellUrl: 'desktop.tail.ts.net'
    })
    expect(
      mapTailscaleStatusToRelayDetail({
        state: 'tailnet_down',
        mode: 'local_only',
        activePeers: 0,
        lastHealthyAtMs: null
      })
    ).toEqual({ status: 'offline' })

    const provider = createTailscaleTransportProvider({ localApi: harness.localApi })
    setActiveTailscaleTransport(provider)
    const { createPairingDirectEndpointsReader } =
      await import('../rpc/server/pairing/network/pairing-direct-endpoints')
    const { getActiveTailscaleTransport } = await import('./active-tailscale-transport')
    const read = createPairingDirectEndpointsReader(
      () => 'ws://0.0.0.0:45123',
      async () => new Set<string>(),
      () => 1_000,
      {
        tailscaleEndpoints: () =>
          getActiveTailscaleTransport()?.getAdvertisedEndpoints() ?? Promise.resolve([])
      }
    )
    const endpoints = await read()
    expect(endpoints[0]).toBe('ws://desktop.tail.ts.net:45123')
    expect(endpoints[1]).toBe('ws://100.64.1.2:45123')
  })
})
