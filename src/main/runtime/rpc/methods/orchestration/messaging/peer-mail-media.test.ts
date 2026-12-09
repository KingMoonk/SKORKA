import { mkdir, open, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AGENT_SESSION_ATTACHMENT_MAX_BYTES } from '../../../../../../shared/agent-session/agent-session-attachments'
import { BOT_ITEM_MAIL_SENDER } from '../../../../../../shared/bots/bot-item-mail-sender'
import {
  composeAgentMailFileBody,
  payloadWithMailImages,
  peerMailMediaRef
} from '../../../../../../shared/orchestration/peer-mail-media'
import { AttachmentUploadStartParams } from '../../../../../../shared/rpc-contract/structured-agent-session/agent-session-attachment-params'
import {
  ClientAskPayload,
  ClientReplyPayload,
  PeerMailRelayPayload
} from '../../../../../../shared/rpc-contract/orchestration/orchestration-peer-mail-params'
import { RemoteOwnedWorkerMail } from '../../../../../../shared/orchestration/remote-owned-wire'
import { readStoreAttachment } from '../../../../../native-chat/agent-session-attachments/agent-session-attachment-committed'
import { agentSessionAttachmentStoreRoot } from '../../../../../native-chat/agent-session-attachments/agent-session-attachment-references'
import { AgentSessionAttachmentStore } from '../../../../../native-chat/agent-session-attachments/agent-session-attachment-store'
import { setAgentSessionAttachmentStore } from '../../../../../native-chat/agent-session-attachments/agent-session-attachment-store-registry'
import { botItemMailImageBlocks } from '../../../../orchestration/mailbox/structured-mail/bot-item-mail-images'
import { stagePulledAttachment, pullableAttachmentName } from './peer-mail-attachment-pull'
import { admitCommittedMailAttachments } from './peer-mail-media-store'
import { assertReadableMailFiles } from './peer-mail-files'

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=',
  'base64'
)
const SNAPSHOT = 'ab'.repeat(32)

let stateDirectory: string
let root: string
let store: AgentSessionAttachmentStore

beforeEach(async () => {
  stateDirectory = await mkdtemp(join(tmpdir(), 'orca-peer-mail-media-'))
  root = agentSessionAttachmentStoreRoot(stateDirectory)
  store = new AgentSessionAttachmentStore(root, { hasSession: () => true })
  setAgentSessionAttachmentStore(store)
})

afterEach(async () => {
  setAgentSessionAttachmentStore(null)
  await rm(stateDirectory, { recursive: true, force: true })
})

describe('peer mail media admission', () => {
  it('keeps store images and refuses paths outside the store, including traversal and symlinks', async () => {
    const shot = await store.storeWith('shot.png', (part) => writeFile(part, PNG))
    const clip = await store.storeWith('clip.mp4', (part) => writeFile(part, Buffer.from('video')))
    const tone = await store.storeWith('tone.mp3', (part) => writeFile(part, Buffer.from('audio')))
    const doc = await store.storeWith('note.pdf', (part) => writeFile(part, Buffer.from('pdf')))
    const bin = await store.storeWith('data.bin', (part) => writeFile(part, Buffer.from('bin')))
    expect([shot, clip, tone, doc, bin].map((path) => peerMailMediaRef(path).kind)).toEqual([
      'image',
      'video',
      'audio',
      'pdf',
      'file'
    ])
    expect((await readStoreAttachment(root, shot)).kind).toBe('ok')
    expect((await readStoreAttachment(root, join(root, '..', 'shot.png'))).kind).toBe('outside')
    expect(
      (await readStoreAttachment(root, join(dirname(shot), '..', '..', 'shot.png'))).kind
    ).toBe('outside')
    const outside = join(stateDirectory, 'secret.png')
    await writeFile(outside, PNG)
    expect((await readStoreAttachment(root, outside)).kind).toBe('outside')
    const folder = join(dirname(shot), 'nested.png')
    await mkdir(folder)
    expect((await readStoreAttachment(root, folder)).kind).toBe('missing')

    const sessionBody = composeAgentMailFileBody(
      'see this',
      [shot, clip, tone, doc, bin].map(peerMailMediaRef),
      false
    )
    expect(sessionBody).toContain(clip)
    expect(sessionBody).toContain(tone)
    expect(sessionBody).toContain(doc)
    expect(sessionBody).toContain(bin)
    expect(sessionBody).not.toContain(shot)
    const terminalBody = composeAgentMailFileBody(
      undefined,
      [shot, clip].map(peerMailMediaRef),
      true
    )
    expect(terminalBody).toContain(shot)
    expect(terminalBody).toContain(clip)

    expect(
      botItemMailImageBlocks({
        from_handle: 'term_worker',
        payload: JSON.stringify({ mailImages: [shot] })
      })
    ).toEqual([{ type: 'image-ref', path: shot }])
    expect(
      botItemMailImageBlocks({
        from_handle: 'term_worker',
        payload: JSON.stringify({ mailImages: [outside, join(root, '..', 'shot.png')] })
      })
    ).toEqual([])
    // Image blocks only check that the path sits in the store. A directory still parses;
    // existence is readStoreAttachment's job, and admission uses that.
    expect(
      botItemMailImageBlocks({
        from_handle: 'term_worker',
        payload: JSON.stringify({ mailImages: [folder] })
      })
    ).toEqual([{ type: 'image-ref', path: folder }])
    expect(
      botItemMailImageBlocks({
        from_handle: 'term_worker',
        payload: JSON.stringify({ images: [shot] })
      })
    ).toEqual([])
    expect(
      botItemMailImageBlocks({
        from_handle: BOT_ITEM_MAIL_SENDER,
        payload: JSON.stringify({ images: [shot] })
      })
    ).toEqual([{ type: 'image-ref', path: shot }])

    expect(
      payloadWithMailImages(JSON.stringify({ taskId: 'task_1', mailImages: [outside] }), [shot])
    ).toBe(JSON.stringify({ taskId: 'task_1', mailImages: [shot] }))
    await expect(admitCommittedMailAttachments(root, [outside], 'delivered')).rejects.toThrow(
      /attachment store/
    )
    expect((await admitCommittedMailAttachments(root, [shot, clip], 'delivered')).images).toEqual([
      shot
    ])
  })

  it('refuses a stored file over the per-file limit and a relative send path before copying', async () => {
    const big = await store.storeWith('big.bin', async (part) => {
      const handle = await open(part, 'w')
      await handle.truncate(AGENT_SESSION_ATTACHMENT_MAX_BYTES + 1)
      await handle.close()
    })
    expect((await readStoreAttachment(root, big)).kind).toBe('too-large')
    await expect(assertReadableMailFiles(['shot.png'])).rejects.toThrow(/full path/)
    expect(() => pullableAttachmentName('..\\shot.png')).toThrow(/sending chat store/)
  })

  it('pulls a file into the local store in chunks and keeps its name', async () => {
    const bytes = Buffer.from('hello-video')
    const path = await stagePulledAttachment(store, 'clip.mp4', async (offset, length) => {
      const slice = bytes.subarray(offset, offset + length)
      return {
        snapshot: SNAPSHOT,
        size: bytes.length,
        contentBase64: slice.toString('base64'),
        bytesRead: slice.length,
        eof: offset + slice.length === bytes.length
      }
    })
    expect(peerMailMediaRef(path)).toMatchObject({ name: 'clip.mp4', kind: 'video' })
    expect((await readStoreAttachment(root, path)).kind).toBe('ok')
    expect(await readFile(path)).toEqual(bytes)
  })
})

describe('peer mail media wire', () => {
  it('accepts attachment lists and a peer-mail upload, and refuses an over-long list or a mixed target', () => {
    const ask = {
      to: 'bot:ada',
      senderLabel: 'Ada on Mac',
      subject: 'clip',
      rootSession: 'root-session',
      attachments: ['/store/clip.mp4']
    }
    expect(ClientAskPayload.safeParse(ask).success).toBe(true)
    expect(
      ClientAskPayload.safeParse({ ...ask, attachments: Array.from({ length: 31 }, () => '/a') })
        .success
    ).toBe(false)
    expect(
      ClientReplyPayload.safeParse({
        senderLabel: 'Ada',
        to: 'term_worker',
        subject: 're',
        body: 'back',
        threadId: null,
        attachments: ['/store/shot.png']
      }).success
    ).toBe(true)
    expect(
      PeerMailRelayPayload.safeParse({
        senderLabel: 'Ada',
        fromAddress: 'term_ada',
        subject: 're',
        body: 'back',
        threadId: null,
        attachments: ['/store/tone.mp3']
      }).success
    ).toBe(true)
    expect(
      RemoteOwnedWorkerMail.safeParse({
        v: 1,
        id: 'msg_1',
        homeRunId: 'run_home',
        peerRunId: 'run_peer',
        message: {
          from: 'term_worker',
          type: 'status',
          subject: 'clip',
          body: 'see',
          payload: null,
          priority: 'normal',
          threadId: null,
          attachments: ['/store/clip.mp4']
        },
        dispatchId: null,
        taskId: null
      }).success
    ).toBe(true)
    expect(
      AttachmentUploadStartParams.safeParse({ peerMail: true, name: 'clip.mp4', byteLength: 4 })
        .success
    ).toBe(true)
    expect(
      AttachmentUploadStartParams.safeParse({
        peerMail: true,
        sessionId: 'session123',
        name: 'clip.mp4',
        byteLength: 4
      }).success
    ).toBe(false)
  })
})
