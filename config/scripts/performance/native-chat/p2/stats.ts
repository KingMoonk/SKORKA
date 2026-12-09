export type Percentiles = {
  n: number
  p50: number
  p95: number
  p99: number
  max: number
}

function nearestRank(sorted: number[], quantile: number): number {
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(quantile * sorted.length) - 1))
  return sorted[index] ?? 0
}

export function percentiles(values: readonly number[]): Percentiles | null {
  const sorted = values
    .filter((value) => Number.isFinite(value))
    .sort((left, right) => left - right)
  const first = sorted[0]
  const last = sorted.at(-1)
  if (first === undefined || last === undefined) {
    return null
  }
  return {
    n: sorted.length,
    p50: nearestRank(sorted, 0.5),
    p95: nearestRank(sorted, 0.95),
    p99: nearestRank(sorted, 0.99),
    max: last
  }
}

export function roundMs(value: number | null): number | null {
  if (value === null || !Number.isFinite(value)) {
    return null
  }
  return Math.round(value * 1000) / 1000
}
