import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createIncrementalSyntaxTokenizer,
  type SyntaxProgress
} from './incremental-syntax-tokenizer'
import type { SyntaxHighlighter, SyntaxHighlightState } from './syntax-highlighter'

function paint(line: string, open: boolean): { color: string; open: boolean } {
  return { color: open ? '#c00' : '#08f', open: line.includes('`') ? !open : open }
}

function lineText(index: number): string {
  return index % 10 === 9 ? `const s${index} = \`` : `const n${index} = ${index}`
}

function block(lineCount: number): string {
  return Array.from({ length: lineCount }, (_, index) => lineText(index)).join('\n')
}

/** One pass over the whole source, the result incremental batches have to match. */
function fullTokenization(
  code: string
): { start: number; ending: string; content: string; color: string }[] {
  let open = false
  let start = 0
  return code.split('\n').map((content, index, lines) => {
    const painted = paint(content, open)
    open = painted.open
    const ending = index === lines.length - 1 ? '' : '\n'
    const line = { start, ending, content, color: painted.color }
    start += content.length + ending.length
    return line
  })
}

function paintOpen(state: SyntaxHighlightState | undefined): boolean {
  if (state !== undefined && 'open' in state && typeof state.open === 'boolean') {
    return state.open
  }
  return false
}

function paintState(open: boolean): SyntaxHighlightState {
  const state = { open }
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the fake highlighter's resume flag is not a TextMate stack; the tokenizer only passes it back.
  return state as unknown as SyntaxHighlightState
}

function view(
  progress: SyntaxProgress
): { start: number; ending: string; content: string; color: string | undefined }[] {
  return progress.lines.map((line) => ({
    start: line.start,
    ending: line.ending,
    content: line.tokens.map((token) => token.content).join(''),
    color: line.tokens[0]?.color
  }))
}

describe('createIncrementalSyntaxTokenizer', () => {
  let now = 0
  let calls = 0

  const highlight: SyntaxHighlighter = (code, _theme, state) => {
    now += 1000
    calls += 1
    let open = paintOpen(state)
    const lines = code.split('\n').map((line) => {
      const painted = paint(line, open)
      open = painted.open
      return line ? [{ content: line, offset: 0, color: painted.color, fontStyle: 0 }] : []
    })
    return { lines, state: paintState(open), outcome: 'ok' }
  }

  const drain = (
    tokenize: (code: string, budgetMs: number) => SyntaxProgress,
    code: string
  ): SyntaxProgress => {
    let progress = tokenize(code, 1)
    for (let step = 0; progress.highlightedLength < code.length; step += 1) {
      const next = tokenize(code, 1)
      if (next.highlightedLength <= progress.highlightedLength || step > 40) {
        throw new Error(`tokenizer stalled at ${progress.highlightedLength} of ${code.length}`)
      }
      progress = next
    }
    return progress
  }

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('matches full tokenization across multi-batch inputs and appends', () => {
    now = 0
    calls = 0
    vi.spyOn(performance, 'now').mockImplementation(() => now)
    const code = block(25)
    const once = createIncrementalSyntaxTokenizer(highlight, 'dark')(code, 1e9)
    const steppedTokenizer = createIncrementalSyntaxTokenizer(highlight, 'dark')
    const firstSlice = steppedTokenizer(code, 1)
    const stepped = drain(steppedTokenizer, code)

    expect(firstSlice.highlightedLength).toBeLessThan(code.length)
    expect(view(stepped)).toEqual(fullTokenization(code))
    expect(stepped).toEqual(once)

    const head = block(20)
    const extended = block(35)
    calls = 0
    const resumed = createIncrementalSyntaxTokenizer(highlight, 'dark')
    drain(resumed, head)
    const afterHead = calls
    const appended = drain(resumed, extended)
    const resumedCalls = calls - afterHead
    const beforeFresh = calls
    createIncrementalSyntaxTokenizer(highlight, 'dark')(extended, 1e9)
    const freshCalls = calls - beforeFresh

    expect(view(appended)).toEqual(fullTokenization(extended))
    expect(resumedCalls).toBeGreaterThan(0)
    expect(resumedCalls).toBeLessThan(freshCalls)
  })
})
