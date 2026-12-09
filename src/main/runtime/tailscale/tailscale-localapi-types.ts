import type { TailnetHealthState } from '../../../shared/remote-runtime/transport'
import type {
  TailscaleCliRunner,
  TailscaleLocalApiHttpTransport
} from './tailscale-localapi-transport'

export type TailscaleRawUserProfile = {
  ID?: number | string
  LoginName?: string
  DisplayName?: string
  ProfilePicURL?: string
}

export type TailscaleRawPeer = {
  ID?: string
  PublicKey?: string
  HostName?: string
  DNSName?: string
  OS?: string
  UserID?: number | string
  TailscaleIPs?: readonly string[]
  Tags?: readonly string[]
  Online?: boolean
  Active?: boolean
  LastSeen?: string
  KeyExpiry?: string
}

export type TailscaleRawStatus = {
  Version?: string
  BackendState?: string
  MagicDNSSuffix?: string
  CurrentTailnet?: { Name?: string; MagicDNSSuffix?: string; MagicDNSEnabled?: boolean } | null
  Self?: TailscaleRawPeer | null
  Peer?: Record<string, TailscaleRawPeer> | null
  User?: Record<string, TailscaleRawUserProfile> | null
  Health?: readonly string[] | null
}

export type TailscaleStatusSnapshot = {
  state: TailnetHealthState
  backendState: string
  source: 'localapi' | 'cli' | 'none'
  raw: TailscaleRawStatus | null
  detail?: string
  observedAtMs: number
}

export type TailscaleWhoisNode = {
  ID?: number | string
  StableID?: string
  Name?: string
  User?: number | string
  Addresses?: readonly string[]
  Tags?: readonly string[]
  Hostinfo?: { Hostname?: string; OS?: string } | null
}

export type TailscaleWhoisResult = {
  Node?: TailscaleWhoisNode | null
  UserProfile?: TailscaleRawUserProfile | null
  CapMap?: Record<string, unknown> | null
}

export type WatchIpnHealthOptions = {
  pollIntervalMs?: number
  initialBackoffMs?: number
  maxBackoffMs?: number
  backoffFactor?: number
  preferIpnStream?: boolean
}

export type TailscaleLocalApiClientOptions = {
  platform?: NodeJS.Platform
  env?: Record<string, string | undefined>
  socketPaths?: readonly string[]
  tcpTarget?: { host: string; port: number } | null
  cliCandidates?: readonly string[]
  httpTransport?: TailscaleLocalApiHttpTransport
  cliRunner?: TailscaleCliRunner
  fileExists?: (filePath: string) => boolean | Promise<boolean>
  requestTimeoutMs?: number
  cliTimeoutMs?: number
  now?: () => number
}

export type TailscaleLocalApiClient = {
  fetchStatus(options?: { signal?: AbortSignal }): Promise<TailscaleStatusSnapshot>
  whois(
    remoteAddress: string,
    remotePort: number,
    options?: { signal?: AbortSignal }
  ): Promise<TailscaleWhoisResult | null>
  watchIpnHealth(
    onSnapshot: (snapshot: TailscaleStatusSnapshot) => void,
    options?: WatchIpnHealthOptions
  ): () => void
  dispose(): void
}
