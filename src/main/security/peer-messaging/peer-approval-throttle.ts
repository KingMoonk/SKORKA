import type {
  PeerApprovalCallback,
  PeerApprovalDecision,
  PeerApprovalRequest
} from './session-tool-policy-gate'

const REFUSAL_HOLD_MS = 5 * 60_000
// Long enough for a message's files to upload over a slow link.
const MESSAGE_GRANT_MS = 5 * 60_000
/** As many files as one message may carry. */
const MESSAGE_GRANT_FILES = 30

export type ThrottledPeerApprovalDecision = PeerApprovalDecision & {
  /** Refused without asking: a dialog for this peer is open, or one was just refused. */
  throttled?: true
}

/** Stops a peer stacking approval dialogs on the owner's screen: one open at a time per peer, and a refusal holds. */
export class PeerApprovalThrottle {
  private readonly open = new Set<string>()
  private readonly refusedUntil = new Map<string, number>()
  private readonly messageGrants = new Map<string, { until: number; filesLeft: number }>()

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

  /** A "yes" to a message's first file stands for its other files and the message, so one message asks once. */
  grantMessage(device: string): void {
    this.messageGrants.set(device, {
      until: this.now() + MESSAGE_GRANT_MS,
      filesLeft: MESSAGE_GRANT_FILES - 1
    })
  }

  /** True while the device's grant covers this request. A file spends one of its files; the message ends it. */
  takeMessageGrant(device: string, request: 'file' | 'message'): boolean {
    const grant = this.messageGrants.get(device)
    if (!grant || grant.until <= this.now()) {
      this.messageGrants.delete(device)
      return false
    }
    if (request === 'message') {
      this.messageGrants.delete(device)
      return true
    }
    if (grant.filesLeft < 1) {
      return false
    }
    grant.filesLeft -= 1
    return true
  }
}
