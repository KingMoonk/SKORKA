import { afterEach, describe, expect, it } from 'vitest'
import type { TailnetPeerIdentity } from '../../../../shared/remote-runtime/transport'
import { setActiveTailscaleTransport } from '../../../runtime/tailscale/active-tailscale-transport'
import type { TailscaleTransportProvider } from '../../../runtime/tailscale/tailscale-transport-provider'
import { sendPeerMessageOverTailnet, type PeerSendTarget } from './plugin-host-peer-send'

function device(
  nodeId: string,
  tailnetIp: string,
  extra: Partial<TailnetPeerIdentity> = {}
): TailnetPeerIdentity {
  return {
    nodeId,
    dnsName: `${nodeId}.tailnet.ts.net`,
    tailnetIp,
    tailnetIps: [tailnetIp],
    userLogin: 'friend@example.com',
    hostname: nodeId,
    os: 'windows',
    online: true,
    ...extra
  }
}

/** Where a message to `target` is posted, given the friend's devices in Tailscale's own order. */
async function deliveredTo(
  target: PeerSendTarget,
  devices: TailnetPeerIdentity[],
  listening: string[]
): Promise<string> {
  // Only peer discovery is read on the send path.
  setActiveTailscaleTransport({
    discoverPeers: async () => devices
  } as unknown as TailscaleTransportProvider)
  const posted: string[] = []
  await sendPeerMessageOverTailnet(
    { target, text: 'hello' },
    {
      getStore: () => null,
      getSecurity: () => null,
      requestApproval: async () => ({ approved: true }),
      fetchFn: async (url) => {
        posted.push(String(url))
        return Response.json({ ok: true, delivery: 'inbox' })
      },
      probeDevice: async (host) => listening.includes(host)
    }
  )
  return posted.join()
}

describe('which device a peer message goes to', () => {
  afterEach(() => setActiveTailscaleTransport(null))

  it('sends to the named device, not to another device of the same person', async () => {
    const devices = [
      device('friend-laptop', '100.64.0.21'),
      device('friend-desktop', '100.64.0.22')
    ]
    const reply = { nodeId: 'friend-desktop', userLogin: 'friend@example.com' }
    expect(await deliveredTo(reply, devices, ['100.64.0.21', '100.64.0.22'])).toBe(
      'http://100.64.0.22:41731/peer-messaging/deliver'
    )
  })

  it('sends a message for a person to their computer that is listening, not to their phone or a computer that is off', async () => {
    const devices = [
      device('friend-phone', '100.64.0.20', { os: 'iOS' }),
      device('friend-laptop', '100.64.0.21', { online: false }),
      device('friend-desktop', '100.64.0.22'),
      device('friend-gaming-pc', '100.64.0.23')
    ]
    expect(
      await deliveredTo({ userLogin: 'Friend@Example.com' }, devices, [
        '100.64.0.20',
        '100.64.0.23'
      ])
    ).toBe('http://100.64.0.23:41731/peer-messaging/deliver')
  })
})
