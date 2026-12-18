// SPDX-License-Identifier: MPL-2.0
import { useImperativeHandle, useRef, type ComponentPropsWithRef } from 'react'
import { CircleAlert, LoaderCircle, Search, X } from 'lucide-react'
import { usePrototypeText } from '@/i18n/usePrototypeText'

type SearchFieldProps = Omit<ComponentPropsWithRef<'input'>, 'type' | 'value' | 'defaultValue' | 'onChange'> & {
  type?: 'search' | 'text'
  value: string
  onValueChange: (value: string) => void
  shellClassName?: string
}

/** The page owns query semantics. Preserve the original input type, keyboard behavior and ref. */
export function SearchField({ ref, type = 'search', value, onValueChange, onKeyDown, shellClassName, ...input }: SearchFieldProps) {
  const text = usePrototypeText()
  const field = useRef<HTMLInputElement>(null)
  useImperativeHandle(ref, () => field.current!, [])
  const clearLabel = text('清空输入')
  const invalid = input['aria-invalid'] === true || input['aria-invalid'] === 'true'
  const busy = input['aria-busy'] === true || input['aria-busy'] === 'true'
  const Icon = invalid ? CircleAlert : busy ? LoaderCircle : Search
  return <div className={['hbs-field-shell', shellClassName].filter(Boolean).join(' ')}>
    <label>
      <Icon size={14} aria-hidden="true" />
      <input {...input} ref={field} type={type} value={value}
        onChange={event => onValueChange(event.currentTarget.value)}
        onKeyDown={event => {
          if ((event.key === 'Enter' || event.key === 'Escape') && (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229)) {
            event.stopPropagation()
            return
          }
          onKeyDown?.(event)
        }} />
    </label>
    {value && !input.disabled && !input.readOnly && <button type="button" className="hbs-field-clear"
      aria-label={clearLabel} data-hbs-tooltip={clearLabel}
      onMouseDown={event => event.preventDefault()}
      onClick={() => {
        field.current?.focus({ preventScroll: true })
        onValueChange('')
      }}><X size={13} aria-hidden="true" /></button>}
  </div>
}
