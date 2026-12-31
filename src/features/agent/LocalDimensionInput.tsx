// SPDX-License-Identifier: MPL-2.0
import { useId, type ComponentPropsWithoutRef } from 'react'

/** The service may accept dimensions outside our suggested presets. */
export function LocalDimensionInput({ presets, onValue, ...props }: ComponentPropsWithoutRef<'input'> & {
  presets: readonly string[]
  onValue: (value: string) => void
}) {
  const id = useId()
  return <>
    <input className="hbs-input" list={id} {...props} onChange={event =>
      onValue(event.currentTarget.value.replace(/^(\d+)\s*[×Xx]\s*(\d+)$/u, '$1x$2'))} />
    <datalist id={id}>{presets.map(value => <option key={value} value={value} />)}</datalist>
  </>
}
