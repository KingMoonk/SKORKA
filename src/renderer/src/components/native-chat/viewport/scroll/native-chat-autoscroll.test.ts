import { expect, it } from 'vitest'
import {
  nextFollowingEnd,
  readerGestureLeavesEnd,
  type ScrollGeometry
} from './native-chat-autoscroll'

const atEnd: ScrollGeometry = { scrollTop: 2500, scrollHeight: 3000, clientHeight: 500 }

// Why: browser-driven upward scrolls (selection autoscroll, focus reveal) fire without a wheel/key
// gesture; staying in follow-end lets the next resize tick snap the viewport back to the bottom.
it('detaches follow-end on an unmarked upward scroll with unchanged extent, and preserves it otherwise', () => {
  const movedUp: ScrollGeometry = { scrollTop: 2476, scrollHeight: 3000, clientHeight: 500 }

  expect(
    nextFollowingEnd({
      following: true,
      programmatic: false,
      geometry: movedUp,
      previous: atEnd,
      previousDistanceFromEnd: 0,
      settling: false
    })
  ).toBe(false)

  // Programmatic writes, settling jumps, null previous, near-end rounding, a shrinking extent, and viewport changes stay pinned.
  expect(
    nextFollowingEnd({
      following: true,
      programmatic: true,
      geometry: movedUp,
      previous: atEnd,
      previousDistanceFromEnd: 0,
      settling: false
    })
  ).toBe(true)
  expect(
    nextFollowingEnd({
      following: true,
      programmatic: false,
      geometry: movedUp,
      previous: atEnd,
      previousDistanceFromEnd: 0,
      settling: true
    })
  ).toBe(true)
  expect(
    nextFollowingEnd({
      following: true,
      programmatic: false,
      geometry: movedUp,
      previous: null,
      previousDistanceFromEnd: 0,
      settling: false
    })
  ).toBe(true)
  expect(
    nextFollowingEnd({
      following: true,
      programmatic: false,
      geometry: { scrollTop: 2497, scrollHeight: 3000, clientHeight: 500 },
      previous: atEnd,
      previousDistanceFromEnd: 0,
      settling: false
    })
  ).toBe(true)
  expect(
    nextFollowingEnd({
      following: true,
      programmatic: false,
      geometry: { scrollTop: 2400, scrollHeight: 2900, clientHeight: 500 },
      previous: atEnd,
      previousDistanceFromEnd: 0,
      settling: false
    })
  ).toBe(true)
  expect(
    nextFollowingEnd({
      following: true,
      programmatic: false,
      geometry: { scrollTop: 2400, scrollHeight: 3000, clientHeight: 600 },
      previous: atEnd,
      previousDistanceFromEnd: 0,
      settling: false
    })
  ).toBe(true)
})

// Why: streaming growth used to veto detach whenever scrollHeight changed, so a scroll-up snapped back.
it('detaches follow-end when the reader scrolls up while content grows', () => {
  const grew: ScrollGeometry = { scrollTop: 2400, scrollHeight: 3200, clientHeight: 500 }

  expect(
    nextFollowingEnd({
      following: true,
      programmatic: false,
      geometry: grew,
      previous: atEnd,
      previousDistanceFromEnd: 0,
      settling: false
    })
  ).toBe(false)

  const nudged: ScrollGeometry = { scrollTop: 998, scrollHeight: 3200, clientHeight: 500 }
  const before: ScrollGeometry = { scrollTop: 1000, scrollHeight: 3000, clientHeight: 500 }
  expect(
    nextFollowingEnd({
      following: true,
      programmatic: false,
      geometry: nudged,
      previous: before,
      previousDistanceFromEnd: 1500,
      settling: false
    })
  ).toBe(true)
  expect(
    nextFollowingEnd({
      following: true,
      programmatic: false,
      geometry: { ...nudged, scrollTop: 997 },
      previous: before,
      previousDistanceFromEnd: 1500,
      settling: false
    })
  ).toBe(false)

  expect(
    nextFollowingEnd({
      following: true,
      programmatic: true,
      geometry: grew,
      previous: atEnd,
      previousDistanceFromEnd: 0,
      settling: false
    })
  ).toBe(true)
  expect(
    nextFollowingEnd({
      following: true,
      programmatic: false,
      geometry: grew,
      previous: atEnd,
      previousDistanceFromEnd: 0,
      settling: true
    })
  ).toBe(true)
})

it('keeps following on a scrollbar-box press at the end and detaches only once away from the end', () => {
  expect(readerGestureLeavesEnd({ kind: 'scrollbar-press' }, atEnd)).toBe(false)
  expect(
    readerGestureLeavesEnd(
      { kind: 'scrollbar-press' },
      { scrollTop: 2496, scrollHeight: 3000, clientHeight: 500 }
    )
  ).toBe(false)
  expect(
    readerGestureLeavesEnd(
      { kind: 'scrollbar-press' },
      { scrollTop: 2495, scrollHeight: 3000, clientHeight: 500 }
    )
  ).toBe(true)
})
