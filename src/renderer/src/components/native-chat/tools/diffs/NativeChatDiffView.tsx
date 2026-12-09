import { useMemo, useRef } from 'react'
import { cn } from '@/lib/class-names'
import type { NativeChatDiffLine as DiffLine } from '../../../../../../shared/native-chat/tools/native-chat-diff'
import { useNativeChatDiffWindow } from './use-native-chat-diff-window'

/** Past this, mounting every row blocks the transcript; the window below stays a short scroller. */
const VIRTUALIZE_AFTER_LINES = 200

const SURFACE =
  'rounded-lg border border-chat-code-border bg-chat-code-surface py-1 font-mono text-chat-code leading-relaxed text-chat-foreground'

function linePrefix(kind: DiffLine['kind']): string {
  if (kind === 'add') {
    return '+'
  }
  if (kind === 'del') {
    return '-'
  }
  return ' '
}

function diffLineKeys(lines: readonly DiffLine[]): string[] {
  const seen = new Map<string, number>()
  return lines.map((line) => {
    const identity = `${line.kind}\u0000${line.text}`
    const occurrence = seen.get(identity) ?? 0
    seen.set(identity, occurrence + 1)
    return `${identity}\u0000${occurrence}`
  })
}

function lineClass(kind: DiffLine['kind']): string {
  return cn(
    'whitespace-pre-wrap break-words px-2',
    kind === 'add' && 'bg-[var(--diff-added-background)] text-chat-diff-added',
    kind === 'del' && 'bg-[var(--diff-removed-background)] text-chat-diff-removed',
    kind === 'meta' && 'text-chat-foreground-faint',
    kind === 'context' && 'text-chat-foreground'
  )
}

export function NativeChatDiffView({ lines }: { lines: DiffLine[] }): React.JSX.Element {
  const scrollRef = useRef<HTMLDivElement>(null)
  const virtualize = lines.length > VIRTUALIZE_AFTER_LINES
  const rowKeys = useMemo(() => diffLineKeys(lines), [lines])
  const diffWindow = useNativeChatDiffWindow({
    count: virtualize ? lines.length : 0,
    getScrollElement: () => scrollRef.current,
    getItemKey: (index) => rowKeys[index] ?? `${index}`
  })

  if (!virtualize) {
    return (
      <div data-native-chat-code-content className={cn('overflow-hidden', SURFACE)}>
        {rowKeys.map((key, index) => {
          const line = lines[index]
          if (!line) {
            return null
          }
          return (
            <div key={key} className={lineClass(line.kind)}>
              {linePrefix(line.kind)}
              {line.text}
            </div>
          )
        })}
      </div>
    )
  }

  const virtualRows = diffWindow.rows
  return (
    <div
      ref={scrollRef}
      data-native-chat-code-content
      data-native-chat-diff-window=""
      tabIndex={0}
      className={cn(
        'max-h-72 overflow-auto scrollbar-sleek focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring',
        SURFACE
      )}
    >
      <div className="relative w-full" style={{ height: diffWindow.totalSize }}>
        {virtualRows.map((virtualRow) => {
          const line = lines[virtualRow.index]
          if (!line) {
            return null
          }
          return (
            <div
              key={virtualRow.key}
              data-native-chat-diff-line=""
              className={cn('absolute top-0 left-0 w-full', lineClass(line.kind))}
              style={{ height: virtualRow.size, transform: `translateY(${virtualRow.start}px)` }}
            >
              {linePrefix(line.kind)}
              {line.text}
            </div>
          )
        })}
      </div>
    </div>
  )
}
