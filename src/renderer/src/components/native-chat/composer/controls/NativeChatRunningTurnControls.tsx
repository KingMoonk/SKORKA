import { CircleStop, CornerDownRight, ListEnd, Loader2, Square } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import type { NativeChatSteerChordPreview } from '../../../../../../shared/native-chat/input/composer/use-native-chat-steer-chord-preview'
import type { NativeChatRunningTurnSendMode } from '../submit/native-chat-composer-send-state'
import { NativeChatComposerPrimaryButton } from './NativeChatComposerPrimaryButton'

function runningSendIcon(mode: NativeChatRunningTurnSendMode): React.JSX.Element {
  if (mode === 'queue') {
    return <ListEnd className="size-3.5" />
  }
  if (mode === 'interrupt') {
    return <CircleStop className="size-3.5" />
  }
  return <CornerDownRight className="size-3.5" />
}

/** Steer, Queue, or Interrupt beside Stop. Sending never presses Stop. */
export function NativeChatRunningTurnControls({
  mode,
  label,
  hint,
  pending,
  disabled,
  blockedReason,
  preview,
  stopping,
  stopLabel,
  onStop,
  focusComposer,
  onClick
}: {
  mode: NativeChatRunningTurnSendMode
  label: string
  hint: string | null
  pending: boolean
  disabled: boolean
  blockedReason: string | null
  preview: NativeChatSteerChordPreview | null
  stopping: boolean
  stopLabel: string
  onStop?: () => void
  focusComposer?: () => void
  onClick: (event: React.MouseEvent<HTMLButtonElement>) => void
}): React.JSX.Element {
  const send = (
    <Button
      type="button"
      variant="composer-secondary"
      size="pill"
      className="h-8 border border-border px-2.5 pointer-coarse:h-10"
      data-native-chat-send-mode={mode}
      {...(preview ? { 'data-native-chat-steer-preview': preview } : {})}
      aria-label={blockedReason ?? label}
      disabled={disabled}
      onMouseDown={(event) => event.preventDefault()}
      onClick={onClick}
    >
      {pending ? <Loader2 className="size-3.5 animate-spin" /> : runningSendIcon(mode)}
      <span data-composer-label data-composer-primary-label>
        {label}
      </span>
    </Button>
  )
  return (
    <span className="inline-flex items-center gap-1">
      {onStop ? (
        <NativeChatComposerPrimaryButton
          data-native-chat-critical-action="stop"
          focusComposer={focusComposer}
          aria-label={stopLabel}
          disabled={stopping}
          variant="composer-secondary"
          onClick={(event) => {
            if (event.detail <= 1) {
              onStop()
            }
          }}
        >
          <Square className="size-3.5 fill-current" />
        </NativeChatComposerPrimaryButton>
      ) : null}
      {hint ? (
        <Tooltip>
          <TooltipTrigger asChild>
            <span className="inline-flex">{send}</span>
          </TooltipTrigger>
          <TooltipContent side="top" sideOffset={4}>
            {hint}
          </TooltipContent>
        </Tooltip>
      ) : (
        send
      )}
    </span>
  )
}
