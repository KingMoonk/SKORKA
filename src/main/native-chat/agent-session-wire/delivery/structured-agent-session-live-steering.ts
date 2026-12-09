import { isTuiAgent } from '../../../../shared/agent-launch/catalog/tui-agent-config'
import {
  resolveAgentSessionSteering,
  type AgentSessionSteeringKind
} from '../../../../shared/agent-session/capabilities/agent-session-capabilities'
import type { StructuredAgentSessionAdapter } from '../providers/structured-agent-session-adapter'
import type { StructuredAgentRegistry } from '../providers/structured-agent-registry'

/** Live mode, else the declaration. A TUI has no protocol steer, so Stop stays its own action. */
export function structuredAgentSessionLiveSteering(
  adapter: Pick<StructuredAgentSessionAdapter, 'steeringMode'> | undefined,
  agents: Pick<StructuredAgentRegistry, 'capabilities'> | undefined,
  sessionId: string,
  provider: string | undefined
): AgentSessionSteeringKind | undefined {
  if (!provider) {
    return undefined
  }
  return resolveAgentSessionSteering({
    mode: adapter?.steeringMode?.(sessionId),
    capability: agents?.capabilities(provider)?.steering,
    interruptOnly: isTuiAgent(provider)
  })
}
