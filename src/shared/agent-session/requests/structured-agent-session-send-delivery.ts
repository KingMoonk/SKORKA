import {
  agentSessionSteeringHoldsFollowUps,
  type AgentSessionSteeringKind
} from '../capabilities/agent-session-capabilities'
import type { StructuredAgentSessionTargetSelection } from './structured-agent-session-send-mutation'

/** A message picked for another agent than the chat runs. */
export function structuredAgentSessionSendSwitchesAgent(
  targetAgent: string | undefined,
  currentAgent: string | undefined
): boolean {
  return targetAgent !== undefined && currentAgent !== undefined && targetAgent !== currentAgent
}

/** Another agent's message, an asked queue, or a provider that cannot inject waits for the turn. */
export function structuredAgentSessionSendDelivery(input: {
  requested: 'queue-if-active' | undefined
  targetAgent: string | undefined
  currentAgent: string | undefined
  /** Omitted keeps the old steer default for callers that have not read the provider yet. */
  steering?: AgentSessionSteeringKind
}): 'queue' | 'steer' {
  return input.requested === 'queue-if-active' ||
    structuredAgentSessionSendSwitchesAgent(input.targetAgent, input.currentAgent) ||
    agentSessionSteeringHoldsFollowUps(input.steering)
    ? 'queue'
    : 'steer'
}

/** What a client puts on the wire: its intent and the pick, never a decision about the pick. */
export function structuredAgentSessionSendWire(input: {
  requested: 'queue-if-active' | undefined
  queueSupported: boolean
  targetSelection: StructuredAgentSessionTargetSelection | undefined
  currentAgent: string
  steering?: AgentSessionSteeringKind
}): { delivery?: 'queue-if-active'; targetSelection?: StructuredAgentSessionTargetSelection } {
  const queues =
    structuredAgentSessionSendDelivery({
      requested: input.requested,
      targetAgent: input.targetSelection?.agent,
      currentAgent: input.currentAgent,
      steering: input.steering
    }) === 'queue'
  return {
    ...(queues && input.queueSupported ? { delivery: 'queue-if-active' as const } : {}),
    ...(input.targetSelection ? { targetSelection: input.targetSelection } : {})
  }
}
