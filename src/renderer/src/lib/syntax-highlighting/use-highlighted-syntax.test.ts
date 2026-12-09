// @vitest-environment happy-dom
import { renderHook } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { useHighlightedSyntax } from './use-highlighted-syntax'

const highlightCalls = vi.hoisted(() => ({ n: 0 }))

vi.mock('@/lib/syntax-highlighting/syntax-highlighter', () => ({
  loadedSyntaxHighlighter: () => (code: string) => {
    highlightCalls.n += 1
    const lines = code
      .split('\n')
      .map((line) => (line ? [{ content: line, offset: 0, color: '#08f', fontStyle: 0 }] : []))
    return { lines, state: { n: highlightCalls.n }, outcome: 'ok' as const }
  },
  loadSyntaxLanguage: () => Promise.resolve('ready')
}))

describe('useHighlightedSyntax', () => {
  it('caches a completed highlight without waiting for unmount', () => {
    highlightCalls.n = 0
    const code = `const value = ${Math.random()}\nlet next = 2`
    const marks: number[] = []
    const mounted = renderHook(() => {
      const first = useHighlightedSyntax(code, 'typescript')
      marks.push(highlightCalls.n)
      const second = useHighlightedSyntax(code, 'typescript')
      marks.push(highlightCalls.n)
      return { first, second }
    })

    expect(marks[0]).toBeGreaterThan(0)
    expect(marks[1]).toBe(marks[0])
    expect(mounted.result.current.first).toEqual(mounted.result.current.second)
    expect(mounted.result.current.first?.highlightedLength).toBe(code.length)

    const remounted = renderHook(() => useHighlightedSyntax(code, 'typescript'))
    expect(highlightCalls.n).toBe(marks[0])
    expect(remounted.result.current).toEqual(mounted.result.current.first)
    expect(mounted.result.current.first?.highlightedLength).toBe(code.length)
  })

  it('does not tokenize a fence over 4 KB during render', () => {
    highlightCalls.n = 0
    const code = `${'const n = 1\n'.repeat(400)}${Math.random()}`
    expect(code.length).toBeGreaterThan(4096)
    const hook = renderHook(() => useHighlightedSyntax(code, 'typescript'))
    expect(highlightCalls.n).toBe(0)
    expect(hook.result.current?.highlightedLength).toBe(0)
    hook.unmount()
  })
})
