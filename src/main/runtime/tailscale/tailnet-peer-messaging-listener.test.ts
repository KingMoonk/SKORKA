import { describe, expect, it } from 'vitest'
import { createInitialRemoteTransportStatus } from '../../../shared/remote-runtime/transport'
import {
  createTailnetPeerMessagingListener,
  tailnetPeerMessagingBindHost
} from './tailnet-peer-messaging-listener'

function statusWith(state: 'connected' | 'tailnet_down', tailnetIps: string[]) {
  return {
    ...createInitialRemoteTransportStatus(),
    state,
    self: { nodeId: 'n1', dnsName: 'box.tail.ts.net', tailnetIps, backendState: 'Running' }
  }
}

describe('tailnet peer messaging listener', () => {
  it('binds this machine’s tailnet IPv4 and nothing wider', () => {
    expect(
      tailnetPeerMessagingBindHost(
        statusWith('connected', ['fd7a:115c:a1e0::1', '100.101.102.103'])
      )
    ).toBe('100.101.102.103')
    expect(
      tailnetPeerMessagingBindHost(statusWith('connected', ['0.0.0.0', '192.168.1.20', '::']))
    ).toBeNull()
    expect(tailnetPeerMessagingBindHost(statusWith('tailnet_down', ['100.101.102.103']))).toBeNull()
    expect(tailnetPeerMessagingBindHost(null)).toBeNull()
  })

  it('answers only the peer-messaging routes and closes when the host goes away', async () => {
    const listener = createTailnetPeerMessagingListener({
      port: 0,
      handler: async (req, res) => {
        if (!req.url?.startsWith('/peer-messaging/')) {
          return false
        }
        res.writeHead(200).end('peer')
        return true
      }
    })
    await listener.sync('127.0.0.1')
    const bound = listener.address()
    expect(bound?.host).toBe('127.0.0.1')
    const base = `http://127.0.0.1:${bound!.port}`

    expect(await (await fetch(`${base}/peer-messaging/inbox`)).text()).toBe('peer')
    expect((await fetch(`${base}/runtime/status`)).status).toBe(404)

    await listener.sync(null)
    expect(listener.address()).toBeNull()
    await expect(fetch(`${base}/peer-messaging/inbox`)).rejects.toThrow()
  })
})
