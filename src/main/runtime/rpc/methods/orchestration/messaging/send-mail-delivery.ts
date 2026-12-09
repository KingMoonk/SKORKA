import { isDispatchMutationMessageType } from '../../../../../../shared/rpc-contract/orchestration/orchestration-params'
import { getStructuredAgentSessionHost } from '../../../../../native-chat/agent-session-wire/host/structured-agent-session-registry'
import type { OrchestrationDb } from '../../../../orchestration/db/orchestration-db'
import { structuredMailboxCustody } from '../../../../orchestration/mailbox/routing/structured-session-mail-target'

export type SendMailDelivery = 'steer' | 'queue'

/** How this send meets a running turn: steer joins it, queue waits. Immediate and lifecycle mail say neither. */
export function resolveSendMailDelivery(
  db: OrchestrationDb,
  to: string,
  requested: 'steer' | 'queue' | 'immediate' | undefined
): SendMailDelivery | undefined {
  if (requested === 'immediate') {
    return undefined
  }
  if (requested === 'queue') {
    return 'queue'
  }
  const custody = structuredMailboxCustody(to, db)
  if (typeof custody !== 'object') {
    return undefined
  }
  return sessionAcceptsMidTurnMail(custody.sessionId) ? 'steer' : 'queue'
}

function sessionAcceptsMidTurnMail(sessionId: string): boolean {
  const host = getStructuredAgentSessionHost()
  if (!host?.hasSession(sessionId)) {
    return true
  }
  const record = host.deps.store.getRecord(sessionId)
  const live = host.deps.adapter.steeringMode?.(sessionId)
  const declared = record ? host.deps.agents.capabilities(record.provider)?.steering : undefined
  return (live ?? declared) !== 'queue'
}

export function annotatePointToPointMailDelivery<T extends { receipt: object }>(
  committed: T,
  db: OrchestrationDb,
  to: string,
  type: string,
  delivery: 'steer' | 'queue' | 'immediate' | undefined
): T {
  if (isDispatchMutationMessageType(type)) {
    return committed
  }
  const mailDelivery = resolveSendMailDelivery(db, to, delivery)
  if (!mailDelivery || !('message' in committed.receipt)) {
    return committed
  }
  return { ...committed, receipt: { ...committed.receipt, mailDelivery } }
}
