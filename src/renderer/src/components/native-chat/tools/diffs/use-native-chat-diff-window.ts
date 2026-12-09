import { useSidebarRowsVirtualizer } from '@/components/sidebar/worktree-list/viewport/use-virtualizer'

const DIFF_ROW_PX = 20
const DIFF_OVERSCAN = 15
const estimateDiffRow = (): number => DIFF_ROW_PX

export type NativeChatDiffWindowRow = {
  key: string | number
  index: number
  size: number
  start: number
}

/** TanStack's virtualizer stays in the shared rows hook. This one only returns plain row geometry. */
export function useNativeChatDiffWindow({
  count,
  getScrollElement,
  getItemKey
}: {
  count: number
  getScrollElement: () => HTMLDivElement | null
  getItemKey: (index: number) => string
}): { totalSize: number; rows: readonly NativeChatDiffWindowRow[] } {
  const measured = useSidebarRowsVirtualizer({
    count,
    getScrollElement,
    estimateSize: estimateDiffRow,
    overscan: DIFF_OVERSCAN,
    initialRect: { width: 640, height: 288 },
    getItemKey
  })
  return {
    totalSize: measured.totalSize,
    rows: measured.virtualRows.map((row) => ({
      // TanStack's Key includes bigint; getItemKey here returns a string, and React keys do not.
      key: typeof row.key === 'bigint' ? row.index : row.key,
      index: row.index,
      size: row.size,
      start: row.start
    }))
  }
}
