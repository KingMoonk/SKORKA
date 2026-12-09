import { randomUUID } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  AGENT_SESSION_ATTACHMENT_MAX_BYTES,
  sanitizeAgentSessionAttachmentName
} from '../../../shared/agent-session/agent-session-attachments'
import { readStoreAttachment } from '../../native-chat/agent-session-attachments/agent-session-attachment-committed'
import {
  resolvePeerMediaAttachment,
  type StagedPeerMedia
} from '../../plugins/media/peer-media-protocol'
import {
  headerValue,
  readBoundedJsonBody,
  writeJson,
  type AdmittedPeerSender
} from './peer-messaging-http-admission'
import type { InboundPeerMessageEvent, PeerMessagingHttpOptions } from './peer-messaging-http'

const MAX_DELIVER_BODY_BYTES = 256 * 1024

function bufferChunk(chunk: unknown): Buffer {
  if (typeof chunk === 'string') {
    return Buffer.from(chunk, 'utf8')
  }
  if (Buffer.isBuffer(chunk)) {
    return chunk
  }
  if (chunk instanceof Uint8Array) {
    return Buffer.from(chunk)
  }
  throw new Error('peer attachment upload chunk was not bytes')
}

export async function handlePeerUploadRoute(
  req: IncomingMessage,
  res: ServerResponse,
  parsedUrl: URL,
  sender: AdmittedPeerSender,
  options: PeerMessagingHttpOptions
): Promise<void> {
  const limit = options.rateLimiter.consumeAttachments(sender.login, 1)
  if (!limit.allowed) {
    await options.audit.record({
      direction: 'inbound',
      peerLogin: sender.login,
      peerNode: sender.nodeId,
      peerDnsName: sender.dnsName,
      decision: 'rate_limited',
      reason: limit.reason
    })
    writeJson(
      res,
      429,
      { ok: false, error: limit.reason, retryAfterMs: limit.retryAfterMs },
      { 'Retry-After': String(Math.ceil(limit.retryAfterMs / 1000)) }
    )
    return
  }
  const store = options.getAttachmentStore()
  if (!store) {
    writeJson(res, 503, { ok: false, error: 'attachment store unavailable' })
    return
  }
  const requestedName =
    headerValue(req, 'x-orca-attachment-name') ?? parsedUrl.searchParams.get('name') ?? 'attachment'
  const safeName = sanitizeAgentSessionAttachmentName(requestedName)
  const declaredLength = Number(headerValue(req, 'content-length') ?? '')
  if (Number.isFinite(declaredLength) && declaredLength > AGENT_SESSION_ATTACHMENT_MAX_BYTES) {
    writeJson(res, 413, { ok: false, error: 'attachment exceeds 50 MiB limit' })
    return
  }

  let tooLarge = false
  try {
    const committedPath = await store.storeWith(safeName, async (partPath) => {
      const writer = createWriteStream(partPath, { flags: 'wx' })
      let totalBytes = 0
      try {
        for await (const chunk of req) {
          const buf = bufferChunk(chunk)
          totalBytes += buf.byteLength
          if (totalBytes > AGENT_SESSION_ATTACHMENT_MAX_BYTES) {
            tooLarge = true
            throw new Error('attachment exceeds 50 MiB limit')
          }
          if (!writer.write(buf)) {
            await new Promise<void>((resolve, reject) => {
              writer.once('drain', resolve)
              writer.once('error', reject)
            })
          }
        }
        await new Promise<void>((resolve, reject) => {
          writer.end((error?: Error | null) => (error ? reject(error) : resolve()))
        })
      } catch (error) {
        writer.destroy()
        throw error
      }
    })
    const staged = await resolvePeerMediaAttachment(store, committedPath)
    await options.audit.record({
      direction: 'inbound',
      peerLogin: sender.login,
      peerNode: sender.nodeId,
      peerDnsName: sender.dnsName,
      decision: 'uploaded',
      attachmentCount: 1,
      attachmentNames: [staged.name]
    })
    writeJson(res, 201, { ok: true, ...staged })
  } catch (error) {
    writeJson(res, tooLarge ? 413 : 400, {
      ok: false,
      error: error instanceof Error ? error.message : 'upload failed'
    })
  }
}

export async function handlePeerDeliverRoute(
  req: IncomingMessage,
  res: ServerResponse,
  sender: AdmittedPeerSender,
  options: PeerMessagingHttpOptions
): Promise<void> {
  const limit = options.rateLimiter.consumeMessage(sender.login, 1)
  if (!limit.allowed) {
    await options.audit.record({
      direction: 'inbound',
      peerLogin: sender.login,
      peerNode: sender.nodeId,
      peerDnsName: sender.dnsName,
      decision: 'rate_limited',
      reason: limit.reason
    })
    writeJson(
      res,
      429,
      { ok: false, error: limit.reason, retryAfterMs: limit.retryAfterMs },
      { 'Retry-After': String(Math.ceil(limit.retryAfterMs / 1000)) }
    )
    return
  }
  const parsedBody = await readBoundedJsonBody(req, MAX_DELIVER_BODY_BYTES)
  if (!parsedBody.ok) {
    writeJson(res, parsedBody.status, { ok: false, error: parsedBody.error })
    return
  }
  const body = parsedBody.value
  const text = typeof body.text === 'string' ? body.text : ''
  if (text.trim().length === 0 && !Array.isArray(body.attachments)) {
    writeJson(res, 400, { ok: false, error: 'deliver requires non-empty text or attachments' })
    return
  }
  const subject =
    typeof body.subject === 'string' && body.subject.trim() ? body.subject.trim() : undefined
  const targetSessionId =
    typeof body.targetSessionId === 'string' && body.targetSessionId.trim()
      ? body.targetSessionId.trim()
      : undefined
  const messageId =
    typeof body.messageId === 'string' && body.messageId.trim()
      ? body.messageId.trim()
      : randomUUID()
  const rawAttachments = Array.isArray(body.attachments)
    ? body.attachments.filter((item): item is string => typeof item === 'string')
    : []

  const validatedAttachments: StagedPeerMedia[] = []
  if (rawAttachments.length > 0) {
    const store = options.getAttachmentStore()
    if (!store) {
      writeJson(res, 503, { ok: false, error: 'attachment store unavailable' })
      return
    }
    for (const attachmentPath of rawAttachments) {
      const checked = await Promise.resolve(readStoreAttachment(store.rootDir, attachmentPath))
      if (checked.kind !== 'ok') {
        await options.audit.record({
          direction: 'inbound',
          peerLogin: sender.login,
          peerNode: sender.nodeId,
          peerDnsName: sender.dnsName,
          targetSession: targetSessionId,
          decision: 'denied',
          reason: `invalid-attachment:${checked.kind}`,
          messagePreview: text
        })
        writeJson(res, 400, { ok: false, error: `invalid attachment path (${checked.kind})` })
        return
      }
      validatedAttachments.push(await resolvePeerMediaAttachment(store, attachmentPath))
    }
  }

  let sessionDelivery: InboundPeerMessageEvent['sessionDelivery']
  if (targetSessionId && options.deliverToSession) {
    sessionDelivery = await options.deliverToSession({
      sessionId: targetSessionId,
      text,
      attachments: validatedAttachments.map((item) => item.path),
      sender,
      operationId: messageId
    })
  }

  const event: InboundPeerMessageEvent = {
    messageId,
    receivedAtIso: new Date().toISOString(),
    sender,
    text,
    ...(subject ? { subject } : {}),
    ...(targetSessionId ? { targetSessionId } : {}),
    attachments: validatedAttachments,
    ...(sessionDelivery ? { sessionDelivery } : {})
  }

  await options.audit.record({
    direction: 'inbound',
    peerLogin: sender.login,
    peerNode: sender.nodeId,
    peerDnsName: sender.dnsName,
    targetSession: targetSessionId,
    decision: sessionDelivery ? sessionDelivery.delivery : 'inbox',
    reason: sessionDelivery?.reason,
    attachmentCount: validatedAttachments.length,
    attachmentNames: validatedAttachments.map((item) => item.name),
    messagePreview: text
  })

  await options.onMessageReceived?.(event)
  writeJson(res, 200, {
    ok: true,
    messageId,
    delivery: sessionDelivery?.delivery ?? 'inbox',
    ...(sessionDelivery?.clientMessageId
      ? { clientMessageId: sessionDelivery.clientMessageId }
      : {}),
    attachmentCount: validatedAttachments.length
  })
}
