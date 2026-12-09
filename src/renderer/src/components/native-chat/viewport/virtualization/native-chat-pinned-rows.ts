import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type MutableRefObject,
  type RefObject
} from 'react'
import { nativeChatScrollBucket, preserveScrollBucketIdentity } from './native-chat-scroll-bucket'
import type { ProgrammaticScrollMarks } from '@/lib/list-interaction/virtualized-scrolling/programmatic-scroll-marks'
import { geometryOf, type ScrollGeometry } from '../scroll/native-chat-autoscroll'

export type NativeChatWindowRange = {
  startIndex: number
  endIndex: number
  overscan: number
  count: number
}

export type NativeChatPinnedRowsInput = {
  count: number
  /** Mount reveal targets before their cards expand and report scroll positions. */
  revealIndex?: number | null
  /** Keep the New marker mounted so it can reveal itself and detect reader replies. */
  newRowsMarkerIndex?: number | null
}

/** Pin the live tail for aria-live announcements and measured-height accuracy during streaming. */
export function nativeChatPinnedRowIndexes({
  count,
  revealIndex,
  newRowsMarkerIndex
}: NativeChatPinnedRowsInput): ReadonlySet<number> {
  const pinned = new Set<number>()
  if (count <= 0) {
    return pinned
  }
  pinned.add(count - 1)
  for (const index of [revealIndex, newRowsMarkerIndex]) {
    if (index != null && index >= 0 && index < count) {
      pinned.add(index)
    }
  }
  return pinned
}

export type NativeChatOverscanBounds = {
  /** Maximum pixel distance beyond the viewport to overscan; stops giant offscreen rows from staying mounted. */
  maxOverscanPx: number
  scrollOffset: number
  viewportHeight: number
  measurements: readonly { start: number; end: number }[]
}

/** Cap overscan distance so giant offscreen rows (e.g. 1 MiB replies) unmount instead of retaining Blink layout memory. */
export const NATIVE_CHAT_WINDOW_OVERSCAN_PX = 2400

export function nativeChatOverscanBoundsFromVirtualizer(
  instance: {
    scrollOffset: number | null
    scrollRect: { height: number } | null
    measurementsCache: readonly { start: number; end: number }[]
  } | null
): NativeChatOverscanBounds | undefined {
  const scrollOffset = instance?.scrollOffset
  const viewportHeight = instance?.scrollRect?.height ?? 0
  if (!instance || scrollOffset === null || scrollOffset === undefined || viewportHeight <= 0) {
    return undefined
  }
  return {
    maxOverscanPx: NATIVE_CHAT_WINDOW_OVERSCAN_PX,
    scrollOffset,
    viewportHeight,
    measurements: instance.measurementsCache
  }
}

type NativeChatRangeVirtualizer = {
  scrollOffset: number | null
  scrollRect: { height: number } | null
  range: { startIndex: number; endIndex: number } | null
  measurementsCache: readonly { start: number; end: number; size: number }[]
}

/** Pinned-set and tall-row scroll-bucket identity invalidate TanStack Virtual's cached mounted indexes as scrollOffset moves inside giant rows. */
export function useNativeChatRangeExtractor(
  pinned: ReadonlySet<number>,
  scrollRef: RefObject<HTMLDivElement | null>
): {
  rangeExtractor: (range: NativeChatWindowRange) => number[]
  virtualizerRef: MutableRefObject<NativeChatRangeVirtualizer | null>
} {
  const virtualizerRef = useRef<NativeChatRangeVirtualizer | null>(null)
  const [scrollBucket, setScrollBucket] = useState(0)
  useEffect(() => {
    const element = scrollRef.current
    if (!element) {
      return
    }
    const update = (): void => {
      const next = nativeChatScrollBucket(virtualizerRef.current, NATIVE_CHAT_WINDOW_OVERSCAN_PX)
      setScrollBucket((current) => (current === next ? current : next))
    }
    update()
    element.addEventListener('scroll', update, { passive: true })
    return () => element.removeEventListener('scroll', update)
  }, [scrollRef])
  const rangeExtractor = useCallback(
    (range: NativeChatWindowRange) =>
      preserveScrollBucketIdentity(
        nativeChatTranscriptRange(
          range,
          pinned,
          nativeChatOverscanBoundsFromVirtualizer(virtualizerRef.current)
        ),
        scrollBucket
      ),
    [pinned, scrollBucket]
  )
  return { rangeExtractor, virtualizerRef }
}

/** Mark browser-clamped bottom offsets when totalSize shrinks so subsequent growth does not falsely detach follow-end. */
export function useMarkShrunkBottomClamp(
  scrollRef: RefObject<HTMLDivElement | null>,
  totalSize: number,
  programmaticScrollMarks: ProgrammaticScrollMarks,
  pendingApplicationGeometryRef: MutableRefObject<ScrollGeometry | null>
): { totalSize: number; takePendingApplicationGeometry: () => ScrollGeometry | null } {
  const previousTotalSizeRef = useRef(totalSize)
  useLayoutEffect(() => {
    const previousTotalSize = previousTotalSizeRef.current
    previousTotalSizeRef.current = totalSize
    const element = scrollRef.current
    if (totalSize >= previousTotalSize || !element) {
      return
    }
    const maxOffset = Math.max(0, element.scrollHeight - element.clientHeight)
    if (element.scrollTop >= maxOffset - 2) {
      programmaticScrollMarks.mark(element.scrollTop)
      pendingApplicationGeometryRef.current = geometryOf(element)
    }
  }, [pendingApplicationGeometryRef, programmaticScrollMarks, scrollRef, totalSize])
  const takePendingApplicationGeometry = useCallback((): ScrollGeometry | null => {
    const geometry = pendingApplicationGeometryRef.current
    pendingApplicationGeometryRef.current = null
    return geometry
  }, [pendingApplicationGeometryRef])
  return { totalSize, takePendingApplicationGeometry }
}

export function nativeChatTranscriptRange(
  range: NativeChatWindowRange,
  pinned: ReadonlySet<number>,
  bounds?: NativeChatOverscanBounds
): number[] {
  if (range.count <= 0) {
    return []
  }
  let first = Math.max(range.startIndex - range.overscan, 0)
  let last = Math.min(range.endIndex + range.overscan, range.count - 1)
  if (first <= last && bounds && bounds.viewportHeight > 0 && bounds.measurements.length > 0) {
    const minEnd = bounds.scrollOffset - bounds.maxOverscanPx
    const maxStart = bounds.scrollOffset + bounds.viewportHeight + bounds.maxOverscanPx
    let boundedFirst = range.startIndex
    for (let index = range.startIndex - 1; index >= first; index -= 1) {
      const item = bounds.measurements[index]
      if (item && item.end < minEnd) {
        break
      }
      boundedFirst = index
    }
    let boundedLast = range.endIndex
    for (let index = range.endIndex + 1; index <= last; index += 1) {
      const item = bounds.measurements[index]
      if (item && item.start > maxStart) {
        break
      }
      boundedLast = index
    }
    first = boundedFirst
    last = boundedLast
  }
  const indexes = new Set<number>()
  for (let index = first; index <= last; index += 1) {
    indexes.add(index)
  }
  for (const index of pinned) {
    if (index >= 0 && index < range.count) {
      indexes.add(index)
    }
  }
  return Array.from(indexes).sort((left, right) => left - right)
}
