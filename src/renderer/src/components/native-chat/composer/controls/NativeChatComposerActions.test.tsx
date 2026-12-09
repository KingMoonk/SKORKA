// @vitest-environment happy-dom
import type { ComponentProps } from 'react'
import { cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { TooltipProvider } from '@/components/ui/tooltip'
import { NativeChatComposerActions } from './NativeChatComposerActions'

afterEach(cleanup)

function renderActions(props: Partial<ComponentProps<typeof NativeChatComposerActions>> = {}) {
  const onSend = vi.fn()
  const onStop = vi.fn()
  const view = render(
    <TooltipProvider>
      <NativeChatComposerActions
        attachDisabled={false}
        dictationDisabled={false}
        sendDisabled={false}
        isWorking
        hasDraft
        isDictating={false}
        isDictationHoldMode={false}
        onAttach={() => {}}
        onDictationToggle={() => {}}
        onDictationHoldStart={() => {}}
        onDictationHoldEnd={() => {}}
        onSend={onSend}
        onStop={onStop}
        sessionOptionsSurface={null}
        sessionOptionsSnapshot={[]}
        {...props}
      />
    </TooltipProvider>
  )
  return { ...view, onSend, onStop }
}

it('shows Steer for a native-steer provider and keeps Stop beside a draft', () => {
  const { getByRole, onSend, onStop } = renderActions({
    alternateSend: 'queue',
    steerInterrupts: false
  })
  const steer = getByRole('button', { name: 'Steer' })
  const stop = getByRole('button', { name: 'Stop the agent' })
  expect(steer.getAttribute('data-native-chat-send-mode')).toBe('steer')
  expect(stop.getAttribute('data-native-chat-critical-action')).toBe('stop')

  fireEvent.click(steer)
  expect(onSend).toHaveBeenCalledOnce()
  expect(onStop).not.toHaveBeenCalled()

  fireEvent.click(stop)
  expect(onStop).toHaveBeenCalledOnce()
  expect(onSend).toHaveBeenCalledOnce()
})

it('shows Queue for a queue-only provider and never Interrupt & send', () => {
  const { getByRole, queryByRole, onSend, onStop } = renderActions({
    alternateSend: 'queue',
    steerInterrupts: true
  })
  const queue = getByRole('button', { name: 'Queue' })
  expect(queue.getAttribute('data-native-chat-send-mode')).toBe('queue')
  expect(queryByRole('button', { name: 'Interrupt & send' })).toBeNull()
  expect(queryByRole('button', { name: 'Interrupt' })).toBeNull()
  expect(getByRole('button', { name: 'Stop the agent' })).toBeTruthy()

  fireEvent.click(queue)
  expect(onSend).toHaveBeenCalledOnce()
  expect(onStop).not.toHaveBeenCalled()
})

it('shows Interrupt only for a session without a structured queue', () => {
  const { getByRole, onSend, onStop } = renderActions({
    steerInterrupts: false
  })
  const interrupt = getByRole('button', { name: 'Interrupt' })
  expect(interrupt.getAttribute('data-native-chat-send-mode')).toBe('interrupt')
  fireEvent.click(interrupt)
  expect(onSend).toHaveBeenCalledOnce()
  expect(onStop).not.toHaveBeenCalled()
})
