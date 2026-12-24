import {
  createServer,
  type IncomingMessage,
  type Server as HttpServer,
  type ServerResponse
} from 'node:http'
import { join } from 'node:path'
import { isValidPeerMediaSegment } from '../../../shared/plugins/media/peer-media-url'
import type { AgentSessionAttachmentStore } from '../../native-chat/agent-session-attachments/agent-session-attachment-store'
import {
  createCommittedAttachmentMediaResponse,
  type StagedPeerMedia
} from '../../plugins/media/peer-media-protocol'
import type { PeerSlidingWindowRateLimiter } from '../../security/peer-messaging'
import {
  admitSocketPeer,
  headerValue,
  writeJson,
  writeWebResponseToNode,
  type AdmittedPeerSender,
  type PeerHttpAdmissionDeps
} from './peer-messaging-http-admission'
import { handlePeerDeliverRoute, handlePeerUploadRoute } from './peer-messaging-http-routes'

export type { AdmittedPeerSender } from './peer-messaging-http-admission'

export const PEER_MESSAGING_ROUTE_PREFIX = '/peer-messaging'
const UPLOAD_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export type InboundPeerMessageEvent = Readonly<{
  messageId: string
  receivedAtIso: string
  sender: AdmittedPeerSender
  text: string
  subject?: string
  targetSessionId?: string
  attachments: readonly StagedPeerMedia[]
  sessionDelivery?: {
    delivered: boolean
    delivery: 'steered' | 'queued' | 'refused'
    clientMessageId?: string
    reason?: string
  }
}>

export type PeerMessagingHttpOptions = PeerHttpAdmissionDeps & {
  getAttachmentStore: () => AgentSessionAttachmentStore | null
  rateLimiter: PeerSlidingWindowRateLimiter
  deliverToSession?: (input: {
    sessionId: string
    text: string
    attachments: readonly string[]
    sender: AdmittedPeerSender
    operationId?: string
  }) => Promise<{
    delivered: boolean
    delivery: 'steered' | 'queued' | 'refused'
    clientMessageId?: string
    reason?: string
  }>
  onMessageReceived?: (event: InboundPeerMessageEvent) => void | Promise<void>
}

export type PeerMessagingHttpRouteHandler = (
  req: IncomingMessage,
  res: ServerResponse
) => Promise<boolean>

/** Handles `/peer-messaging/*` routes on an existing HTTP server without touching E2EE/WS auth. */
export function createPeerMessagingHttpHandler(
  options: PeerMessagingHttpOptions
): PeerMessagingHttpRouteHandler {
  return async (req, res) => {
    const parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1')
    const pathname = parsedUrl.pathname
    if (
      pathname !== PEER_MESSAGING_ROUTE_PREFIX &&
      !pathname.startsWith(`${PEER_MESSAGING_ROUTE_PREFIX}/`)
    ) {
      return false
    }

    const admission = await admitSocketPeer(
      req,
      options,
      pathname === `${PEER_MESSAGING_ROUTE_PREFIX}/upload`
        ? 'file'
        : pathname === `${PEER_MESSAGING_ROUTE_PREFIX}/deliver`
          ? 'message'
          : 'other'
    )
    if (!admission.ok) {
      writeJson(res, admission.status, { ok: false, error: admission.reason })
      return true
    }
    const { sender } = admission
    const method = (req.method ?? 'GET').toUpperCase()

    if (pathname === `${PEER_MESSAGING_ROUTE_PREFIX}/health`) {
      if (method !== 'GET' && method !== 'HEAD') {
        writeJson(res, 405, { ok: false, error: 'method not allowed' })
      } else {
        writeJson(res, 200, {
          ok: true,
          service: 'orca-peer-messaging',
          version: 1,
          peer: {
            login: sender.login,
            nodeId: sender.nodeId ?? null,
            dnsName: sender.dnsName ?? null,
            verifiedBy: sender.verifiedBy
          }
        })
      }
      return true
    }

    if (pathname === `${PEER_MESSAGING_ROUTE_PREFIX}/upload`) {
      if (method !== 'POST') {
        writeJson(res, 405, { ok: false, error: 'method not allowed' })
      } else {
        await handlePeerUploadRoute(req, res, parsedUrl, sender, options)
      }
      return true
    }

    const mediaPrefix = `${PEER_MESSAGING_ROUTE_PREFIX}/media/`
    if (pathname.startsWith(mediaPrefix)) {
      if (method !== 'GET' && method !== 'HEAD') {
        writeJson(res, 405, { ok: false, error: 'method not allowed' })
        return true
      }
      const store = options.getAttachmentStore()
      if (!store) {
        writeJson(res, 503, { ok: false, error: 'attachment store unavailable' })
        return true
      }
      const segments = pathname.slice(mediaPrefix.length).split('/')
      if (segments.length !== 2) {
        writeJson(res, 403, { ok: false, error: 'invalid media path' })
        return true
      }
      const [rawUploadId, rawName] = segments
      let decodedName: string
      try {
        decodedName = decodeURIComponent(rawName ?? '')
      } catch {
        writeJson(res, 400, { ok: false, error: 'malformed media filename' })
        return true
      }
      if (
        !rawUploadId ||
        !UPLOAD_ID_RE.test(rawUploadId) ||
        !isValidPeerMediaSegment(decodedName)
      ) {
        writeJson(res, 403, { ok: false, error: 'invalid media attachment reference' })
        return true
      }
      const candidatePath = join(store.rootDir, rawUploadId.toLowerCase(), decodedName)
      const controller = new AbortController()
      res.once('close', () => {
        if (!res.writableFinished) {
          controller.abort()
        }
      })
      const webHeaders = new Headers()
      const range = headerValue(req, 'range')
      if (range) {
        webHeaders.set('range', range)
      }
      const webRequest = new Request(`http://127.0.0.1${pathname}`, {
        method,
        headers: webHeaders,
        signal: controller.signal
      })
      const webResponse = await createCommittedAttachmentMediaResponse(
        webRequest,
        store.rootDir,
        candidatePath
      )
      await writeWebResponseToNode(webResponse, res, method === 'HEAD')
      return true
    }

    if (pathname === `${PEER_MESSAGING_ROUTE_PREFIX}/deliver`) {
      if (method !== 'POST') {
        writeJson(res, 405, { ok: false, error: 'method not allowed' })
      } else {
        await handlePeerDeliverRoute(req, res, sender, options)
      }
      return true
    }

    writeJson(res, 404, { ok: false, error: 'unknown peer-messaging route' })
    return true
  }
}

export function createPeerMessagingHttpServer(options: PeerMessagingHttpOptions): HttpServer {
  return servePeerMessagingRoutes(createPeerMessagingHttpHandler(options))
}

/** An HTTP server that answers the peer-messaging routes and nothing else. */
export function servePeerMessagingRoutes(handler: PeerMessagingHttpRouteHandler): HttpServer {
  return createServer((req, res) => {
    void handler(req, res)
      .then((handled) => {
        if (!handled && !res.writableEnded) {
          writeJson(res, 404, { ok: false, error: 'not found' })
        }
      })
      .catch(() => {
        if (!res.writableEnded) {
          writeJson(res, 500, { ok: false, error: 'internal error' })
        }
      })
  })
}
