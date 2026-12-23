import type { AgentJournalMessageItem } from '../../../shared/agent-session/journal/agent-session-journal-types'
import { PeerApprovalThrottle } from './peer-approval-throttle'
import { PeerAuditLog } from './peer-audit-log'
import { PeerMessagingPolicyStore, type PeerMessagingPolicyConfig } from './peer-messaging-policy'
import { PeerSlidingWindowRateLimiter } from './peer-rate-limiter'
import { SessionToolPolicyGate, type PeerApprovalCallback } from './session-tool-policy-gate'

export {
  buildExternalPersonMessageSource,
  EXTERNAL_PEER_TAG,
  sanitizeExternalPeerBody,
  wrapExternalPeerMessage,
  type WrappedExternalPeerMessage
} from './external-peer-envelope'
export {
  DEFAULT_PEER_MESSAGING_POLICY,
  PeerMessagingPolicyStore,
  peerMessagingPolicyPath,
  type PeerIdentityCheck,
  type PeerInboundMode,
  type PeerMessagingPolicyConfig,
  type PeerOutboundMode,
  type PeerToolGateMode
} from './peer-messaging-policy'
export { PeerSlidingWindowRateLimiter, type PeerRateLimitResult } from './peer-rate-limiter'
export { PeerApprovalThrottle, type ThrottledPeerApprovalDecision } from './peer-approval-throttle'
export {
  approveExternalPeerInjection,
  type ExternalPeerInjection
} from './external-peer-injection-approval'
export {
  formatPeerAuditPreview,
  PEER_AUDIT_PREVIEW_MAX_CHARS,
  PeerAuditLog,
  peerAuditLogPath,
  type PeerAuditDirection,
  type PeerAuditEntry,
  type PeerAuditInput
} from './peer-audit-log'
export {
  SessionToolPolicyGate,
  type PeerApprovalCallback,
  type PeerApprovalDecision,
  type PeerApprovalKind,
  type PeerApprovalRequest
} from './session-tool-policy-gate'

export type PeerMessagingSecurityContext = {
  policy: PeerMessagingPolicyStore
  rateLimiter: PeerSlidingWindowRateLimiter
  audit: PeerAuditLog
  toolGate: SessionToolPolicyGate
  approvals: PeerApprovalThrottle
  requestApproval: PeerApprovalCallback | null
}

let activeContext: PeerMessagingSecurityContext | null = null

export async function createPeerMessagingSecurityContext(options: {
  userDataPath: string
  initialPolicy?: Partial<PeerMessagingPolicyConfig>
  requestApproval?: PeerApprovalCallback | null
  now?: () => number
}): Promise<PeerMessagingSecurityContext> {
  const policy = await PeerMessagingPolicyStore.open({
    userDataPath: options.userDataPath,
    initial: options.initialPolicy
  })
  const audit = new PeerAuditLog(options.userDataPath)
  const rateLimiter = new PeerSlidingWindowRateLimiter(
    () => ({
      maxMessagesPerMinute: policy.getConfig().maxMessagesPerMinute,
      maxAttachmentsPerMinute: policy.getConfig().maxAttachmentsPerMinute
    }),
    options.now
  )
  const requestApproval = options.requestApproval ?? null
  return {
    policy,
    rateLimiter,
    audit,
    toolGate: new SessionToolPolicyGate(policy),
    approvals: new PeerApprovalThrottle(options.now),
    requestApproval
  }
}

let pendingContext: Promise<PeerMessagingSecurityContext> | null = null

/** One in-flight load so startup and the HTTP route share the same policy and audit files. */
export function ensurePeerMessagingSecurityContext(options: {
  userDataPath: string
  initialPolicy?: Partial<PeerMessagingPolicyConfig>
  requestApproval?: PeerApprovalCallback | null
  now?: () => number
}): Promise<PeerMessagingSecurityContext> {
  if (activeContext) {
    return Promise.resolve(activeContext)
  }
  pendingContext ??= createPeerMessagingSecurityContext(options).then(
    (created) => {
      pendingContext = null
      if (!activeContext) {
        activeContext = created
      }
      return activeContext
    },
    (error: unknown) => {
      pendingContext = null
      throw error
    }
  )
  return pendingContext
}

export function setActivePeerMessagingSecurity(context: PeerMessagingSecurityContext | null): void {
  activeContext = context
}

export function getActivePeerMessagingSecurity(): PeerMessagingSecurityContext | null {
  return activeContext
}

/** Orca's own permission answers stand down while an outside person's message drives the session. */
export function externalPeerTurnHoldsAutoApproval(sessionId: string): boolean {
  return activeContext?.toolGate.holdsAutoApproval(sessionId) ?? false
}

/** Follows who a session last took a message from: an outside person arms the gate, the owner opening a turn lifts it. */
export function noteMessageAdmittedForPeerGate(message: {
  sessionId: string
  body: Pick<AgentJournalMessageItem, 'role' | 'from'>
  joinsRunningTurn: boolean
}): void {
  const gate = activeContext?.toolGate
  if (!gate) {
    return
  }
  const person = message.body.from?.externalPerson
  if (person) {
    gate.markExternalTurnActive(message.sessionId, person)
  } else if (message.body.role === 'user' && !message.body.from && !message.joinsRunningTurn) {
    gate.clearExternalTurn(message.sessionId)
  }
}
