import { createHash } from 'node:crypto'
import {
  AGENT_SESSION_ATTACHMENT_CHUNK_BYTES,
  AGENT_SESSION_ATTACHMENT_MAX_BYTES
} from '../../../shared/agent-session/agent-session-attachments'
import { attachmentTextChunkSchema } from '../../../shared/attachment-text/attachment-text-source'
import { MAX_FILE_RANGE_READ_BYTES } from '../../../shared/file-content/file-range-read'
import type { PairedRuntimeConnection } from '../../../shared/remote-runtime/pairing/paired-runtime-connection'
import type {
  PeerAttachmentTransferClient,
  PeerAttachmentTransferDescriptor,
  PeerAttachmentUploadRequest,
  PeerAttachmentUploadResult
} from '../../../shared/remote-runtime/transport'
import {
  downloadPeerAttachment,
  readPeerAttachmentRange,
  streamPeerAttachment
} from './tailscale-peer-attachment-download'
import {
  buildDescriptorFromPath,
  createCancellationBridge,
  isAttachmentNotFoundError,
  iterateFixedSizeChunks,
  normalizeExpectedSha256,
  parseUploadCommitResult,
  parseUploadStartResult
} from './tailscale-peer-attachment-helpers'

export { createPeerAttachmentCancellationFromAbortSignal } from './tailscale-peer-attachment-helpers'

const DEFAULT_RPC_TIMEOUT_MS = 30_000
const DEFAULT_UPLOAD_SESSION_ID = 'peer-attachment'

export type PeerAttachmentRpcCallOptions = {
  abort?: boolean
  signal?: AbortSignal
  timeoutMs?: number
}

export type PeerAttachmentRpcCaller = (
  peer: PairedRuntimeConnection,
  method: string,
  params: unknown,
  options?: PeerAttachmentRpcCallOptions
) => Promise<unknown>

export type TailscalePeerAttachmentClientOptions = {
  call: PeerAttachmentRpcCaller
  resolveUploadDestination?: (
    request: PeerAttachmentUploadRequest
  ) => { sessionId: string } | { item: string }
  defaultSessionId?: string
  maxBytes?: number
  defaultUploadChunkBytes?: number
  defaultDownloadChunkBytes?: number
  timeoutMs?: number
}

export function createTailscalePeerAttachmentClient(
  options: TailscalePeerAttachmentClientOptions
): PeerAttachmentTransferClient {
  const maxBytes = Math.min(
    AGENT_SESSION_ATTACHMENT_MAX_BYTES,
    Math.max(0, Math.floor(options.maxBytes ?? AGENT_SESSION_ATTACHMENT_MAX_BYTES))
  )
  const defaultUploadChunkBytes = Math.min(
    AGENT_SESSION_ATTACHMENT_CHUNK_BYTES,
    Math.max(1, Math.floor(options.defaultUploadChunkBytes ?? AGENT_SESSION_ATTACHMENT_CHUNK_BYTES))
  )
  const defaultDownloadChunkBytes = Math.min(
    MAX_FILE_RANGE_READ_BYTES,
    Math.max(1, Math.floor(options.defaultDownloadChunkBytes ?? MAX_FILE_RANGE_READ_BYTES))
  )
  const timeoutMs = options.timeoutMs ?? DEFAULT_RPC_TIMEOUT_MS
  const downloadConfig = { call: options.call, maxBytes, defaultDownloadChunkBytes, timeoutMs }

  async function statAttachment(
    peer: PairedRuntimeConnection,
    attachmentId: string
  ): Promise<PeerAttachmentTransferDescriptor | null> {
    if (attachmentId.trim().length === 0) {
      return null
    }
    try {
      const raw = await options.call(
        peer,
        'agentSessionAttachment.readTextChunk',
        { path: attachmentId, offset: 0, length: 1 },
        { timeoutMs }
      )
      return buildDescriptorFromPath(attachmentId, attachmentTextChunkSchema.parse(raw).size)
    } catch (error) {
      if (isAttachmentNotFoundError(error)) {
        return null
      }
      throw error
    }
  }

  async function uploadAttachment(
    request: PeerAttachmentUploadRequest
  ): Promise<PeerAttachmentUploadResult> {
    const cancel = createCancellationBridge(request.cancellation)
    try {
      cancel.throwIfCancelled()
      const expectedLength = request.descriptor.byteLength
      if (!Number.isSafeInteger(expectedLength) || expectedLength < 0) {
        throw new Error('Attachment byteLength must be a non-negative integer.')
      }
      if (expectedLength > maxBytes) {
        throw new Error(
          `Attachment '${request.descriptor.name}' (${expectedLength} bytes) exceeds the ${maxBytes}-byte transfer limit.`
        )
      }
      const expectedSha256 = normalizeExpectedSha256(request.descriptor.sha256Hex)
      const chunkByteLength = Math.min(
        AGENT_SESSION_ATTACHMENT_CHUNK_BYTES,
        Math.max(1, Math.floor(request.chunkByteLength ?? defaultUploadChunkBytes))
      )
      const destination = options.resolveUploadDestination
        ? options.resolveUploadDestination(request)
        : { sessionId: options.defaultSessionId ?? DEFAULT_UPLOAD_SESSION_ID }
      const { uploadId } = parseUploadStartResult(
        await options.call(
          request.peer,
          'agentSessionAttachment.uploadStart',
          { ...destination, name: request.descriptor.name, byteLength: expectedLength },
          { signal: cancel.signal, timeoutMs }
        )
      )
      const progressId = request.descriptor.attachmentId ?? uploadId
      request.onProgress?.({
        attachmentId: progressId,
        transferredBytes: 0,
        totalBytes: expectedLength
      })

      const hash = createHash('sha256')
      let offset = 0
      try {
        let sentAnyChunk = false
        for await (const chunk of iterateFixedSizeChunks(request.source, chunkByteLength)) {
          cancel.throwIfCancelled()
          const nextOffset = offset + chunk.byteLength
          if (nextOffset > maxBytes || nextOffset > expectedLength) {
            throw new Error(
              `Attachment '${request.descriptor.name}' exceeded its declared or maximum byte limit.`
            )
          }
          hash.update(chunk)
          const contentBase64 = Buffer.from(
            chunk.buffer,
            chunk.byteOffset,
            chunk.byteLength
          ).toString('base64')
          await options.call(
            request.peer,
            'agentSessionAttachment.uploadAppend',
            { uploadId, offset, contentBase64 },
            { signal: cancel.signal, timeoutMs }
          )
          offset = nextOffset
          sentAnyChunk = true
          request.onProgress?.({
            attachmentId: progressId,
            transferredBytes: offset,
            totalBytes: expectedLength
          })
        }
        if (!sentAnyChunk) {
          cancel.throwIfCancelled()
          await options.call(
            request.peer,
            'agentSessionAttachment.uploadAppend',
            { uploadId, offset: 0, contentBase64: '' },
            { signal: cancel.signal, timeoutMs }
          )
        }
        if (offset !== expectedLength) {
          throw new Error(
            `Attachment '${request.descriptor.name}' produced ${offset} bytes, expected ${expectedLength} bytes.`
          )
        }
        const actualSha256 = hash.digest('hex')
        if (expectedSha256 && actualSha256 !== expectedSha256) {
          throw new Error(
            `Attachment '${request.descriptor.name}' SHA-256 mismatch (expected ${expectedSha256}, got ${actualSha256}).`
          )
        }
        cancel.throwIfCancelled()
        const committed = parseUploadCommitResult(
          await options.call(
            request.peer,
            'agentSessionAttachment.uploadCommit',
            { uploadId },
            { signal: cancel.signal, timeoutMs }
          ),
          { name: request.descriptor.name, byteLength: expectedLength }
        )
        return {
          descriptor: {
            attachmentId: committed.path,
            name: committed.name,
            mimeType: request.descriptor.mimeType,
            byteLength: committed.byteLength,
            sha256Hex: actualSha256,
            kind: request.descriptor.kind
          }
        }
      } catch (error) {
        await options
          .call(
            request.peer,
            'agentSessionAttachment.uploadAbort',
            { uploadId },
            { abort: true, timeoutMs }
          )
          .catch(() => {})
        throw error
      }
    } finally {
      cancel.dispose()
    }
  }

  return {
    statAttachment,
    uploadAttachment,
    readAttachmentRange: (request) => readPeerAttachmentRange(downloadConfig, request),
    streamAttachment: (request) => streamPeerAttachment(downloadConfig, request),
    downloadAttachment: (request) => downloadPeerAttachment(downloadConfig, request)
  }
}
