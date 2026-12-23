import { memo, type CSSProperties } from 'react'
import {
  MAX_HIGHLIGHTED_CODE_LENGTH,
  useHighlightedSyntax
} from '@/lib/syntax-highlighting/use-highlighted-syntax'
import type { SyntaxLine } from '@/lib/syntax-highlighting/incremental-syntax-tokenizer'
import { SYNTAX_FONT_STYLE, type SyntaxToken } from '@/lib/syntax-highlighting/syntax-highlighter'

// Split code blocks into independent block chunks; content-visibility: auto skips Blink layout/shaping for offscreen settled chunks.
const HIGHLIGHTED_CHUNK_LINES = 128
const PLAIN_CHUNK_LINES = 256
const ESTIMATED_LINE_HEIGHT_PX = 18

function chunkContainerStyle(lineCount: number, isSettled: boolean): CSSProperties | undefined {
  return isSettled
    ? {
        contentVisibility: 'auto',
        // Explicit px length lets Blink skip layout/shaping of offscreen chunks without matching-unit reflow.
        containIntrinsicBlockSize: `auto ${Math.max(1, lineCount) * ESTIMATED_LINE_HEIGHT_PX}px`
      }
    : undefined
}

function tokenStyle(token: SyntaxToken): CSSProperties {
  const style: CSSProperties = token.color ? { color: token.color } : {}
  const { fontStyle } = token
  if (fontStyle) {
    if (fontStyle & SYNTAX_FONT_STYLE.italic) {
      style.fontStyle = 'italic'
    }
    if (fontStyle & SYNTAX_FONT_STYLE.bold) {
      style.fontWeight = 'bold'
    }
    const underline = Boolean(fontStyle & SYNTAX_FONT_STYLE.underline)
    const strikethrough = Boolean(fontStyle & SYNTAX_FONT_STYLE.strikethrough)
    if (underline || strikethrough) {
      style.textDecorationLine =
        underline && strikethrough
          ? 'underline line-through'
          : underline
            ? 'underline'
            : 'line-through'
    }
  }
  return style
}

const HighlightedLine = memo(function HighlightedLine({
  line,
  hideEnding = false
}: {
  line: SyntaxLine
  hideEnding?: boolean
}) {
  return (
    <>
      {line.tokens.map((token) =>
        token.content.trim() && (token.color || token.fontStyle) ? (
          <span key={token.offset} style={tokenStyle(token)}>
            {token.content}
          </span>
        ) : (
          token.content
        )
      )}
      {hideEnding && line.ending ? (
        <span className="hidden" aria-hidden="true">
          {line.ending}
        </span>
      ) : (
        line.ending
      )}
    </>
  )
})

const HighlightedChunk = memo(
  function HighlightedChunk({
    lines,
    inlineSuffix,
    hasNext
  }: {
    lines: readonly SyntaxLine[]
    inlineSuffix?: string
    hasNext: boolean
  }) {
    const lastIndex = lines.length - 1
    let suffixText = inlineSuffix ?? ''
    let suffixEnding = ''
    if (hasNext && suffixText.endsWith('\n')) {
      suffixEnding = suffixText.endsWith('\r\n') ? '\r\n' : '\n'
      suffixText = suffixText.slice(0, -suffixEnding.length)
    }
    return (
      <div style={chunkContainerStyle(lines.length, hasNext)}>
        {lines.map((line, index) => (
          <HighlightedLine
            key={line.start}
            line={line}
            hideEnding={hasNext && !inlineSuffix && index === lastIndex}
          />
        ))}
        {suffixText}
        {suffixEnding ? (
          <span className="hidden" aria-hidden="true">
            {suffixEnding}
          </span>
        ) : null}
      </div>
    )
  },
  (previous, next) =>
    previous.hasNext === next.hasNext &&
    previous.inlineSuffix === next.inlineSuffix &&
    previous.lines.length === next.lines.length &&
    previous.lines[0] === next.lines[0] &&
    previous.lines.at(-1) === next.lines.at(-1)
)

const PlainChunk = memo(function PlainChunk({
  text,
  ending,
  lineCount,
  isSettled
}: {
  text: string
  ending: string
  lineCount: number
  isSettled: boolean
}) {
  return (
    <div style={chunkContainerStyle(lineCount, isSettled)}>
      {text}
      {ending ? (
        <span className="hidden" aria-hidden="true">
          {ending}
        </span>
      ) : null}
    </div>
  )
})

function splitPlainChunks(
  text: string,
  hasFollowingChunks = false
): { key: number; text: string; ending: string; lineCount: number; hasNext: boolean }[] {
  const chunks: {
    key: number
    text: string
    ending: string
    lineCount: number
    hasNext: boolean
  }[] = []
  let start = 0
  while (start < text.length) {
    let cursor = start
    let lines = 0
    while (lines < PLAIN_CHUNK_LINES) {
      const nl = text.indexOf('\n', cursor)
      if (nl === -1) {
        cursor = text.length
        lines += 1
        break
      }
      cursor = nl + 1
      lines += 1
    }
    const hasNext = cursor < text.length || hasFollowingChunks
    if (hasNext && text[cursor - 1] === '\n') {
      const ending = cursor >= 2 && text[cursor - 2] === '\r' ? '\r\n' : '\n'
      chunks.push({
        key: start,
        text: text.slice(start, cursor - ending.length),
        ending,
        lineCount: lines,
        hasNext
      })
    } else {
      chunks.push({
        key: start,
        text: text.slice(start, cursor),
        ending: '',
        lineCount: lines,
        hasNext
      })
    }
    start = cursor
  }
  return chunks
}

/** Colors `code` in place; its text is unchanged, so layout and copy match the plain fallback. */
export const NativeChatHighlightedCode = memo(function NativeChatHighlightedCode({
  code,
  language,
  streaming = false
}: {
  code: string
  language: string
  streaming?: boolean
}): React.ReactNode {
  const progress = useHighlightedSyntax(code, language, streaming)
  if (!progress) {
    if (!code) {
      return code
    }
    return (
      <>
        {splitPlainChunks(code).map((chunk) => (
          <PlainChunk
            key={chunk.key}
            text={chunk.text}
            ending={chunk.ending}
            lineCount={chunk.lineCount}
            isSettled={chunk.hasNext}
          />
        ))}
      </>
    )
  }
  // Anchor the unhighlighted tail at the first newline past MAX_HIGHLIGHTED_CODE_LENGTH so plain chunk keys stay immutable as highlighting advances.
  let postTailStart = code.length
  if (code.length > MAX_HIGHLIGHTED_CODE_LENGTH) {
    const nextNl = code.indexOf('\n', MAX_HIGHLIGHTED_CODE_LENGTH)
    postTailStart = nextNl === -1 ? code.length : nextNl + 1
  }
  const highlightedChunks: SyntaxLine[][] = []
  for (let index = 0; index < progress.lines.length; index += HIGHLIGHTED_CHUNK_LINES) {
    highlightedChunks.push(progress.lines.slice(index, index + HIGHLIGHTED_CHUNK_LINES))
  }
  const preTail =
    progress.highlightedLength < postTailStart
      ? code.slice(progress.highlightedLength, postTailStart)
      : ''
  const postTail = postTailStart < code.length ? code.slice(postTailStart) : ''
  let inlineSuffix = ''
  let remainingPreTail = preTail
  if (highlightedChunks.length > 0 && preTail.length > 0) {
    const lastChunk = highlightedChunks.at(-1)!
    const lastLine = lastChunk.at(-1)
    if (lastLine && lastLine.ending === '') {
      const nl = preTail.indexOf('\n')
      if (nl === -1) {
        inlineSuffix = preTail
        remainingPreTail = ''
      } else {
        inlineSuffix = preTail.slice(0, nl + 1)
        remainingPreTail = preTail.slice(nl + 1)
      }
    }
  }
  const postPlainChunks = postTail ? splitPlainChunks(postTail, false) : []
  const prePlainChunks = remainingPreTail
    ? splitPlainChunks(remainingPreTail, postPlainChunks.length > 0)
    : []
  const preTailOffset = progress.highlightedLength + inlineSuffix.length
  return (
    <>
      {highlightedChunks.map((lines, index) => {
        const isLast = index === highlightedChunks.length - 1
        return (
          <HighlightedChunk
            key={lines[0]!.start}
            lines={lines}
            inlineSuffix={isLast ? inlineSuffix : undefined}
            hasNext={!isLast || prePlainChunks.length > 0 || postPlainChunks.length > 0}
          />
        )
      })}
      {prePlainChunks.map((chunk) => (
        <PlainChunk
          key={`pre-${preTailOffset + chunk.key}`}
          text={chunk.text}
          ending={chunk.ending}
          lineCount={chunk.lineCount}
          isSettled={chunk.hasNext}
        />
      ))}
      {postPlainChunks.map((chunk) => (
        <PlainChunk
          key={postTailStart + chunk.key}
          text={chunk.text}
          ending={chunk.ending}
          lineCount={chunk.lineCount}
          isSettled={chunk.hasNext}
        />
      ))}
    </>
  )
})
