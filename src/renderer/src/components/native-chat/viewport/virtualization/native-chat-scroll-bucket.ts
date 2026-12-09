type ScrollBucketVirtualizer = {
  scrollOffset: number | null
  range: { startIndex: number } | null
  measurementsCache: readonly { size: number }[]
}

/** Tall-row scroll bucket. The range extractor reads live bounds itself; this number only changes its identity. */
export function nativeChatScrollBucket(
  instance: ScrollBucketVirtualizer | null,
  tallRowPx: number
): number {
  const startSize =
    instance?.range != null ? (instance.measurementsCache[instance.range.startIndex]?.size ?? 0) : 0
  return startSize > tallRowPx ? Math.floor((instance?.scrollOffset ?? 0) / tallRowPx) : 0
}

let seenScrollBucket = 0

/** Keep a value tied to the scroll bucket so the range extractor identity changes when the bucket changes. */
export function preserveScrollBucketIdentity<T>(value: T, bucket: number): T {
  seenScrollBucket += bucket - seenScrollBucket
  return value
}
