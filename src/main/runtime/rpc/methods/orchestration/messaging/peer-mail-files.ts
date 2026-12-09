// `send --on <server> --file`: each file is copied into the paired Orca's attachment store before the
// mail names those stored paths. A bot item still uploads into that item's chat. Any other agent uploads
// with `{ peerMail: true }`, which does not require a chat. Bytes use uploadBufferWith: its binary
// uploadStream when the caller has a runtime stream, otherwise the chunked pipeline.
import { readFile, stat } from 'node:fs/promises'
import { basename, isAbsolute } from 'node:path'
import { z } from 'zod'
import { lazyZodSchema } from '../../../../../../shared/schema/lazy-zod-schema'
import {
  AGENT_SESSION_ATTACHMENT_MAX_BYTES,
  AGENT_SESSION_MESSAGE_IMAGE_MAX_COUNT,
  AGENT_SESSION_MESSAGE_IMAGE_MAX_TOTAL_BYTES,
  sanitizeAgentSessionAttachmentName
} from '../../../../../../shared/agent-session/agent-session-attachments'
import { BOT_ITEM_COMMENT_FILE_MAX_COUNT } from '../../../../../../shared/bots/bot-items'
import { isAgentInlineImagePath } from '../../../../../../shared/native-chat/input/composer/agent-inline-image-types'
import { parseBotAddress } from '../../../../../../shared/bot-roster'
import { uploadBufferWith } from '../../../../../ipc/agent-attachments/agent-session-attachment-upload'
import type { AgentSessionAttachmentUploadDestination } from '../../../../../ipc/agent-attachments/agent-session-attachment-upload-destination'
import type { OrchestrationWorkerServer } from '../../../../orchestration/federation/environment-transport'
import { OrchestrationError } from '../../../../orchestration/orchestration-error'
import type { OrcaRuntimeService } from '../../../../orca-runtime'

const CALL_TIMEOUT_MS = 30_000
const MB = 1024 * 1024
const ShownItem = lazyZodSchema(() =>
  z.object({ item: z.object({ chat: z.object({ id: z.string().min(1) }) }) })
)

function refused(message: string): OrchestrationError {
  return new OrchestrationError('invalid_argument', `${message} Nothing was sent.`, {
    effectsApplied: false
  })
}

export type ReadableMailFiles = { sizes: number[]; image: boolean[] }

/** Exists, is a regular file, and fits the chat limits. Runs before any copy or upload. */
export async function assertReadableMailFiles(
  files: readonly string[]
): Promise<ReadableMailFiles> {
  const image = files.map((path) =>
    isAgentInlineImagePath(sanitizeAgentSessionAttachmentName(basename(path)))
  )
  const imageCount = image.filter(Boolean).length
  if (imageCount > AGENT_SESSION_MESSAGE_IMAGE_MAX_COUNT) {
    throw refused(`A message takes up to ${AGENT_SESSION_MESSAGE_IMAGE_MAX_COUNT} images.`)
  }
  if (files.length - imageCount > BOT_ITEM_COMMENT_FILE_MAX_COUNT) {
    throw refused(`A message takes up to ${BOT_ITEM_COMMENT_FILE_MAX_COUNT} files besides images.`)
  }
  const sizes = await Promise.all(
    files.map(async (path) => {
      if (!isAbsolute(path)) {
        throw refused(`${basename(path) || path} must be a full path.`)
      }
      const info = await stat(path).catch(() => null)
      if (!info?.isFile()) {
        throw refused(`${basename(path)} can't be read.`)
      }
      if (info.size > AGENT_SESSION_ATTACHMENT_MAX_BYTES) {
        throw refused(`${basename(path)} is over ${AGENT_SESSION_ATTACHMENT_MAX_BYTES / MB} MB.`)
      }
      return info.size
    })
  )
  const imageBytes = sizes.reduce((sum, size, index) => (image[index] ? sum + size : sum), 0)
  if (imageBytes > AGENT_SESSION_MESSAGE_IMAGE_MAX_TOTAL_BYTES) {
    throw refused(
      `These images add up to ${Math.ceil(imageBytes / MB)} MB. A message takes up to ${AGENT_SESSION_MESSAGE_IMAGE_MAX_TOTAL_BYTES / MB} MB.`
    )
  }
  return { sizes, image }
}

/** The paired Orca's store paths for `files`, in order; undefined when there are none. */
export async function uploadPeerMailFiles(
  runtime: Pick<OrcaRuntimeService, 'callOrchestrationWorkerServer'>,
  server: OrchestrationWorkerServer,
  params: { to?: string; item?: string; files?: string[]; peerMail?: boolean }
): Promise<string[] | undefined> {
  const files = params.files ?? []
  if (files.length === 0) {
    return undefined
  }
  const botItem = params.item !== undefined && !!params.to && parseBotAddress(params.to) !== null
  if (!botItem && !params.peerMail) {
    throw refused(
      '--file on another computer needs an Orca that accepts media, or --to bot:<name> --item <n>.'
    )
  }
  const { sizes } = await assertReadableMailFiles(files)
  const call = (method: string, callParams: unknown) =>
    runtime.callOrchestrationWorkerServer(
      server.environmentId,
      method,
      callParams,
      CALL_TIMEOUT_MS,
      undefined,
      {
        expectedEnvironmentPairingRevision: server.pairingRevision
      }
    )
  let destination: AgentSessionAttachmentUploadDestination = { peerMail: true }
  if (botItem) {
    const shown = ShownItem.safeParse(
      await call('bots.items.owner.show', { item: params.item, newest: true })
    )
    if (!shown.success) {
      throw refused(`${server.name} didn't say which chat item ${params.item} is in.`)
    }
    destination = shown.data.item.chat.id
  }
  const stored: string[] = []
  for (const [index, path] of files.entries()) {
    const buffer = await readFile(path)
    if (buffer.byteLength !== sizes[index]) {
      throw refused(`${basename(path)} changed while it was sent.`)
    }
    // No binary stream on this orchestration call: uploadBufferWith sends uploadStream when
    // `streamedUpload` is set, and otherwise writes the same bytes in chunks.
    const { path: storedPath } = await uploadBufferWith(call, destination, basename(path), buffer)
    stored.push(storedPath)
  }
  return stored
}
