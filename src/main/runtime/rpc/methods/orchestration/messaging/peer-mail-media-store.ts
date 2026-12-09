// Copies local `--file` paths into the chat attachment store, and admits only committed files
// from that store. A path that is not inside the store never becomes an image block or a reference.
import {
  AGENT_SESSION_ATTACHMENT_MAX_BYTES,
  AGENT_SESSION_MESSAGE_IMAGE_MAX_COUNT,
  AGENT_SESSION_MESSAGE_IMAGE_MAX_TOTAL_BYTES
} from '../../../../../../shared/agent-session/agent-session-attachments'
import { BOT_ITEM_COMMENT_FILE_MAX_COUNT } from '../../../../../../shared/bots/bot-items'
import { parseOrcaSessionAddress } from '../../../../../../shared/agent-session/identity/orca-session-address'
import {
  agentMailBodyIncludesImages,
  agentMailFileTarget,
  composeAgentMailFileBody,
  payloadWithMailImages,
  PEER_MAIL_ATTACHMENT_MAX,
  peerMailAttachmentName,
  peerMailMediaRef,
  stripCallerMailImages,
  type AgentMailFileTarget,
  type PeerMailMediaRef
} from '../../../../../../shared/orchestration/peer-mail-media'
import type { AgentJournalMessageItem } from '../../../../../../shared/agent-session/journal/agent-session-journal-types'
import { readStoreAttachment } from '../../../../../native-chat/agent-session-attachments/agent-session-attachment-committed'
import { isAgentSessionAttachmentExpiredError } from '../../../../../native-chat/agent-session-attachments/agent-session-attachment-claims'
import {
  getAgentSessionAttachmentClaimer,
  getAgentSessionAttachmentStore
} from '../../../../../native-chat/agent-session-attachments/agent-session-attachment-store-registry'
import { botFailureEnglish } from '../../../../../../shared/bots/bot-failure-copy'
import { copyLocalAttachmentToStore } from '../../../../../bots/bot-attachment-images'
import { BotItemError } from '../../../../../bots/bot-item-error'
import { OrchestrationError } from '../../../../orchestration/orchestration-error'
import type { OrcaRuntimeService } from '../../../../orca-runtime'
import { assertReadableMailFiles } from './peer-mail-files'

export type { StoreAttachmentRead } from '../../../../../native-chat/agent-session-attachments/agent-session-attachment-committed'

const MB = 1024 * 1024

export class MailAttachmentRejected extends OrchestrationError {
  constructor(message: string) {
    super('invalid_argument', message, { effectsApplied: false })
    this.name = 'MailAttachmentRejected'
  }
}

export { readStoreAttachment }

export async function admitCommittedMailAttachments(
  rootDir: string,
  paths: readonly string[],
  settled: 'sent' | 'delivered'
): Promise<{ images: string[]; refs: PeerMailMediaRef[] }> {
  if (paths.length > PEER_MAIL_ATTACHMENT_MAX) {
    throw rejected(`A message takes up to ${PEER_MAIL_ATTACHMENT_MAX} files.`, settled)
  }
  const refs: PeerMailMediaRef[] = []
  let imageBytes = 0
  let others = 0
  for (const path of paths) {
    const read = await readStoreAttachment(rootDir, path)
    if (read.kind === 'too-large') {
      throw rejected(`${read.name} is over ${AGENT_SESSION_ATTACHMENT_MAX_BYTES / MB} MB.`, settled)
    }
    if (read.kind !== 'ok') {
      const name = read.kind === 'missing' ? read.name : peerMailAttachmentName(path)
      throw rejected(
        `${name || 'An attachment'} is not a file in this chat's attachment store.`,
        settled
      )
    }
    const ref = peerMailMediaRef(path)
    if (ref.kind === 'image') {
      imageBytes += read.size
    } else {
      others += 1
    }
    refs.push(ref)
  }
  const images = refs.filter((ref) => ref.kind === 'image')
  if (images.length > AGENT_SESSION_MESSAGE_IMAGE_MAX_COUNT) {
    throw rejected(
      `A message takes up to ${AGENT_SESSION_MESSAGE_IMAGE_MAX_COUNT} images.`,
      settled
    )
  }
  if (others > BOT_ITEM_COMMENT_FILE_MAX_COUNT) {
    throw rejected(
      `A message takes up to ${BOT_ITEM_COMMENT_FILE_MAX_COUNT} files besides images.`,
      settled
    )
  }
  if (imageBytes > AGENT_SESSION_MESSAGE_IMAGE_MAX_TOTAL_BYTES) {
    throw rejected(
      `These images add up to ${Math.ceil(imageBytes / MB)} MB. A message takes up to ${AGENT_SESSION_MESSAGE_IMAGE_MAX_TOTAL_BYTES / MB} MB.`,
      settled
    )
  }
  return { images: images.map((ref) => ref.path), refs }
}

function rejected(reason: string, settled: 'sent' | 'delivered'): MailAttachmentRejected {
  return new MailAttachmentRejected(`${reason} Nothing was ${settled}.`)
}

export async function claimMailAttachments(
  sessionId: string | null,
  body: string,
  images: readonly string[]
): Promise<void> {
  const claim = getAgentSessionAttachmentClaimer()
  if (!claim || !sessionId) {
    return
  }
  const item: AgentJournalMessageItem = {
    kind: 'message',
    role: 'user',
    blocks: [
      { type: 'text', text: body },
      ...images.map((path) => ({ type: 'image-ref' as const, path }))
    ]
  }
  try {
    await claim(sessionId, item)
  } catch (error) {
    if (isAgentSessionAttachmentExpiredError(error)) {
      throw new MailAttachmentRejected(
        `${error.expired.map(({ name }) => name).join(', ')} expired before it was sent. Nothing was sent.`
      )
    }
    console.warn('[orchestration] claiming mail attachments failed', error)
  }
}

/** Local files for an agent on this computer: validated, copied into the store, then named on the mail. */
export async function applyLocalAgentMailFiles<
  P extends { body?: string; files?: string[]; payload?: string }
>(runtime: OrcaRuntimeService, to: string | undefined, params: P): Promise<P> {
  const payload = stripCallerMailImages(params.payload)
  const files = params.files ?? []
  if (files.length === 0) {
    return payload === params.payload ? params : { ...params, payload }
  }
  const target = agentMailFileTarget(to)
  if (target === null) {
    throw new OrchestrationError(
      'invalid_argument',
      '--file sends with --to bot:<name>, dispatch:<id>, term_… or orca_session_id:…. Nothing was sent.',
      { effectsApplied: false }
    )
  }
  if (target === 'bot') {
    return payload === params.payload ? params : { ...params, payload }
  }
  await assertReadableMailFiles(files)
  const stored = await copyMailFiles(runtime, files)
  const refs = stored.map((path) => peerMailMediaRef(path))
  const images = refs.filter((ref) => ref.kind === 'image').map((ref) => ref.path)
  const body = composeAgentMailFileBody(params.body, refs, agentMailBodyIncludesImages(target))
  await claimMailAttachments(
    target === 'session' ? parseOrcaSessionAddress(to) : null,
    body,
    images
  )
  return {
    ...params,
    files: undefined,
    body,
    payload: payloadWithMailImages(payload, images)
  }
}

/** Store paths a paired computer can pull. The body stays the sender's words; the receiver names the files. */
export async function stageMailFilesForPeer(
  runtime: OrcaRuntimeService,
  files: readonly string[]
): Promise<string[]> {
  await assertReadableMailFiles(files)
  return copyMailFiles(runtime, files)
}

async function copyMailFiles(
  runtime: OrcaRuntimeService,
  files: readonly string[]
): Promise<string[]> {
  await runtime.ensureStructuredAgentSessionHost().catch(() => undefined)
  const store = getAgentSessionAttachmentStore()
  if (!store) {
    throw new OrchestrationError(
      'invalid_argument',
      'Chat attachments are not available on this host. Nothing was sent.',
      { effectsApplied: false }
    )
  }
  try {
    return await Promise.all(
      files.map((path) =>
        copyLocalAttachmentToStore(
          store,
          path,
          (failure) =>
            new OrchestrationError(
              'invalid_argument',
              `${botFailureEnglish(failure)} Nothing was sent.`,
              { effectsApplied: false }
            ),
          true
        )
      )
    )
  } catch (error) {
    if (error instanceof BotItemError) {
      throw new OrchestrationError('invalid_argument', `${error.message} Nothing was sent.`, {
        effectsApplied: false
      })
    }
    throw error
  }
}

export async function mailDeliveryFromAttachments(
  rootDir: string,
  attachments: readonly string[] | undefined,
  args: { body?: string; to: string; settled: 'sent' | 'delivered'; payload?: string }
): Promise<{
  body: string | undefined
  payload: string | undefined
  images: string[]
  sessionId: string | null
}> {
  if (!attachments?.length) {
    return {
      body: args.body,
      payload: args.payload,
      images: [],
      sessionId: parseOrcaSessionAddress(args.to)
    }
  }
  const target: AgentMailFileTarget = agentMailFileTarget(args.to) ?? 'terminal'
  const admitted = await admitCommittedMailAttachments(rootDir, attachments, args.settled)
  const body = composeAgentMailFileBody(
    args.body,
    admitted.refs,
    agentMailBodyIncludesImages(target)
  )
  return {
    body,
    payload: payloadWithMailImages(args.payload, admitted.images),
    images: admitted.images,
    sessionId: target === 'session' ? parseOrcaSessionAddress(args.to) : null
  }
}
