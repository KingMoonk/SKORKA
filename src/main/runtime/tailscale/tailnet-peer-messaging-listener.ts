import type { Server } from 'node:http'
import {
  parseCgnatIpv4,
  type RemoteTransportStatus
} from '../../../shared/remote-runtime/transport'
import { servePeerMessagingRoutes, type PeerMessagingHttpRouteHandler } from './peer-messaging-http'

/** Where a SKORKA takes peer messages from its tailnet, so a sender needs only the peer's address. */
export const TAILNET_PEER_MESSAGING_PORT = 41731

/** This machine's tailnet IPv4 while Tailscale is connected. Never a wildcard or LAN address. */
export function tailnetPeerMessagingBindHost(status: RemoteTransportStatus | null): string | null {
  if (status?.state !== 'connected') {
    return null
  }
  for (const ip of status.self?.tailnetIps ?? []) {
    const tailnetIpv4 = parseCgnatIpv4(ip)
    if (tailnetIpv4) {
      return tailnetIpv4
    }
  }
  return null
}

export type TailnetPeerMessagingListener = {
  /** Listens on `host` alone; null stops listening. A failed bind is tried again until it holds. */
  sync(host: string | null): Promise<void>
  address(): { host: string; port: number } | null
}

/** Serves only `/peer-messaging/*`: the runtime's own server stays on loopback unless paired out. */
export function createTailnetPeerMessagingListener(options: {
  handler: PeerMessagingHttpRouteHandler
  port?: number
  retryMs?: number
  onError?: (error: Error) => void
}): TailnetPeerMessagingListener {
  let bound: { host: string; server: Server } | null = null
  let wanted: string | null = null
  let retry: ReturnType<typeof setTimeout> | null = null
  let queue: Promise<void> = Promise.resolve()

  const close = async (): Promise<void> => {
    const current = bound
    bound = null
    if (current) {
      await new Promise<void>((resolve) => {
        current.server.close(() => resolve())
        current.server.closeAllConnections()
      })
    }
  }

  const open = (host: string): Promise<boolean> =>
    new Promise((resolve) => {
      const server = servePeerMessagingRoutes(options.handler)
      server.on('error', (error) => {
        options.onError?.(error)
        resolve(false)
      })
      server.listen(options.port ?? TAILNET_PEER_MESSAGING_PORT, host, () => {
        bound = { host, server }
        resolve(true)
      })
    })

  const apply = (): Promise<void> => {
    queue = queue.then(async () => {
      if (retry) {
        clearTimeout(retry)
        retry = null
      }
      if (bound?.host === wanted) {
        return
      }
      await close()
      // Why: Tailscale can report connected a moment before its address accepts a bind.
      if (wanted && !(await open(wanted))) {
        retry = setTimeout(() => void apply(), options.retryMs ?? 30_000)
        retry.unref()
      }
    })
    return queue
  }

  return {
    sync(host) {
      wanted = host
      return apply()
    },
    address() {
      const address = bound?.server.address()
      return bound && address && typeof address !== 'string'
        ? { host: bound.host, port: address.port }
        : null
    }
  }
}

let refresh: (() => void) | null = null

/** Plugin startup owns the listener; Tailscale startup only tells it the status moved. */
export function setTailnetPeerMessagingRefresh(next: (() => void) | null): void {
  refresh = next
}

export function refreshTailnetPeerMessaging(): void {
  refresh?.()
}
