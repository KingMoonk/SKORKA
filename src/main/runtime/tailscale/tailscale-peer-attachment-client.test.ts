import { createHash } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { AGENT_SESSION_ATTACHMENT_MAX_BYTES } from '../../../shared/agent-session/agent-session-attachments'
import type { PairedRuntimeConnection } from '../../../shared/remote-runtime/pairing/paired-runtime-connection'
import {
  createPeerAttachmentCancellationFromAbortSignal,
  createTailscalePeerAttachmentClient,
  type PeerAttachmentRpcCaller
} from './tailscale-peer-attachment-client'

const PEER: PairedRuntimeConnection = {
  endpoint: 'ws://100.64.0.20:45123',
  hostPublicKeyB64: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
  credential: { kind: 'token', deviceToken: 'tok-1' }
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function rpcParams(params: unknown): Record<string, unknown> {
  if (typeof params !== 'object' || params === null || Array.isArray(params)) {
    return {}
  }
  return Object.fromEntries(Object.entries(params))
}

describe('tailscale-peer-attachment-client', () => {
  it('uploads chunked AsyncIterable data, tracks progress, computes SHA-256, and downloads in snapshot-pinned ranges', async () => {
    const uploads = new Map<string, { name: string; chunks: Buffer[] }>()
    const committed = new Map<string, { bytes: Buffer; snapshot: string }>()
    const methodsCalled: string[] = []

    const call: PeerAttachmentRpcCaller = vi.fn(async (_peer, method, params) => {
      methodsCalled.push(method)
      const record = rpcParams(params)
      switch (method) {
        case 'agentSessionAttachment.uploadStart': {
          const uploadId = 'upload-1'
          uploads.set(uploadId, { name: String(record.name), chunks: [] })
          return { uploadId }
        }
        case 'agentSessionAttachment.uploadAppend': {
          const uploadId = String(record.uploadId)
          const buf = Buffer.from(String(record.contentBase64), 'base64')
          uploads.get(uploadId)?.chunks.push(buf)
          return { ok: true }
        }
        case 'agentSessionAttachment.uploadCommit': {
          const uploadId = String(record.uploadId)
          const entry = uploads.get(uploadId)!
          const bytes = Buffer.concat(entry.chunks)
          const path = `/attachments/${uploadId}/${entry.name}`
          committed.set(path, { bytes, snapshot: sha256Hex(bytes) })
          return { path, name: entry.name, byteLength: bytes.byteLength }
        }
        case 'agentSessionAttachment.readTextChunk': {
          const path = String(record.path)
          const stored = committed.get(path)
          if (!stored) {
            throw Object.assign(new Error('not found'), { code: 'ENOENT' })
          }
          const offset = Number(record.offset)
          const length = Number(record.length)
          const slice = stored.bytes.subarray(
            offset,
            Math.min(stored.bytes.byteLength, offset + length)
          )
          return {
            snapshot: stored.snapshot,
            size: stored.bytes.byteLength,
            contentBase64: slice.toString('base64'),
            bytesRead: slice.byteLength,
            eof: offset + slice.byteLength >= stored.bytes.byteLength
          }
        }
        default:
          throw new Error(`Unexpected method: ${method}`)
      }
    })

    const client = createTailscalePeerAttachmentClient({
      call,
      defaultSessionId: 'session-42'
    })

    const payload = Buffer.from('0123456789abcdef'.repeat(4), 'utf8')
    const expectedDigest = sha256Hex(payload)
    const uploadProgress: number[] = []

    async function* unevenSource(): AsyncGenerator<Uint8Array> {
      yield payload.subarray(0, 7)
      yield payload.subarray(7, 35)
      yield payload.subarray(35)
    }

    const uploaded = await client.uploadAttachment({
      peer: PEER,
      descriptor: {
        name: 'diagram.png',
        mimeType: 'image/png',
        byteLength: payload.byteLength,
        sha256Hex: expectedDigest,
        kind: 'image'
      },
      source: unevenSource(),
      chunkByteLength: 20,
      onProgress: (p) => uploadProgress.push(p.transferredBytes)
    })

    expect(uploaded.descriptor).toEqual({
      attachmentId: '/attachments/upload-1/diagram.png',
      name: 'diagram.png',
      mimeType: 'image/png',
      byteLength: payload.byteLength,
      sha256Hex: expectedDigest,
      kind: 'image'
    })
    expect(uploadProgress).toEqual([0, 20, 40, 60, 64])
    expect(methodsCalled.filter((m) => m === 'agentSessionAttachment.uploadAppend')).toHaveLength(4)

    // Stat existing and missing attachments.
    const stat = await client.statAttachment(PEER, uploaded.descriptor.attachmentId)
    expect(stat).toMatchObject({
      attachmentId: '/attachments/upload-1/diagram.png',
      name: 'diagram.png',
      mimeType: 'image/png',
      kind: 'image',
      byteLength: 64
    })
    expect(await client.statAttachment(PEER, '/attachments/missing/file.png')).toBeNull()

    // Range read.
    const ranged = await client.readAttachmentRange({
      peer: PEER,
      attachmentId: uploaded.descriptor.attachmentId,
      range: { offset: 10, length: 12 }
    })
    expect(Buffer.from(ranged.chunk.bytes).toString('utf8')).toBe(
      payload.subarray(10, 22).toString('utf8')
    )
    expect(ranged.chunk.eof).toBe(false)

    // Full download with SHA-256 verification and progress.
    const downloadProgress: number[] = []
    const downloaded = await client.downloadAttachment({
      peer: PEER,
      attachmentId: uploaded.descriptor.attachmentId,
      chunkByteLength: 25,
      expectedSha256Hex: expectedDigest,
      onProgress: (p) => downloadProgress.push(p.transferredBytes)
    })
    expect(Buffer.from(downloaded.bytes).equals(payload)).toBe(true)
    expect(downloaded.descriptor.sha256Hex).toBe(expectedDigest)
    expect(downloadProgress).toEqual([25, 50, 64])
  })

  it('enforces the 50 MiB limit and aborts uploads on SHA-256 mismatch or AbortSignal cancellation', async () => {
    const abortedUploads: string[] = []
    let appendCount = 0
    const abortController = new AbortController()

    const call: PeerAttachmentRpcCaller = vi.fn(async (_peer, method, params) => {
      const record = rpcParams(params)
      if (method === 'agentSessionAttachment.uploadStart') {
        return { uploadId: `up-${abortedUploads.length + 1}` }
      }
      if (method === 'agentSessionAttachment.uploadAppend') {
        appendCount += 1
        if (appendCount === 2) {
          abortController.abort()
        }
        return { ok: true }
      }
      if (method === 'agentSessionAttachment.uploadAbort') {
        abortedUploads.push(String(record.uploadId))
        return { ok: true }
      }
      return { path: '/x', name: 'x', byteLength: 0 }
    })

    const client = createTailscalePeerAttachmentClient({ call })

    // 50 MiB ceiling rejected before calling uploadStart.
    await expect(
      client.uploadAttachment({
        peer: PEER,
        descriptor: {
          name: 'huge.bin',
          mimeType: 'application/octet-stream',
          byteLength: AGENT_SESSION_ATTACHMENT_MAX_BYTES + 1,
          kind: 'file'
        },
        source: new Uint8Array(0)
      })
    ).rejects.toThrow(/limit/)
    expect(call).not.toHaveBeenCalled()

    // SHA-256 mismatch triggers uploadAbort and never commits.
    await expect(
      client.uploadAttachment({
        peer: PEER,
        descriptor: {
          name: 'bad-digest.txt',
          mimeType: 'text/plain',
          byteLength: 5,
          sha256Hex: '0'.repeat(64),
          kind: 'file'
        },
        source: Buffer.from('hello')
      })
    ).rejects.toThrow(/SHA-256 mismatch/)
    expect(abortedUploads).toEqual(['up-1'])

    // AbortSignal cancellation aborts cleanly.
    await expect(
      client.uploadAttachment({
        peer: PEER,
        descriptor: {
          name: 'cancelled.bin',
          mimeType: 'application/octet-stream',
          byteLength: 30,
          kind: 'file'
        },
        source: new Uint8Array(30),
        chunkByteLength: 10,
        cancellation: createPeerAttachmentCancellationFromAbortSignal(abortController.signal)
      })
    ).rejects.toThrow(/cancelled/i)
    expect(abortedUploads).toEqual(['up-1', 'up-2'])
  })
})
