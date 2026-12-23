import {
  queuedMessageCardSteers,
  type QueuedMessageCard
} from './structured-agent-session-queued-cards'

export type QueuedMessageSendNowAction = 'steer' | 'interrupt' | 'send'

/** Steer when the provider injects; null keeps a queue-only card waiting so this control cannot cancel. */
export function queuedMessageCardSendNowAction(
  card: Pick<QueuedMessageCard, 'hold' | 'command' | 'targetsOtherAgent' | 'interruptsTurn'>,
  agentWorking: boolean,
  steerInterrupts: boolean
): QueuedMessageSendNowAction | null {
  // Commands never reach a running turn; held cards still do, since Send overrides their hold.
  if (!agentWorking || card.command) {
    return 'send'
  }
  // Queue-only providers and cross-agent or interrupting cards wait for the turn's end; this control must not cancel it.
  if (steerInterrupts || card.targetsOtherAgent || card.interruptsTurn) {
    return null
  }
  return queuedMessageCardSteers(card) ? 'steer' : 'send'
}
