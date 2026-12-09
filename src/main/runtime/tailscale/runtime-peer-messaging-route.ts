import { getAgentSessionAttachmentStore } from '../../native-chat/agent-session-attachments/agent-session-attachment-store-registry'
import {
  deliverExternalToStructuredSession,
  publishInboundPeerMessage
} from '../../plugins/workers/host-api/plugin-host-peer-messaging-service'
import {
  createPeerMessagingSecurityContext,
  getActivePeerMessagingSecurity,
  setActivePeerMessagingSecurity
} from '../../security/peer-messaging'
import {
  createPeerMessagingHttpHandler,
  type PeerMessagingHttpRouteHandler
} from './peer-messaging-http'

/** Creates the runtime HTTP server's isolated `/peer-messaging/*` route handler. */
export function createRuntimePeerMessagingRouteHandler(
  userDataPath: string
): PeerMessagingHttpRouteHandler {
  let peerSecurity = getActivePeerMessagingSecurity()
  if (!peerSecurity) {
    peerSecurity = createPeerMessagingSecurityContext({ userDataPath })
    setActivePeerMessagingSecurity(peerSecurity)
  }
  return createPeerMessagingHttpHandler({
    getAttachmentStore: getAgentSessionAttachmentStore,
    policy: peerSecurity.policy,
    rateLimiter: peerSecurity.rateLimiter,
    audit: peerSecurity.audit,
    requestApproval: peerSecurity.requestApproval,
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
            dnsName: input.sender.dnsName
          },
          verifiedBy: input.sender.verifiedBy,
          operationId: input.operationId
        },
        { security: peerSecurity }
      ),
    onMessageReceived: (event) => {
      publishInboundPeerMessage(event)
    }
  })
}
