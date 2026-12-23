import { agentSessionSteeringHoldsFollowUps } from '../../../../shared/agent-session/capabilities/agent-session-capabilities'
import type { AgentSessionRecord } from '../../../../shared/agent-session/lifecycle/agent-session-record'
import type { StructuredAgentSessionMutationContext } from '../operations/structured-agent-session-mutation-context'
import { structuredAgentSessionLiveSteering } from './structured-agent-session-live-steering'

/** The session's route cannot inject a follow-up; with backpressure, occupancy and an open
 *  permission card count too. Marking such a card steer would join the turn by cancelling it. */
export function queuedSendHoldsFollowUps(
  context: StructuredAgentSessionMutationContext,
  sessionId: string,
  record: AgentSessionRecord | null,
  respectBackpressure = false
): boolean {
  return agentSessionSteeringHoldsFollowUps(
    structuredAgentSessionLiveSteering(
      context.deps.adapter,
      context.deps.agents,
      sessionId,
      record?.provider,
      { respectBackpressure }
    )
  )
}
