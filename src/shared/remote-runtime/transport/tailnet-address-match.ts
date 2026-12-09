export const TAILNET_CGNAT_CIDR = '100.64.0.0/10' as const
export const TAILNET_IPV6_ULA_CIDR = 'fd7a:115c:a1e0::/48' as const
export const TAILNET_MAGIC_DNS_SUFFIX = '.ts.net' as const

export type TailnetAddressMatch =
  | { kind: 'ipv4'; normalized: string }
  | { kind: 'ipv6'; normalized: string }
  | { kind: 'magic_dns'; normalized: string }

type Ipv4Octets = readonly [number, number, number, number]
type Ipv6Hextets = readonly [number, number, number, number, number, number, number, number]

// Reject leading zeros (e.g. 0100) to avoid octal interpretation ambiguity.
const DECIMAL_OCTET_RE = /^(?:0|[1-9]\d{0,2})$/
const HEX_GROUP_RE = /^[0-9a-f]{1,4}$/i
const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const SAFE_ZONE_ID_RE = /^[a-z0-9._-]+$/i
const URL_SCHEME_RE = /^[a-z][a-z0-9+.-]*:\/\//i
const PORT_DIGITS_RE = /^\d{1,5}$/

export function parseIpv4Octets(input: string): Ipv4Octets | null {
  const trimmed = input.trim()
  const parts = trimmed.split('.')
  if (parts.length !== 4) {
    return null
  }
  const octets: number[] = []
  for (const part of parts) {
    if (!DECIMAL_OCTET_RE.test(part)) {
      return null
    }
    const value = Number.parseInt(part, 10)
    if (value < 0 || value > 255) {
      return null
    }
    octets.push(value)
  }
  return [octets[0]!, octets[1]!, octets[2]!, octets[3]!]
}

function isCgnatOctets(octets: Ipv4Octets): boolean {
  return octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127
}

function formatIpv4(octets: Ipv4Octets): string {
  return `${octets[0]}.${octets[1]}.${octets[2]}.${octets[3]}`
}

function stripIpv6BracketsAndZone(input: string): string | null {
  let candidate = input.trim()
  if (candidate.length === 0) {
    return null
  }
  const bracketed = candidate.startsWith('[') || candidate.endsWith(']')
  if (bracketed) {
    if (!candidate.startsWith('[') || !candidate.endsWith(']')) {
      return null
    }
    candidate = candidate.slice(1, -1)
    if (!candidate.includes(':')) {
      return null
    }
  }
  const zoneIndex = candidate.indexOf('%')
  if (zoneIndex !== -1) {
    if (!candidate.includes(':')) {
      return null
    }
    const rawZone = candidate.slice(zoneIndex + 1)
    // Accept both raw "%eth0" and RFC 6874 URI-encoded "%25eth0" zone delimiters.
    const zone = rawZone.startsWith('25') && rawZone.length > 2 ? rawZone.slice(2) : rawZone
    if (zone.length === 0 || !SAFE_ZONE_ID_RE.test(zone)) {
      return null
    }
    candidate = candidate.slice(0, zoneIndex)
  }
  return candidate.length > 0 ? candidate : null
}

function parseIpv6Half(segment: string, allowTrailingIpv4: boolean): number[] | null {
  if (segment.length === 0) {
    return []
  }
  const tokens = segment.split(':')
  const hextets: number[] = []
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]!
    const isLast = index === tokens.length - 1
    if (isLast && allowTrailingIpv4 && token.includes('.')) {
      const octets = parseIpv4Octets(token)
      if (!octets) {
        return null
      }
      hextets.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3])
      continue
    }
    if (!HEX_GROUP_RE.test(token)) {
      return null
    }
    hextets.push(Number.parseInt(token, 16))
  }
  return hextets
}

function toIpv6Hextets(v: readonly number[]): Ipv6Hextets | null {
  return v.length === 8 ? [v[0]!, v[1]!, v[2]!, v[3]!, v[4]!, v[5]!, v[6]!, v[7]!] : null
}

function parseIpv6Hextets(input: string): Ipv6Hextets | null {
  const cleaned = stripIpv6BracketsAndZone(input)
  if (!cleaned || !cleaned.includes(':')) {
    return null
  }
  const doubleColonIndex = cleaned.indexOf('::')
  if (doubleColonIndex === -1) {
    const groups = parseIpv6Half(cleaned, true)
    return groups ? toIpv6Hextets(groups) : null
  }
  if (cleaned.includes('::', doubleColonIndex + 2)) {
    return null
  }
  const left = parseIpv6Half(cleaned.slice(0, doubleColonIndex), false)
  const right = parseIpv6Half(cleaned.slice(doubleColonIndex + 2), true)
  if (!left || !right) {
    return null
  }
  const missing = 8 - (left.length + right.length)
  if (missing < 1) {
    return null
  }
  return toIpv6Hextets([...left, ...Array.from({ length: missing }, () => 0), ...right])
}

function extractIpv4MappedOctets(h: Ipv6Hextets): Ipv4Octets | null {
  if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0xffff) {
    return [(h[6] >> 8) & 0xff, h[6] & 0xff, (h[7] >> 8) & 0xff, h[7] & 0xff]
  }
  return null
}

function formatCanonicalIpv6(hextets: Ipv6Hextets): string {
  let bestStart = -1
  let bestLength = 0
  let currentStart = -1
  let currentLength = 0
  for (let i = 0; i < hextets.length; i++) {
    if (hextets[i] === 0) {
      currentStart = currentStart === -1 ? i : currentStart
      currentLength += 1
      if (currentLength > bestLength) {
        bestStart = currentStart
        bestLength = currentLength
      }
    } else {
      currentStart = -1
      currentLength = 0
    }
  }
  const hex = hextets.map((value) => value.toString(16))
  if (bestLength < 2) {
    return hex.join(':')
  }
  return `${hex.slice(0, bestStart).join(':')}::${hex.slice(bestStart + bestLength).join(':')}`
}

export function unwrapIpv4MappedIpv6(input: string): string | null {
  const hextets = parseIpv6Hextets(input)
  const octets = hextets ? extractIpv4MappedOctets(hextets) : null
  return octets ? formatIpv4(octets) : null
}

export function parseCgnatIpv4(input: string): string | null {
  const direct = parseIpv4Octets(input)
  if (direct) {
    return isCgnatOctets(direct) ? formatIpv4(direct) : null
  }
  const hextets = parseIpv6Hextets(input)
  const mapped = hextets ? extractIpv4MappedOctets(hextets) : null
  return mapped && isCgnatOctets(mapped) ? formatIpv4(mapped) : null
}

export function isTailnetIpv4(input: string): boolean {
  return parseCgnatIpv4(input) !== null
}

export function parseTailnetIpv6(input: string): string | null {
  const h = parseIpv6Hextets(input)
  return h && h[0] === 0xfd7a && h[1] === 0x115c && h[2] === 0xa1e0 ? formatCanonicalIpv6(h) : null
}

export function isTailnetIpv6(input: string): boolean {
  return parseTailnetIpv6(input) !== null
}

export function normalizeTailnetIp(input: string): string | null {
  return parseCgnatIpv4(input) ?? parseTailnetIpv6(input)
}

export function isTailnetIp(input: string): boolean {
  return normalizeTailnetIp(input) !== null
}

export function normalizeMagicDnsName(input: string): string | null {
  const trimmed = input.trim()
  const lowered = (trimmed.endsWith('.') ? trimmed.slice(0, -1) : trimmed).toLowerCase()
  if (lowered.length === 0 || lowered.length > 253) {
    return null
  }
  const labels = lowered.split('.')
  if (labels.length < 3 || labels.at(-2) !== 'ts' || labels.at(-1) !== 'net') {
    return null
  }
  return labels.every((label) => DNS_LABEL_RE.test(label)) ? lowered : null
}

export function isTailnetMagicDnsName(input: string): boolean {
  return normalizeMagicDnsName(input) !== null
}

export function matchMagicDnsName(left: string, right: string): boolean {
  const normalizedLeft = normalizeMagicDnsName(left)
  return normalizedLeft !== null && normalizedLeft === normalizeMagicDnsName(right)
}

export function parseTailnetAddress(input: string): TailnetAddressMatch | null {
  const ipv4 = parseCgnatIpv4(input)
  if (ipv4) {
    return { kind: 'ipv4', normalized: ipv4 }
  }
  const ipv6 = parseTailnetIpv6(input)
  if (ipv6) {
    return { kind: 'ipv6', normalized: ipv6 }
  }
  const magicDns = normalizeMagicDnsName(input)
  if (magicDns) {
    return { kind: 'magic_dns', normalized: magicDns }
  }
  return null
}

function isValidPort(portText: string): boolean {
  if (!PORT_DIGITS_RE.test(portText)) {
    return false
  }
  const port = Number.parseInt(portText, 10)
  return port >= 1 && port <= 65535
}

export function extractTailnetAddressFromEndpoint(endpoint: string): TailnetAddressMatch | null {
  const trimmed = endpoint.trim()
  if (trimmed.length === 0) {
    return null
  }
  const withoutScheme = trimmed.replace(URL_SCHEME_RE, '')
  const authority = withoutScheme.split(/[/?#]/, 1)[0] ?? ''
  // Reject userinfo (@) to prevent "node.tailnet.ts.net@evil.example" authority spoofing.
  if (authority.length === 0 || authority.includes('@')) {
    return null
  }
  let host = authority
  if (authority.startsWith('[')) {
    const closeIndex = authority.indexOf(']')
    if (closeIndex === -1) {
      return null
    }
    const trailing = authority.slice(closeIndex + 1)
    if (trailing.length > 0 && (!trailing.startsWith(':') || !isValidPort(trailing.slice(1)))) {
      return null
    }
    host = authority.slice(0, closeIndex + 1)
  } else {
    const firstColon = authority.indexOf(':')
    if (firstColon !== -1 && !authority.includes(':', firstColon + 1)) {
      const portText = authority.slice(firstColon + 1)
      if (!isValidPort(portText)) {
        return null
      }
      host = authority.slice(0, firstColon)
    }
  }
  return parseTailnetAddress(host)
}

export function isTailnetAddress(input: string): boolean {
  return parseTailnetAddress(input) !== null
}

export function tailnetAddressesEqual(left: string, right: string): boolean {
  const parsedLeft = parseTailnetAddress(left)
  const parsedRight = parseTailnetAddress(right)
  return (
    parsedLeft !== null &&
    parsedRight !== null &&
    parsedLeft.kind === parsedRight.kind &&
    parsedLeft.normalized === parsedRight.normalized
  )
}
