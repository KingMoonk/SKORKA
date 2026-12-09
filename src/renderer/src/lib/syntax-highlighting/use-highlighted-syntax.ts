import { useEffect, useMemo, useReducer, useRef, useState } from 'react'
import {
  createIncrementalSyntaxTokenizer,
  type SyntaxProgress
} from '@/lib/syntax-highlighting/incremental-syntax-tokenizer'
import { scheduleSyntaxHighlighting } from '@/lib/syntax-highlighting/syntax-highlight-scheduler'
import {
  useSyntaxColorScheme,
  type SyntaxColorScheme
} from '@/lib/syntax-highlighting/syntax-color-scheme'
import {
  loadedSyntaxHighlighter,
  loadSyntaxLanguage
} from '@/lib/syntax-highlighting/syntax-highlighter'
import { recomputeOn } from '@/lib/recompute-on'
import { BoundedMap } from '../../../../shared/collections/bounded-map'

// Each token is a DOM node, so only the start of a very long block is colored.
export const MAX_HIGHLIGHTED_CODE_LENGTH = 50_000
// Tokenizing runs on the renderer thread, so it is spent in slices shorter than a frame.
const RENDER_BUDGET_MS = 2
// Longer fences skip the synchronous slice and color on the shared scheduler.
const SYNC_HIGHLIGHT_LIMIT = 4096
const MAX_FINISHED_BYTES = 8 * 1024 * 1024
const MAX_FINISHED_ENTRIES = 256
// Rough retained size of one token object beyond its text.
const TOKEN_OVERHEAD_BYTES = 120
const LINE_OVERHEAD_BYTES = 80

let renderDeadline: number | null = null

/** One budget for every block that renders in the same task, however many mount at once. */
function remainingRenderBudgetMs(): number {
  if (renderDeadline === null) {
    renderDeadline = performance.now() + RENDER_BUDGET_MS
    setTimeout(() => {
      renderDeadline = null
    }, 0)
  }
  return Math.max(0, renderDeadline - performance.now())
}

/** UTF-16 text in the key and the tokens' copies of it, plus the objects holding them. */
function finishedBytes(progress: SyntaxProgress, key: string): number {
  let bytes = key.length * 2
  for (const line of progress.lines) {
    bytes += LINE_OVERHEAD_BYTES
    for (const token of line.tokens) {
      bytes += TOKEN_OVERHEAD_BYTES + token.content.length * 2
    }
  }
  return bytes
}

// Finished blocks, so a row scrolled back into view paints in color without tokenizing again.
const finished = new BoundedMap<string, SyntaxProgress>({
  maxEntries: MAX_FINISHED_ENTRIES,
  maxBytes: MAX_FINISHED_BYTES,
  sizeOf: finishedBytes
})

function finishedKey(theme: SyntaxColorScheme, language: string, source: string): string {
  return `${theme}\n${language}\n${source}`
}

type LiveSyntaxSession = {
  tokenize: (code: string, budgetMs: number) => SyntaxProgress
}

const livePrefixes = new WeakMap<LiveSyntaxSession, string>()

function rememberLivePrefix(
  session: LiveSyntaxSession,
  source: string,
  highlightedLength: number
): void {
  if (highlightedLength > 0) {
    livePrefixes.set(session, source.slice(0, Math.min(64, highlightedLength)))
  }
}

// Why: remember a fully colored block while it is mounted, and skip partial streams that would fill the cache.
function rememberFinished(
  theme: SyntaxColorScheme,
  language: string,
  source: string,
  progress: SyntaxProgress | null
): void {
  if (!progress || progress.degraded || progress.highlightedLength < source.length) {
    return
  }
  const key = finishedKey(theme, language, source)
  if (finished.get(key) !== progress) {
    finished.set(key, progress)
  }
}

/** Tokens cover the highlighted prefix; code.slice(highlightedLength) stays plain until later renders. */
export function useHighlightedSyntax(code: string, language: string): SyntaxProgress | null {
  const theme = useSyntaxColorScheme()
  const source =
    code.length > MAX_HIGHLIGHTED_CODE_LENGTH ? code.slice(0, MAX_HIGHLIGHTED_CODE_LENGTH) : code
  const [loadedCount, rerender] = useReducer((count: number) => count + 1, 0)
  const highlighter = recomputeOn([loadedCount], () => loadedSyntaxHighlighter(language))

  // Why: `source` is a dependency so a block still streaming asks again after a failed load.
  useEffect(() => {
    if (highlighter) {
      return
    }
    let cancelled = false
    void loadSyntaxLanguage(language).then((status) => {
      if (!cancelled && status === 'ready') {
        rerender()
      }
    })
    return () => {
      cancelled = true
    }
  }, [language, highlighter, source])

  const session = useMemo<LiveSyntaxSession | null>(
    () => (highlighter ? { tokenize: createIncrementalSyntaxTokenizer(highlighter, theme) } : null),
    [highlighter, theme]
  )
  // Short blocks finish here and paint in color at once; longer ones continue below.
  const started = useMemo(() => {
    const livePrefix = session ? (livePrefixes.get(session) ?? '') : ''
    // Keep live SyntaxLine identities while streaming instead of swapping to a foreign cache hit at 50 KB.
    const canKeepLiveLines =
      session !== null && livePrefix.length > 0 && source.startsWith(livePrefix)
    if (!canKeepLiveLines && finished.size > 0) {
      const cached = finished.get(finishedKey(theme, language, source))
      if (cached) {
        if (session) {
          livePrefixes.set(session, '')
        }
        return cached
      }
    }
    if (!session) {
      return null
    }
    const budgetMs = source.length > SYNC_HIGHLIGHT_LIMIT ? 0 : remainingRenderBudgetMs()
    const initial = session.tokenize(source, budgetMs)
    rememberLivePrefix(session, source, initial.highlightedLength)
    if (source.length <= SYNC_HIGHLIGHT_LIMIT) {
      rememberFinished(theme, language, source, initial)
    }
    return initial
  }, [theme, language, source, session])
  const [continued, setContinued] = useState<{
    after: SyntaxProgress
    progress: SyntaxProgress
  } | null>(null)
  const progress = continued?.after === started ? continued.progress : started
  const rememberedProgressRef = useRef<SyntaxProgress | null>(null)
  useEffect(() => {
    if (
      source.length <= SYNC_HIGHLIGHT_LIMIT ||
      !progress ||
      progress.degraded ||
      progress.highlightedLength < source.length ||
      rememberedProgressRef.current === progress
    ) {
      return
    }
    if (code.length >= MAX_HIGHLIGHTED_CODE_LENGTH) {
      rememberedProgressRef.current = progress
      rememberFinished(theme, language, source, progress)
      return
    }
    // Defer caching large blocks while streaming so partial prefixes do not thrash the cache on every frame.
    const timer = setTimeout(() => {
      rememberedProgressRef.current = progress
      rememberFinished(theme, language, source, progress)
    }, 250)
    return () => clearTimeout(timer)
  }, [code.length, theme, language, source, progress])

  useEffect(() => {
    if (!session || !started || started.highlightedLength >= source.length) {
      return
    }
    return scheduleSyntaxHighlighting((budgetMs) => {
      const next = session.tokenize(source, budgetMs)
      rememberLivePrefix(session, source, next.highlightedLength)
      setContinued({ after: started, progress: next })
      return next.highlightedLength >= source.length
    })
  }, [source, started, session])

  const latest = useRef({ theme, language, source, progress })
  useEffect(() => {
    latest.current = { theme, language, source, progress }
  })
  useEffect(
    () => () => {
      const last = latest.current
      rememberFinished(last.theme, last.language, last.source, last.progress)
    },
    []
  )

  return progress
}
