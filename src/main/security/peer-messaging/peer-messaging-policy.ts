import { access, mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

export type PeerInboundMode = 'allowlist_auto' | 'approve_unlisted' | 'block_unlisted'
export type PeerOutboundMode = 'allowlist_auto' | 'always_confirm'
export type PeerToolGateMode = 'prompt_on_external_turn' | 'allow_trusted_peers'

export type PeerMessagingPolicyConfig = {
  allowedLogins: string[]
  allowedTags: string[]
  inboundMode: PeerInboundMode
  outboundMode: PeerOutboundMode
  toolGateMode: PeerToolGateMode
  maxMessagesPerMinute: number
  maxAttachmentsPerMinute: number
  /** Optional shared secret for loopback dual-instance E2E testing only. */
  localTestToken?: string
}

export const DEFAULT_PEER_MESSAGING_POLICY: PeerMessagingPolicyConfig = {
  allowedLogins: [],
  allowedTags: [],
  inboundMode: 'approve_unlisted',
  outboundMode: 'allowlist_auto',
  toolGateMode: 'prompt_on_external_turn',
  maxMessagesPerMinute: 30,
  maxAttachmentsPerMinute: 20
}

const MIN_LOCAL_TEST_TOKEN_CHARS = 24

export type PeerIdentityCheck = {
  userLogin?: string
  tags?: readonly string[]
  isSelfOwner?: boolean
}

function normalizeLogin(login: string): string {
  return login.trim().toLowerCase()
}

function normalizeTag(tag: string): string {
  return tag.trim().toLowerCase()
}

function parseCsvEnv(value: string | undefined): string[] {
  if (!value) {
    return []
  }
  return value
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
}

function parsePositiveInt(value: unknown, fallback: number): number {
  const num =
    typeof value === 'string' ? Number(value) : typeof value === 'number' ? value : Number.NaN
  return Number.isSafeInteger(num) && num > 0 ? num : fallback
}

function isInboundMode(value: unknown): value is PeerInboundMode {
  return value === 'allowlist_auto' || value === 'approve_unlisted' || value === 'block_unlisted'
}

function isOutboundMode(value: unknown): value is PeerOutboundMode {
  return value === 'allowlist_auto' || value === 'always_confirm'
}

function isToolGateMode(value: unknown): value is PeerToolGateMode {
  return value === 'prompt_on_external_turn' || value === 'allow_trusted_peers'
}

export function peerMessagingPolicyPath(userDataPath: string): string {
  return join(userDataPath, 'security', 'peer-messaging-policy.json')
}

export class PeerMessagingPolicyStore {
  private readonly filePath: string | null
  private config: PeerMessagingPolicyConfig

  constructor(options?: {
    userDataPath?: string
    initial?: Partial<PeerMessagingPolicyConfig>
    env?: NodeJS.ProcessEnv
    disk?: Partial<PeerMessagingPolicyConfig>
  }) {
    this.filePath = options?.userDataPath ? peerMessagingPolicyPath(options.userDataPath) : null
    const fromDisk = options?.disk ?? {}
    const fromEnv = readPolicyEnv(options?.env ?? process.env)
    const merged: PeerMessagingPolicyConfig = {
      ...DEFAULT_PEER_MESSAGING_POLICY,
      ...fromDisk,
      ...fromEnv,
      ...options?.initial,
      allowedLogins: uniqueNormalized(
        [
          ...(fromDisk.allowedLogins ?? []),
          ...(fromEnv.allowedLogins ?? []),
          ...(options?.initial?.allowedLogins ?? [])
        ],
        normalizeLogin
      ),
      allowedTags: uniqueNormalized(
        [
          ...(fromDisk.allowedTags ?? []),
          ...(fromEnv.allowedTags ?? []),
          ...(options?.initial?.allowedTags ?? [])
        ],
        normalizeTag
      )
    }
    this.config = merged
  }

  static async open(options?: {
    userDataPath?: string
    initial?: Partial<PeerMessagingPolicyConfig>
    env?: NodeJS.ProcessEnv
  }): Promise<PeerMessagingPolicyStore> {
    const filePath = options?.userDataPath ? peerMessagingPolicyPath(options.userDataPath) : null
    const disk = filePath ? await readPolicyFile(filePath) : {}
    return new PeerMessagingPolicyStore({ ...options, disk })
  }

  getConfig(): Readonly<PeerMessagingPolicyConfig> {
    return this.config
  }

  async updateConfig(
    patch: Partial<PeerMessagingPolicyConfig>
  ): Promise<PeerMessagingPolicyConfig> {
    this.config = {
      ...this.config,
      ...patch,
      ...(patch.allowedLogins !== undefined
        ? { allowedLogins: uniqueNormalized(patch.allowedLogins, normalizeLogin) }
        : {}),
      ...(patch.allowedTags !== undefined
        ? { allowedTags: uniqueNormalized(patch.allowedTags, normalizeTag) }
        : {})
    }
    await this.persistBestEffort()
    return this.config
  }

  isPeerAllowlisted(peer: PeerIdentityCheck): boolean {
    return peer.isSelfOwner === true || this.isPeerTrusted(peer)
  }

  /** On the explicit "always allow" list; the owner's own other devices are not until approved once. */
  isPeerTrusted(peer: Pick<PeerIdentityCheck, 'userLogin' | 'tags'>): boolean {
    if (peer.userLogin) {
      const normalized = normalizeLogin(peer.userLogin)
      if (this.config.allowedLogins.includes(normalized)) {
        return true
      }
    }
    if (peer.tags && peer.tags.length > 0 && this.config.allowedTags.length > 0) {
      for (const tag of peer.tags) {
        if (this.config.allowedTags.includes(normalizeTag(tag))) {
          return true
        }
      }
    }
    return false
  }

  async rememberPeer(login: string): Promise<void> {
    const normalized = normalizeLogin(login)
    if (!normalized || this.config.allowedLogins.includes(normalized)) {
      return
    }
    this.config = {
      ...this.config,
      allowedLogins: [...this.config.allowedLogins, normalized]
    }
    await this.persistBestEffort()
  }

  private async persistBestEffort(): Promise<void> {
    if (!this.filePath) {
      return
    }
    try {
      await mkdir(dirname(this.filePath), { recursive: true })
      const serializable = {
        allowedLogins: this.config.allowedLogins,
        allowedTags: this.config.allowedTags,
        inboundMode: this.config.inboundMode,
        outboundMode: this.config.outboundMode,
        toolGateMode: this.config.toolGateMode,
        maxMessagesPerMinute: this.config.maxMessagesPerMinute,
        maxAttachmentsPerMinute: this.config.maxAttachmentsPerMinute
      }
      await writeFile(this.filePath, `${JSON.stringify(serializable, null, 2)}\n`, 'utf8')
    } catch {
      // Never crash the runtime if persisting the policy file fails transiently.
    }
  }
}

function uniqueNormalized(values: readonly string[], normalize: (s: string) => string): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const value of values) {
    const normalized = normalize(value)
    if (normalized && !seen.has(normalized)) {
      seen.add(normalized)
      out.push(normalized)
    }
  }
  return out
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

async function readPolicyFile(filePath: string): Promise<Partial<PeerMessagingPolicyConfig>> {
  try {
    await access(filePath)
  } catch {
    return {}
  }
  try {
    const parsed: unknown = JSON.parse(await readFile(filePath, 'utf8'))
    if (!isRecord(parsed)) {
      return {}
    }
    return {
      ...(Array.isArray(parsed.allowedLogins)
        ? { allowedLogins: parsed.allowedLogins.filter((v): v is string => typeof v === 'string') }
        : {}),
      ...(Array.isArray(parsed.allowedTags)
        ? { allowedTags: parsed.allowedTags.filter((v): v is string => typeof v === 'string') }
        : {}),
      ...(isInboundMode(parsed.inboundMode) ? { inboundMode: parsed.inboundMode } : {}),
      ...(isOutboundMode(parsed.outboundMode) ? { outboundMode: parsed.outboundMode } : {}),
      ...(isToolGateMode(parsed.toolGateMode) ? { toolGateMode: parsed.toolGateMode } : {}),
      ...(parsed.maxMessagesPerMinute !== undefined
        ? {
            maxMessagesPerMinute: parsePositiveInt(
              parsed.maxMessagesPerMinute,
              DEFAULT_PEER_MESSAGING_POLICY.maxMessagesPerMinute
            )
          }
        : {}),
      ...(parsed.maxAttachmentsPerMinute !== undefined
        ? {
            maxAttachmentsPerMinute: parsePositiveInt(
              parsed.maxAttachmentsPerMinute,
              DEFAULT_PEER_MESSAGING_POLICY.maxAttachmentsPerMinute
            )
          }
        : {})
    }
  } catch {
    return {}
  }
}

function readPolicyEnv(env: NodeJS.ProcessEnv): Partial<PeerMessagingPolicyConfig> {
  const result: Partial<PeerMessagingPolicyConfig> = {}
  const logins = parseCsvEnv(env.ORCA_PEER_MESSAGING_ALLOWED_LOGINS)
  if (logins.length > 0) {
    result.allowedLogins = logins
  }
  const tags = parseCsvEnv(env.ORCA_PEER_MESSAGING_ALLOWED_TAGS)
  if (tags.length > 0) {
    result.allowedTags = tags
  }
  if (isInboundMode(env.ORCA_PEER_MESSAGING_INBOUND_MODE)) {
    result.inboundMode = env.ORCA_PEER_MESSAGING_INBOUND_MODE
  }
  if (isOutboundMode(env.ORCA_PEER_MESSAGING_OUTBOUND_MODE)) {
    result.outboundMode = env.ORCA_PEER_MESSAGING_OUTBOUND_MODE
  }
  if (isToolGateMode(env.ORCA_PEER_MESSAGING_TOOL_GATE_MODE)) {
    result.toolGateMode = env.ORCA_PEER_MESSAGING_TOOL_GATE_MODE
  }
  if (env.ORCA_PEER_MESSAGING_MAX_MESSAGES_PER_MIN) {
    result.maxMessagesPerMinute = parsePositiveInt(
      env.ORCA_PEER_MESSAGING_MAX_MESSAGES_PER_MIN,
      DEFAULT_PEER_MESSAGING_POLICY.maxMessagesPerMinute
    )
  }
  if (env.ORCA_PEER_MESSAGING_MAX_ATTACHMENTS_PER_MIN) {
    result.maxAttachmentsPerMinute = parsePositiveInt(
      env.ORCA_PEER_MESSAGING_MAX_ATTACHMENTS_PER_MIN,
      DEFAULT_PEER_MESSAGING_POLICY.maxAttachmentsPerMinute
    )
  }
  const testToken = env.ORCA_PEER_MESSAGING_LOCAL_TEST_TOKEN?.trim()
  // Any local process can try the loopback route, so a short token is refused.
  if (testToken && testToken.length >= MIN_LOCAL_TEST_TOKEN_CHARS) {
    result.localTestToken = testToken
  }
  return result
}
