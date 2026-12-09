// @vitest-environment happy-dom
import { createRef } from 'react'
import { act, cleanup, render, within } from '@testing-library/react'
import { Editor } from '@tiptap/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { NativeChatPromptEditor } from './NativeChatPromptEditor'
import type { NativeChatComposerInput } from './native-chat-composer-input'
import { clearDraftMemoryForTests } from '../../drafts/native-chat-composer-draft-memory'
import {
  hydrateNativeChatComposerDrafts,
  resetNativeChatComposerDraftLoadForTests
} from '../../drafts/native-chat-composer-draft-load'
import { resetNativeChatComposerDraftPersistenceForTests } from '../../drafts/native-chat-composer-draft-persistence'
import {
  createMemoryNativeChatComposerDraftStorage,
  setNativeChatComposerDraftStorageForTests
} from '../../drafts/native-chat-composer-draft-storage'
import {
  isNativeChatComposerDraftSelfWrite,
  readNativeChatComposerDraft,
  subscribeToNativeChatComposerDraft
} from '../../drafts/native-chat-composer-draft-store'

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

function setup(scopeKey: string) {
  const inputRef = createRef<NativeChatComposerInput>()
  const view = render(
    <NativeChatPromptEditor
      inputRef={inputRef}
      scopeKey={scopeKey}
      initialValue=""
      disabled={false}
      placeholder="Message"
      onChange={() => {}}
      onSelect={() => {}}
    />
  )
  const textbox = within(view.container).getByRole('textbox')
  if (!('editor' in textbox) || !(textbox.editor instanceof Editor)) {
    throw new Error('prompt editor not mounted')
  }
  return { editor: textbox.editor }
}

function type(editor: Editor, text: string): void {
  act(() => {
    for (const character of text) {
      const { view } = editor
      const { from, to } = view.state.selection
      const insert = () => view.state.tr.insertText(character, from, to)
      if (
        !view.someProp('handleTextInput', (handle) => handle(view, from, to, character, insert))
      ) {
        view.dispatch(insert())
      }
    }
  })
}

describe('prompt editor keystrokes', () => {
  it('serializes the document on read, not on each character', () => {
    const scope = 'editor-keystroke-json'
    const { editor } = setup(scope)
    let reads = 0
    const original = editor.getJSON.bind(editor)
    editor.getJSON = () => {
      reads += 1
      return original()
    }
    type(editor, 'ab')
    expect(reads).toBe(0)
    expect(readNativeChatComposerDraft(scope).text).toBe('ab')
    expect(readNativeChatComposerDraft(scope).document?.type).toBe('doc')
    expect(reads).toBe(1)
  })

  it('does not walk history again for the editor write that stored the draft', () => {
    const scope = 'editor-keystroke-self'
    const { editor } = setup(scope)
    let external = 0
    const unsubscribe = subscribeToNativeChatComposerDraft(scope, () => {
      if (!isNativeChatComposerDraftSelfWrite(scope)) {
        external += 1
      }
    })
    type(editor, 'ab')
    expect(external).toBe(0)
    expect(readNativeChatComposerDraft(scope).text).toBe('ab')
    unsubscribe()
  })
})
