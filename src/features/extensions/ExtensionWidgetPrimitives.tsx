// SPDX-License-Identifier: MPL-2.0
import type { ExtensionWidgetContribution } from '@shared/extensions/extensionContracts'

export function ExtensionWidgetPrimitive({ variant, progress, color }: {
  variant: Exclude<ExtensionWidgetContribution['variant'], 'pill' | undefined>
  progress?: number
  color: string
}) {
  if (variant === 'dot') return (
    <svg aria-hidden="true" width="7" height="7" viewBox="0 0 7 7" style={{ flex: 'none' }}>
      <circle cx="3.5" cy="3.5" r="3" fill={color} />
    </svg>
  )
  if (variant === 'meter') return (
    <svg aria-hidden="true" width="32" height="6" viewBox="0 0 32 6" style={{ flex: 'none' }}>
      <rect width="32" height="6" rx="3" fill="var(--border-subtle)" />
      {progress !== undefined && <rect width={32 * progress} height="6" rx="3" fill={color} />}
    </svg>
  )
  return (
    <svg aria-hidden="true" width="15" height="15" viewBox="0 0 16 16" style={{ flex: 'none' }}>
      <circle cx="8" cy="8" r="6" fill="none" stroke="var(--border-subtle)" strokeWidth="2" />
      {progress !== undefined && <circle cx="8" cy="8" r="6" fill="none" stroke={color} strokeWidth="2"
        transform="rotate(-90 8 8)" pathLength="100" strokeDasharray="100 100" strokeDashoffset={100 * (1 - progress)} />}
    </svg>
  )
}
