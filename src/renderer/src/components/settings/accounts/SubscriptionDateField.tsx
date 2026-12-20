import { useId, useState, useTransition } from 'react'
import { useTranslate } from '@/i18n/use-translate'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { useFieldError } from '@/components/ui/field-error'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { subscriptionEndExclusive } from '../../../../../shared/settings/subscription-dates'

export type SubscriptionDateControl = {
  date?: string
  disabled: boolean
  save: (date: string | null) => Promise<boolean>
}

export function SubscriptionDateField({
  account,
  control
}: {
  account: string
  control: SubscriptionDateControl
}) {
  const t = useTranslate()
  const inputId = useId()
  const [open, setOpen] = useState(false)
  const [draft, setDraft] = useState('')
  const [invalid, setInvalid] = useState(false)
  const [saving, startSaving] = useTransition()
  const error = useFieldError(
    invalid && t('accounts.subscription.invalid', 'Enter a valid date in YYYY-MM-DD format.')
  )
  const save = (value: string | null) => {
    if (value !== null && subscriptionEndExclusive(value) === undefined) {
      setInvalid(true)
      return
    }
    startSaving(async () => {
      if (await control.save(value)) {
        setOpen(false)
      }
    })
  }
  const title = t('accounts.subscription.label', 'Subscription end date')
  return (
    <div className="min-w-0 text-settings-detail @max-[460px]:col-span-2">
      <Popover
        open={open}
        onOpenChange={(next) => {
          setDraft(control.date ?? '')
          setInvalid(false)
          setOpen(next)
        }}
      >
        <PopoverTrigger asChild>
          <Button
            type="button"
            variant="link-muted"
            size="inlineInherit"
            className="max-w-full"
            disabled={control.disabled || saving}
            aria-label={`${title} · ${account} · ${control.date ?? ''}`}
          >
            {control.date
              ? t('accounts.subscription.saved', 'Manual end date · {{date}} UTC', {
                  date: control.date
                })
              : t('accounts.subscription.set', 'Set subscription end date')}
          </Button>
        </PopoverTrigger>
        <PopoverContent
          tone="panel"
          align="start"
          collisionPadding={8}
          aria-label={title}
          className="w-80 max-w-[calc(100vw-1rem)]"
        >
          <form
            className="space-y-3 p-4"
            onSubmit={(event) => {
              event.preventDefault()
              if (!saving && !control.disabled) {
                save(draft)
              }
            }}
          >
            <div className="space-y-1">
              <Label htmlFor={inputId}>{title}</Label>
              <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">{account}</p>
              <p className="text-xs text-muted-foreground">
                {t(
                  'accounts.subscription.help',
                  'Enter the last paid day in UTC. Orca uses it through that day and ignores past dates. Your provider does not verify this entry.'
                )}
              </p>
            </div>
            <div className="space-y-1">
              <Input
                id={inputId}
                type="text"
                placeholder={t('accounts.subscription.format', 'YYYY-MM-DD')}
                value={draft}
                disabled={saving || control.disabled}
                onChange={(event) => {
                  setInvalid(false)
                  setDraft(event.target.value)
                }}
                {...error.props}
              />
              {error.hint}
            </div>
            <div className="flex flex-wrap justify-end gap-2">
              {control.date && (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="mr-auto"
                  disabled={saving || control.disabled}
                  onClick={() => save(null)}
                >
                  {t('accounts.subscription.clear', 'Clear date')}
                </Button>
              )}
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={saving}
                onClick={() => setOpen(false)}
              >
                {t('accounts.subscription.cancel', 'Cancel')}
              </Button>
              <Button type="submit" size="sm" disabled={saving || control.disabled}>
                {t('accounts.subscription.save', 'Save')}
              </Button>
            </div>
          </form>
        </PopoverContent>
      </Popover>
    </div>
  )
}
