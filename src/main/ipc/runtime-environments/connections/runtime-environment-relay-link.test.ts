import { afterEach, expect, it, vi } from 'vitest'
import type { AuthenticatedRuntimeChannelEvents } from '../../../../shared/remote-runtime/control/remote-runtime-authenticated-channel'
import type { PairedRuntimeConnection } from '../../../../shared/remote-runtime/pairing/paired-runtime-connection'
import { runtimeRelayEndpoint } from '../../../../shared/remote-runtime/pairing/runtime-relay-endpoint'
import {
  clearRelayDialHolds,
  controlLinkOptions,
  relayedHostLinkOptions
} from './runtime-environment-relay-link'
import { RelayRuntimeDialMemory } from '../../../../shared/remote-runtime/control/remote-runtime-relay-dial-memory'

afterEach(() => vi.unstubAllEnvs())

const events: AuthenticatedRuntimeChannelEvents = {
  onTransportOpen: () => {},
  onAuthenticating: () => {},
  onAuthenticated: () => {},
  onText: () => {},
  onBinary: () => {},
  onAnswer: () => {},
  onClosed: () => {}
}

it('refuses a relay endpoint without dialing the cloud relay', () => {
  vi.stubEnv('ORCA_TEST_REMOTE_RUNTIME_ONE_LINK', '1')
  const connection: PairedRuntimeConnection = {
    endpoint: runtimeRelayEndpoint({
      v: 1,
      directorUrl: 'https://relay.test',
      cellUrl: 'https://cell.test',
      assignmentEpoch: 1,
      relayHostId: 'H'.repeat(16),
      e2eeFraming: 2,
      inviteToken: 'I'.repeat(43),
      inviteExpiresAt: 4_102_444_800_000
    }),
    hostPublicKeyB64: btoa('k'.repeat(32)),
    pairedDeviceId: 'device-1',
    credential: { kind: 'token', deviceToken: 'device-token' }
  }
  const options = controlLinkOptions('env-relay', connection)
  expect(options.binaryChannels).toBe(true)
  const opened = options.openChannel!([])(events)
  expect(opened).toMatchObject({
    ok: false,
    error: {
      code: 'relay_one_link_off',
      message: 'Orca Cloud Relay is disabled; re-pair over Tailscale MagicDNS or tailnet IP.'
    }
  })
})

it('lifts the relayed-WSL-host socket’s dial hold on a Connect, as the machine’s own', () => {
  const connection: PairedRuntimeConnection = {
    endpoint: runtimeRelayEndpoint({
      v: 1,
      directorUrl: 'https://relay.test',
      cellUrl: 'https://cell.test',
      assignmentEpoch: 1,
      relayHostId: 'R'.repeat(16),
      e2eeFraming: 2,
      inviteToken: 'I'.repeat(43),
      inviteExpiresAt: 4_102_444_800_000
    }),
    hostPublicKeyB64: btoa('k'.repeat(32)),
    pairedDeviceId: 'device-2',
    credential: { kind: 'token', deviceToken: 'device-token' }
  }
  const cleared = vi.spyOn(RelayRuntimeDialMemory.prototype, 'clearHold')
  relayedHostLinkOptions('env-relayed-hosts', connection)
  clearRelayDialHolds('another-machine')
  expect(cleared).not.toHaveBeenCalled()
  clearRelayDialHolds('env-relayed-hosts')
  expect(cleared).toHaveBeenCalledTimes(1)
  cleared.mockRestore()
})
