// Item-comment images and bot-request images ride `images`. Agent and peer mail Orca admitted rides
// `mailImages`. A structured chat gets either as image blocks. Only this host's committed store
// images pass, so a caller-supplied path outside the store is never drawn.
import { AGENT_SESSION_MESSAGE_IMAGE_MAX_COUNT } from '../../../../../shared/agent-session/agent-session-attachments'
import { isAgentInlineImagePath } from '../../../../../shared/native-chat/input/composer/agent-inline-image-types'
import { BOT_ITEM_MAIL_SENDER } from '../../../../../shared/bots/bot-item-mail-sender'
import { readStoreAttachment } from '../../../../native-chat/agent-session-attachments/agent-session-attachment-committed'
import { getAgentSessionAttachmentStore } from '../../../../native-chat/agent-session-attachments/agent-session-attachment-store-registry'
import type { MessageRow } from '../../db/orchestration-records'

export function botItemMailImageBlocks(
  message: Pick<MessageRow, 'from_handle' | 'payload'>
): { type: 'image-ref'; path: string }[] {
  const root = getAgentSessionAttachmentStore()?.rootDir
  if (!message.payload || !root) {
    return []
  }
  let payload: unknown
  try {
    payload = JSON.parse(message.payload)
  } catch {
    return []
  }
  if (typeof payload !== 'object' || payload === null) {
    return []
  }
  const record = payload as Record<string, unknown>
  // `images` is only Orca's item mail or a bot request. `mailImages` is Orca's agent-mail list.
  const trustedBot = message.from_handle === BOT_ITEM_MAIL_SENDER || 'botRequest' in record
  const images = trustedBot && 'images' in record ? record.images : record.mailImages
  return (Array.isArray(images) ? images : [])
    .filter(
      (path): path is string =>
        typeof path === 'string' &&
        isAgentInlineImagePath(path) &&
        readStoreAttachment(root, path).kind === 'ok'
    )
    .slice(0, AGENT_SESSION_MESSAGE_IMAGE_MAX_COUNT)
    .map((path) => ({ type: 'image-ref', path }))
}
