import {
  queuedMessageCardSteers,
  type QueuedMessageCard
} from './structured-agent-session-queued-cards'

export type QueuedMessageSendNowAction = 'steer' | 'interrupt' | 'send'

/** Steer when the provider injects; null keeps a queue-only card waiting so this control cannot cancel. */
export function queuedMessageCardSendNowAction(
  card: Pick<QueuedMessageCard, 'hold' | 'command' | 'targetsOtherAgent'>,
  agentWorking: boolean,
  steerInterrupts: boolean
): QueuedMessageSendNowAction | null {
  // Commands never reach a running turn; held cards still do, since Send overrides their hold.
  if (!agentWorking || card.command) {
    return 'send'
  }
  if (card.targetsOtherAgent) {
    return null
  }
  // Queue-only providers wait for the turn to end; this control must not cancel it.
  if (steerInterrupts) {
    return null
  }
  return queuedMessageCardSteers(card) ? 'steer' : 'send'
}
