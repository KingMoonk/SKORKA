import { describe, expect, it, vi } from 'vitest'
import {
  classifyTailnetWhoisAdmission,
  createTailscaleIdentityProvider,
  parseTailnetPeers,
  parseTailnetSelfIdentity
} from './tailscale-identity-provider'
import type {
  TailscaleLocalApiClient,
  TailscaleRawStatus,
  TailscaleWhoisResult
} from './tailscale-localapi-client'

const SAMPLE_STATUS: TailscaleRawStatus = {
  BackendState: 'Running',
  CurrentTailnet: { Name: 'alice-tailnet.ts.net', MagicDNSSuffix: 'tail1234.ts.net' },
  Self: {
    ID: 'nSelf1',
    HostName: 'studio-mac',
    DNSName: 'Studio-Mac.tail1234.ts.net.',
    UserID: 1001,
    TailscaleIPs: ['fd7a:115c:a1e0::1', '100.64.0.1'],
    Online: true
  },
  Peer: {
    peer1: {
      ID: 'nPeerPhone',
      HostName: 'alice-iphone',
      DNSName: 'Alice-iPhone.tail1234.ts.net.',
      OS: 'iOS',
      UserID: 1001,
      TailscaleIPs: ['fd7a:115c:a1e0::2', '100.64.0.2'],
      Online: true,
      LastSeen: '0001-01-01T00:00:00Z',
      KeyExpiry: '2027-01-01T00:00:00Z'
    },
    peer2: {
      ID: 'nPeerBrother',
      HostName: 'brother-pc',
      DNSName: 'brother-pc.tail1234.ts.net.',
      OS: 'windows',
      UserID: 2002,
      TailscaleIPs: ['100.64.0.3'],
      Tags: ['tag:shared-dev'],
      Online: false,
      LastSeen: '2026-12-08T12:00:00Z'
    }
  },
  User: {
    '1001': { ID: 1001, LoginName: 'alice@example.com', DisplayName: 'Alice' },
    '2002': { ID: 2002, LoginName: 'bob@example.com', DisplayName: 'Bob' }
  }
}

function createMockClient(
  whoisResponse: TailscaleWhoisResult | null | Error,
  statusRaw: TailscaleRawStatus | null = SAMPLE_STATUS
): TailscaleLocalApiClient {
  return {
    fetchStatus: vi.fn(async () => ({
      state: statusRaw ? ('connected' as const) : ('tailnet_down' as const),
      backendState: statusRaw?.BackendState ?? 'Stopped',
      source: statusRaw ? ('localapi' as const) : ('none' as const),
      raw: statusRaw,
      observedAtMs: 1_700_000_000_000
    })),
    whois: vi.fn(async () => {
      if (whoisResponse instanceof Error) {
        throw whoisResponse
      }
      return whoisResponse
    }),
    watchIpnHealth: vi.fn(() => () => {}),
    dispose: vi.fn()
  }
}

describe('tailscale-identity-provider', () => {
  it('parses Self and Peer identities with normalized DNS, IPv4-first IPs, and filtered zero timestamps', () => {
    const self = parseTailnetSelfIdentity(SAMPLE_STATUS)
    expect(self).toEqual({
      nodeId: 'nSelf1',
      dnsName: 'studio-mac.tail1234.ts.net',
      tailnetIps: ['100.64.0.1', 'fd7a:115c:a1e0::1'],
      userLogin: 'alice@example.com',
      userDisplayName: 'Alice',
      tailnetName: 'alice-tailnet.ts.net',
      backendState: 'Running'
    })

    const peers = parseTailnetPeers(SAMPLE_STATUS)
    expect(peers).toHaveLength(2)
    expect(peers[0]).toEqual({
      nodeId: 'nPeerPhone',
      dnsName: 'alice-iphone.tail1234.ts.net',
      tailnetIp: '100.64.0.2',
      tailnetIps: ['100.64.0.2', 'fd7a:115c:a1e0::2'],
      userLogin: 'alice@example.com',
      userDisplayName: 'Alice',
      userId: '1001',
      hostname: 'alice-iphone',
      os: 'iOS',
      online: true,
      keyExpiryIso: '2027-01-01T00:00:00Z'
    })
    expect(peers[0]?.lastSeenIso).toBeUndefined()

    expect(peers[1]).toEqual({
      nodeId: 'nPeerBrother',
      dnsName: 'brother-pc.tail1234.ts.net',
      tailnetIp: '100.64.0.3',
      tailnetIps: ['100.64.0.3'],
      userLogin: 'bob@example.com',
      userDisplayName: 'Bob',
      userId: '2002',
      tags: ['tag:shared-dev'],
      hostname: 'brother-pc',
      os: 'windows',
      online: false,
      lastSeenIso: '2026-12-08T12:00:00Z'
    })
  })

  it('marks self-owned tailnet peers as verifiedBy tailscale-whois and isSelfOwner true', async () => {
    const client = createMockClient({
      Node: {
        ID: 99,
        StableID: 'nPeerPhone',
        Name: 'Alice-iPhone.tail1234.ts.net.',
        User: 1001,
        Addresses: ['100.64.0.2/32']
      },
      UserProfile: {
        ID: 1001,
        LoginName: 'Alice@Example.com',
        DisplayName: 'Alice'
      }
    })
    const identity = createTailscaleIdentityProvider(client)

    const admission = await identity.resolveSocketPeer('::ffff:100.64.0.2', 54321)
    expect(admission).toEqual({
      verifiedBy: 'tailscale-whois',
      isSelfOwner: true,
      userLogin: 'Alice@Example.com',
      nodeId: 'nPeerPhone',
      dnsName: 'alice-iphone.tail1234.ts.net',
      tailnetIp: '100.64.0.2'
    })
  })

  it('marks another tailnet user or tagged node as isSelfOwner false while preserving tags and identity', async () => {
    const sharedPeerClient = createMockClient({
      Node: {
        StableID: 'nPeerBrother',
        Name: 'brother-pc.tail1234.ts.net.',
        User: 2002,
        Addresses: ['100.64.0.3/32']
      },
      UserProfile: {
        ID: 2002,
        LoginName: 'brother@example.com'
      }
    })
    const sharedIdentity = createTailscaleIdentityProvider(sharedPeerClient)
    expect(await sharedIdentity.resolveSocketPeer('100.64.0.3', 55555)).toEqual({
      verifiedBy: 'tailscale-whois',
      isSelfOwner: false,
      userLogin: 'brother@example.com',
      nodeId: 'nPeerBrother',
      dnsName: 'brother-pc.tail1234.ts.net',
      tailnetIp: '100.64.0.3'
    })

    // Tagged nodes must NEVER be considered self-owned even if User matches.
    const taggedAdmission = classifyTailnetWhoisAdmission(
      {
        Node: {
          StableID: 'nTaggedServer',
          Name: 'ci-runner.tail1234.ts.net.',
          User: 1001,
          Tags: ['tag:ci', 'tag:server'],
          Addresses: ['100.64.0.99/32']
        },
        UserProfile: {
          ID: 1001,
          LoginName: 'alice@example.com'
        }
      },
      { userId: '1001', userLogin: 'alice@example.com' },
      '100.64.0.99'
    )
    expect(taggedAdmission).toEqual({
      verifiedBy: 'tailscale-whois',
      isSelfOwner: false,
      userLogin: 'alice@example.com',
      nodeId: 'nTaggedServer',
      dnsName: 'ci-runner.tail1234.ts.net',
      tailnetIp: '100.64.0.99',
      tags: ['tag:ci', 'tag:server']
    })
  })

  it('returns unverified without throwing for non-tailnet IPs or when the daemon is down', async () => {
    const client = createMockClient(new Error('daemon unavailable'), null)
    const identity = createTailscaleIdentityProvider(client)

    expect(await identity.resolveSocketPeer('192.168.1.50', 45123)).toEqual({
      verifiedBy: 'unverified',
      isSelfOwner: false
    })
    expect(client.whois).not.toHaveBeenCalled()

    expect(await identity.resolveSocketPeer('100.64.0.50', 45123)).toEqual({
      verifiedBy: 'unverified',
      isSelfOwner: false,
      tailnetIp: '100.64.0.50'
    })
  })
})
