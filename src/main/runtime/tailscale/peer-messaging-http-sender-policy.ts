import type { TailnetAdmissionIdentity } from '../../../shared/remote-runtime/transport'
import type {
  PeerApprovalCallback,
  PeerApprovalThrottle,
  PeerAuditLog,
  PeerMessagingPolicyStore,
  ThrottledPeerApprovalDecision
} from '../../security/peer-messaging'

export type AdmittedPeerSender = Readonly<{
  login: string
  displayName?: string
  nodeId?: string
  dnsName?: string
  tailnetIp?: string
  tags?: readonly string[]
  isSelfOwner: boolean
  verifiedBy: 'tailscale-whois' | 'local-test-token'
}>

export type PeerHttpAdmissionDeps = {
  policy: PeerMessagingPolicyStore
  audit: PeerAuditLog
  resolveSocketPeer?: (
    remoteAddress: string,
    remotePort: number
  ) => Promise<TailnetAdmissionIdentity | null>
  requestApproval?: PeerApprovalCallback | null
  approvals?: PeerApprovalThrottle
}

/** What an unlisted sender's approval is for. Only a message and its files share one approval. */
export type PeerAdmissionRequest = 'file' | 'message' | 'other'

export async function enforcePeerPolicy(
  sender: AdmittedPeerSender,
  deps: PeerHttpAdmissionDeps,
  request: PeerAdmissionRequest
): Promise<
  { ok: true; sender: AdmittedPeerSender } | { ok: false; status: number; reason: string }
> {
  const peer = { userLogin: sender.login, tags: sender.tags, isSelfOwner: sender.isSelfOwner }
  if (deps.policy.isPeerAllowlisted(peer)) {
    return { ok: true, sender }
  }

  const requestApproval =
    deps.policy.getConfig().inboundMode === 'approve_unlisted' ? deps.requestApproval : null
  // Why the node is in the key: a yes to one computer must not admit the person's other devices.
  const grantKey = `${sender.login.trim().toLowerCase()}\n${sender.nodeId ?? ''}`
  if (
    requestApproval &&
    request !== 'other' &&
    deps.approvals?.takeMessageGrant(grantKey, request)
  ) {
    return { ok: true, sender }
  }
  if (requestApproval) {
    const approvalRequest = {
      kind: 'peer_inbound' as const,
      peerLogin: sender.login,
      peerDisplayName: sender.displayName,
      peerDnsName: sender.dnsName,
      peerNodeId: sender.nodeId,
      summary: `Allow inbound peer message from ${sender.login}${sender.dnsName ? ` (${sender.dnsName})` : ''}?`,
      allowRemember: true
    }
    const decision: ThrottledPeerApprovalDecision = deps.approvals
      ? await deps.approvals.ask(approvalRequest, requestApproval)
      : await requestApproval(approvalRequest)
    if (decision.throttled) {
      // Not written to the audit file: a refused sender could otherwise fill the disk by retrying.
      return {
        ok: false,
        status: 429,
        reason: 'an approval for this sender is open or was refused'
      }
    }
    if (decision.approved) {
      if (decision.rememberPeer) {
        await deps.policy.rememberPeer(sender.login)
      }
      if (request === 'file') {
        deps.approvals?.grantMessage(grantKey)
      }
      return { ok: true, sender }
    }
  }

  await deps.audit.record({
    direction: 'inbound',
    peerLogin: sender.login,
    peerNode: sender.nodeId,
    peerDnsName: sender.dnsName,
    decision: 'denied',
    reason: requestApproval ? 'unlisted-peer-approval-denied' : 'sender-not-in-allowlist'
  })
  return {
    ok: false,
    status: 403,
    reason: requestApproval ? 'sender was not approved' : 'sender is not on the peer allowlist'
  }
}
