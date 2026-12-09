import { appendFile, mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'

export const PEER_AUDIT_PREVIEW_MAX_CHARS = 160

export type PeerAuditDirection = 'inbound' | 'outbound' | 'tool_gate'

export type PeerAuditEntry = Readonly<{
  direction: PeerAuditDirection
  timestampIso: string
  peerLogin: string
  peerNode?: string
  peerDnsName?: string
  targetSession?: string
  decision: string
  reason?: string
  attachmentCount: number
  attachmentNames: readonly string[]
  messagePreview: string
}>

export type PeerAuditInput = {
  direction: PeerAuditDirection
  timestampIso?: string
  peerLogin: string
  peerNode?: string
  peerDnsName?: string
  targetSession?: string
  decision: string
  reason?: string
  attachmentCount?: number
  attachmentNames?: readonly string[]
  messagePreview?: string
}

export function peerAuditLogPath(userDataPath: string): string {
  return join(userDataPath, 'security', 'peer-audit.jsonl')
}

export function formatPeerAuditPreview(text: string | undefined): string {
  if (!text) {
    return ''
  }
  const flattened = text.replace(/\s+/g, ' ').trim()
  if (flattened.length <= PEER_AUDIT_PREVIEW_MAX_CHARS) {
    return flattened
  }
  return `${flattened.slice(0, PEER_AUDIT_PREVIEW_MAX_CHARS - 1)}…`
}

export class PeerAuditLog {
  readonly filePath: string

  constructor(userDataPath: string) {
    this.filePath = peerAuditLogPath(userDataPath)
  }

  async record(input: PeerAuditInput): Promise<PeerAuditEntry> {
    const names = (input.attachmentNames ?? []).filter((name) => name.length > 0)
    const entry: PeerAuditEntry = {
      direction: input.direction,
      timestampIso: input.timestampIso ?? new Date().toISOString(),
      peerLogin: input.peerLogin || 'unknown',
      ...(input.peerNode ? { peerNode: input.peerNode } : {}),
      ...(input.peerDnsName ? { peerDnsName: input.peerDnsName } : {}),
      ...(input.targetSession ? { targetSession: input.targetSession } : {}),
      decision: input.decision,
      ...(input.reason ? { reason: input.reason } : {}),
      attachmentCount: input.attachmentCount ?? names.length,
      attachmentNames: names,
      messagePreview: formatPeerAuditPreview(input.messagePreview)
    }
    try {
      await mkdir(dirname(this.filePath), { recursive: true })
      await appendFile(this.filePath, `${JSON.stringify(entry)}\n`, 'utf8')
    } catch {
      // Never throw fatally on transient audit log failures.
    }
    return entry
  }
}
