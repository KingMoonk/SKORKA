import { randomUUID } from 'node:crypto'
import type { AgentJournalMessageItem } from '../../../../shared/agent-session/journal/agent-session-journal-types'
import { formatNativeChatFileReference } from '../../../../shared/native-chat/input/composer/agent-image-paste'
import { peerMailMediaKind } from '../../../../shared/orchestration/peer-mail-media'
import { readStoreAttachment } from '../../../native-chat/agent-session-attachments/agent-session-attachment-committed'
import { getAgentSessionAttachmentStore } from '../../../native-chat/agent-session-attachments/agent-session-attachment-store-registry'
import type { AgentSessionAttachmentStore } from '../../../native-chat/agent-session-attachments/agent-session-attachment-store'
import { getStructuredAgentSessionHost } from '../../../native-chat/agent-session-wire/host/structured-agent-session-registry'
import { sendAgentTurn } from '../../../runtime/orchestration/turn-delivery/send-agent-turn'
import {
  approveExternalPeerInjection,
  buildExternalPersonMessageSource,
  getActivePeerMessagingSecurity,
  wrapExternalPeerMessage,
  type PeerMessagingSecurityContext
} from '../../../security/peer-messaging'

export type ActiveStructuredSessionSummary = {
  sessionId: string
  workspaceId: string | null
  provider: string
  title: string
  working: boolean
  steering: boolean
}

export type ExternalSessionDeliveryInput = {
  sessionId: string
  text: string
  attachments?: readonly string[]
  sender: {
    login: string
    displayName?: string
    nodeId?: string
    dnsName?: string
    tags?: readonly string[]
  }
  /** Server-controlled provenance tag; callers of `sessions.deliverExternal` cannot set this. */
  verifiedBy: string
  operationId?: string
}

export type ExternalSessionDeliveryResult = {
  delivered: boolean
  delivery: 'steered' | 'queued' | 'refused'
  clientMessageId?: string
  reason?: string
}

function buildExternalOperationId(seed?: string): string {
  const ts = String(Date.now()).padStart(13, '0')
  const suffix = (seed ?? randomUUID())
    .replace(/[^a-zA-Z0-9]/g, '')
    .slice(0, 32)
    .padEnd(32, '0')
  return `${ts}-${suffix}`
}

export async function listActiveStructuredSessions(
  workspaceId?: string
): Promise<ActiveStructuredSessionSummary[]> {
  const host = getStructuredAgentSessionHost()
  if (!host) {
    return []
  }
  const results: ActiveStructuredSessionSummary[] = []
  for (const record of host.deps.store.listConversations()) {
    const recWorkspaceId = record.location.workspaceId ?? null
    if (workspaceId && recWorkspaceId !== workspaceId) {
      continue
    }
    const working = host.agentRunning(record.sessionId)
    results.push({
      sessionId: record.sessionId,
      workspaceId: recWorkspaceId,
      provider: record.provider,
      title: record.conversationName ?? record.sessionId,
      working,
      steering: working
    })
  }
  return results
}

/** Delivers an external peer message via non-interrupting steer (degrading to queue, never interrupt). */
export async function deliverExternalToStructuredSession(
  input: ExternalSessionDeliveryInput,
  deps?: {
    attachmentStore?: AgentSessionAttachmentStore | null
    security?: PeerMessagingSecurityContext | null
  }
): Promise<ExternalSessionDeliveryResult> {
  const host = getStructuredAgentSessionHost()
  const security = deps?.security ?? getActivePeerMessagingSecurity()
  const store = deps?.attachmentStore ?? getAgentSessionAttachmentStore()
  const attachmentPaths = input.attachments ?? []
  const attachmentNames: string[] = []

  // No policy, no audit and nobody to ask: an outside message must not reach an agent unchecked.
  if (!security) {
    return { delivered: false, delivery: 'refused', reason: 'peer messaging security unavailable' }
  }

  if (attachmentPaths.length > 0) {
    if (!store) {
      return { delivered: false, delivery: 'refused', reason: 'attachment store unavailable' }
    }
    for (const filePath of attachmentPaths) {
      const checked = await Promise.resolve(readStoreAttachment(store.rootDir, filePath))
      if (checked.kind !== 'ok') {
        await security.audit.record({
          direction: 'inbound',
          peerLogin: input.sender.login,
          peerNode: input.sender.nodeId,
          peerDnsName: input.sender.dnsName,
          targetSession: input.sessionId,
          decision: 'denied',
          reason: `invalid-attachment:${checked.kind}`,
          messagePreview: input.text
        })
        return {
          delivered: false,
          delivery: 'refused',
          reason: `attachment validation failed (${checked.kind})`
        }
      }
      attachmentNames.push(checked.name)
    }
  }

  if (!host) {
    return { delivered: false, delivery: 'refused', reason: 'structured session host unavailable' }
  }
  const sessionMissing = {
    delivered: false,
    delivery: 'refused' as const,
    reason: `session ${input.sessionId} not found`
  }
  const asked = host.deps.store.getRecord(input.sessionId)
  if (!asked) {
    return sessionMissing
  }
  const approval = await approveExternalPeerInjection(security, {
    sessionId: input.sessionId,
    sessionTitle: asked.conversationName ?? input.sessionId,
    text: input.text,
    attachmentCount: attachmentNames.length,
    sender: input.sender
  })
  if (!approval.approved) {
    return { delivered: false, delivery: 'refused', reason: approval.reason }
  }
  // The dialog can stay open a long time, so the session is read again for a current fence.
  const record = host.deps.store.getRecord(input.sessionId)
  if (!record) {
    return sessionMissing
  }

  const wrapped = wrapExternalPeerMessage({
    text: input.text,
    sender: input.sender,
    verifiedBy: input.verifiedBy,
    attachmentNames
  })

  const nonImageLines = attachmentPaths
    .filter((filePath) => peerMailMediaKind(filePath) !== 'image')
    .map((filePath) => formatNativeChatFileReference(filePath))
  const combinedText =
    nonImageLines.length > 0
      ? `${wrapped.wrappedText}\n\n${nonImageLines.join('\n')}`
      : wrapped.wrappedText

  const blocks: AgentJournalMessageItem['blocks'] = [
    { type: 'text', text: combinedText },
    ...attachmentPaths
      .filter((filePath) => peerMailMediaKind(filePath) === 'image')
      .map((filePath) => ({ type: 'image-ref' as const, path: filePath }))
  ]

  const body: AgentJournalMessageItem = {
    kind: 'message',
    role: 'user',
    blocks,
    from: buildExternalPersonMessageSource(wrapped.externalPerson)
  }

  const callerKey = `external-peer:${wrapped.externalPerson.login}`
  const expectedRuntimeFence = record.lease.runtimeFence
  const auditMeta = {
    direction: 'inbound' as const,
    peerLogin: wrapped.externalPerson.login,
    peerNode: wrapped.externalPerson.nodeId,
    peerDnsName: wrapped.externalPerson.dnsName,
    targetSession: input.sessionId,
    attachmentCount: attachmentNames.length,
    attachmentNames,
    messagePreview: input.text
  }

  // Armed before admitting, so the agent's first tool call is already gated.
  const alreadyGated = security.toolGate.getActiveExternalSource(input.sessionId) !== null
  security.toolGate.markExternalTurnActive(input.sessionId, wrapped.externalPerson)

  const steerOutcome = await sendAgentTurn({
    kind: 'structured-session',
    host,
    sessionId: input.sessionId,
    callerKey,
    admissionOnly: true,
    turn: {
      body,
      delivery: 'now',
      operationId: buildExternalOperationId(input.operationId),
      expectedRuntimeFence
    }
  })

  if (steerOutcome.kind === 'sent' || steerOutcome.kind === 'queued') {
    const delivery = steerOutcome.kind === 'sent' ? 'steered' : 'queued'
    await security.audit.record({ ...auditMeta, decision: delivery })
    return { delivered: true, delivery, clientMessageId: steerOutcome.clientMessageId }
  }

  // Degrade gracefully from non-interrupting steer to queue — NEVER interrupt!
  const queueOutcome = await sendAgentTurn({
    kind: 'structured-session',
    host,
    sessionId: input.sessionId,
    callerKey,
    admissionOnly: true,
    turn: {
      body,
      delivery: 'queue',
      operationId: buildExternalOperationId(
        input.operationId ? `${input.operationId}-q` : undefined
      ),
      expectedRuntimeFence
    }
  })

  if (queueOutcome.kind === 'queued' || queueOutcome.kind === 'sent') {
    const delivery = queueOutcome.kind === 'queued' ? 'queued' : 'steered'
    await security.audit.record({ ...auditMeta, decision: delivery })
    return { delivered: true, delivery, clientMessageId: queueOutcome.clientMessageId }
  }

  if (!alreadyGated) {
    security.toolGate.clearExternalTurn(input.sessionId)
  }
  await security.audit.record({
    ...auditMeta,
    decision: 'refused',
    reason: queueOutcome.refusal.message
  })
  return { delivered: false, delivery: 'refused', reason: queueOutcome.refusal.message }
}
