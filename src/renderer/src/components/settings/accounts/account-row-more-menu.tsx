import type { ReserveAction } from './accounts-pane-types'
import { useRef, useState } from 'react'
import {
  Clock,
  Link,
  LogIn,
  MoreHorizontal,
  Shield,
  ShieldOff,
  RotateCw,
  Pause,
  Pencil,
  Play,
  Trash2
} from 'lucide-react'
import { translate } from '@/i18n/i18n'
import type { Translate } from '@/i18n/use-translate'
import { Button } from '../../ui/button'
import { LoadingSpinner } from '../../ui/LoadingSpinner'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '../../ui/dropdown-menu'
import { Tooltip, TooltipContent, TooltipTrigger } from '../../ui/tooltip'

export function AccountRowMoreMenu({
  accountLabel,
  openWindow,
  reapply,
  rename,
  signInAgain,
  copySignInLink,
  reserve,
  pause,
  remove,
  t = translate
}: {
  accountLabel: string
  openWindow?: { disabled: boolean; onSelect: () => void }
  reapply?: { disabled: boolean; onSelect: () => void }
  rename?: {
    disabled: boolean
    pending: boolean
    onRename: () => void
  }
  signInAgain?: {
    label: string
    disabled: boolean
    pending?: boolean
    onSignInAgain: () => void
  }
  copySignInLink?: {
    disabled: boolean
    onCopyLink: () => void
  }
  reserve?: ReserveAction
  pause?: {
    paused: boolean
    disabled: boolean
    onToggle: () => void
  }
  remove?: {
    label: string
    disabled: boolean
    onRemove: () => void
  }
  t?: Translate
}): React.JSX.Element | null {
  const [open, setOpen] = useState(false)
  // Prevent Radix from restoring focus to the trigger when an action moves focus.
  const movingFocusRef = useRef(false)

  if (
    !openWindow &&
    !reapply &&
    !rename &&
    !signInAgain &&
    !copySignInLink &&
    !pause &&
    !reserve &&
    !remove
  ) {
    return null
  }

  const allDisabled =
    (!openWindow || openWindow.disabled) &&
    (!reapply || reapply.disabled) &&
    (!rename || rename.disabled || rename.pending) &&
    (!signInAgain || signInAgain.disabled || signInAgain.pending) &&
    (!copySignInLink || copySignInLink.disabled) &&
    (!reserve || reserve.disabled) &&
    (!pause || pause.disabled) &&
    (!remove || remove.disabled)

  return (
    <DropdownMenu
      modal={false}
      open={open}
      onOpenChange={(nextOpen) => {
        if (nextOpen) {
          movingFocusRef.current = false
        }
        setOpen(nextOpen)
      }}
    >
      <Tooltip>
        <TooltipTrigger asChild>
          <DropdownMenuTrigger asChild>
            <Button
              type="button"
              variant="ghost-muted-inset"
              size="icon-toolbar"
              disabled={allDisabled}
              aria-label={t('accounts.rowMenu.moreActionsFor', 'More actions for {{label}}', {
                label: accountLabel
              })}
              onClick={(event) => event.stopPropagation()}
            >
              <MoreHorizontal className="size-4" />
            </Button>
          </DropdownMenuTrigger>
        </TooltipTrigger>
        {!open && (
          <TooltipContent side="top" sideOffset={4}>
            {t('accounts.rowMenu.moreActions', 'More actions')}
          </TooltipContent>
        )}
      </Tooltip>
      <DropdownMenuContent
        align="end"
        onClick={(event) => event.stopPropagation()}
        onCloseAutoFocus={(event) => {
          if (!movingFocusRef.current) {
            return
          }
          movingFocusRef.current = false
          event.preventDefault()
        }}
      >
        {openWindow && (
          <DropdownMenuItem
            disabled={openWindow.disabled}
            onSelect={() => {
              movingFocusRef.current = true
              openWindow.onSelect()
            }}
          >
            <Clock />
            {t('accounts.window.single', 'Open 5-hour window')}
          </DropdownMenuItem>
        )}
        {reapply && (
          <DropdownMenuItem disabled={reapply.disabled} onSelect={reapply.onSelect}>
            <RotateCw />
            {t('accounts.directory.reapply', 'Reapply account')}
          </DropdownMenuItem>
        )}
        {rename ? (
          <DropdownMenuItem
            disabled={rename.disabled || rename.pending}
            onSelect={() => {
              movingFocusRef.current = true
              rename.onRename()
            }}
          >
            <Pencil className="size-3.5" />
            {t('accounts.rename.action', 'Rename')}
          </DropdownMenuItem>
        ) : null}
        {signInAgain ? (
          <DropdownMenuItem
            disabled={signInAgain.disabled || signInAgain.pending}
            onSelect={signInAgain.onSignInAgain}
          >
            {signInAgain.pending ? (
              <LoadingSpinner className="size-3.5" />
            ) : (
              <LogIn className="size-3.5" />
            )}
            {signInAgain.label}
          </DropdownMenuItem>
        ) : null}
        {copySignInLink ? (
          <DropdownMenuItem disabled={copySignInLink.disabled} onSelect={copySignInLink.onCopyLink}>
            <Link className="size-3.5" />
            {t('accounts.claude.copySignInLink', 'Copy sign-in link instead')}
          </DropdownMenuItem>
        ) : null}
        {reserve && (
          <DropdownMenuItem disabled={reserve.disabled} onSelect={reserve.onToggle}>
            {reserve.reserved ? <ShieldOff /> : <Shield />}
            {reserve.reserved
              ? t('accounts.reserve.clear', 'Use as a regular account')
              : t('accounts.reserve.set', 'Keep in reserve')}
          </DropdownMenuItem>
        )}
        {pause ? (
          <DropdownMenuItem disabled={pause.disabled} onSelect={pause.onToggle}>
            {pause.paused ? <Play className="size-3.5" /> : <Pause className="size-3.5" />}
            {pause.paused
              ? t('accounts.pause.resume', 'Resume account for auto switching')
              : t('accounts.pause.pause', 'Pause account from auto switching')}
          </DropdownMenuItem>
        ) : null}
        {(openWindow || reapply || rename || signInAgain || copySignInLink || reserve || pause) &&
        remove ? (
          <DropdownMenuSeparator />
        ) : null}
        {remove ? (
          <DropdownMenuItem
            variant="destructive"
            disabled={remove.disabled}
            onSelect={remove.onRemove}
          >
            <Trash2 className="size-3.5" />
            {remove.label}
          </DropdownMenuItem>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
