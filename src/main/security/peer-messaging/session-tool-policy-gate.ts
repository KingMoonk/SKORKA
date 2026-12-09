import type { AgentMessageExternalPerson } from '../../../shared/agent-session/journal/agent-session-message-source'
import type { PeerAuditLog } from './peer-audit-log'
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

export type ToolPolicyEvaluationInput = {
  sessionId: string
  toolName: string
  /** Defaults to true for shell/terminal/mutating tool names when omitted. */
  isMutating?: boolean
  summary?: string
  detail?: string
}

export type ToolPolicyEvaluationResult = {
  allowed: boolean
  reason: string
  externalPerson?: AgentMessageExternalPerson
}

const MUTATING_TOOL_PATTERN =
  /(?:bash|shell|terminal|exec|command|write|edit|delete|remove|patch|run_|apply_|create_file|fs_write)/i

export function isMutatingToolCall(toolName: string, explicit?: boolean): boolean {
  if (explicit !== undefined) {
    return explicit
  }
  return MUTATING_TOOL_PATTERN.test(toolName)
}

export class SessionToolPolicyGate {
  private readonly activeExternalSources = new Map<string, AgentMessageExternalPerson>()
  private approvalCallback: PeerApprovalCallback | null

  constructor(
    private readonly policy: PeerMessagingPolicyStore,
    options?: {
      requestApproval?: PeerApprovalCallback | null
      audit?: PeerAuditLog | null
    }
  ) {
    this.approvalCallback = options?.requestApproval ?? null
    this.audit = options?.audit ?? null
  }

  private readonly audit: PeerAuditLog | null

  setApprovalCallback(callback: PeerApprovalCallback | null): void {
    this.approvalCallback = callback
  }

  markExternalTurnActive(sessionId: string, person: AgentMessageExternalPerson): void {
    this.activeExternalSources.set(sessionId, person)
  }

  clearExternalTurn(sessionId: string): void {
    this.activeExternalSources.delete(sessionId)
  }

  getActiveExternalSource(sessionId: string): AgentMessageExternalPerson | null {
    return this.activeExternalSources.get(sessionId) ?? null
  }

  async evaluateToolExecution(
    input: ToolPolicyEvaluationInput
  ): Promise<ToolPolicyEvaluationResult> {
    const externalPerson = this.activeExternalSources.get(input.sessionId)
    if (!externalPerson) {
      return { allowed: true, reason: 'local-owner-turn' }
    }
    if (!isMutatingToolCall(input.toolName, input.isMutating)) {
      return { allowed: true, reason: 'non-mutating-tool', externalPerson }
    }

    const config = this.policy.getConfig()
    const isTrustedPeer = this.policy.isPeerAllowlisted({
      userLogin: externalPerson.login
    })
    if (config.toolGateMode === 'allow_trusted_peers' && isTrustedPeer) {
      await this.audit?.record({
        direction: 'tool_gate',
        peerLogin: externalPerson.login,
        peerNode: externalPerson.nodeId,
        peerDnsName: externalPerson.dnsName,
        targetSession: input.sessionId,
        decision: 'allowed',
        reason: 'trusted-peer-policy',
        messagePreview: `${input.toolName}: ${input.summary ?? ''}`
      })
      return { allowed: true, reason: 'trusted-peer-policy', externalPerson }
    }

    if (!this.approvalCallback) {
      await this.audit?.record({
        direction: 'tool_gate',
        peerLogin: externalPerson.login,
        peerNode: externalPerson.nodeId,
        peerDnsName: externalPerson.dnsName,
        targetSession: input.sessionId,
        decision: 'denied',
        reason: 'approval-unavailable',
        messagePreview: `${input.toolName}: ${input.summary ?? ''}`
      })
      return { allowed: false, reason: 'approval-unavailable', externalPerson }
    }

    const decision = await this.approvalCallback({
      kind: 'external_tool_use',
      peerLogin: externalPerson.login,
      peerDisplayName: externalPerson.displayName,
      peerDnsName: externalPerson.dnsName,
      peerNodeId: externalPerson.nodeId,
      summary:
        input.summary ?? `Allow tool "${input.toolName}" during turn from ${externalPerson.login}?`,
      detail: input.detail,
      allowRemember: true
    })

    if (decision.approved) {
      if (decision.rememberPeer) {
        await this.policy.rememberPeer(externalPerson.login)
      }
      await this.audit?.record({
        direction: 'tool_gate',
        peerLogin: externalPerson.login,
        peerNode: externalPerson.nodeId,
        peerDnsName: externalPerson.dnsName,
        targetSession: input.sessionId,
        decision: 'approved',
        reason: decision.rememberPeer ? 'user-approved-remembered' : 'user-approved',
        messagePreview: `${input.toolName}: ${input.summary ?? ''}`
      })
      return { allowed: true, reason: 'user-approved', externalPerson }
    }

    await this.audit?.record({
      direction: 'tool_gate',
      peerLogin: externalPerson.login,
      peerNode: externalPerson.nodeId,
      peerDnsName: externalPerson.dnsName,
      targetSession: input.sessionId,
      decision: 'denied',
      reason: 'user-denied',
      messagePreview: `${input.toolName}: ${input.summary ?? ''}`
    })
    return { allowed: false, reason: 'external-turn-approval-denied', externalPerson }
  }
}
