import { getAgentSessionAttachmentStore } from '../../native-chat/agent-session-attachments/agent-session-attachment-store-registry'
import {
  deliverExternalToStructuredSession,
  publishInboundPeerMessage
} from '../../plugins/workers/host-api/plugin-host-peer-messaging-service'
import {
  ensurePeerMessagingSecurityContext,
  getActivePeerMessagingSecurity,
  type PeerApprovalRequest
} from '../../security/peer-messaging'
import {
  createPeerMessagingHttpHandler,
  type PeerMessagingHttpRouteHandler
} from './peer-messaging-http'

/** Creates the runtime HTTP server's isolated `/peer-messaging/*` route handler. */
export function createRuntimePeerMessagingRouteHandler(
  userDataPath: string
): PeerMessagingHttpRouteHandler {
  let handlerPromise: Promise<PeerMessagingHttpRouteHandler> | null = null
  return async (req, res) => {
    handlerPromise ??= createHandler(userDataPath)
    return (await handlerPromise)(req, res)
  }
}

async function createHandler(userDataPath: string): Promise<PeerMessagingHttpRouteHandler> {
  const peerSecurity = await ensurePeerMessagingSecurityContext({ userDataPath })
  const requestApproval = (request: PeerApprovalRequest) =>
    getActivePeerMessagingSecurity()?.requestApproval?.(request) ??
    Promise.resolve({ approved: false })
  return createPeerMessagingHttpHandler({
    getAttachmentStore: getAgentSessionAttachmentStore,
    policy: peerSecurity.policy,
    rateLimiter: peerSecurity.rateLimiter,
    audit: peerSecurity.audit,
    approvals: peerSecurity.approvals,
    requestApproval,
    deliverToSession: (input) =>
      deliverExternalToStructuredSession(
        {
          sessionId: input.sessionId,
          text: input.text,
          attachments: input.attachments,
          sender: {
            login: input.sender.login,
            displayName: input.sender.displayName,
            nodeId: input.sender.nodeId,
            dnsName: input.sender.dnsName,
            tags: input.sender.tags
          },
          verifiedBy: input.sender.verifiedBy,
          operationId: input.operationId
        },
        { security: getActivePeerMessagingSecurity() ?? peerSecurity }
      ),
    onMessageReceived: (event) => {
      publishInboundPeerMessage(event)
    }
  })
}
