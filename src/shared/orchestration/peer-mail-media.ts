import { filePreviewForPath } from '../file-preview/file-preview-kind'
import { isAgentInlineImagePath } from '../native-chat/input/composer/agent-inline-image-types'
import { formatNativeChatFileReference } from '../native-chat/input/composer/agent-image-paste'
import { parseBotAddress } from '../bot-roster'
import { parseOrcaSessionAddress } from '../agent-session/identity/orca-session-address'

/** Inline images become image-ref blocks; everything else is a typed file reference. */
export type PeerMailMediaKind = 'image' | 'video' | 'audio' | 'pdf' | 'file'

/** Original filename plus how the receiving agent should render the stored file. */
export type PeerMailMediaRef = {
  name: string
  kind: PeerMailMediaKind
  path: string
}

/** Orca writes this payload field. Callers cannot supply host paths through it. */
export const PEER_MAIL_MEDIA_PAYLOAD_KEY = 'mailImages'

export const PEER_MAIL_ATTACHMENT_MAX = 30

export function peerMailAttachmentName(path: string): string {
  const name = path.slice(Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1)
  return name
}

export function peerMailMediaKind(path: string): PeerMailMediaKind {
  if (isAgentInlineImagePath(path)) {
    return 'image'
  }
  const preview = filePreviewForPath(path)
  if (preview?.kind === 'video' || preview?.kind === 'audio' || preview?.kind === 'pdf') {
    return preview.kind
  }
  return 'file'
}

export function peerMailMediaRef(path: string): PeerMailMediaRef {
  return { name: peerMailAttachmentName(path), kind: peerMailMediaKind(path), path }
}

export type AgentMailFileTarget = 'bot' | 'dispatch' | 'terminal' | 'session'

/** Who may receive `--file` on a local send. Bot item mail is unchanged; the others are general agents. */
export function agentMailFileTarget(to: string | undefined): AgentMailFileTarget | null {
  if (!to) {
    return null
  }
  if (parseBotAddress(to) !== null) {
    return 'bot'
  }
  if (to.startsWith('dispatch:') && to.length > 'dispatch:'.length) {
    return 'dispatch'
  }
  if (to.startsWith('term_')) {
    return 'terminal'
  }
  if (parseOrcaSessionAddress(to)) {
    return 'session'
  }
  return null
}

/** A terminal or a Dispatch mailbox reads the body as text, so images are named there too. */
export function agentMailBodyIncludesImages(target: AgentMailFileTarget): boolean {
  return target === 'terminal' || target === 'dispatch'
}

export function composeAgentMailFileBody(
  body: string | undefined,
  refs: readonly PeerMailMediaRef[],
  includeImages: boolean
): string {
  const lines = refs
    .filter((ref) => includeImages || ref.kind !== 'image')
    .map((ref) => formatNativeChatFileReference(ref.path))
  return [body?.trimEnd(), lines.join('\n')].filter((part) => part && part.length > 0).join('\n\n')
}

/** Drops a caller-supplied `mailImages` list. Orca adds that field only after it has checked the store. */
export function stripCallerMailImages(payload: string | undefined): string | undefined {
  if (!payload) {
    return payload
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(payload)
  } catch {
    return payload
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !('mailImages' in parsed)) {
    return payload
  }
  const rest = Object.fromEntries(Object.entries(parsed).filter(([key]) => key !== 'mailImages'))
  return JSON.stringify(rest)
}

/** Replaces any image list in the payload with the store paths Orca just verified. */
export function payloadWithMailImages(
  payload: string | undefined,
  images: readonly string[]
): string | undefined {
  const stripped = stripCallerMailImages(payload)
  if (images.length === 0) {
    return stripped
  }
  let parsed: Record<string, unknown> = {}
  if (stripped) {
    try {
      const value: unknown = JSON.parse(stripped)
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        parsed = { ...value }
      }
    } catch {
      parsed = {}
    }
  }
  delete parsed.images
  parsed[PEER_MAIL_MEDIA_PAYLOAD_KEY] = [...images]
  return JSON.stringify(parsed)
}
