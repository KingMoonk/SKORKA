import { connect } from 'node:net'
import type { TailnetPeerIdentity } from '../../../../shared/remote-runtime/transport'
import { TAILNET_PEER_MESSAGING_PORT } from '../../../runtime/tailscale'
import { matchTailnetPeerByAddress } from '../../../runtime/tailscale/tailscale-peer-matching'

export type PeerSendTarget = {
  nodeId?: string
  dnsName?: string
  userLogin?: string
  address?: string
  port?: number
  endpoint?: string
}

const DEVICE_PROBE_TIMEOUT_MS = 2_500
const MAX_DEVICE_PROBES = 6
const PHONE_OS = new Set(['ios', 'android', 'tvos'])

export type PeerDeviceProbe = (host: string, port: number) => Promise<boolean>

/** Whether something accepts connections there. No request is sent, so the peer is never prompted. */
export const probeDeviceOverTcp: PeerDeviceProbe = (host, port) =>
  new Promise((resolve) => {
    const socket = connect({ host, port })
    const finish = (listening: boolean): void => {
      socket.destroy()
      resolve(listening)
    }
    socket.setTimeout(DEVICE_PROBE_TIMEOUT_MS, () => finish(false))
    socket.once('connect', () => finish(true))
    socket.once('error', () => finish(false))
  })

/** The one device the target names. A person's login names none: they may own several. */
function findNamedDevice(
  target: PeerSendTarget,
  peers: readonly TailnetPeerIdentity[]
): TailnetPeerIdentity | undefined {
  const { nodeId, address, dnsName } = target
  return (
    (nodeId ? peers.find((peer) => peer.nodeId === nodeId) : undefined) ??
    (address ? peers.find((peer) => peer.tailnetIps.includes(address)) : undefined) ??
    (dnsName ? (matchTailnetPeerByAddress(peers, dnsName) ?? undefined) : undefined)
  )
}

/** A person's devices that could run this app, likeliest first: computers before phones, online before offline. */
function listDevicesOfLogin(
  login: string,
  peers: readonly TailnetPeerIdentity[]
): TailnetPeerIdentity[] {
  const wanted = login.trim().toLowerCase()
  const owned = peers.filter((peer) => peer.userLogin?.toLowerCase() === wanted)
  const computers = owned.filter((peer) => !PHONE_OS.has(peer.os?.toLowerCase() ?? ''))
  const devices = computers.length > 0 ? computers : owned
  return [...devices.filter((peer) => peer.online), ...devices.filter((peer) => !peer.online)]
}

function formatPeerBaseUrl(host: string, port: number): string {
  const formattedHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host
  return `http://${formattedHost}:${port}`
}

export async function resolvePeerEndpointUrl(
  target: PeerSendTarget,
  discoveredPeers: readonly TailnetPeerIdentity[],
  probeDevice: PeerDeviceProbe
): Promise<{ baseUrl: string; matchedPeer?: TailnetPeerIdentity }> {
  const named = findNamedDevice(target, discoveredPeers)
  const devices = target.userLogin ? listDevicesOfLogin(target.userLogin, discoveredPeers) : []
  if (target.endpoint) {
    return { baseUrl: target.endpoint.replace(/\/+$/, ''), matchedPeer: named ?? devices[0] }
  }
  const port = target.port ?? TAILNET_PEER_MESSAGING_PORT
  // An address or name the tailnet list lacks is still tried as typed, never swapped for another device.
  const namedHost = target.address ?? named?.tailnetIp ?? target.dnsName
  if (namedHost) {
    return { baseUrl: formatPeerBaseUrl(namedHost, port), matchedPeer: named }
  }
  if (devices.length === 0) {
    throw new Error(
      target.userLogin
        ? `No device of ${target.userLogin} is on your tailnet. Check the login, or ask them to share their computer with you in Tailscale.`
        : 'Choose who to send to: a Tailscale login, a device name or an address.'
    )
  }
  let chosen = devices[0]
  if (devices.length > 1) {
    // Why probe: only the device with this app open listens on the port, and Tailscale cannot tell us which.
    for (const device of devices.slice(0, MAX_DEVICE_PROBES)) {
      if (device.tailnetIp && (await probeDevice(device.tailnetIp, port))) {
        chosen = device
        break
      }
    }
  }
  if (!chosen?.tailnetIp) {
    throw new Error(`Tailscale has no address for ${target.userLogin}'s device yet. Try again.`)
  }
  return { baseUrl: formatPeerBaseUrl(chosen.tailnetIp, port), matchedPeer: chosen }
}
