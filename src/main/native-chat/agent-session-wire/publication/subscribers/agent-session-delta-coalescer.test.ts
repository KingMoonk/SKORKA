import { afterEach, expect, it, vi } from 'vitest'
import {
  AGENT_SESSION_DELTA_COALESCE_MS,
  createAgentSessionDeltaCoalescer
} from './agent-session-delta-coalescer'

afterEach(() => vi.useRealTimers())

it('flushes the first non-empty delta immediately on the leading edge and coalesces subsequent deltas', () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const emitted: { key: string; text: string }[] = []
  const coalescer = createAgentSessionDeltaCoalescer({
    emit: (key, text) => {
      emitted.push({ key, text })
      return true
    }
  })

  // Empty deltas do not consume the leading-edge flush.
  coalescer.append('s1', '')
  vi.advanceTimersByTime(0)
  expect(emitted).toEqual([])

  // First non-empty delta flushes on a 0 ms timer without waiting for the 60 ms window.
  coalescer.append('s1', 'Hello')
  expect(emitted).toEqual([])
  vi.advanceTimersByTime(0)
  expect(emitted).toEqual([{ key: 's1', text: 'Hello' }])

  // Subsequent deltas coalesce inside the bounded window.
  coalescer.append('s1', ' world')
  coalescer.append('s1', '!')
  vi.advanceTimersByTime(AGENT_SESSION_DELTA_COALESCE_MS - 1)
  expect(emitted).toHaveLength(1)
  vi.advanceTimersByTime(1)
  expect(emitted).toEqual([
    { key: 's1', text: 'Hello' },
    { key: 's1', text: 'Hello world!' }
  ])

  // Forgetting a stream resets leading-edge eligibility for a fresh stream under the same key.
  coalescer.forget('s1')
  coalescer.append('s1', 'Fresh')
  vi.advanceTimersByTime(0)
  expect(emitted.at(-1)).toEqual({ key: 's1', text: 'Fresh' })

  coalescer.dispose()
})

it('upgrades a pending coalescing window to 0 ms when a new stream receives its first token', () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const emitted: { key: string; text: string }[] = []
  const coalescer = createAgentSessionDeltaCoalescer({
    emit: (key, text) => {
      emitted.push({ key, text })
      return true
    }
  })

  coalescer.append('s1', 'a')
  vi.advanceTimersByTime(0)
  expect(emitted).toEqual([{ key: 's1', text: 'a' }])

  // s1 is waiting in its 60 ms window; s2's first delta must not wait behind it.
  coalescer.append('s1', 'b')
  vi.advanceTimersByTime(10)
  coalescer.append('s2', 'first')
  vi.advanceTimersByTime(0)
  expect(emitted).toEqual([
    { key: 's1', text: 'a' },
    { key: 's1', text: 'ab' },
    { key: 's2', text: 'first' }
  ])

  // Both streams now coalesce normally on the window.
  coalescer.append('s2', ' second')
  vi.advanceTimersByTime(AGENT_SESSION_DELTA_COALESCE_MS - 1)
  expect(emitted).toHaveLength(3)
  vi.advanceTimersByTime(1)
  expect(emitted.at(-1)).toEqual({ key: 's2', text: 'first second' })

  coalescer.dispose()
})

it('retries a rejected leading-edge emit on the coalescing window instead of spinning at 0 ms', () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  let attempts = 0
  const coalescer = createAgentSessionDeltaCoalescer({
    emit: () => {
      attempts += 1
      return attempts > 1
    }
  })

  coalescer.append('s1', 'token')
  vi.advanceTimersByTime(0)
  expect(attempts).toBe(1)

  vi.advanceTimersByTime(AGENT_SESSION_DELTA_COALESCE_MS - 1)
  expect(attempts).toBe(1)
  vi.advanceTimersByTime(1)
  expect(attempts).toBe(2)

  coalescer.dispose()
})
