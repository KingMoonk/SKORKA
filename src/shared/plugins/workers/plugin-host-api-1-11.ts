import { z } from 'zod'
import { lazyZodSchema } from '../../schema/lazy-zod-schema'
import { ALL_SURFACES, spec, WORKER_ONLY } from './plugin-host-method-spec'

/** Release floor for host API 1.11 (tailnet peer messaging, external session delivery, approvals, media). */
export const PLUGIN_HOST_API_1_11_SINCE = '1.4.275'

const TAILNET_HEALTH_STATES = [
  'connected',
  'reconnecting',
  'tailnet_down',
  'tailnet_not_installed',
  'logged_out',
  'peer_unreachable',
  'disabled'
] as const

const TRANSPORT_DEGRADATION_MODES = ['full', 'local_only', 'offline'] as const

const RECOVERABLE_ACTIONS = [
  'start_tailscale',
  'login_tailscale',
  'install_tailscale',
  'check_peer'
] as const

const PEER_MEDIA_KINDS = ['image', 'video', 'audio', 'pdf', 'file'] as const

const emptyOptionalParams = lazyZodSchema(() => z.strictObject({}).optional())

const tailnetSelfIdentitySchema = lazyZodSchema(() =>
  z.object({
    nodeId: z.string(),
    dnsName: z.string(),
    tailnetIps: z.array(z.string()),
    userLogin: z.string().optional(),
    userDisplayName: z.string().optional(),
    tailnetName: z.string().optional(),
    backendState: z.string()
  })
)

const tailnetStatusResult = lazyZodSchema(() =>
  z.object({
    state: z.enum(TAILNET_HEALTH_STATES),
    mode: z.enum(TRANSPORT_DEGRADATION_MODES),
    self: tailnetSelfIdentitySchema.optional(),
    activePeers: z.number().int().nonnegative(),
    lastHealthyAtMs: z.number().finite().nullable(),
    detail: z.string().optional(),
    recoverableAction: z.enum(RECOVERABLE_ACTIONS).optional()
  })
)

const tailnetPeerIdentitySchema = lazyZodSchema(() =>
  z.object({
    nodeId: z.string(),
    dnsName: z.string(),
    tailnetIp: z.string(),
    tailnetIps: z.array(z.string()),
    userLogin: z.string().optional(),
    userDisplayName: z.string().optional(),
    userId: z.string().optional(),
    tags: z.array(z.string()).optional(),
    hostname: z.string(),
    os: z.string().optional(),
    online: z.boolean(),
    lastSeenIso: z.string().optional(),
    keyExpiryIso: z.string().optional()
  })
)

const tailnetPeersResult = lazyZodSchema(() =>
  z.object({
    peers: z.array(tailnetPeerIdentitySchema)
  })
)

const sessionsListParams = lazyZodSchema(() =>
  z
    .strictObject({
      workspaceId: z.string().min(1).max(2048).optional()
    })
    .optional()
)

const sessionsListResult = lazyZodSchema(() =>
  z.object({
    sessions: z.array(
      z.object({
        sessionId: z.string().min(1).max(256),
        workspaceId: z.string().max(2048).nullable(),
        provider: z.string().min(1).max(128),
        title: z.string().max(512),
        working: z.boolean(),
        steering: z.boolean()
      })
    )
  })
)

const sessionsDeliverExternalParams = lazyZodSchema(() =>
  z.strictObject({
    sessionId: z.string().min(1).max(256),
    text: z.string().min(1).max(65_536),
    attachments: z.array(z.string().min(1).max(4096)).max(30).optional(),
    /** Provenance fields supplied for attribution; the host always mints the nonce and stamps `verifiedBy`. */
    sender: z.strictObject({
      login: z.string().min(1).max(256),
      displayName: z.string().min(1).max(256).optional(),
      nodeId: z.string().min(1).max(256).optional(),
      dnsName: z.string().min(1).max(256).optional()
    }),
    operationId: z.string().min(1).max(128).optional()
  })
)

const sessionsDeliverExternalResult = lazyZodSchema(() =>
  z.object({
    delivered: z.boolean(),
    delivery: z.enum(['steered', 'queued', 'refused']),
    clientMessageId: z.string().optional(),
    reason: z.string().optional()
  })
)

const peerSendParams = lazyZodSchema(() =>
  z.strictObject({
    target: z.strictObject({
      nodeId: z.string().min(1).max(256).optional(),
      dnsName: z.string().min(1).max(256).optional(),
      userLogin: z.string().min(1).max(256).optional(),
      address: z.string().min(1).max(256).optional(),
      port: z.number().int().min(1).max(65535).optional(),
      endpoint: z.string().min(1).max(1024).optional()
    }),
    text: z.string().max(65_536),
    targetSessionId: z.string().min(1).max(256).optional(),
    attachments: z.array(z.string().min(1).max(4096)).max(30).optional(),
    subject: z.string().min(1).max(256).optional(),
    messageId: z.string().min(1).max(128).optional()
  })
)

const peerSendResult = lazyZodSchema(() =>
  z.object({
    sent: z.boolean(),
    decision: z.enum(['allowed', 'approved', 'denied', 'rate_limited']),
    reason: z.string().optional(),
    remoteDelivery: z.string().optional(),
    messageId: z.string().optional(),
    attachmentCount: z.number().int().nonnegative()
  })
)

const uiRequestApprovalParams = lazyZodSchema(() =>
  z.strictObject({
    kind: z.enum(['peer_inbound', 'peer_outbound', 'external_tool_use']),
    peerLogin: z.string().min(1).max(256),
    peerDisplayName: z.string().min(1).max(256).optional(),
    peerDnsName: z.string().min(1).max(256).optional(),
    peerNodeId: z.string().min(1).max(256).optional(),
    summary: z.string().min(1).max(512),
    detail: z.string().max(2048).optional(),
    allowRemember: z.boolean().optional()
  })
)

const uiRequestApprovalResult = lazyZodSchema(() =>
  z.object({
    approved: z.boolean(),
    rememberPeer: z.boolean().optional()
  })
)

const mediaStageFileParams = lazyZodSchema(() =>
  z.strictObject({
    sourcePath: z.string().min(1).max(4096),
    name: z.string().min(1).max(255).optional()
  })
)

const mediaGetUrlParams = lazyZodSchema(() =>
  z.strictObject({
    path: z.string().min(1).max(4096)
  })
)

export const stagedPeerMediaResultSchema = lazyZodSchema(() =>
  z.object({
    path: z.string().min(1),
    mediaUrl: z.string().min(1),
    kind: z.enum(PEER_MEDIA_KINDS),
    mimeType: z.string().min(1),
    byteLength: z.number().int().nonnegative()
  })
)

export const PLUGIN_HOST_API_1_11 = {
  'tailnet.status': spec({
    summary: 'Current Tailscale remote transport health, degradation mode, and self identity.',
    since: 11,
    scope: 'desktop',
    capability: 'tailnet:read',
    mutation: false,
    surfaces: WORKER_ONLY,
    params: emptyOptionalParams,
    result: tailnetStatusResult
  }),
  'tailnet.peers': spec({
    summary: 'Tailnet peers discovered from the local Tailscale daemon.',
    since: 11,
    scope: 'desktop',
    capability: 'tailnet:read',
    mutation: false,
    surfaces: WORKER_ONLY,
    params: emptyOptionalParams,
    result: tailnetPeersResult
  }),
  'sessions.list': spec({
    summary: 'Active structured agent sessions hosted by this Orca instance.',
    since: 11,
    scope: 'any-workspace',
    capability: 'sessions:list',
    mutation: false,
    surfaces: WORKER_ONLY,
    params: sessionsListParams,
    result: sessionsListResult
  }),
  'sessions.deliverExternal': spec({
    summary:
      'Delivers an external peer message (and optional committed attachments) to an active structured session via non-interrupting steer/queue, wrapped in a server-minted random nonce boundary with external-person provenance.',
    since: 11,
    scope: 'any-workspace',
    capability: 'sessions:deliver',
    mutation: true,
    surfaces: WORKER_ONLY,
    params: sessionsDeliverExternalParams,
    result: sessionsDeliverExternalResult
  }),
  'peer.send': spec({
    summary:
      'Sends a message and optional local attachments directly to a tailnet peer over /peer-messaging (never Orca Cloud Relay), enforcing outbound allowlist/approval and writing to peer-audit.jsonl.',
    since: 11,
    scope: 'desktop',
    capability: 'peer:send',
    mutation: true,
    surfaces: WORKER_ONLY,
    params: peerSendParams,
    result: peerSendResult
  }),
  'ui.requestApproval': spec({
    summary:
      'Prompts the desktop user (or configured headless policy) for confirmation on an unfamiliar peer, outbound send, or external-turn tool action.',
    since: 11,
    scope: 'desktop',
    capability: 'ui:approve',
    mutation: true,
    surfaces: WORKER_ONLY,
    params: uiRequestApprovalParams,
    result: uiRequestApprovalResult
  }),
  'media.stageFile': spec({
    summary:
      'Copies an approved local file (up to 50 MiB) into the attachment store and returns its Range-capable orca-peer-media:// URL and metadata.',
    since: 11,
    scope: 'plugin-private',
    capability: 'media:own',
    mutation: true,
    surfaces: WORKER_ONLY,
    params: mediaStageFileParams,
    result: stagedPeerMediaResultSchema
  }),
  'media.getUrl': spec({
    summary:
      'Validates a committed attachment store path and returns its Range-capable orca-peer-media:// URL and metadata.',
    since: 11,
    framesSince: 11,
    scope: 'plugin-private',
    capability: 'media:own',
    mutation: false,
    surfaces: ALL_SURFACES,
    params: mediaGetUrlParams,
    result: stagedPeerMediaResultSchema
  })
}
