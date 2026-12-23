import type { IncomingMessage, ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import type { PeerMessagingHttpRouteHandler } from '../../runtime/tailscale/peer-messaging-http'
import { setActiveTailscaleTransport } from '../../runtime/tailscale/active-tailscale-transport'
import type { TailscaleTransportProvider } from '../../runtime/tailscale/tailscale-transport-provider'
import { FRIEND, FRIEND_IP, OWNER, OWNER_IP } from './skorka-skynet-plugin-harness'

function isIncomingMessage(value: unknown): value is IncomingMessage {
  return (
    typeof value === 'object' &&
    value !== null &&
    'method' in value &&
    'url' in value &&
    'headers' in value &&
    'socket' in value
  )
}

function isServerResponse(value: unknown): value is ServerResponse {
  return (
    typeof value === 'object' &&
    value !== null &&
    'writeHead' in value &&
    'write' in value &&
    'end' in value
  )
}

function isTailscaleTransport(value: unknown): value is TailscaleTransportProvider {
  return (
    typeof value === 'object' && value !== null && 'getStatus' in value && 'discoverPeers' in value
  )
}

export async function invokeHandler(
  handler: PeerMessagingHttpRouteHandler,
  input: {
    method: string
    url: string
    remoteAddress: string
    headers?: Record<string, string>
    body?: Buffer | string
  }
): Promise<{ status: number; headers: Record<string, string>; body: Buffer }> {
  const chunks = input.body
    ? [Buffer.isBuffer(input.body) ? input.body : Buffer.from(input.body)]
    : []
  const reqStream = Readable.from(chunks)
  Object.assign(reqStream, {
    method: input.method,
    url: input.url,
    headers: Object.fromEntries(
      Object.entries(input.headers ?? {}).map(([key, value]) => [key.toLowerCase(), value])
    ),
    socket: {
      remoteAddress: input.remoteAddress,
      remotePort: 51234
    }
  })
  if (!isIncomingMessage(reqStream)) {
    throw new Error('synthetic peer request is missing HTTP fields')
  }
  const req = reqStream
  let status = 200
  const responseHeaders: Record<string, string> = {}
  const out: Buffer[] = []
  let ended = false
  const res = {
    get writableEnded() {
      return ended
    },
    get writableFinished() {
      return ended
    },
    destroyed: false,
    writeHead(code: number, hdrs?: Record<string, string>) {
      status = code
      if (hdrs) {
        for (const [key, value] of Object.entries(hdrs)) {
          responseHeaders[key.toLowerCase()] = String(value)
        }
      }
      return this
    },
    write(chunk: Uint8Array | string) {
      out.push(typeof chunk === 'string' ? Buffer.from(chunk) : Buffer.from(chunk))
      return true
    },
    end(chunk?: Uint8Array | string) {
      if (chunk) {
        out.push(typeof chunk === 'string' ? Buffer.from(chunk) : Buffer.from(chunk))
      }
      ended = true
      return this
    },
    once() {
      return this
    }
  }
  if (!isServerResponse(res)) {
    throw new Error('synthetic peer response is missing HTTP fields')
  }
  await handler(req, res)
  return { status, headers: responseHeaders, body: Buffer.concat(out) }
}

function headerRecord(headers: HeadersInit | undefined): Record<string, string> {
  const record: Record<string, string> = {}
  new Headers(headers).forEach((value, key) => {
    record[key] = value
  })
  return record
}

function bodyBuffer(body: BodyInit | null | undefined): Buffer | undefined {
  if (body == null) {
    return undefined
  }
  if (Buffer.isBuffer(body)) {
    return body
  }
  if (body instanceof Uint8Array) {
    return Buffer.from(body)
  }
  if (typeof body === 'string') {
    return Buffer.from(body)
  }
  return undefined
}

export function routeFetch(
  handler: PeerMessagingHttpRouteHandler,
  remoteAddress: string
): typeof fetch {
  return async (input, init) => {
    const url = new URL(
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    )
    const result = await invokeHandler(handler, {
      method: init?.method ?? 'GET',
      url: `${url.pathname}${url.search}`,
      remoteAddress,
      headers: headerRecord(init?.headers),
      body: bodyBuffer(init?.body)
    })
    return new Response(new Uint8Array(result.body), {
      status: result.status,
      headers: result.headers
    })
  }
}

export function whois(addr: string) {
  if (addr === OWNER_IP) {
    return {
      verifiedBy: 'tailscale-whois' as const,
      isSelfOwner: false,
      userLogin: OWNER,
      nodeId: 'node-owner',
      dnsName: 'owner-pc.tailnet.ts.net',
      tailnetIp: addr
    }
  }
  if (addr === FRIEND_IP) {
    return {
      verifiedBy: 'tailscale-whois' as const,
      isSelfOwner: false,
      userLogin: FRIEND,
      nodeId: 'node-friend',
      dnsName: 'friend-pc.tailnet.ts.net',
      tailnetIp: addr
    }
  }
  if (addr === '100.64.0.99') {
    return {
      verifiedBy: 'tailscale-whois' as const,
      isSelfOwner: false,
      userLogin: 'stranger@tailnet',
      nodeId: 'node-stranger',
      dnsName: 'stranger.tailnet.ts.net',
      tailnetIp: addr
    }
  }
  return null
}

export function installTailnet() {
  const transport = {
    getStatus: async () => ({
      state: 'connected',
      mode: 'full',
      self: {
        nodeId: 'node-owner',
        dnsName: 'owner-pc.tailnet.ts.net',
        tailnetIps: [OWNER_IP],
        userLogin: OWNER,
        backendState: 'Running'
      },
      activePeers: 1,
      lastHealthyAtMs: 1
    }),
    discoverPeers: async () => [
      {
        nodeId: 'node-owner',
        dnsName: 'owner-pc.tailnet.ts.net',
        tailnetIp: OWNER_IP,
        tailnetIps: [OWNER_IP],
        userLogin: OWNER,
        hostname: 'owner-pc',
        online: true
      },
      {
        nodeId: 'node-friend',
        dnsName: 'friend-pc.tailnet.ts.net',
        tailnetIp: FRIEND_IP,
        tailnetIps: [FRIEND_IP],
        userLogin: FRIEND,
        hostname: 'friend-pc',
        online: false
      }
    ]
  }
  if (!isTailscaleTransport(transport)) {
    throw new Error('tailnet transport stub is incomplete')
  }
  setActiveTailscaleTransport(transport)
}
