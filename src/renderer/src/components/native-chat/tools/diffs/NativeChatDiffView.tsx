import { useRef } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { cn } from '@/lib/class-names'
import type { NativeChatDiffLine as DiffLine } from '../../../../../../shared/native-chat/tools/native-chat-diff'

/** Past this, mounting every row blocks the transcript; the window below stays a short scroller. */
const VIRTUALIZE_AFTER_LINES = 200
const DIFF_ROW_PX = 20
const DIFF_OVERSCAN = 15
const estimateDiffRow = (): number => DIFF_ROW_PX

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
  const virtualizer = useVirtualizer({
    count: virtualize ? lines.length : 0,
    getScrollElement: () => scrollRef.current,
    estimateSize: estimateDiffRow,
    overscan: DIFF_OVERSCAN,
    // max-h-72 before layout, so the first paint does not mount every row.
    initialRect: { width: 640, height: 288 }
  })

  if (!virtualize) {
    return (
      <div data-native-chat-code-content className={cn('overflow-hidden', SURFACE)}>
        {lines.map((line, index) => (
          <div key={index} className={lineClass(line.kind)}>
            {linePrefix(line.kind)}
            {line.text}
          </div>
        ))}
      </div>
    )
  }

  const virtualRows = virtualizer.getVirtualItems()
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
      <div className="relative w-full" style={{ height: virtualizer.getTotalSize() }}>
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
