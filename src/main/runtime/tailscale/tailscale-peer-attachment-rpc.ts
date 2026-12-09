import type {
  AgentSessionAttachmentUploadCommitResult,
  AgentSessionAttachmentUploadStartResult
} from '../../../shared/agent-session/agent-session-attachments'
import type {
  PeerAttachmentCancellation,
  PeerAttachmentKind,
  PeerAttachmentTransferDescriptor
} from '../../../shared/remote-runtime/transport'

const SHA256_HEX_RE = /^[a-f0-9]{64}$/i

const MIME_BY_EXTENSION: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  '.avif': 'image/avif',
  '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.json': 'application/json',
  '.csv': 'text/csv'
}

export function createPeerAttachmentCancellationFromAbortSignal(
  signal?: AbortSignal
): PeerAttachmentCancellation | undefined {
  if (!signal) {
    return undefined
  }
  return {
    get cancelled() {
      return signal.aborted
    },
    onCancel(listener) {
      if (signal.aborted) {
        listener()
        return () => {}
      }
      signal.addEventListener('abort', listener, { once: true })
      return () => {
        signal.removeEventListener('abort', listener)
      }
    }
  }
}

function createAbortError(): Error {
  const error = new Error('Peer attachment transfer was cancelled.')
  error.name = 'AbortError'
  return error
}

export function createCancellationBridge(cancellation?: PeerAttachmentCancellation): {
  signal: AbortSignal
  throwIfCancelled: () => void
  dispose: () => void
} {
  const controller = new AbortController()
  let unsubscribe: (() => void) | undefined
  if (cancellation?.cancelled) {
    controller.abort(createAbortError())
  } else if (cancellation?.onCancel) {
    unsubscribe = cancellation.onCancel(() => {
      if (!controller.signal.aborted) {
        controller.abort(createAbortError())
      }
    })
  }
  return {
    signal: controller.signal,
    throwIfCancelled() {
      if (cancellation?.cancelled || controller.signal.aborted) {
        throw createAbortError()
      }
    },
    dispose() {
      unsubscribe?.()
      unsubscribe = undefined
    }
  }
}

export function buildDescriptorFromPath(
  attachmentId: string,
  byteLength: number,
  sha256Hex?: string
): PeerAttachmentTransferDescriptor {
  const name = attachmentId.split(/[\\/]/).findLast((segment) => segment.length > 0) ?? 'attachment'
  const dotIndex = name.lastIndexOf('.')
  const mimeType =
    dotIndex > 0
      ? (MIME_BY_EXTENSION[name.slice(dotIndex).toLowerCase()] ?? 'application/octet-stream')
      : 'application/octet-stream'
  const kind: PeerAttachmentKind = mimeType.startsWith('image/')
    ? 'image'
    : mimeType.startsWith('video/')
      ? 'video'
      : mimeType.startsWith('audio/')
        ? 'audio'
        : mimeType === 'application/pdf'
          ? 'pdf'
          : 'file'
  return {
    attachmentId,
    name,
    mimeType,
    byteLength,
    ...(sha256Hex ? { sha256Hex } : {}),
    kind
  }
}

export function normalizeExpectedSha256(expected: string | undefined): string | undefined {
  if (expected === undefined) {
    return undefined
  }
  const trimmed = expected.trim().toLowerCase()
  if (!SHA256_HEX_RE.test(trimmed)) {
    throw new Error('Expected SHA-256 digest must be a 64-character hexadecimal string.')
  }
  return trimmed
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readTrimmedString(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key]
  if (typeof value !== 'string') {
    return undefined
  }
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

export function isAttachmentNotFoundError(error: unknown): boolean {
  if (!isRecord(error)) {
    return false
  }
  if (error.code === 'ENOENT' || error.code === 'not_found') {
    return true
  }
  return (
    typeof error.message === 'string' &&
    /\b(?:enoent|not[\s_-]?found|no such file)\b/i.test(error.message)
  )
}

export function parseUploadStartResult(raw: unknown): AgentSessionAttachmentUploadStartResult {
  if (!isRecord(raw)) {
    throw new Error('Peer returned an invalid attachment uploadStart response.')
  }
  const uploadId = readTrimmedString(raw, 'uploadId')
  if (!uploadId) {
    throw new Error('Peer returned an invalid attachment uploadStart response.')
  }
  return { uploadId }
}

export function parseUploadCommitResult(
  raw: unknown,
  fallback: { name: string; byteLength: number }
): AgentSessionAttachmentUploadCommitResult {
  if (!isRecord(raw)) {
    throw new Error('Peer returned an invalid attachment uploadCommit response.')
  }
  const path = readTrimmedString(raw, 'path')
  if (!path) {
    throw new Error('Peer returned an invalid attachment uploadCommit response.')
  }
  const name = readTrimmedString(raw, 'name')
  return {
    path,
    name: name ?? fallback.name,
    byteLength:
      typeof raw.byteLength === 'number' && Number.isSafeInteger(raw.byteLength)
        ? raw.byteLength
        : fallback.byteLength
  }
}

export async function* iterateFixedSizeChunks(
  source: Uint8Array<ArrayBufferLike> | AsyncIterable<Uint8Array<ArrayBufferLike>>,
  maxChunkBytes: number
): AsyncGenerator<Uint8Array<ArrayBufferLike>> {
  if (source instanceof Uint8Array) {
    for (let offset = 0; offset < source.byteLength; offset += maxChunkBytes) {
      yield source.subarray(offset, Math.min(source.byteLength, offset + maxChunkBytes))
    }
    return
  }
  const staged = Buffer.allocUnsafe(maxChunkBytes)
  let stagedLength = 0
  for await (const incoming of source) {
    if (incoming.byteLength === 0) {
      continue
    }
    const piece = Buffer.from(incoming.buffer, incoming.byteOffset, incoming.byteLength)
    let readOffset = 0
    while (readOffset < piece.byteLength) {
      if (stagedLength === 0 && piece.byteLength - readOffset >= maxChunkBytes) {
        yield piece.subarray(readOffset, readOffset + maxChunkBytes)
        readOffset += maxChunkBytes
        continue
      }
      const toCopy = Math.min(maxChunkBytes - stagedLength, piece.byteLength - readOffset)
      piece.copy(staged, stagedLength, readOffset, readOffset + toCopy)
      stagedLength += toCopy
      readOffset += toCopy
      if (stagedLength === maxChunkBytes) {
        yield Buffer.from(staged)
        stagedLength = 0
      }
    }
  }
  if (stagedLength > 0) {
    yield Buffer.from(staged.subarray(0, stagedLength))
  }
}
