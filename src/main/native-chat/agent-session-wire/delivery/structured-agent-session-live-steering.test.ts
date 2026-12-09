import { describe, expect, it } from 'vitest'
import type { AgentSessionCapabilities } from '../../../../shared/agent-session/capabilities/agent-session-capabilities'
import type { StructuredAgentRegistry } from '../providers/structured-agent-registry'
import { structuredAgentSessionLiveSteering } from './structured-agent-session-live-steering'

function agents(
  steering: 'inject' | 'queue' | null
): Pick<StructuredAgentRegistry, 'capabilities'> {
  return {
    capabilities: () => {
      if (steering === null) {
        return null
      }
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: live steering reads only `steering`.
      return { steering } as AgentSessionCapabilities
    }
  }
}

const occupiedInjectRoute = {
  steeringMode: () => 'queue' as const,
  steeringRoute: () => 'inject' as const
}

describe('structuredAgentSessionLiveSteering', () => {
  it.each(['claude', 'grok', 'codex', 'antigravity', 'omp'] as const)(
    'does not classify an inject-capable %s session as interrupt-only',
    (provider) => {
      expect(
        structuredAgentSessionLiveSteering(undefined, agents('inject'), 'session', provider)
      ).toBe('inject')
    }
  )

  it('keeps a person steer on the inject route while occupancy reports queue', () => {
    expect(
      structuredAgentSessionLiveSteering(occupiedInjectRoute, agents('inject'), 'session', 'grok')
    ).toBe('inject')
    expect(
      structuredAgentSessionLiveSteering(occupiedInjectRoute, agents('inject'), 'session', 'claude')
    ).toBe('inject')
  })

  it('lets mail see occupancy without reclassifying the route as interrupt-only', () => {
    expect(
      structuredAgentSessionLiveSteering(
        occupiedInjectRoute,
        agents('inject'),
        'session',
        'antigravity',
        { respectBackpressure: true }
      )
    ).toBe('queue')
  })

  it('still queues when the live route cannot inject', () => {
    expect(
      structuredAgentSessionLiveSteering(
        { steeringMode: () => 'queue', steeringRoute: () => 'queue' },
        agents('inject'),
        'session',
        'grok'
      )
    ).toBe('queue')
  })

  it('queues a declared queue provider instead of interrupt-only', () => {
    for (const provider of ['cursor', 'opencode'] as const) {
      expect(
        structuredAgentSessionLiveSteering(undefined, agents('queue'), 'session', provider)
      ).toBe('queue')
    }
  })

  it('keeps an explicit queue steeringMode when the route is absent', () => {
    expect(
      structuredAgentSessionLiveSteering(
        { steeringMode: () => 'queue' },
        agents('inject'),
        'session',
        'claude'
      )
    ).toBe('queue')
  })

  it('uses interrupt-only only for a TUI with no structured session', () => {
    expect(structuredAgentSessionLiveSteering(undefined, agents(null), 'session', 'claude')).toBe(
      'interrupt-only'
    )
    expect(structuredAgentSessionLiveSteering(undefined, undefined, 'session', 'grok')).toBe(
      'interrupt-only'
    )
  })
})
