import { createHash } from 'node:crypto'
import { attachmentTextChunkSchema } from '../../../shared/attachment-text/attachment-text-source'
import { MAX_FILE_RANGE_READ_BYTES } from '../../../shared/file-content/file-range-read'
import type {
  PeerAttachmentChunk,
  PeerAttachmentDownloadRequest,
  PeerAttachmentDownloadResult,
  PeerAttachmentDownloadStream,
  PeerAttachmentRangeReadRequest,
  PeerAttachmentRangeReadResult
} from '../../../shared/remote-runtime/transport'
import type { PeerAttachmentRpcCaller } from './tailscale-peer-attachment-client'
import {
  buildDescriptorFromPath,
  createCancellationBridge,
  normalizeExpectedSha256
} from './tailscale-peer-attachment-helpers'

type DownloadConfig = {
  call: PeerAttachmentRpcCaller
  maxBytes: number
  defaultDownloadChunkBytes: number
  timeoutMs: number
}

export async function readPeerAttachmentRange(
  config: DownloadConfig,
  request: PeerAttachmentRangeReadRequest
): Promise<PeerAttachmentRangeReadResult> {
  const cancel = createCancellationBridge(request.cancellation)
  try {
    cancel.throwIfCancelled()
    const offset = request.range.offset
    const length = request.range.length ?? config.defaultDownloadChunkBytes
    if (!Number.isSafeInteger(offset) || offset < 0) {
      throw new Error('Attachment range offset must be a non-negative integer.')
    }
    if (!Number.isSafeInteger(length) || length <= 0 || length > MAX_FILE_RANGE_READ_BYTES) {
      throw new Error(
        `Attachment range length must be between 1 and ${MAX_FILE_RANGE_READ_BYTES} bytes.`
      )
    }
    const expectedSha256 = normalizeExpectedSha256(request.expectedSha256Hex)
    const raw = await config.call(
      request.peer,
      'agentSessionAttachment.readTextChunk',
      { path: request.attachmentId, offset, length },
      { signal: cancel.signal, timeoutMs: config.timeoutMs }
    )
    cancel.throwIfCancelled()
    const reply = attachmentTextChunkSchema.parse(raw)
    if (reply.size > config.maxBytes) {
      throw new Error(
        `Attachment '${request.attachmentId}' (${reply.size} bytes) exceeds the ${config.maxBytes}-byte transfer limit.`
      )
    }
    const bytes = Buffer.from(reply.contentBase64, 'base64')
    if (bytes.byteLength !== reply.bytesRead || offset + bytes.byteLength > reply.size) {
      throw new Error('Peer returned an inconsistent attachment range reply.')
    }
    let sha256Hex: string | undefined
    if (expectedSha256 && offset === 0 && reply.eof) {
      sha256Hex = createHash('sha256').update(bytes).digest('hex')
      if (sha256Hex !== expectedSha256) {
        throw new Error(
          `Attachment '${request.attachmentId}' SHA-256 mismatch (expected ${expectedSha256}, got ${sha256Hex}).`
        )
      }
    }
    return {
      descriptor: buildDescriptorFromPath(request.attachmentId, reply.size, sha256Hex),
      chunk: {
        offset,
        bytes: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength),
        eof: reply.eof
      }
    }
  } finally {
    cancel.dispose()
  }
}

export async function streamPeerAttachment(
  config: DownloadConfig,
  request: PeerAttachmentDownloadRequest
): Promise<PeerAttachmentDownloadStream> {
  const startOffset = request.range?.offset ?? 0
  const requestedLength = request.range?.length
  if (!Number.isSafeInteger(startOffset) || startOffset < 0) {
    throw new Error('Attachment download offset must be a non-negative integer.')
  }
  if (
    requestedLength !== undefined &&
    (!Number.isSafeInteger(requestedLength) || requestedLength < 0)
  ) {
    throw new Error('Attachment download length must be a non-negative integer.')
  }
  const expectedSha256 = normalizeExpectedSha256(request.expectedSha256Hex)
  const chunkSize = Math.min(
    MAX_FILE_RANGE_READ_BYTES,
    Math.max(1, Math.floor(request.chunkByteLength ?? config.defaultDownloadChunkBytes))
  )

  const probeCancel = createCancellationBridge(request.cancellation)
  let size: number
  let snapshot: string
  let firstBytes: Uint8Array<ArrayBufferLike> | null = null
  try {
    probeCancel.throwIfCancelled()
    const probeLength =
      requestedLength === 0 ? 1 : Math.min(chunkSize, requestedLength ?? chunkSize)
    const firstReply = attachmentTextChunkSchema.parse(
      await config.call(
        request.peer,
        'agentSessionAttachment.readTextChunk',
        { path: request.attachmentId, offset: startOffset, length: probeLength },
        { signal: probeCancel.signal, timeoutMs: config.timeoutMs }
      )
    )
    probeCancel.throwIfCancelled()
    if (firstReply.size > config.maxBytes) {
      throw new Error(
        `Attachment '${request.attachmentId}' (${firstReply.size} bytes) exceeds the ${config.maxBytes}-byte transfer limit.`
      )
    }
    if (startOffset > firstReply.size) {
      throw new Error(
        `Attachment range offset ${startOffset} exceeds attachment size ${firstReply.size}.`
      )
    }
    size = firstReply.size
    snapshot = firstReply.snapshot
    if (requestedLength !== 0) {
      const decoded = Buffer.from(firstReply.contentBase64, 'base64')
      if (decoded.byteLength !== firstReply.bytesRead || startOffset + decoded.byteLength > size) {
        throw new Error('Peer returned an inconsistent attachment chunk reply.')
      }
      firstBytes = new Uint8Array(decoded.buffer, decoded.byteOffset, decoded.byteLength)
    }
  } finally {
    probeCancel.dispose()
  }

  const endOffset =
    requestedLength !== undefined ? Math.min(size, startOffset + requestedLength) : size
  const totalToTransfer = Math.max(0, endOffset - startOffset)
  const hashEnabled = Boolean(expectedSha256 && startOffset === 0 && endOffset === size)
  const descriptor = buildDescriptorFromPath(request.attachmentId, size)

  const verifyDigest = (hash: ReturnType<typeof createHash> | null): void => {
    if (!hash || !expectedSha256) {
      return
    }
    const digest = hash.digest('hex')
    if (digest !== expectedSha256) {
      throw new Error(
        `Attachment '${request.attachmentId}' SHA-256 mismatch (expected ${expectedSha256}, got ${digest}).`
      )
    }
  }

  const chunks: AsyncIterable<PeerAttachmentChunk> = {
    async *[Symbol.asyncIterator]() {
      const streamCancel = createCancellationBridge(request.cancellation)
      const hash = hashEnabled ? createHash('sha256') : null
      try {
        streamCancel.throwIfCancelled()
        if (totalToTransfer === 0) {
          verifyDigest(hash)
          request.onProgress?.({
            attachmentId: request.attachmentId,
            transferredBytes: 0,
            totalBytes: 0
          })
          yield { offset: startOffset, bytes: new Uint8Array(0), eof: true }
          return
        }
        let cursor = startOffset
        let transferred = 0
        if (firstBytes && firstBytes.byteLength > 0) {
          const slice =
            firstBytes.byteLength > totalToTransfer
              ? firstBytes.subarray(0, totalToTransfer)
              : firstBytes
          cursor += slice.byteLength
          transferred += slice.byteLength
          hash?.update(slice)
          const eof = cursor >= endOffset
          if (eof) {
            verifyDigest(hash)
          }
          request.onProgress?.({
            attachmentId: request.attachmentId,
            transferredBytes: transferred,
            totalBytes: totalToTransfer
          })
          yield { offset: startOffset, bytes: slice, eof }
        }
        while (cursor < endOffset) {
          streamCancel.throwIfCancelled()
          const reply = attachmentTextChunkSchema.parse(
            await config.call(
              request.peer,
              'agentSessionAttachment.readTextChunk',
              {
                path: request.attachmentId,
                offset: cursor,
                length: Math.min(chunkSize, endOffset - cursor),
                expectedSnapshot: snapshot
              },
              { signal: streamCancel.signal, timeoutMs: config.timeoutMs }
            )
          )
          streamCancel.throwIfCancelled()
          if (reply.snapshot !== snapshot || reply.size !== size) {
            throw new Error('Attachment changed while it was downloading.')
          }
          const decoded = Buffer.from(reply.contentBase64, 'base64')
          if (
            decoded.byteLength !== reply.bytesRead ||
            (decoded.byteLength === 0 && cursor < endOffset)
          ) {
            throw new Error('Peer returned an incomplete attachment chunk reply.')
          }
          const chunkOffset = cursor
          const bytes = new Uint8Array(decoded.buffer, decoded.byteOffset, decoded.byteLength)
          cursor += bytes.byteLength
          transferred += bytes.byteLength
          hash?.update(bytes)
          const eof = cursor >= endOffset
          if (eof) {
            verifyDigest(hash)
          }
          request.onProgress?.({
            attachmentId: request.attachmentId,
            transferredBytes: transferred,
            totalBytes: totalToTransfer
          })
          yield { offset: chunkOffset, bytes, eof }
        }
      } finally {
        streamCancel.dispose()
      }
    }
  }
  return { descriptor, chunks }
}

export async function downloadPeerAttachment(
  config: DownloadConfig,
  request: PeerAttachmentDownloadRequest
): Promise<PeerAttachmentDownloadResult> {
  const stream = await streamPeerAttachment(config, request)
  const parts: Buffer[] = []
  let totalBytes = 0
  for await (const chunk of stream.chunks) {
    totalBytes += chunk.bytes.byteLength
    if (totalBytes > config.maxBytes) {
      throw new Error(
        `Attachment '${request.attachmentId}' exceeded the ${config.maxBytes}-byte download limit.`
      )
    }
    if (chunk.bytes.byteLength > 0) {
      parts.push(Buffer.from(chunk.bytes.buffer, chunk.bytes.byteOffset, chunk.bytes.byteLength))
    }
  }
  const merged = Buffer.concat(parts)
  const bytes = new Uint8Array(merged.buffer, merged.byteOffset, merged.byteLength)
  const isFullFile =
    (request.range?.offset ?? 0) === 0 && bytes.byteLength === stream.descriptor.byteLength
  const sha256Hex = isFullFile ? createHash('sha256').update(bytes).digest('hex') : undefined
  return {
    descriptor: { ...stream.descriptor, ...(sha256Hex ? { sha256Hex } : {}) },
    bytes
  }
}
