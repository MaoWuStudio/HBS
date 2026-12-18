// SPDX-License-Identifier: MPL-2.0
export interface WorkspaceMediaEdit {
  action: 'trim' | 'remove' | 'extract' | 'gain' | 'fade' | 'speed' | 'rotate' | 'crop'
  revision: string
  startSec: number
  endSec: number
  /** Gain multiplier, fade seconds, playback factor, clockwise degrees or output aspect ratio. */
  value?: number
}

export function parseMediaEdit(value: unknown): WorkspaceMediaEdit {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid_media_edit')
  const props = Object.getOwnPropertyDescriptors(value)
  const action: unknown = props.action?.value
  const revision: unknown = props.revision?.value
  const startSec: unknown = props.startSec?.value
  const endSec: unknown = props.endSec?.value
  const amount: unknown = props.value?.value
  if (typeof revision !== 'string' || !/^[a-f0-9]{64}$/u.test(revision)
    || typeof startSec !== 'number' || !Number.isFinite(startSec) || startSec < 0
    || typeof endSec !== 'number' || !Number.isFinite(endSec) || endSec <= startSec
    || (action !== 'trim' && action !== 'remove' && action !== 'extract' && action !== 'gain'
      && action !== 'fade' && action !== 'speed' && action !== 'rotate' && action !== 'crop')) throw new Error('invalid_media_edit')
  if (action === 'trim' || action === 'remove' || action === 'extract') return { action, revision, startSec, endSec }
  if (typeof amount !== 'number' || !Number.isFinite(amount) || amount < 0 || (action !== 'gain' && amount === 0)
    || (action === 'speed' && (amount < .5 || amount > 2)) || (action === 'rotate' && ![90,180,270].includes(amount))
    || (action === 'fade' && amount > (endSec - startSec) / 2)) throw new Error('invalid_media_edit_value')
  return { action, revision, startSec, endSec, value: amount }
}
