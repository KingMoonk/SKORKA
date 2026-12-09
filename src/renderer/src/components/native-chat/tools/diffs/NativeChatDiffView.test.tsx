// @vitest-environment happy-dom

import { render } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { NativeChatDiffLine } from '../../../../../../shared/native-chat/tools/native-chat-diff'
import { NativeChatDiffView } from './NativeChatDiffView'

afterEach(() => {
  vi.restoreAllMocks()
})

/** happy-dom reports no layout; the window's box is max-h-72 (288px). */
function stubDiffWindowBox(): void {
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (
    this: HTMLElement
  ) {
    return this.hasAttribute('data-native-chat-diff-window') ? 288 : 0
  })
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (
    this: HTMLElement
  ) {
    return this.hasAttribute('data-native-chat-diff-window') ? 640 : 0
  })
}

function lines(count: number): NativeChatDiffLine[] {
  return Array.from({ length: count }, (_, index) => ({ kind: 'context', text: `line ${index}` }))
}

it('renders every row of a short diff', () => {
  const { container } = render(<NativeChatDiffView lines={lines(12)} />)
  expect(container.querySelector('[data-native-chat-diff-window]')).toBeNull()
  expect(container.querySelectorAll('[data-native-chat-code-content] > div')).toHaveLength(12)
})

it('bounds rendered rows on a 2000-line diff', () => {
  stubDiffWindowBox()
  const { container } = render(<NativeChatDiffView lines={lines(2000)} />)
  const rows = container.querySelectorAll('[data-native-chat-diff-line]')
  expect(container.querySelector('[data-native-chat-diff-window]')).not.toBeNull()
  expect(rows.length).toBeGreaterThan(0)
  expect(rows.length).toBeLessThan(80)
})
