import { app, BrowserWindow, protocol } from 'electron'
import { PEER_MEDIA_SCHEME } from '../../../shared/plugins/media/peer-media-url'
import { translateMain } from '../../i18n/main-i18n'
import { getAgentSessionAttachmentStore } from '../../native-chat/agent-session-attachments/agent-session-attachment-store-registry'
import type { PluginService } from '../../plugins/plugin-service'
import { subscribeInboundPeerMessages } from '../../plugins/workers/host-api/plugin-host-peer-messaging-service'
import {
  ensurePeerMessagingSecurityContext,
  type PeerApprovalRequest
} from '../../security/peer-messaging'

/** Returns the undo, so a retried plugin startup can register the scheme again. */
export function initializeMainProcessPeerMessaging(pluginService: PluginService): () => void {
  let peerMediaHandler: ((request: Request) => Promise<Response>) | null = null
  protocol.handle(PEER_MEDIA_SCHEME, async (request) => {
    if (!peerMediaHandler) {
      const { createPeerMediaRequestHandler } =
        await import('../../plugins/media/peer-media-protocol')
      peerMediaHandler = createPeerMediaRequestHandler({
        getStore: getAgentSessionAttachmentStore
      })
    }
    return peerMediaHandler(request)
  })

  const requestApproval = async (approvalRequest: PeerApprovalRequest) => {
    const { canConfirmInWindow, confirmPluginAction } =
      await import('../../plugins/consent/plugin-action-confirmation')
    const windows = BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed())
    const target =
      windows.find((w) => w.isFocused() && canConfirmInWindow(w)) ??
      windows.find(canConfirmInWindow) ??
      null
    const result = await confirmPluginAction(target, {
      message: approvalRequest.summary,
      detail: [
        `Peer: ${approvalRequest.peerDisplayName ? `${approvalRequest.peerDisplayName} (${approvalRequest.peerLogin})` : approvalRequest.peerLogin}`,
        approvalRequest.peerDnsName ? `Node: ${approvalRequest.peerDnsName}` : null,
        approvalRequest.detail ?? null
      ]
        .filter(Boolean)
        .join('\n'),
      confirmLabel: 'Allow',
      ...(approvalRequest.allowRemember
        ? {
            checkboxLabel: translateMain(
              'peerMessaging.approval.alwaysAllowPeer',
              'Always allow {{peer}}',
              { peer: approvalRequest.peerLogin }
            )
          }
        : {})
    })
    return {
      approved: result.answer === 'allowed',
      rememberPeer: result.remember
    }
  }
  void ensurePeerMessagingSecurityContext({
    userDataPath: app.getPath('userData'),
    requestApproval
  }).then((security) => {
    security.requestApproval = requestApproval
    security.toolGate.setApprovalCallback(requestApproval)
  })

  const unsubscribe = subscribeInboundPeerMessages((inbound) => {
    pluginService.emitEvent('peer.messageReceived', {
      messageId: inbound.messageId,
      receivedAtIso: inbound.receivedAtIso,
      sender: {
        login: inbound.sender.login,
        ...(inbound.sender.displayName ? { displayName: inbound.sender.displayName } : {}),
        ...(inbound.sender.nodeId ? { nodeId: inbound.sender.nodeId } : {}),
        ...(inbound.sender.dnsName ? { dnsName: inbound.sender.dnsName } : {}),
        verifiedBy: inbound.sender.verifiedBy
      },
      text: inbound.text,
      ...(inbound.subject ? { subject: inbound.subject } : {}),
      ...(inbound.targetSessionId ? { targetSessionId: inbound.targetSessionId } : {}),
      attachments: inbound.attachments.map((att) => ({
        path: att.path,
        mediaUrl: att.mediaUrl,
        kind: att.kind,
        mimeType: att.mimeType,
        byteLength: att.byteLength
      })),
      delivery: inbound.sessionDelivery?.delivery ?? 'inbox'
    })
  })
  return () => {
    unsubscribe()
    protocol.unhandle(PEER_MEDIA_SCHEME)
  }
}
