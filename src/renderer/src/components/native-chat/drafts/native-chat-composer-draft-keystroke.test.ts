// @vitest-environment happy-dom
import { act, cleanup, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createElement, useRef } from 'react'
import { nativeChatPastedTextToken } from '../paste/native-chat-pasted-text-reference'
import { clearDraftMemoryForTests } from './native-chat-composer-draft-memory'
import {
  hydrateNativeChatComposerDrafts,
  resetNativeChatComposerDraftLoadForTests
} from './native-chat-composer-draft-load'
import {
  flushNativeChatComposerDrafts,
  resetNativeChatComposerDraftPersistenceForTests
} from './native-chat-composer-draft-persistence'
import {
  createMemoryNativeChatComposerDraftStorage,
  setNativeChatComposerDraftStorageForTests
} from './native-chat-composer-draft-storage'
import {
  deferNativeChatComposerDraftDocument,
  duringNativeChatComposerDraftSelfWrite,
  isNativeChatComposerDraftSelfWrite,
  noteNativeChatComposerKeystroke,
  publishNativeChatComposerDraftView,
  readNativeChatComposerDraft,
  sameNativeChatPastedTextFiles,
  subscribeToNativeChatComposerDraft,
  updateNativeChatComposerDraft
} from './native-chat-composer-draft-store'
import { useNativeChatDraft } from './use-native-chat-draft'

const PASTE_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

beforeEach(async () => {
  setNativeChatComposerDraftStorageForTests(createMemoryNativeChatComposerDraftStorage())
  resetNativeChatComposerDraftLoadForTests()
  await hydrateNativeChatComposerDrafts()
})

afterEach(() => {
  cleanup()
  clearDraftMemoryForTests()
  resetNativeChatComposerDraftPersistenceForTests()
  resetNativeChatComposerDraftLoadForTests()
  setNativeChatComposerDraftStorageForTests(null)
})

describe('pasted text file equality', () => {
  it('compares pasted files by key and value, not JSON key order', () => {
    expect(sameNativeChatPastedTextFiles({ b: '/b', a: '/a' }, { a: '/a', b: '/b' })).toBe(true)
    expect(sameNativeChatPastedTextFiles({ a: '/a' }, { a: '/b' })).toBe(false)
    expect(sameNativeChatPastedTextFiles({ a: '/a' }, { a: '/a', b: '/b' })).toBe(false)
  })

  it('does not stringify pasted files while applying a keystroke', () => {
    const scope = 'keystroke-paste-stringify'
    const token = nativeChatPastedTextToken(PASTE_ID)
    const text = `see ${token}`
    const files = { [PASTE_ID]: '/tmp/a.txt' }
    const original = JSON.stringify
    let hits = 0
    const stringify: typeof JSON.stringify = (value, replacer, space) => {
      if (value !== null && typeof value === 'object' && PASTE_ID in value) {
        hits += 1
      }
      return original(value, replacer, space)
    }
    JSON.stringify = stringify
    try {
      updateNativeChatComposerDraft(scope, { text, pastedTextFiles: files }, 'deferred')
      updateNativeChatComposerDraft(scope, { text: `${text}!`, pastedTextFiles: files }, 'deferred')
      expect(hits).toBe(0)
    } finally {
      JSON.stringify = original
    }
  })

  it('keeps the record when the same pasted files arrive in another key order', () => {
    const scope = 'keystroke-paste-order'
    const token = nativeChatPastedTextToken(PASTE_ID)
    const text = `see ${token}`
    updateNativeChatComposerDraft(
      scope,
      { text, pastedTextFiles: { [PASTE_ID]: '/a', extra: '/b' } },
      'deferred'
    )
    const first = readNativeChatComposerDraft(scope)
    updateNativeChatComposerDraft(
      scope,
      { text, pastedTextFiles: { extra: '/b', [PASTE_ID]: '/a' } },
      'deferred'
    )
    expect(readNativeChatComposerDraft(scope)).toBe(first)
    updateNativeChatComposerDraft(
      scope,
      { text, pastedTextFiles: { [PASTE_ID]: '/changed' } },
      'deferred'
    )
    expect(readNativeChatComposerDraft(scope)).not.toBe(first)
    expect(readNativeChatComposerDraft(scope).pastedTextFiles).toEqual({ [PASTE_ID]: '/changed' })
  })
})

describe('lazy composer document', () => {
  it('does not read the document on a keystroke until persist or an external read', () => {
    const scope = 'keystroke-lazy-document'
    let reads = 0
    const document = { type: 'doc', content: [{ type: 'paragraph' }] }
    const write = (text: string) => {
      deferNativeChatComposerDraftDocument(scope, () => {
        reads += 1
        return document
      })
      noteNativeChatComposerKeystroke(scope)
      updateNativeChatComposerDraft(scope, { text }, 'deferred')
    }
    write('a')
    write('ab')
    expect(reads).toBe(0)
    expect(readNativeChatComposerDraft(scope).document).toEqual(document)
    expect(reads).toBe(1)
    expect(readNativeChatComposerDraft(scope).document).toEqual(document)
    expect(reads).toBe(1)
  })

  it('resolves the lazy document when the deferred draft is flushed', () => {
    const scope = 'keystroke-lazy-flush'
    const storage = createMemoryNativeChatComposerDraftStorage()
    setNativeChatComposerDraftStorageForTests(storage)
    let reads = 0
    const document = { type: 'doc', content: [{ type: 'text', text: 'ab' }] }
    deferNativeChatComposerDraftDocument(scope, () => {
      reads += 1
      return document
    })
    updateNativeChatComposerDraft(scope, { text: 'ab' }, 'deferred')
    expect(reads).toBe(0)
    flushNativeChatComposerDrafts()
    expect(reads).toBe(1)
    expect(storage.drafts.get(scope)?.document).toEqual(document)
    expect(reads).toBe(1)
  })
})

describe('editor self-notification', () => {
  it('hides the write from the editor listener that the write itself woke', () => {
    const scope = 'keystroke-self-write'
    let external = 0
    const unsubscribe = subscribeToNativeChatComposerDraft(scope, () => {
      if (!isNativeChatComposerDraftSelfWrite(scope)) {
        external += 1
      }
    })
    duringNativeChatComposerDraftSelfWrite(scope, () => {
      updateNativeChatComposerDraft(scope, { text: 'a' }, 'deferred')
    })
    expect(external).toBe(0)
    updateNativeChatComposerDraft(scope, { text: 'ab' }, 'deferred')
    expect(external).toBe(1)
    unsubscribe()
  })
})

describe('coarse draft subscription', () => {
  it('keeps the React draft still across characters and publishes paste, clear, and send', () => {
    const scope = 'keystroke-coarse-draft'
    const renders = { count: 0 }
    function Probe(): React.JSX.Element {
      const { draft } = useNativeChatDraft(scope, () => false)
      const seen = useRef(0)
      seen.current += 1
      renders.count = seen.current
      return createElement('span', null, draft)
    }
    const view = render(createElement(Probe))
    const afterMount = renders.count
    act(() => {
      noteNativeChatComposerKeystroke(scope)
      updateNativeChatComposerDraft(scope, { text: 'a' }, 'deferred')
    })
    expect(view.container.textContent).toBe('a')
    const afterBoundary = renders.count
    expect(afterBoundary).toBeGreaterThan(afterMount)
    act(() => {
      noteNativeChatComposerKeystroke(scope)
      updateNativeChatComposerDraft(scope, { text: 'ab' }, 'deferred')
    })
    expect(renders.count).toBe(afterBoundary)
    expect(view.container.textContent).toBe('a')
    act(() => {
      updateNativeChatComposerDraft(scope, { text: 'pasted words' }, 'deferred')
    })
    expect(view.container.textContent).toBe('pasted words')
    act(() => {
      publishNativeChatComposerDraftView(scope)
      noteNativeChatComposerKeystroke(scope)
      updateNativeChatComposerDraft(scope, { text: '' }, 'immediate')
    })
    expect(view.container.textContent).toBe('')
  })
})
