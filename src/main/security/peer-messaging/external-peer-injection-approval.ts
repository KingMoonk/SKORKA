import type { PeerMessagingSecurityContext } from './index'

const PREVIEW_MAX_CHARS = 400

export type ExternalPeerInjection = {
  sessionId: string
  sessionTitle: string
  text: string
  attachmentCount: number
  sender: {
    login: string
    displayName?: string
    nodeId?: string
    dnsName?: string
    tags?: readonly string[]
  }
}

/** An outside person's message reaches an agent only if the owner always allows that person, or says yes now. */
export async function approveExternalPeerInjection(
  security: Pick<
    PeerMessagingSecurityContext,
    'policy' | 'audit' | 'approvals' | 'requestApproval'
  >,
  injection: ExternalPeerInjection
): Promise<{ approved: true } | { approved: false; reason: string }> {
  const { sender } = injection
  // Reaching this machine is not enough: the owner's own other devices are asked about once too.
  if (security.policy.isPeerTrusted({ userLogin: sender.login, tags: sender.tags })) {
    return { approved: true }
  }
  const preview = injection.text.replace(/\s+/g, ' ').trim()
  const decision = await security.approvals.ask(
    {
      kind: 'peer_inbound',
      peerLogin: sender.login,
      peerDisplayName: sender.displayName,
      peerDnsName: sender.dnsName,
      peerNodeId: sender.nodeId,
      summary: `Send this message from ${sender.login} to the agent in "${injection.sessionTitle}"?`,
      detail: [
        preview.length > PREVIEW_MAX_CHARS ? `${preview.slice(0, PREVIEW_MAX_CHARS)}…` : preview,
        injection.attachmentCount > 0 ? `Attachments: ${injection.attachmentCount}` : null,
        'The agent reads it as an instruction and may act on it.'
      ]
        .filter(Boolean)
        .join('\n\n'),
      allowRemember: true
    },
    security.requestApproval
  )
  if (decision.approved) {
    if (decision.rememberPeer) {
      await security.policy.rememberPeer(sender.login)
    }
    return { approved: true }
  }
  if (decision.throttled) {
    // Not written to the audit file: a refused sender could otherwise fill the disk by retrying.
    return { approved: false, reason: 'an approval for this sender is open or was just refused' }
  }
  await security.audit.record({
    direction: 'inbound',
    peerLogin: sender.login,
    peerNode: sender.nodeId,
    peerDnsName: sender.dnsName,
    targetSession: injection.sessionId,
    decision: 'denied',
    reason: 'session-delivery-not-approved',
    messagePreview: injection.text
  })
  return { approved: false, reason: 'the owner did not approve delivery to the session' }
}
