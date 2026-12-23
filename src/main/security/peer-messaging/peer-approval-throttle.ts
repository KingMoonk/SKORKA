import type {
  PeerApprovalCallback,
  PeerApprovalDecision,
  PeerApprovalRequest
} from './session-tool-policy-gate'

const REFUSAL_HOLD_MS = 5 * 60_000

export type ThrottledPeerApprovalDecision = PeerApprovalDecision & {
  /** Refused without asking: a dialog for this peer is open, or one was just refused. */
  throttled?: true
}

/** Stops a peer stacking approval dialogs on the owner's screen: one open at a time per peer, and a refusal holds. */
export class PeerApprovalThrottle {
  private readonly open = new Set<string>()
  private readonly refusedUntil = new Map<string, number>()

  constructor(private readonly now: () => number = Date.now) {}

  async ask(
    request: PeerApprovalRequest,
    callback: PeerApprovalCallback | null | undefined
  ): Promise<ThrottledPeerApprovalDecision> {
    if (!callback) {
      return { approved: false }
    }
    const peer = request.peerLogin.trim().toLowerCase()
    const now = this.now()
    for (const [login, until] of this.refusedUntil) {
      if (until <= now) {
        this.refusedUntil.delete(login)
      }
    }
    if (this.open.has(peer) || this.refusedUntil.has(peer)) {
      return { approved: false, throttled: true }
    }
    this.open.add(peer)
    try {
      const decision = await callback(request)
      if (!decision.approved) {
        this.refusedUntil.set(peer, this.now() + REFUSAL_HOLD_MS)
      }
      return decision
    } finally {
      this.open.delete(peer)
    }
  }
}
