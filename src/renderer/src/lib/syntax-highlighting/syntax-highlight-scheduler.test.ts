import { afterEach, describe, expect, it, vi } from 'vitest'
import { scheduleSyntaxHighlighting } from './syntax-highlight-scheduler'

function schedulingNavigator(host: typeof globalThis): {
  scheduling?: { isInputPending?: () => boolean }
} {
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the test only reads the optional Scheduling API, which this Navigator type does not declare.
  return host.navigator as unknown as {
    scheduling?: { isInputPending?: () => boolean }
  }
}

function installInputPending(pending: () => boolean): () => void {
  const navigator = schedulingNavigator(globalThis)
  const previous = Object.getOwnPropertyDescriptor(navigator, 'scheduling')
  Object.defineProperty(navigator, 'scheduling', {
    configurable: true,
    writable: true,
    value: { isInputPending: () => pending() }
  })
  return () => {
    if (previous) {
      Object.defineProperty(navigator, 'scheduling', previous)
      return
    }
    Reflect.deleteProperty(navigator, 'scheduling')
  }
}

describe('scheduleSyntaxHighlighting', () => {
  const restores: (() => void)[] = []

  afterEach(() => {
    for (const restore of restores.splice(0)) {
      restore()
    }
  })

  it('yields when isInputPending returns true', async () => {
    vi.useFakeTimers()
    restores.push(() => {
      vi.useRealTimers()
    })
    let pending = true
    restores.push(installInputPending(() => pending))
    const ran: number[] = []
    const cancel = scheduleSyntaxHighlighting((budgetMs) => {
      ran.push(budgetMs)
      return true
    })
    restores.push(cancel)
    await vi.advanceTimersToNextTimerAsync()
    expect(ran).toEqual([])
    pending = false
    await vi.advanceTimersToNextTimerAsync()
    expect(ran).toHaveLength(1)
    expect(ran[0]).toBeGreaterThan(0)
    expect(ran[0]).toBeLessThanOrEqual(4)
  })
})
