// A paired computer pulls attachment bytes from the sender's store and commits them locally.
// The remote path is only a read argument. This host never opens it as a local file.
import { attachmentTextChunkSchema } from '../../../../../../shared/attachment-text/attachment-text-source'
import {
  AGENT_SESSION_MESSAGE_IMAGE_MAX_COUNT,
  base64DecodedByteLength
} from '../../../../../../shared/agent-session/agent-session-attachments'
import { MAX_FILE_RANGE_READ_BYTES } from '../../../../../../shared/file-content/file-range-read'
import { BOT_ITEM_COMMENT_FILE_MAX_COUNT } from '../../../../../../shared/bots/bot-items'
import {
  PEER_MAIL_ATTACHMENT_MAX,
  peerMailAttachmentName,
  peerMailMediaKind
} from '../../../../../../shared/orchestration/peer-mail-media'
import type { AgentSessionAttachmentStore } from '../../../../../native-chat/agent-session-attachments/agent-session-attachment-store'
import { getAgentSessionAttachmentStore } from '../../../../../native-chat/agent-session-attachments/agent-session-attachment-store-registry'
import type { OrcaRuntimeService } from '../../../../orca-runtime'
import { MailAttachmentRejected } from './peer-mail-media-store'

const PULL_CALLER = 'peer-mail'

/** Pulls one staged file from a paired host in range reads and commits it in this host's store. */
export async function stagePulledAttachment(
  store: AgentSessionAttachmentStore,
  name: string,
  read: (
    offset: number,
    length: number,
    snapshot?: string
  ) => Promise<{
    snapshot: string
    size: number
    contentBase64: string
    bytesRead: number
    eof: boolean
  }>
): Promise<string> {
  const first = attachmentTextChunkSchema.parse(await read(0, MAX_FILE_RANGE_READ_BYTES))
  const { uploadId } = await store.stageUpload({
    callerKey: PULL_CALLER,
    name,
    byteLength: first.size
  })
  try {
    let chunk = first
    let offset = 0
    for (;;) {
      if (base64DecodedByteLength(chunk.contentBase64) !== chunk.bytesRead) {
        throw new MailAttachmentRejected(`${name} arrived incomplete. Nothing was delivered.`)
      }
      if (chunk.bytesRead > 0) {
        await store.appendChunk({
          callerKey: PULL_CALLER,
          uploadId,
          offset,
          contentBase64: chunk.contentBase64
        })
        offset += chunk.bytesRead
      }
      if (chunk.eof || offset >= chunk.size) {
        break
      }
      if (chunk.bytesRead === 0) {
        throw new MailAttachmentRejected(`${name} arrived incomplete. Nothing was delivered.`)
      }
      chunk = attachmentTextChunkSchema.parse(
        await read(offset, MAX_FILE_RANGE_READ_BYTES, chunk.snapshot)
      )
      if (chunk.size !== first.size) {
        throw new MailAttachmentRejected(
          `${name} changed while it was received. Nothing was delivered.`
        )
      }
    }
    if (offset !== first.size) {
      throw new MailAttachmentRejected(`${name} arrived incomplete. Nothing was delivered.`)
    }
    const committed = await store.commitUpload({ callerKey: PULL_CALLER, uploadId })
    return committed.path
  } catch (error) {
    await store.abortUpload({ callerKey: PULL_CALLER, uploadId }).catch(() => undefined)
    throw error
  }
}

/** A path a sender claims is in its store. This host never opens it as a local file. */
export function pullableAttachmentName(path: string): string {
  if (path.length === 0 || path.length > 4096 || path.split(/[\\/]/).includes('..')) {
    throw new MailAttachmentRejected(
      'An attachment is not a file in the sending chat store. Nothing was delivered.'
    )
  }
  const name = peerMailAttachmentName(path)
  if (!name || name === '.' || name === '..') {
    throw new MailAttachmentRejected(
      'An attachment is not a file in the sending chat store. Nothing was delivered.'
    )
  }
  return name
}

export async function pullPeerMailAttachments(
  runtime: Pick<
    OrcaRuntimeService,
    'callOrchestrationWorkerServer' | 'ensureStructuredAgentSessionHost'
  >,
  environmentId: string,
  paths: readonly string[]
): Promise<string[]> {
  if (paths.length > PEER_MAIL_ATTACHMENT_MAX) {
    throw new MailAttachmentRejected(
      `A message takes up to ${PEER_MAIL_ATTACHMENT_MAX} files. Nothing was delivered.`
    )
  }
  const names = paths.map(pullableAttachmentName)
  const imageCount = names.filter((name) => peerMailMediaKind(name) === 'image').length
  if (imageCount > AGENT_SESSION_MESSAGE_IMAGE_MAX_COUNT) {
    throw new MailAttachmentRejected(
      `A message takes up to ${AGENT_SESSION_MESSAGE_IMAGE_MAX_COUNT} images. Nothing was delivered.`
    )
  }
  if (names.length - imageCount > BOT_ITEM_COMMENT_FILE_MAX_COUNT) {
    throw new MailAttachmentRejected(
      `A message takes up to ${BOT_ITEM_COMMENT_FILE_MAX_COUNT} files besides images. Nothing was delivered.`
    )
  }
  await runtime.ensureStructuredAgentSessionHost().catch(() => undefined)
  const store = getAgentSessionAttachmentStore()
  if (!store) {
    throw new MailAttachmentRejected(
      'Chat attachments are not available on this host. Nothing was delivered.'
    )
  }
  const stored: string[] = []
  for (const [index, remotePath] of paths.entries()) {
    const name = names[index]
    if (!name) {
      continue
    }
    stored.push(
      await stagePulledAttachment(store, name, async (offset, length, snapshot) => {
        const result = await runtime.callOrchestrationWorkerServer(
          environmentId,
          'agentSessionAttachment.readTextChunk',
          {
            path: remotePath,
            offset,
            length,
            ...(snapshot ? { expectedSnapshot: snapshot } : {})
          },
          30_000
        )
        return attachmentTextChunkSchema.parse(result)
      })
    )
  }
  return stored
}

/** Attachment paths in pulled mail name the sender's store. Copy them here, or drop a bad list. */
export async function localizePeerMailAttachments<T extends { attachments?: string[] }>(
  runtime: Pick<
    OrcaRuntimeService,
    'callOrchestrationWorkerServer' | 'ensureStructuredAgentSessionHost'
  >,
  environmentId: string,
  mail: T
): Promise<T> {
  if (!mail.attachments?.length) {
    return mail
  }
  try {
    const attachments = await pullPeerMailAttachments(runtime, environmentId, mail.attachments)
    return { ...mail, attachments }
  } catch (error) {
    if (error instanceof MailAttachmentRejected) {
      console.warn(`[orchestration] Dropped attachments from a paired computer: ${error.message}`)
      return { ...mail, attachments: undefined }
    }
    throw error
  }
}
