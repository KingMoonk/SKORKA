import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { JSONContent } from '@tiptap/react'
import { withNativeChatComposerDraftAddition } from './native-chat-composer-draft-addition'
import type {
  NativeChatComposerDraft,
  NativeChatComposerDraftChange
} from './native-chat-composer-draft-storage'
import {
  subscribeToNativeChatComposerDraft,
  readNativeChatComposerDraft,
  updateNativeChatComposerDraft
} from './native-chat-composer-draft-store'
export { readNativeChatComposerDraft, subscribeToNativeChatComposerDraft }
import { currentDraftScope } from './native-chat-launch-draft-source'
import {
  LEADING_SLASH_TRIGGER,
  MID_PROMPT_SLASH_TRIGGER,
  matchSkillSigil
} from '../../../../../shared/native-chat/input/composer/native-chat-picker-triggers'
import {
  hasUnsavedNativeChatComposerDraftChange,
  notifyScope,
  subscribeToNativeChatComposerDraftAppend,
  type DraftRecord,
  type NativeChatDraftAppend
} from './native-chat-composer-draft-memory'
import { readNativeChatDraftCache, writeNativeChatDraftCache } from './native-chat-draft-views'

type LazyDocument = () => JSONContent | undefined
const draftDocument = { configurable: true, enumerable: true, writable: true }
function setDraftDocument(target: DraftRecord, value: JSONContent | undefined): void {
  Object.defineProperty(target, 'document', { ...draftDocument, value })
}
const counter = (map: Map<string, number>, scopeKey: string) =>
  map.get(currentDraftScope(scopeKey)) ?? 0
const bump = (map: Map<string, number>, scopeKey: string) => {
  const key = currentDraftScope(scopeKey)
  map.set(key, (map.get(key) ?? 0) + 1)
}

let pendingLazyDocument: { scopeKey: string; read: LazyDocument } | null = null
/** Keep the ProseMirror JSON unread until persist, blur, unmount, send, or a document read. */
export function deferNativeChatComposerDraftDocument(scopeKey: string, read: LazyDocument): void {
  pendingLazyDocument = { scopeKey: currentDraftScope(scopeKey), read }
}
export function consumePendingLazyDocument(scopeKey: string): LazyDocument | undefined {
  const read = pendingLazyDocument?.scopeKey === scopeKey ? pendingLazyDocument.read : undefined
  void (pendingLazyDocument?.scopeKey === scopeKey && (pendingLazyDocument = null))
  return read
}
/** Copy or lazily install the document so a keystroke never clones the editor JSON. */
export function assignDraftDocument(
  record: DraftRecord,
  current: DraftRecord,
  change: NativeChatComposerDraftChange,
  lazyRead: LazyDocument | undefined
): void {
  if ('document' in change) {
    if (change.document) {
      setDraftDocument(record, change.document)
    }
    return
  }
  if (lazyRead) {
    // Why enumerable: disk flush and external reads resolve the editor JSON by touching it.
    Object.defineProperty(record, 'document', {
      configurable: true,
      enumerable: true,
      get() {
        const document = lazyRead()
        setDraftDocument(record, document)
        return document
      }
    })
    return
  }
  const descriptor = Object.getOwnPropertyDescriptor(current, 'document')
  void (descriptor && Object.defineProperty(record, 'document', descriptor))
}

let selfWriteScope: string | null = null
/** The editor's own listeners skip the notify that its write just caused. */
export function duringNativeChatComposerDraftSelfWrite<T>(scopeKey: string, write: () => T): T {
  const previous = selfWriteScope
  selfWriteScope = currentDraftScope(scopeKey)
  try {
    return write()
  } finally {
    selfWriteScope = previous
  }
}
export function isNativeChatComposerDraftSelfWrite(scopeKey: string): boolean {
  return selfWriteScope === currentDraftScope(scopeKey)
}

const keystrokeCounts = new Map<string, number>()
const publishCounts = new Map<string, number>()
const draftRevisions = new Map<string, number>()
export const noteNativeChatComposerKeystroke = (scopeKey: string): void =>
  void bump(keystrokeCounts, scopeKey)
export const nativeChatComposerDraftKeystrokeCount = (scopeKey: string): number =>
  counter(keystrokeCounts, scopeKey)
export const nativeChatComposerDraftPublishCount = (scopeKey: string): number =>
  counter(publishCounts, scopeKey)
export const nativeChatComposerDraftRevision = (scopeKey: string): number =>
  counter(draftRevisions, scopeKey)
export const bumpNativeChatComposerDraftRevision = (scopeKey: string): void =>
  void bump(draftRevisions, scopeKey)
/** Paste, send, blur, and other exact sync points publish the live text. */
export function publishNativeChatComposerDraftView(scopeKey: string): void {
  bump(publishCounts, scopeKey)
  notifyScope(scopeKey)
}

const PICKER_MARK = /[@/$]/
type DraftTransaction = { getMeta: (key: string) => unknown }

function isTypingTransaction(transaction: DraftTransaction): boolean {
  const uiEvent = transaction.getMeta('uiEvent')
  return (
    uiEvent !== 'paste' &&
    uiEvent !== 'drop' &&
    uiEvent !== 'cut' &&
    transaction.getMeta('addToHistory') !== false &&
    transaction.getMeta('preventUpdate') !== true
  )
}

function caretOpensPicker(text: string, caret: number): boolean {
  const before = text.slice(0, caret)
  return (
    LEADING_SLASH_TRIGGER.test(before) ||
    MID_PROMPT_SLASH_TRIGGER.test(before) ||
    matchSkillSigil(before) !== null ||
    /(?:^|\s)@\S*$/.test(before)
  )
}

type NativeChatPromptDocument = { readonly nodeSize?: number }
type NativeChatPromptEditor = { readonly state: { readonly doc: NativeChatPromptDocument } }
type PromptTextCache = { doc: NativeChatPromptDocument; text: string }
const promptCaches = new WeakMap<NativeChatPromptEditor, PromptTextCache>()
const lastEditorText = new WeakMap<NativeChatPromptEditor, string>()

/** One plain-text walk per document; later reads in the same transaction reuse it. */
export function cachedNativeChatPromptText(
  editor: NativeChatPromptEditor,
  doc: NativeChatPromptDocument,
  read: () => string
): string {
  const cached = promptCaches.get(editor)
  const text = cached?.doc === doc ? cached.text : read()
  void (cached?.doc === doc || promptCaches.set(editor, { doc, text }))
  return text
}

/** Store the keystroke without walking ProseMirror JSON. True when React should see this edit. */
export function recordNativeChatEditorDraft(args: {
  scopeKey: string | undefined
  editor: NativeChatPromptEditor
  transaction: DraftTransaction
  initialText: string
  readText: () => string
  readCaret: () => number
  pastedTextFiles: Readonly<Record<string, string>> | undefined
  readDocument: () => JSONContent
}): boolean {
  const text = cachedNativeChatPromptText(args.editor, args.editor.state.doc, args.readText)
  const previousText = lastEditorText.get(args.editor) ?? args.initialText
  lastEditorText.set(args.editor, text)
  const marked = PICKER_MARK.test(previousText) || PICKER_MARK.test(text)
  const caret = marked ? args.readCaret() : 0
  const scopeKey = args.scopeKey
  const remote = args.transaction.getMeta('preventUpdate')
  if (!scopeKey || (remote && !hasUnsavedNativeChatComposerDraftChange(scopeKey))) {
    return true
  }
  const typing = isTypingTransaction(args.transaction)
  const boundary = (previousText.trim().length === 0) !== (text.trim().length === 0)
  const picker = marked && (caretOpensPicker(text, caret) || caretOpensPicker(previousText, caret))
  const sync = !typing || boundary || picker
  void (typing && noteNativeChatComposerKeystroke(scopeKey))
  duringNativeChatComposerDraftSelfWrite(scopeKey, () => {
    // Why: the keystroke frame only stores text; JSON is read on persist, blur, unmount, or send.
    void (text && deferNativeChatComposerDraftDocument(scopeKey, args.readDocument))
    const change = text
      ? { text, pastedTextFiles: args.pastedTextFiles }
      : { text: '', document: undefined, pastedTextFiles: args.pastedTextFiles }
    updateNativeChatComposerDraft(scopeKey, change, text ? 'deferred' : 'immediate')
    void (typing && sync && text && publishNativeChatComposerDraftView(scopeKey))
  })
  return sync
}

/** Send, recall, and blur read the React draft, which skips ordinary characters. */
export function flushNativeChatComposerDraftView(
  scopeKey: string,
  value: string,
  apply: (value: string) => void
): void {
  publishNativeChatComposerDraftView(scopeKey)
  apply(value)
  void readNativeChatComposerDraft(scopeKey).document
}

function shownDraft(scope: string, text: string | null = null, keys = 0, pubs = 0, revs = 0) {
  return { scope, text, keystroke: keys, publish: pubs, revision: revs }
}

/** Text appended mid-IME-composition: saved at once, shown once the composition settles. */
type CompositionHold = {
  scopeKey: string
  shown: string
  base: NativeChatComposerDraft
  additions: NativeChatDraftAppend[]
}

/** Mutate the durable scope store’s current draft, never a composer copy, so unsent text survives toggles, remounts and restarts. */
export function useNativeChatDraft(
  scopeKey: string,
  isComposing: () => boolean
): {
  draft: string
  setDraft: (next: string | ((previous: string) => string), options?: { unsaved?: boolean }) => void
  /** Shows text appended during an IME composition, which owns the field until it settles. */
  flushDraftAppends: () => void
} {
  const subscribe = useCallback(
    (listener: () => void) => subscribeToNativeChatComposerDraft(scopeKey, listener),
    [scopeKey]
  )
  // Why: character edits stay in the editor; React catches up on empty/non-empty, paste, send, and restore.
  const shown = useRef(shownDraft(scopeKey))
  const getSnapshot = useCallback(() => {
    shown.current = shown.current.scope === scopeKey ? shown.current : shownDraft(scopeKey)
    const next = readNativeChatDraftCache(scopeKey)
    const keystroke = nativeChatComposerDraftKeystrokeCount(scopeKey)
    const publish = nativeChatComposerDraftPublishCount(scopeKey)
    const revision = nativeChatComposerDraftRevision(scopeKey)
    const held = shown.current
    const counts = shownDraft(scopeKey, next, keystroke, publish, revision)
    void (held.text === null && (shown.current = counts))
    if (held.text === null || next === held.text) {
      const stale = held.keystroke - keystroke || held.publish - publish || held.revision - revision
      shown.current =
        next === held.text && stale
          ? shownDraft(scopeKey, held.text, keystroke, publish, revision)
          : shown.current
      return held.text ?? next
    }
    const boundary = (held.text.trim().length === 0) !== (next.trim().length === 0)
    // A run of keystrokes advances both counters together; paste and restore advance only the revision.
    const typed =
      !boundary &&
      publish === held.publish &&
      keystroke > held.keystroke &&
      revision - held.revision === keystroke - held.keystroke
    void (typed || (shown.current = counts))
    return typed ? held.text : next
  }, [scopeKey])
  const stored = useSyncExternalStore(subscribe, getSnapshot)
  const [hold, setHold] = useState<CompositionHold | null>(null)
  // Read by callbacks between renders; only they change it, always together with the state.
  const holdRef = useRef<CompositionHold | null>(null)
  const updateHold = useCallback((next: CompositionHold | null) => {
    holdRef.current = next
    setHold(next)
  }, [])
  useEffect(
    () => () => {
      holdRef.current = null
    },
    []
  )

  useEffect(
    () =>
      subscribeToNativeChatComposerDraftAppend(scopeKey, (addition, previous) => {
        if (!isComposing()) {
          return
        }
        const held = holdRef.current?.scopeKey === scopeKey ? holdRef.current : null
        updateHold({
          scopeKey,
          shown: held ? held.shown : previous.text,
          base: held?.base ?? previous,
          additions: [...(held?.additions ?? []), addition]
        })
      }),
    [isComposing, scopeKey, updateHold]
  )

  const setDraft = useCallback(
    (next: string | ((previous: string) => string), options?: { unsaved?: boolean }) => {
      const held = holdRef.current?.scopeKey === scopeKey ? holdRef.current : null
      const previous = held ? held.shown : readNativeChatDraftCache(scopeKey)
      const resolved = typeof next === 'function' ? next(previous) : next
      if (held) {
        updateHold({ ...held, shown: resolved })
        const current = readNativeChatComposerDraft(scopeKey)
        const base =
          current.text === resolved
            ? current
            : { ...held.base, text: resolved, document: undefined }
        const merged = held.additions.reduce<NativeChatComposerDraft>(
          (draft, addition) => ({
            ...draft,
            ...(typeof addition === 'function'
              ? addition(draft)
              : withNativeChatComposerDraftAddition(draft, addition))
          }),
          base
        )
        updateNativeChatComposerDraft(scopeKey, merged, 'deferred')
      } else {
        writeNativeChatDraftCache(scopeKey, resolved, options)
      }
    },
    [scopeKey, updateHold]
  )

  const flushDraftAppends = useCallback(() => {
    if (holdRef.current?.scopeKey === scopeKey) {
      updateHold(null)
    }
  }, [scopeKey, updateHold])

  const shownHold = hold?.scopeKey === scopeKey ? hold : null
  return { draft: shownHold ? shownHold.shown : stored, setDraft, flushDraftAppends }
}
