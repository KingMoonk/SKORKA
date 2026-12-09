import { describe, expect, it } from 'vitest'
import {
  extractTailnetAddressFromEndpoint,
  isTailnetAddress,
  isTailnetIp,
  isTailnetIpv4,
  isTailnetIpv6,
  isTailnetMagicDnsName,
  matchMagicDnsName,
  normalizeMagicDnsName,
  normalizeTailnetIp,
  parseCgnatIpv4,
  parseTailnetAddress,
  parseTailnetIpv6,
  tailnetAddressesEqual,
  unwrapIpv4MappedIpv6
} from './index'

describe('tailnet-address-match', () => {
  describe('IPv4 CGNAT 100.64.0.0/10 boundaries', () => {
    it('accepts exact CGNAT range bounds and rejects adjacent addresses', () => {
      expect(isTailnetIpv4('100.63.255.255')).toBe(false)
      expect(isTailnetIpv4('100.64.0.0')).toBe(true)
      expect(isTailnetIpv4('100.100.100.100')).toBe(true)
      expect(isTailnetIpv4('100.127.255.255')).toBe(true)
      expect(isTailnetIpv4('100.128.0.0')).toBe(false)

      expect(parseCgnatIpv4('100.64.0.0')).toBe('100.64.0.0')
      expect(parseCgnatIpv4('100.127.255.255')).toBe('100.127.255.255')
      expect(parseCgnatIpv4('100.63.255.255')).toBeNull()
      expect(parseCgnatIpv4('100.128.0.0')).toBeNull()
    })

    it('rejects non-tailnet IPs and malformed IPv4 literals', () => {
      const rejected = [
        '',
        '8.8.8.8',
        '127.0.0.1',
        '10.0.0.1',
        '192.168.1.1',
        '172.16.0.1',
        '100.64.0.256',
        '100.64.0.-1',
        '100.64.0',
        '100.64.0.1.2',
        '100.064.0.1',
        '100.64.00.1',
        '100.64.1.2:8080',
        '100.64.1.2%eth0',
        '[100.64.1.2]',
        '100.64.a.1'
      ]
      for (const value of rejected) {
        expect(isTailnetIpv4(value), `expected reject: ${value}`).toBe(false)
        expect(isTailnetIp(value), `expected ip reject: ${value}`).toBe(false)
      }
    })
  })

  describe('IPv4-mapped IPv6 addresses', () => {
    it('handles ::ffff:100.x.y.z in dotted, expanded, bracketed, zoned, and hex forms', () => {
      expect(isTailnetIp('::ffff:100.100.100.100')).toBe(true)
      expect(isTailnetIpv4('::ffff:100.100.100.100')).toBe(true)
      expect(isTailnetIpv6('::ffff:100.100.100.100')).toBe(false)

      expect(normalizeTailnetIp('::ffff:100.100.100.100')).toBe('100.100.100.100')
      expect(normalizeTailnetIp('::FFFF:100.64.1.2')).toBe('100.64.1.2')
      expect(normalizeTailnetIp('[::ffff:100.64.1.2]')).toBe('100.64.1.2')
      expect(normalizeTailnetIp('::ffff:100.64.1.2%en0')).toBe('100.64.1.2')
      expect(normalizeTailnetIp('0:0:0:0:0:ffff:100.64.1.2')).toBe('100.64.1.2')
      expect(normalizeTailnetIp('::ffff:6440:0102')).toBe('100.64.1.2')
      expect(unwrapIpv4MappedIpv6('::ffff:100.64.1.2')).toBe('100.64.1.2')
    })

    it('rejects non-CGNAT or malformed IPv4-mapped IPv6 literals', () => {
      const rejected = [
        '::ffff:100.63.255.255',
        '::ffff:100.128.0.0',
        '::ffff:8.8.8.8',
        '::ffff:127.0.0.1',
        '::ffff:100.64.1.999',
        '::ffff:100.064.1.2',
        '::ffff:0:100.64.1.2',
        '::ffff:643f:ffff'
      ]
      for (const value of rejected) {
        expect(isTailnetIp(value), `expected reject: ${value}`).toBe(false)
        expect(isTailnetIpv4(value), `expected ipv4 reject: ${value}`).toBe(false)
      }
    })
  })

  describe('IPv6 Tailscale ULA fd7a:115c:a1e0::/48', () => {
    it('accepts valid ULA addresses and normalizes canonical RFC 5952 form', () => {
      expect(isTailnetIpv6('fd7a:115c:a1e0::1')).toBe(true)
      expect(isTailnetIp('fd7a:115c:a1e0::1')).toBe(true)
      expect(isTailnetIpv6('fd7a:115c:a1e0::')).toBe(true)
      expect(isTailnetIpv6('fd7a:115c:a1e0:ffff:ffff:ffff:ffff:ffff')).toBe(true)

      expect(parseTailnetIpv6('FD7A:115C:A1E0:0000:0000:0000:0000:0001')).toBe('fd7a:115c:a1e0::1')
      expect(parseTailnetIpv6('fd7a:115c:a1e0::1%utun3')).toBe('fd7a:115c:a1e0::1')
      expect(parseTailnetIpv6('[fd7a:115c:a1e0::1%25utun3]')).toBe('fd7a:115c:a1e0::1')
      expect(parseTailnetIpv6('fd7a:115c:a1e0:0:1:2:3:4')).toBe('fd7a:115c:a1e0:0:1:2:3:4')
      expect(parseTailnetIpv6('fd7a:115c:a1e0::')).toBe('fd7a:115c:a1e0::')
    })

    it('rejects out-of-prefix, malformed IPv6, and malformed zone IDs', () => {
      const rejected = [
        'fd7a:115c:a1e1::1',
        'fd7a:115c:a1df::1',
        'fe80::1',
        '::1',
        '2001:db8::1',
        'fd7a:115c:a1e0::1::2',
        'fd7a:115c:a1e0:::1',
        'fd7a:115c:a1e0:0:0:0:0:0:1',
        'fd7a:115c:a1e0:1:2:3:4::5',
        'fd7a:115c:a1e0:zzzz::1',
        'fd7a:115c:a1e0::1%',
        'fd7a:115c:a1e0::1%a%b',
        'fd7a:115c:a1e0::1%bad zone',
        '[fd7a:115c:a1e0::1'
      ]
      for (const value of rejected) {
        expect(isTailnetIpv6(value), `expected reject: ${value}`).toBe(false)
        expect(isTailnetIp(value), `expected ip reject: ${value}`).toBe(false)
      }
    })
  })

  describe('MagicDNS .ts.net hostnames', () => {
    it('normalizes valid MagicDNS hostnames including trailing FQDN dot and casing', () => {
      expect(normalizeMagicDnsName('Node.Tailnet.ts.net.')).toBe('node.tailnet.ts.net')
      expect(normalizeMagicDnsName('  workstation-01.tail1234a.ts.net  ')).toBe(
        'workstation-01.tail1234a.ts.net'
      )
      expect(isTailnetMagicDnsName('Node.Tailnet.ts.net.')).toBe(true)
      expect(matchMagicDnsName('Node.Tailnet.ts.net.', 'node.tailnet.ts.net')).toBe(true)
      expect(matchMagicDnsName('a.tailnet.ts.net', 'b.tailnet.ts.net')).toBe(false)
    })

    it('rejects spoofed suffixes and invalid DNS labels', () => {
      const rejected = [
        'evil-ts.net',
        'node.evil-ts.net',
        'node.ts.net.evil.com',
        'ts.net',
        '.ts.net',
        'node..tailnet.ts.net',
        'node.tailnet.ts.net..',
        '-node.tailnet.ts.net',
        'node-.tailnet.ts.net',
        'node_1.tailnet.ts.net',
        'node.tailnet.ts.net:443',
        'https://node.tailnet.ts.net'
      ]
      for (const value of rejected) {
        expect(isTailnetMagicDnsName(value), `expected reject: ${value}`).toBe(false)
        expect(normalizeMagicDnsName(value), `expected null: ${value}`).toBeNull()
      }
      expect(matchMagicDnsName('evil-ts.net', 'evil-ts.net')).toBe(false)
    })
  })

  describe('Unified parsing, endpoint extraction, and canonical equality', () => {
    it('classifies bare tailnet addresses and compares canonically', () => {
      expect(parseTailnetAddress('::ffff:100.64.1.2')).toEqual({
        kind: 'ipv4',
        normalized: '100.64.1.2'
      })
      expect(parseTailnetAddress('FD7A:115C:A1E0:0::1%utun0')).toEqual({
        kind: 'ipv6',
        normalized: 'fd7a:115c:a1e0::1'
      })
      expect(parseTailnetAddress('Node.Tailnet.ts.net.')).toEqual({
        kind: 'magic_dns',
        normalized: 'node.tailnet.ts.net'
      })
      expect(isTailnetAddress('evil-ts.net')).toBe(false)

      expect(tailnetAddressesEqual('::ffff:100.64.1.2', '100.64.1.2')).toBe(true)
      expect(tailnetAddressesEqual('FD7A:115C:A1E0::1%en0', 'fd7a:115c:a1e0:0:0:0:0:1')).toBe(true)
      expect(tailnetAddressesEqual('Node.Tailnet.ts.net.', 'node.tailnet.ts.net')).toBe(true)
      expect(tailnetAddressesEqual('100.64.1.2', '100.64.1.3')).toBe(false)
      expect(tailnetAddressesEqual('evil-ts.net', 'evil-ts.net')).toBe(false)
    })

    it('extracts tailnet addresses from URLs and host:port endpoints while rejecting spoofing', () => {
      expect(extractTailnetAddressFromEndpoint('wss://100.64.1.2:9443/rpc')).toEqual({
        kind: 'ipv4',
        normalized: '100.64.1.2'
      })
      expect(extractTailnetAddressFromEndpoint('https://[fd7a:115c:a1e0::1]:8443/ws')).toEqual({
        kind: 'ipv6',
        normalized: 'fd7a:115c:a1e0::1'
      })
      expect(extractTailnetAddressFromEndpoint('ws://Node.Tailnet.ts.net.:443/control')).toEqual({
        kind: 'magic_dns',
        normalized: 'node.tailnet.ts.net'
      })
      expect(extractTailnetAddressFromEndpoint('100.127.0.1:7777')).toEqual({
        kind: 'ipv4',
        normalized: '100.127.0.1'
      })

      expect(
        extractTailnetAddressFromEndpoint('https://node.tailnet.ts.net@evil.com/rpc')
      ).toBeNull()
      expect(extractTailnetAddressFromEndpoint('https://evil-ts.net:443/rpc')).toBeNull()
      expect(extractTailnetAddressFromEndpoint('100.64.1.2:70000')).toBeNull()
      expect(extractTailnetAddressFromEndpoint('100.63.255.255:443')).toBeNull()
    })
  })
})
