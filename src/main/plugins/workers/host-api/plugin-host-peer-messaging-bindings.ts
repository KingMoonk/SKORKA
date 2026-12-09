import { PLUGIN_HOST_API } from '../../../../shared/plugins/workers/plugin-host-api'
import { PluginHostCallError } from './plugin-host-call-scope'
import { bind } from './plugin-host-method-bind'
import type { PluginPeerMessagingServices } from './plugin-host-peer-messaging-service'
import type { PluginHostServices } from './plugin-host-method-bindings'

const api = PLUGIN_HOST_API

function requirePeerMessaging(services: PluginHostServices): PluginPeerMessagingServices {
  if (!services.peerMessaging) {
    throw new PluginHostCallError('unavailable', 'peer messaging host service is unavailable')
  }
  return services.peerMessaging
}

export const PLUGIN_PEER_MESSAGING_HANDLERS = {
  'tailnet.status': bind(api['tailnet.status'], async (_params, { services }) => {
    const { self, ...rest } = await requirePeerMessaging(services).getTailnetStatus()
    return {
      ...rest,
      ...(self ? { self: { ...self, tailnetIps: [...self.tailnetIps] } } : {})
    }
  }),
  'tailnet.peers': bind(api['tailnet.peers'], async (_params, { services }) => ({
    peers: (await requirePeerMessaging(services).listTailnetPeers()).map(
      ({ tags, tailnetIps, ...rest }) => ({
        ...rest,
        tailnetIps: [...tailnetIps],
        ...(tags ? { tags: [...tags] } : {})
      })
    )
  })),
  'sessions.list': bind(api['sessions.list'], async (params, { services }) => ({
    sessions: await requirePeerMessaging(services).listSessions(params?.workspaceId)
  })),
  'sessions.deliverExternal': bind(
    api['sessions.deliverExternal'],
    async (params, { pluginId, services, scope }) => {
      scope.assertActive()
      // Server always stamps verifiedBy; callers cannot spoof or supply a nonce.
      return requirePeerMessaging(services).deliverExternal({
        sessionId: params.sessionId,
        text: params.text,
        attachments: params.attachments,
        sender: params.sender,
        verifiedBy: `plugin:${pluginId}`,
        operationId: params.operationId
      })
    }
  ),
  'peer.send': bind(api['peer.send'], async (params, { services, scope }) => {
    scope.assertActive()
    return requirePeerMessaging(services).sendPeerMessage(params)
  }),
  'ui.requestApproval': bind(api['ui.requestApproval'], async (params, { services, scope }) => {
    scope.assertActive()
    return requirePeerMessaging(services).requestApproval(params)
  }),
  'media.stageFile': bind(api['media.stageFile'], async (params, { services, scope }) => {
    scope.assertActive()
    const staged = await requirePeerMessaging(services).stageMediaFile(
      params.sourcePath,
      params.name
    )
    return {
      path: staged.path,
      mediaUrl: staged.mediaUrl,
      kind: staged.kind,
      mimeType: staged.mimeType,
      byteLength: staged.byteLength
    }
  }),
  'media.getUrl': bind(api['media.getUrl'], async (params, { services }) => {
    const staged = await requirePeerMessaging(services).getMediaUrl(params.path)
    return {
      path: staged.path,
      mediaUrl: staged.mediaUrl,
      kind: staged.kind,
      mimeType: staged.mimeType,
      byteLength: staged.byteLength
    }
  })
}
