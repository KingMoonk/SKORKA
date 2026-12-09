import { getAppEnvironment } from '../../shared/app-lifecycle/app-environment'
import type { MobileRelayStatus } from '../../shared/remote-runtime/relay/mobile-relay-status'
import type { RemoteTransportStatus } from '../../shared/remote-runtime/transport'
import type { RelayHost, RelayHostOptions } from '../runtime/mobile-cloud-relay/relay-host-install'
import type { OrcaRuntimeRpcServer } from '../runtime/rpc/server/runtime-rpc'
import {
  createTailscaleTransportProvider,
  disposeActiveTailscaleTransport,
  getActiveTailscaleTransport,
  setActiveTailscaleTransport,
  type TailscaleTransportProvider
} from '../runtime/tailscale'
import type { BackendServiceCleanup } from '../backend/service-composition'

export type OrcadRelay = Pick<RelayHost, 'accountChanged' | 'signOutStarted'> & {
  start: (rpc: OrcaRuntimeRpcServer) => void
}

/**
 * orcad's remote transport, so phones reach it over Tailscale. Created before the account so its
 * sign-in and sign-out hooks always find it. A test may pass `install` to stub the legacy host;
 * production leaves it unset and never dials the Orca Cloud Relay.
 */
export function createOrcadRelay(
  registerCleanup: (cleanup: BackendServiceCleanup) => void,
  install?: (options: RelayHostOptions) => RelayHost
): OrcadRelay {
  if (install) {
    return createInstalledOrcadRelay(registerCleanup, install)
  }
  return createTailscaleOrcadRelay(registerCleanup)
}

function createTailscaleOrcadRelay(
  registerCleanup: (cleanup: BackendServiceCleanup) => void
): OrcadRelay {
  let provider: TailscaleTransportProvider | null = null
  let lastLogged: string | null = null
  const logStatus = (status: RemoteTransportStatus): void => {
    const line = `${status.state} (${status.mode})`
    if (line === lastLogged) {
      return
    }
    lastLogged = line
    console.error(`[orcad] tailscale ${line}`)
  }
  return {
    accountChanged: () => {
      void provider?.getStatus()
    },
    signOutStarted: () => {},
    start: (_rpc) => {
      const started = createTailscaleTransportProvider()
      provider = started
      setActiveTailscaleTransport(started)
      started.subscribeStatus(logStatus)
      void started.getStatus()
      registerCleanup(() => {
        if (getActiveTailscaleTransport() === started) {
          disposeActiveTailscaleTransport()
        } else {
          started.dispose()
        }
        if (provider === started) {
          provider = null
        }
      })
    }
  }
}

function createInstalledOrcadRelay(
  registerCleanup: (cleanup: BackendServiceCleanup) => void,
  install: (options: RelayHostOptions) => RelayHost
): OrcadRelay {
  let host: RelayHost | null = null
  let stopping = false
  let lastStatus: MobileRelayStatus | null = null
  return {
    accountChanged: () => host?.accountChanged(),
    signOutStarted: () => host?.signOutStarted(),
    // Call after RPC starts and automations register their cleanups: cleanups run newest first, so
    // the fence comes before both.
    start: (rpc) => {
      const app = getAppEnvironment()
      const started = install({
        runtimeRpc: rpc,
        userDataPath: app.getPath('userData'),
        appVersion: app.getVersion(),
        // orcad applies no persisted proxy.
        whenNetworkReady: Promise.resolve(),
        isFenced: () => stopping,
        // No window shows it; the log is where an operator looks.
        onStatus: (status) => {
          if (status !== lastStatus) {
            lastStatus = status
            console.error(`[orcad] relay ${status}`)
          }
        }
      })
      host = started
      registerCleanup(() => {
        stopping = true
        started.fence()
        started.stop()
      })
    }
  }
}
