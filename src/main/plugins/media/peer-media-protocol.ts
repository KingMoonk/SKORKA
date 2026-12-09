import { createReadStream, createWriteStream } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { protocol } from 'electron'
import { AGENT_SESSION_ATTACHMENT_MAX_BYTES } from '../../../shared/agent-session/agent-session-attachments'
import {
  peerMailMediaKind,
  type PeerMailMediaKind
} from '../../../shared/orchestration/peer-mail-media'
import {
  inferPeerMediaMimeType,
  parsePeerMediaUrl,
  PEER_MEDIA_SCHEME,
  peerMediaAttachmentUrl
} from '../../../shared/plugins/media/peer-media-url'
import { createMediaRangeResponse } from '../../media/media-range-response'
import { readStoreAttachment } from '../../native-chat/agent-session-attachments/agent-session-attachment-committed'
import type { AgentSessionAttachmentStore } from '../../native-chat/agent-session-attachments/agent-session-attachment-store'

export type StagedPeerMedia = Readonly<{
  path: string
  uploadId: string
  name: string
  mediaUrl: string
  kind: PeerMailMediaKind
  mimeType: string
  byteLength: number
}>

export type PeerMediaProtocolDependencies = {
  getStore: () => AgentSessionAttachmentStore | null
}

/** Serves committed AgentSessionAttachmentStore files with HTTP 206 Range support. */
export async function createCommittedAttachmentMediaResponse(
  request: Request,
  storeRootDir: string,
  filePath: string
): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response(null, { status: 405 })
  }
  const checked = readStoreAttachment(storeRootDir, filePath)
  if (checked.kind === 'outside') {
    return new Response(null, { status: 403 })
  }
  if (checked.kind !== 'ok') {
    return new Response(null, { status: 404 })
  }
  const handle = await open(filePath, 'r')
  const mimeType = inferPeerMediaMimeType(checked.name)
  const response = await createMediaRangeResponse(request, mimeType, {
    size: checked.size,
    read: async (offset, length) => {
      const buf = Buffer.allocUnsafe(length)
      const { bytesRead } = await handle.read(buf, 0, length, offset)
      return buf.subarray(0, bytesRead)
    },
    close: async () => {
      await handle.close().catch(() => {})
    }
  })
  response.headers.set('X-Content-Type-Options', 'nosniff')
  return response
}

export function createPeerMediaRequestHandler(
  dependencies: PeerMediaProtocolDependencies
): (request: Request) => Promise<Response> {
  return async (request) => {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response(null, { status: 405 })
    }
    const store = dependencies.getStore()
    if (!store) {
      return new Response(null, { status: 503 })
    }
    const reference = parsePeerMediaUrl(request.url)
    if (!reference) {
      return new Response(null, { status: 404 })
    }
    const candidatePath = join(store.rootDir, reference.uploadId, reference.name)
    try {
      return await createCommittedAttachmentMediaResponse(request, store.rootDir, candidatePath)
    } catch {
      return new Response(null, { status: 404 })
    }
  }
}

export function installPeerMediaProtocolHandler(dependencies: PeerMediaProtocolDependencies): void {
  protocol.handle(PEER_MEDIA_SCHEME, createPeerMediaRequestHandler(dependencies))
}

/** Validates an already-committed store attachment path and returns its playback URL + metadata. */
export function resolvePeerMediaAttachment(
  store: Pick<AgentSessionAttachmentStore, 'rootDir'>,
  filePath: string
): StagedPeerMedia {
  const checked = readStoreAttachment(store.rootDir, filePath)
  if (checked.kind === 'outside') {
    throw new Error('attachment path must be inside the attachment store')
  }
  if (checked.kind === 'too-large') {
    throw new Error(
      `attachment "${checked.name}" exceeds the ${Math.round(AGENT_SESSION_ATTACHMENT_MAX_BYTES / (1024 * 1024))} MiB limit`
    )
  }
  if (checked.kind !== 'ok') {
    throw new Error(`attachment "${checked.name}" was not found`)
  }
  return {
    path: filePath,
    uploadId: checked.uploadId,
    name: checked.name,
    mediaUrl: peerMediaAttachmentUrl(checked.uploadId, checked.name),
    kind: peerMailMediaKind(filePath),
    mimeType: inferPeerMediaMimeType(checked.name),
    byteLength: checked.size
  }
}

/** Copies a local regular file into AgentSessionAttachmentStore enforcing the 50 MiB limit. */
export async function stageLocalFileIntoAttachmentStore(
  store: Pick<AgentSessionAttachmentStore, 'rootDir' | 'storeWith'>,
  sourcePath: string,
  explicitName?: string
): Promise<StagedPeerMedia> {
  const info = await lstat(sourcePath)
  if (!info.isFile()) {
    throw new Error('only regular files can be staged as media attachments')
  }
  if (info.size > AGENT_SESSION_ATTACHMENT_MAX_BYTES) {
    throw new Error(
      `file exceeds the ${Math.round(AGENT_SESSION_ATTACHMENT_MAX_BYTES / (1024 * 1024))} MiB attachment limit`
    )
  }
  const targetName = explicitName?.trim() || basename(sourcePath)
  const committedPath = await store.storeWith(targetName, async (partPath) => {
    let copiedBytes = 0
    const reader = createReadStream(sourcePath)
    const writer = createWriteStream(partPath, { flags: 'wx' })
    reader.on('data', (chunk: string | Buffer) => {
      copiedBytes += typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.byteLength
      if (copiedBytes > AGENT_SESSION_ATTACHMENT_MAX_BYTES) {
        reader.destroy(new Error('file grew past the attachment size limit while copying'))
      }
    })
    await pipeline(reader, writer)
  })
  return resolvePeerMediaAttachment(store, committedPath)
}
