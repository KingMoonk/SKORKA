import { describe, expect, it } from 'vitest'
import {
  agentSessionFollowUpAction,
  agentSessionSteeringHoldsFollowUps
} from '../capabilities/agent-session-capabilities'
import {
  structuredAgentSessionSendDelivery,
  structuredAgentSessionSendWire
} from './structured-agent-session-send-delivery'

describe('structuredAgentSessionSendDelivery', () => {
  it.each<{
    requested: 'queue-if-active' | undefined
    targetAgent: string | undefined
    currentAgent: string
    steering?: 'inject' | 'queue' | 'interrupt-only'
    expected: 'queue' | 'steer'
  }>([
    {
      requested: undefined,
      targetAgent: 'antigravity',
      currentAgent: 'codex',
      expected: 'queue'
    },
    {
      requested: 'queue-if-active' as const,
      targetAgent: 'antigravity',
      currentAgent: 'codex',
      expected: 'queue'
    },
    {
      requested: undefined,
      targetAgent: 'codex',
      currentAgent: 'codex',
      expected: 'steer'
    },
    {
      requested: undefined,
      targetAgent: undefined,
      currentAgent: 'codex',
      expected: 'steer'
    },
    {
      requested: 'queue-if-active' as const,
      targetAgent: undefined,
      currentAgent: 'codex',
      expected: 'queue'
    },
    {
      requested: undefined,
      targetAgent: undefined,
      currentAgent: 'grok',
      steering: 'queue' as const,
      expected: 'queue'
    },
    {
      requested: undefined,
      targetAgent: undefined,
      currentAgent: 'muse',
      steering: 'interrupt-only' as const,
      expected: 'queue'
    },
    {
      requested: undefined,
      targetAgent: 'claude',
      currentAgent: 'claude',
      steering: 'inject' as const,
      expected: 'steer'
    }
  ])(
    'returns $expected for requested=$requested targetAgent=$targetAgent currentAgent=$currentAgent',
    ({ requested, targetAgent, currentAgent, steering, expected }) => {
      expect(
        structuredAgentSessionSendDelivery({ requested, targetAgent, currentAgent, steering })
      ).toBe(expected)
    }
  )

  it('asks the wire to queue a steer the provider cannot inject', () => {
    expect(
      structuredAgentSessionSendWire({
        requested: undefined,
        queueSupported: true,
        targetSelection: undefined,
        currentAgent: 'grok',
        steering: 'queue'
      })
    ).toEqual({ delivery: 'queue-if-active' })
  })

  it('keeps steer, queue, and interrupt as different follow-ups', () => {
    expect(agentSessionFollowUpAction('inject')).toBe('steer')
    expect(agentSessionFollowUpAction('queue')).toBe('queue')
    expect(agentSessionFollowUpAction('interrupt-only')).toBe('interrupt')
    expect(agentSessionFollowUpAction(undefined)).toBeUndefined()
    expect(agentSessionSteeringHoldsFollowUps('queue')).toBe(true)
    expect(agentSessionSteeringHoldsFollowUps('interrupt-only')).toBe(true)
    expect(agentSessionSteeringHoldsFollowUps('inject')).toBe(false)
    expect(agentSessionSteeringHoldsFollowUps(undefined)).toBe(false)
  })

  it('sends queue-if-active with targetSelection when steering to another agent', () => {
    expect(
      structuredAgentSessionSendWire({
        requested: undefined,
        queueSupported: true,
        targetSelection: { agent: 'antigravity' },
        currentAgent: 'codex'
      })
    ).toEqual({
      delivery: 'queue-if-active',
      targetSelection: { agent: 'antigravity' }
    })
  })
})
