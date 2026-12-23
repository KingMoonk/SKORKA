import { powerMonitor } from 'electron'
import type { RemoteTransportStatus } from '../../../shared/remote-runtime/transport'
import type { OrcaRuntimeRpcServer } from '../../runtime/rpc/server/runtime-rpc'
import {
  createTailscaleTransportProvider,
  disposeActiveTailscaleTransport,
  getActiveTailscaleTransport,
  mapTailscaleStatusToRelayDetail,
  refreshTailnetPeerMessaging,
  setActiveTailscaleTransport
} from '../../runtime/tailscale'
import { publishDesktopRelayStatus } from './main-process-relay-status'
import { mainProcessState as state } from '../main-process-state'
import { isMainProcessCloudFenced } from './cloud-lifecycle'
import { sendToAllFullWindows } from '../../window/app-window-routing'

/**
 * The desktop's or Electron `orca serve`'s remote transport. Phones reach this host over Tailscale
 * MagicDNS or a tailnet address. This process never dials the Orca Cloud Relay.
 */
export function startMainProcessRelayService(_runtimeRpc: OrcaRuntimeRpcServer): void {
  if (isMainProcessCloudFenced()) {
    return
  }
  const provider = createTailscaleTransportProvider()
  setActiveTailscaleTransport(provider)
  const publish = (status: RemoteTransportStatus): void => {
    const detail = mapTailscaleStatusToRelayDetail(status)
    publishDesktopRelayStatus(detail.status, detail.cellUrl)
    sendToAllFullWindows('tailscale:transportStatusChanged', status)
    refreshTailnetPeerMessaging()
  }
  provider.subscribeStatus(publish)
  void provider.getStatus()
  state.core.relayHost = {
    ensureLive: () => {
      void provider.getStatus()
    },
    accountChanged: () => {
      void provider.getStatus()
    },
    signOutStarted: () => {},
    fence: () => {},
    stop: () => {
      if (getActiveTailscaleTransport() === provider) {
        disposeActiveTailscaleTransport()
        return
      }
      provider.dispose()
    }
  }
  powerMonitor.on('resume', () => {
    void provider.getStatus()
  })
}
