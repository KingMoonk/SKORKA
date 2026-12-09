import { isTuiAgent } from '../../../../shared/agent-launch/catalog/tui-agent-config'
import {
  resolveAgentSessionSteering,
  type AgentSessionSteeringKind
} from '../../../../shared/agent-session/capabilities/agent-session-capabilities'
import type { StructuredAgentSessionAdapter } from '../providers/structured-agent-session-adapter'
import type { StructuredAgentRegistry } from '../providers/structured-agent-registry'

/** Route first, else the declaration. Mail opts into occupancy; a person's steer does not.
 *  A TUI with no structured session has no protocol steer, so Stop stays its own action. */
export function structuredAgentSessionLiveSteering(
  adapter: Pick<StructuredAgentSessionAdapter, 'steeringMode' | 'steeringRoute'> | undefined,
  agents: Pick<StructuredAgentRegistry, 'capabilities'> | undefined,
  sessionId: string,
  provider: string | undefined,
  options?: { readonly respectBackpressure?: boolean }
): AgentSessionSteeringKind | undefined {
  if (!provider) {
    return undefined
  }
  const mode = options?.respectBackpressure
    ? adapter?.steeringMode?.(sessionId)
    : (adapter?.steeringRoute?.(sessionId) ?? adapter?.steeringMode?.(sessionId))
  const capability = agents?.capabilities(provider)?.steering
  return resolveAgentSessionSteering({
    mode,
    capability,
    // Registered structured sessions are inject or queue, even when the name is also a TUI.
    interruptOnly: mode === undefined && capability === undefined && isTuiAgent(provider)
  })
}
