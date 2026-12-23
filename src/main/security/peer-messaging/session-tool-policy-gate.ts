import type { AgentMessageExternalPerson } from '../../../shared/agent-session/journal/agent-session-message-source'
import type { PeerMessagingPolicyStore } from './peer-messaging-policy'

export type PeerApprovalKind = 'peer_inbound' | 'peer_outbound' | 'external_tool_use'

export type PeerApprovalRequest = {
  kind: PeerApprovalKind
  peerLogin: string
  peerDisplayName?: string
  peerDnsName?: string
  peerNodeId?: string
  summary: string
  detail?: string
  allowRemember?: boolean
}

export type PeerApprovalDecision = {
  approved: boolean
  rememberPeer?: boolean
}

export type PeerApprovalCallback = (request: PeerApprovalRequest) => Promise<PeerApprovalDecision>

/** Remembers which sessions an outside person's message is driving, so Orca stops answering permission requests for them. */
export class SessionToolPolicyGate {
  private readonly activeExternalSources = new Map<string, AgentMessageExternalPerson>()

  constructor(private readonly policy: PeerMessagingPolicyStore) {}

  markExternalTurnActive(sessionId: string, person: AgentMessageExternalPerson): void {
    this.activeExternalSources.set(sessionId, person)
  }

  clearExternalTurn(sessionId: string): void {
    this.activeExternalSources.delete(sessionId)
  }

  getActiveExternalSource(sessionId: string): AgentMessageExternalPerson | null {
    return this.activeExternalSources.get(sessionId) ?? null
  }

  /** True while an outside person's message drives the session and the owner has not pre-approved their tool use. */
  holdsAutoApproval(sessionId: string): boolean {
    const person = this.activeExternalSources.get(sessionId)
    if (!person) {
      return false
    }
    return !(
      this.policy.getConfig().toolGateMode === 'allow_trusted_peers' &&
      this.policy.isPeerTrusted({ userLogin: person.login })
    )
  }
}
