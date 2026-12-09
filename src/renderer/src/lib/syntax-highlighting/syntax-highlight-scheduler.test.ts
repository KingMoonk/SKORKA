import { afterEach, describe, expect, it, vi } from 'vitest'
import { scheduleSyntaxHighlighting } from './syntax-highlight-scheduler'

function installInputPending(pending: () => boolean): () => void {
  const host = globalThis as typeof globalThis & {
    navigator: { scheduling?: { isInputPending?: () => boolean } }
  }
  const previous = Object.getOwnPropertyDescriptor(host.navigator, 'scheduling')
  Object.defineProperty(host.navigator, 'scheduling', {
    configurable: true,
    writable: true,
    value: { isInputPending: () => pending() }
  })
  return () => {
    if (previous) {
      Object.defineProperty(host.navigator, 'scheduling', previous)
      return
    }
    Reflect.deleteProperty(host.navigator, 'scheduling')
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
    let pending = true
    restores.push(installInputPending(() => pending))
    const ran: number[] = []
    const cancel = scheduleSyntaxHighlighting((budgetMs) => {
      ran.push(budgetMs)
      return true
    })
    restores.push(cancel)
    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(ran).toEqual([])
    pending = false
    await vi.waitFor(() => {
      expect(ran).toHaveLength(1)
    })
    expect(ran[0]).toBeGreaterThan(0)
    expect(ran[0]).toBeLessThanOrEqual(4)
  })
})
