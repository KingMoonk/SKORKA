import { afterEach, describe, expect, it, vi } from 'vitest'
import * as os from 'node:os'
import { createPairingDirectEndpointsReader } from './pairing-direct-endpoints'

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof os>()
  return {
    ...actual,
    networkInterfaces: vi.fn(() => actual.networkInterfaces())
  }
})

function iface(address: string, family: 'IPv4' | 'IPv6'): os.NetworkInterfaceInfo {
  const shared = {
    address,
    netmask: family === 'IPv4' ? '255.255.255.0' : 'ffff:ffff:ffff:ffff::',
    mac: '00:11:22:33:44:55',
    internal: false,
    cidr: family === 'IPv4' ? `${address}/24` : `${address}/64`
  }
  if (family === 'IPv6') {
    return { ...shared, family, scopeid: 0 }
  }
  return { ...shared, family }
}

describe('createPairingDirectEndpointsReader', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('places deduplicated Tailscale endpoints ahead of LAN and bridge addresses on dual-stack listeners', async () => {
    vi.mocked(os.networkInterfaces).mockReturnValue({
      docker0: [iface('172.17.0.1', 'IPv4')],
      en0: [iface('192.168.1.42', 'IPv4')],
      utun4: [iface('100.64.0.10', 'IPv4'), iface('fd7a:115c:a1e0::10', 'IPv6')]
    })

    const readEndpoints = createPairingDirectEndpointsReader(
      () => 'wss://[::]:45123',
      async () => new Set(['en0']),
      () => 1_000,
      {
        tailscaleEndpoints: async () => [
          'Studio-Mac.tail1234.ts.net.',
          'ws://100.64.0.10:9999',
          'FD7A:115C:A1E0::10',
          '192.168.1.99'
        ]
      }
    )

    expect(await readEndpoints()).toEqual([
      'wss://studio-mac.tail1234.ts.net:45123',
      'wss://100.64.0.10:45123',
      'wss://[fd7a:115c:a1e0::10]:45123',
      'wss://192.168.1.42:45123',
      'wss://172.17.0.1:45123'
    ])
  })

  it('filters IPv6 Tailscale ULA on IPv4-only listeners while keeping MagicDNS and CGNAT IPv4 first', async () => {
    vi.mocked(os.networkInterfaces).mockReturnValue({
      en0: [iface('192.168.1.42', 'IPv4')]
    })

    const readEndpoints = createPairingDirectEndpointsReader(
      () => 'ws://0.0.0.0:45123',
      async () => new Set(['en0']),
      () => 1_000,
      {
        tailscaleEndpoints: async () => [
          'studio-mac.tail1234.ts.net',
          '100.64.0.10',
          'fd7a:115c:a1e0::10'
        ]
      }
    )

    expect(await readEndpoints()).toEqual([
      'ws://studio-mac.tail1234.ts.net:45123',
      'ws://100.64.0.10:45123',
      'ws://192.168.1.42:45123'
    ])
  })

  it('preserves existing behavior when tailscaleEndpoints is omitted, empty, or throws', async () => {
    vi.mocked(os.networkInterfaces).mockReturnValue({
      en0: [iface('192.168.1.42', 'IPv4')],
      docker0: [iface('172.17.0.1', 'IPv4')]
    })

    const withoutOption = createPairingDirectEndpointsReader(
      () => 'ws://0.0.0.0:45123',
      async () => new Set(['en0'])
    )
    expect(await withoutOption()).toEqual(['ws://192.168.1.42:45123', 'ws://172.17.0.1:45123'])

    const rejectingOption = createPairingDirectEndpointsReader(
      () => 'ws://0.0.0.0:45123',
      async () => new Set(['en0']),
      () => 1_000,
      {
        tailscaleEndpoints: async () => {
          throw new Error('tailscaled unavailable')
        }
      }
    )
    expect(await rejectingOption()).toEqual(['ws://192.168.1.42:45123', 'ws://172.17.0.1:45123'])

    const loopback = createPairingDirectEndpointsReader(
      () => 'ws://127.0.0.1:45123',
      async () => null,
      () => 1_000,
      {
        tailscaleEndpoints: async () => ['studio-mac.tail1234.ts.net', '100.64.0.10']
      }
    )
    expect(await loopback()).toEqual([])

    const pinnedTailscale = createPairingDirectEndpointsReader(
      () => 'ws://100.64.0.10:45123',
      async () => null,
      () => 1_000,
      {
        tailscaleEndpoints: async () => [
          'studio-mac.tail1234.ts.net',
          '100.64.0.10',
          'fd7a:115c:a1e0::10'
        ]
      }
    )
    expect(await pinnedTailscale()).toEqual([
      'ws://studio-mac.tail1234.ts.net:45123',
      'ws://100.64.0.10:45123'
    ])
  })
})
