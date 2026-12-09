// Item-comment images and bot-request images ride `images`. Agent and peer mail Orca admitted rides
// `mailImages`. A structured chat gets either as image blocks. This check is path containment only:
// symlink, existence, and size were already decided by admitCommittedMailAttachments.
import { AGENT_SESSION_MESSAGE_IMAGE_MAX_COUNT } from '../../../../../shared/agent-session/agent-session-attachments'
import { isAgentInlineImagePath } from '../../../../../shared/native-chat/input/composer/agent-inline-image-types'
import { BOT_ITEM_MAIL_SENDER } from '../../../../../shared/bots/bot-item-mail-sender'
import { parseAgentSessionAttachmentStorePath } from '../../../../native-chat/agent-session-attachments/agent-session-attachment-references'
import { getAgentSessionAttachmentStore } from '../../../../native-chat/agent-session-attachments/agent-session-attachment-store-registry'
import type { MessageRow } from '../../db/orchestration-records'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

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
  if (!isRecord(payload)) {
    return []
  }
  // `images` is only Orca's item mail or a bot request. `mailImages` is Orca's agent-mail list.
  const trustedBot = message.from_handle === BOT_ITEM_MAIL_SENDER || 'botRequest' in payload
  const images = trustedBot && 'images' in payload ? payload.images : payload.mailImages
  return (Array.isArray(images) ? images : [])
    .filter(
      (path): path is string =>
        typeof path === 'string' &&
        isAgentInlineImagePath(path) &&
        parseAgentSessionAttachmentStorePath(root, path) !== null
    )
    .slice(0, AGENT_SESSION_MESSAGE_IMAGE_MAX_COUNT)
    .map((path) => ({ type: 'image-ref', path }))
}
