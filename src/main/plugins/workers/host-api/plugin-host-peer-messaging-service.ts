import {
  createInitialRemoteTransportStatus,
  type RemoteTransportStatus,
  type TailnetPeerIdentity
} from '../../../../shared/remote-runtime/transport'
import { getAgentSessionAttachmentStore } from '../../../native-chat/agent-session-attachments/agent-session-attachment-store-registry'
import type { AgentSessionAttachmentStore } from '../../../native-chat/agent-session-attachments/agent-session-attachment-store'
import {
  getActiveTailscaleTransport,
  type InboundPeerMessageEvent
} from '../../../runtime/tailscale'
import {
  getActivePeerMessagingSecurity,
  type PeerApprovalDecision,
  type PeerApprovalRequest,
  type PeerMessagingSecurityContext
} from '../../../security/peer-messaging'
import {
  resolvePeerMediaAttachment,
  stageLocalFileIntoAttachmentStore,
  type StagedPeerMedia
} from '../../media/peer-media-protocol'
import {
  deliverExternalToStructuredSession,
  listActiveStructuredSessions,
  type ActiveStructuredSessionSummary,
  type ExternalSessionDeliveryInput,
  type ExternalSessionDeliveryResult
} from './plugin-host-external-delivery'
import {
  sendPeerMessageOverTailnet,
  type PeerSendInput,
  type PeerSendResult
} from './plugin-host-peer-send'

export {
  deliverExternalToStructuredSession,
  listActiveStructuredSessions,
  type ActiveStructuredSessionSummary,
  type ExternalSessionDeliveryInput,
  type ExternalSessionDeliveryResult
} from './plugin-host-external-delivery'
export type { PeerSendInput, PeerSendResult, PeerSendTarget } from './plugin-host-peer-send'

export type PluginPeerMessagingServices = {
  getTailnetStatus(): Promise<RemoteTransportStatus>
  listTailnetPeers(): Promise<readonly TailnetPeerIdentity[]>
  listSessions(workspaceId?: string): Promise<ActiveStructuredSessionSummary[]>
  deliverExternal(input: ExternalSessionDeliveryInput): Promise<ExternalSessionDeliveryResult>
  sendPeerMessage(input: PeerSendInput): Promise<PeerSendResult>
  requestApproval(request: PeerApprovalRequest): Promise<PeerApprovalDecision>
  stageMediaFile(sourcePath: string, name?: string): Promise<StagedPeerMedia>
  getMediaUrl(filePath: string): Promise<StagedPeerMedia>
}

const inboundListeners = new Set<(event: InboundPeerMessageEvent) => void>()

export function subscribeInboundPeerMessages(
  listener: (event: InboundPeerMessageEvent) => void
): () => void {
  inboundListeners.add(listener)
  return () => inboundListeners.delete(listener)
}

export function publishInboundPeerMessage(event: InboundPeerMessageEvent): void {
  for (const listener of inboundListeners) {
    try {
      listener(event)
    } catch {
      // Isolate individual listener errors from HTTP delivery completion.
    }
  }
}

export function createDefaultPluginPeerMessagingServices(options?: {
  getAttachmentStore?: () => AgentSessionAttachmentStore | null
  getSecurity?: () => PeerMessagingSecurityContext | null
  requestApproval?: (request: PeerApprovalRequest) => Promise<PeerApprovalDecision>
  fetchImpl?: typeof fetch
}): PluginPeerMessagingServices {
  const getStore = options?.getAttachmentStore ?? getAgentSessionAttachmentStore
  const getSecurity = options?.getSecurity ?? getActivePeerMessagingSecurity
  const fetchFn = options?.fetchImpl ?? fetch

  const requestApproval = async (request: PeerApprovalRequest): Promise<PeerApprovalDecision> => {
    if (options?.requestApproval) {
      return options.requestApproval(request)
    }
    const security = getSecurity()
    if (security?.requestApproval) {
      return security.requestApproval(request)
    }
    return { approved: false }
  }

  return {
    async getTailnetStatus() {
      const transport = getActiveTailscaleTransport()
      if (!transport) {
        return createInitialRemoteTransportStatus({
          state: 'disabled',
          detail: 'Tailscale transport is not active'
        })
      }
      return transport.getStatus()
    },

    async listTailnetPeers() {
      const transport = getActiveTailscaleTransport()
      return transport ? transport.discoverPeers() : []
    },

    listSessions(workspaceId) {
      return listActiveStructuredSessions(workspaceId)
    },

    deliverExternal(input) {
      return deliverExternalToStructuredSession(input, {
        attachmentStore: getStore(),
        security: getSecurity()
      })
    },

    async requestApproval(request) {
      const decision = await requestApproval(request)
      if (decision.approved && decision.rememberPeer) {
        await getSecurity()?.policy.rememberPeer(request.peerLogin)
      }
      return decision
    },

    async stageMediaFile(sourcePath, name) {
      const store = getStore()
      if (!store) {
        throw new Error('attachment store unavailable')
      }
      return stageLocalFileIntoAttachmentStore(store, sourcePath, name)
    },

    async getMediaUrl(filePath) {
      const store = getStore()
      if (!store) {
        throw new Error('attachment store unavailable')
      }
      return await resolvePeerMediaAttachment(store, filePath)
    },

    sendPeerMessage(input) {
      return sendPeerMessageOverTailnet(input, {
        getStore,
        getSecurity,
        requestApproval,
        fetchFn
      })
    }
  }
}
