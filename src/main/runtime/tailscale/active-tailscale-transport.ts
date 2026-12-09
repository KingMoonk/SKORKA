import type { MobileRelayStatusDetail } from '../../../shared/remote-runtime/relay/mobile-relay-status'
import type { RemoteTransportStatus } from '../../../shared/remote-runtime/transport'
import {
  createTailscaleTransportProvider,
  type TailscaleTransportProvider,
  type TailscaleTransportProviderOptions
} from './tailscale-transport-provider'

let active: TailscaleTransportProvider | null = null

export function setActiveTailscaleTransport(provider: TailscaleTransportProvider | null): void {
  active = provider
}

export function getActiveTailscaleTransport(): TailscaleTransportProvider | null {
  return active
}

export function activeTailscaleAdvertisedEndpoints(): Promise<string[]> {
  return getActiveTailscaleTransport()?.getAdvertisedEndpoints() ?? Promise.resolve([])
}

export function getOrCreateActiveTailscaleTransport(
  options?: TailscaleTransportProviderOptions
): TailscaleTransportProvider {
  if (!active) {
    active = createTailscaleTransportProvider(options)
  }
  return active
}

export function disposeActiveTailscaleTransport(): void {
  const current = active
  active = null
  current?.dispose()
}

/**
 * The existing relay badge speaks MobileRelayStatus. Tailscale `connected` is `online`,
 * `reconnecting` is `connecting`, and every other health state is `offline`. `cellUrl` carries
 * this node's MagicDNS name when Tailscale reported one.
 */
export function mapTailscaleStatusToRelayDetail(
  status: RemoteTransportStatus
): MobileRelayStatusDetail {
  const relayStatus =
    status.state === 'connected'
      ? 'online'
      : status.state === 'reconnecting'
        ? 'connecting'
        : 'offline'
  const cellUrl = status.self?.dnsName
  return cellUrl ? { status: relayStatus, cellUrl } : { status: relayStatus }
}
