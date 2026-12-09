import {
  clearRemoteRuntimeOneLink,
  setRemoteRuntimeOneLink
} from '../../../../shared/remote-runtime/control/remote-runtime-one-link'
import type { RemoteRuntimeSharedControlConnection } from '../../../../shared/remote-runtime/control/remote-runtime-shared-control-connection'
import type { RemoteRuntimeSharedControlConnectionOptions } from '../../../../shared/remote-runtime/control/remote-runtime-shared-control-types'
import { remoteRuntimeOneLinkAllowed } from './runtime-environment-one-link'
import { onTeamCapabilitiesInvalidated } from '../../../orca-profiles/cloud-auth/active-team-capabilities'
import type { AuthenticatedRuntimeChannelOpener } from '../../../../shared/remote-runtime/control/remote-runtime-authenticated-channel'
import { sharedHostKey } from '../../../../shared/remote-runtime/pairing/shared-host-keys'
import type { RuntimeRelayCredentialStore } from '../../../../shared/remote-runtime/control/remote-runtime-relay-authenticated-channel'
import { RelayRuntimeDialMemory } from '../../../../shared/remote-runtime/control/remote-runtime-relay-dial-memory'
import type { PairedRuntimeConnection } from '../../../../shared/remote-runtime/pairing/paired-runtime-connection'
import { isRuntimeRelayEndpoint } from '../../../../shared/remote-runtime/pairing/runtime-relay-endpoint'
import { RemoteRuntimeClientError } from '../../../../shared/remote-runtime/remote-runtime-client-error'
import { NODE_RELAY_CLIENT_PLATFORM } from '../../../../shared/remote-runtime/relay/client/node/node-relay-client-platform'
import {
  extractTailnetAddressFromEndpoint,
  isTailnetAddress
} from '../../../../shared/remote-runtime/transport'
import { getActiveTailscaleTransport } from '../../../runtime/tailscale/active-tailscale-transport'

// Each Relay host's dial memory, so an explicit Connect or a wake can lift its offline hold.
const dialMemories = new Map<string, RelayRuntimeDialMemory>()
// The same, for each Relay host's relayed-WSL-host socket (relayed-wsl-host-connection.ts).
const relayedDialMemories = new Map<string, RelayRuntimeDialMemory>()
// Relay channels open now, each with its one-link decision and a cut that ends it as a drop.
const liveRelayChannels = new Set<{ allowed: () => boolean; cut: () => void }>()

const CLOUD_RELAY_DISABLED_MESSAGE =
  'Orca Cloud Relay is disabled; re-pair over Tailscale MagicDNS or tailnet IP.'

function cloudRelayDisabledOpener(): (
  clientCapabilities: readonly string[]
) => AuthenticatedRuntimeChannelOpener {
  return () => () => ({
    ok: false,
    error: new RemoteRuntimeClientError('relay_one_link_off', CLOUD_RELAY_DISABLED_MESSAGE)
  })
}

function endpointUsesTailnet(endpoint: string): boolean {
  return isTailnetAddress(endpoint) || extractTailnetAddressFromEndpoint(endpoint) !== null
}

function tailnetTransportOpener(
  connection: PairedRuntimeConnection
): ((clientCapabilities: readonly string[]) => AuthenticatedRuntimeChannelOpener) | null {
  const transport = getActiveTailscaleTransport()
  if (!transport || isRuntimeRelayEndpoint(connection.endpoint)) {
    return null
  }
  if (!endpointUsesTailnet(connection.endpoint)) {
    return null
  }
  return (clientCapabilities) => transport.openChannel(connection, clientCapabilities)
}

/**
 * How a control connection reaches a host paired over the cloud relay. That dial is disabled:
 * the opener closes immediately and tells the caller to re-pair over Tailscale. Null for any
 * other host, which may instead ride the active tailnet transport.
 */
export function relayControlChannelOpener(
  connection: PairedRuntimeConnection,
  _allowed: () => boolean,
  // Across this connection's dials: its 4404 hold and streak, the cell the director last named.
  _memory = new RelayRuntimeDialMemory(),
  // Tests reach a stand-in cell; the app no longer dials one.
  _platform = NODE_RELAY_CLIENT_PLATFORM,
  // A shared agent's host keeps its Relay credentials with its share; a test pairing, here.
  _sharedHostRelay?: RuntimeRelayCredentialStore
): ((clientCapabilities: readonly string[]) => AuthenticatedRuntimeChannelOpener) | null {
  if (!isRuntimeRelayEndpoint(connection.endpoint)) {
    return null
  }
  return cloudRelayDisabledOpener()
}

/** A control connection's one-link options for its host (runtime-environment-one-link.ts). */
export function controlLinkOptions(
  environmentId: string,
  connection: PairedRuntimeConnection,
  // Kept for callers that used to inject a stand-in cell. Relay endpoints are refused.
  platform = NODE_RELAY_CLIENT_PLATFORM
): Pick<RemoteRuntimeSharedControlConnectionOptions, 'binaryChannels' | 'openChannel'> {
  const memory = new RelayRuntimeDialMemory()
  const openChannel = relayControlChannelOpener(
    connection,
    () => remoteRuntimeOneLinkAllowed(environmentId, connection),
    memory,
    platform,
    sharedHostKey(environmentId)?.relay
  )
  if (openChannel) {
    dialMemories.set(environmentId, memory)
    // A relay:// host has no other path. The opener refuses the cloud dial instead of placing one.
    return { binaryChannels: true, openChannel }
  }
  const tailnet = tailnetTransportOpener(connection)
  if (tailnet) {
    return { binaryChannels: true, openChannel: tailnet }
  }
  return { binaryChannels: remoteRuntimeOneLinkAllowed(environmentId, connection) }
}

/**
 * A host reached over Relay has no other way there: everything rides its link from the start, and
 * when one link is off, callers hear that from the link instead of dialing an address it lacks.
 */
export function claimRelayOneLink(
  environmentId: string,
  connection: PairedRuntimeConnection,
  control: RemoteRuntimeSharedControlConnection
): void {
  if (isRuntimeRelayEndpoint(connection.endpoint)) {
    setRemoteRuntimeOneLink(environmentId, connection, () => control)
  }
}

/**
 * Orca Cloud turning one link off cuts live Relay links now, not only at their next dial. Each
 * control connection stays its host's link, so a stream reopening on it hears one link is off.
 */
export function cutRelayLinksTurnedOff(): void {
  for (const live of liveRelayChannels) {
    if (!live.allowed()) {
      live.cut()
    }
  }
}
onTeamCapabilitiesInvalidated(cutRelayLinksTurnedOff)

/** Explicit Connect (one host) or the OS or network coming back (all): dial now, not after a hold. */
export function clearRelayDialHolds(environmentId?: string): void {
  // A machine's relayed-WSL-host socket dials on a memory of its own; a Connect lifts its hold too.
  for (const [id, memory] of [...dialMemories, ...relayedDialMemories]) {
    if (environmentId === undefined || id === environmentId) {
      memory.clearHold()
    }
  }
}

/** A host's control connection closed: it stops being the host's one link, and its dial memory goes. */
export function releaseRemoteRuntimeOneLink(environmentId: string): void {
  clearRemoteRuntimeOneLink(environmentId)
  dialMemories.delete(environmentId)
  // Its relayed WSL hosts' socket goes with the machine's own control connection.
  relayedDialMemories.delete(environmentId)
  releaseListeners.forEach((listener) => listener(environmentId))
}

const releaseListeners = new Set<(environmentId: string) => void>()

/** Hears each host whose control connection closed (relayed-wsl-host-connection.ts). */
export function onRemoteRuntimeOneLinkReleased(listener: (environmentId: string) => void): void {
  releaseListeners.add(listener)
}

/** How a paired machine's relayed-host socket dials: its Relay link for a Relay pairing (with a dial
 *  memory of its own), else directly; always with binary channels, which relayed streams ride. */
export function relayedHostLinkOptions(
  environmentId: string,
  connection: PairedRuntimeConnection,
  platform = NODE_RELAY_CLIENT_PLATFORM
): Pick<RemoteRuntimeSharedControlConnectionOptions, 'binaryChannels' | 'openChannel'> {
  const memory = new RelayRuntimeDialMemory()
  const openChannel = relayControlChannelOpener(
    connection,
    () => remoteRuntimeOneLinkAllowed(environmentId, connection),
    memory,
    platform,
    sharedHostKey(environmentId)?.relay
  )
  if (openChannel) {
    relayedDialMemories.set(environmentId, memory)
    return { binaryChannels: true, openChannel }
  }
  const tailnet = tailnetTransportOpener(connection)
  return { binaryChannels: true, ...(tailnet ? { openChannel: tailnet } : {}) }
}
