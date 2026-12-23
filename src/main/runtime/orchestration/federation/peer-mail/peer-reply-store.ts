import { BOT_ANSWER_CORRECTION } from '../../../rpc/methods/orchestration/messaging/bot-request-answer'
import type { z } from 'zod'
import type { OrcaRuntimeService } from '../../../orca-runtime'
import { PeerMailRelayPayload } from '../../../../../shared/rpc-contract/orchestration/orchestration-peer-mail-params'
import { resolveBareOrchestrationRecipient } from '../../../rpc/methods/orchestration/messaging/recipient-routing'
import type { OrchestrationDb } from '../../db/orchestration-db'
import type { PeerMailConversationRow } from '../../db/federation/peer-mail-store'
import type { MessageRow } from '../../db/orchestration-records'
import { presentImportedPeerItem } from '../../mailbox/formatting/imported-peer-item-presentation'
import { getPublishedHostDescriptor } from '../../../hosts/platform-probe/host-descriptor'
import { peerMailLocalRecipient } from './peer-mail-delivery'
import {
  stripPeerMailSenderBotIdentity,
  type PeerMailSenderSnapshotOptions
} from './peer-mail-sender-snapshot'
import {
  botRequestNoticePayload,
  retireBotRequestNotice
} from '../../db/bot-requests/bot-request-outcomes'
import { settlePeerQuestionsOut } from './peer-questions-out'
import { getAgentSessionAttachmentStore } from '../../../../native-chat/agent-session-attachments/agent-session-attachment-store-registry'
import { localizePeerMailAttachments } from '../../../rpc/methods/orchestration/messaging/peer-mail-attachment-pull'
import {
  claimMailAttachments,
  MailAttachmentRejected,
  mailDeliveryFromAttachments
} from '../../../rpc/methods/orchestration/messaging/peer-mail-media-store'

/** Stores a reply on a conversation this Orca opened, once; a replay finds the stored row. Pulled
 *  from a paired server, or returned by a paired computer whose agents this Orca's agents asked. */
export async function storePeerReply(
  runtime: OrcaRuntimeService,
  db: OrchestrationDb,
  conversation: PeerMailConversationRow,
  messageId: string,
  payload: z.infer<typeof PeerMailRelayPayload>,
  options?: { verifiedHostId?: string | null; stripBotIdentity?: boolean }
): Promise<MessageRow | undefined> {
  const handle = peerMailLocalRecipient(runtime, conversation)
  // Peer-mail replies come home to this Orca's own sender handle, never a terminal agent's id.
  const recipient = resolveBareOrchestrationRecipient({
    runtime,
    db,
    handle,
    keepLegacyAttachedRouting: true
  })
  const sender = options?.stripBotIdentity
    ? stripPeerMailSenderBotIdentity(payload.sender)
    : payload.sender
  const runtimeId = typeof runtime.getRuntimeId === 'function' ? runtime.getRuntimeId() : undefined
  const snapshotOptions: PeerMailSenderSnapshotOptions = {
    ownInstallationId: runtimeId
      ? getPublishedHostDescriptor(runtimeId)?.installationId
      : undefined,
    verifiedHostId: options?.stripBotIdentity ? undefined : options?.verifiedHostId,
    teammate: options?.stripBotIdentity === true
  }
  const presented = presentImportedPeerItem(
    { kind: 'peer_mail', ...payload, sender },
    snapshotOptions
  )
  const mailbox = {
    to: recipient.ok ? recipient.to : handle,
    runId: recipient.ok ? recipient.runId : undefined
  }
  const admitted = await admitReplyAttachments(payload.attachments, {
    body: presented.body,
    to: mailbox.to,
    payload: presented.payload
  })
  const { from, body: _presentedBody, payload: _presentedPayload, ...carried } = presented
  const stored = db.insertPeerMailMessage({
    conversationId: conversation.conversation_id,
    remoteParty: payload.fromAddress,
    message: {
      id: messageId,
      ...carried,
      from,
      ...mailbox,
      subject: payload.subject,
      body: admitted.body,
      ...(payload.notice ? { payload: botRequestNoticePayload(payload.notice.requestId) } : {}),
      ...(admitted.payload !== undefined ? { payload: admitted.payload } : {}),
      threadId: payload.threadId ?? undefined,
      replyTo: payload.replyTo
    },
    // The reply and the question it settles commit together, so a replay finds both done.
    onFirstStore: () => {
      settlePeerQuestionsOut(db, conversation.conversation_id, payload)
      if (!payload.botAnswer || payload.notice || !payload.threadId) {
        return undefined
      }
      const { requestId, view } = payload.botAnswer
      if (payload.replyTo !== undefined && payload.replyTo !== requestId) {
        return undefined
      }
      const seen = retireBotRequestNotice(db, requestId, payload.threadId, {
        ...mailbox,
        conversationId: conversation.conversation_id
      })
      return seen
        ? {
            payload: JSON.stringify({
              requestId,
              botAnswer: { ...view, correction: BOT_ANSWER_CORRECTION }
            })
          }
        : undefined
    }
  })
  return stored.duplicate ? undefined : stored.message
}

/** Stores a reply pulled from a paired server once; a replay after a crash before the ack finds the
 *  stored row. One nothing here can read is dropped, so acknowledging keeps the server's queue moving. */
export async function storePulledPeerReply(
  runtime: OrcaRuntimeService,
  db: OrchestrationDb,
  environmentId: string,
  item: { conversationId: string; messageId: string; payload: string },
  options?: { verifiedHostId?: string | null; stripBotIdentity?: boolean }
): Promise<MessageRow | undefined> {
  const conversation = db.getPeerMailConversation(item.conversationId)
  const payload = PeerMailRelayPayload.safeParse(safeJson(item.payload))
  if (
    conversation?.role !== 'home' ||
    conversation.environment_id !== environmentId ||
    !payload.success
  ) {
    console.warn(`[orchestration] Dropped unreadable reply ${item.messageId} from ${environmentId}`)
    return undefined
  }
  const data = await localizePeerMailAttachments(runtime, environmentId, payload.data)
  const stored = await storePeerReply(runtime, db, conversation, item.messageId, data, options)
  if (stored && data.attachments?.length) {
    const root = getAgentSessionAttachmentStore()?.rootDir
    if (root) {
      const delivered = await mailDeliveryFromAttachments(root, data.attachments, {
        body: data.body,
        to: stored.to_handle,
        settled: 'delivered'
      })
      await claimMailAttachments(delivered.sessionId, delivered.body ?? '', delivered.images)
    }
  }
  return stored
}

async function admitReplyAttachments(
  attachments: readonly string[] | undefined,
  mail: { body: string; to: string; payload?: string }
): Promise<{ body: string; payload?: string }> {
  if (!attachments?.length) {
    return { body: mail.body, payload: mail.payload }
  }
  const root = getAgentSessionAttachmentStore()?.rootDir
  if (!root) {
    console.warn('[orchestration] Dropped reply attachments: this host has no attachment store')
    return { body: mail.body, payload: mail.payload }
  }
  try {
    const delivered = await mailDeliveryFromAttachments(root, attachments, {
      ...mail,
      settled: 'delivered'
    })
    return { body: delivered.body ?? mail.body, payload: delivered.payload }
  } catch (error) {
    if (error instanceof MailAttachmentRejected) {
      console.warn(`[orchestration] Dropped reply attachments: ${error.message}`)
      return { body: mail.body, payload: mail.payload }
    }
    throw error
  }
}

function safeJson(value: string): unknown {
  try {
    return JSON.parse(value)
  } catch {
    return null
  }
}
