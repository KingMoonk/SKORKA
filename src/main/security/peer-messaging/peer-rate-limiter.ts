export type PeerRateLimitResult =
  | { allowed: true }
  | { allowed: false; retryAfterMs: number; reason: string }

const RATE_WINDOW_MS = 60_000

function normalizeSenderKey(senderKey: string): string {
  return senderKey.trim().toLowerCase() || 'unknown'
}

export class PeerSlidingWindowRateLimiter {
  private readonly messageTimestamps = new Map<string, number[]>()
  private readonly attachmentTimestamps = new Map<string, number[]>()
  private readonly now: () => number

  constructor(
    private readonly getLimits: () => {
      maxMessagesPerMinute: number
      maxAttachmentsPerMinute: number
    },
    now: () => number = Date.now
  ) {
    this.now = now
  }

  consumeMessage(senderKey: string, count = 1): PeerRateLimitResult {
    const { maxMessagesPerMinute } = this.getLimits()
    return this.consume(
      this.messageTimestamps,
      normalizeSenderKey(senderKey),
      count,
      maxMessagesPerMinute,
      'message'
    )
  }

  consumeAttachments(senderKey: string, count = 1): PeerRateLimitResult {
    if (count <= 0) {
      return { allowed: true }
    }
    const { maxAttachmentsPerMinute } = this.getLimits()
    return this.consume(
      this.attachmentTimestamps,
      normalizeSenderKey(senderKey),
      count,
      maxAttachmentsPerMinute,
      'attachment'
    )
  }

  private consume(
    buckets: Map<string, number[]>,
    key: string,
    count: number,
    limit: number,
    kind: 'message' | 'attachment'
  ): PeerRateLimitResult {
    const now = this.now()
    const cutoff = now - RATE_WINDOW_MS
    const existing = buckets.get(key) ?? []
    const active = existing.filter((timestamp) => timestamp > cutoff)
    if (active.length + count > limit) {
      buckets.set(key, active)
      const oldest = active[0] ?? now
      const retryAfterMs = Math.max(1, oldest + RATE_WINDOW_MS - now)
      return {
        allowed: false,
        retryAfterMs,
        reason: `peer ${kind} rate limit exceeded (${limit}/min for ${key})`
      }
    }
    for (let i = 0; i < count; i += 1) {
      active.push(now)
    }
    buckets.set(key, active)
    return { allowed: true }
  }
}
