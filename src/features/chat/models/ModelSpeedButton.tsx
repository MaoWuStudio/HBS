// SPDX-License-Identifier: MPL-2.0
import { usePrototypeText } from '@/i18n/usePrototypeText'
import '@/frontends/default/templates/ModelMenuTemplate.css'
import {
  presentModelSpeedBadge,
  type ModelSpeedCapability,
  type ModelSpeedTier,
} from './modelSpeedTier'

export interface ModelSpeedButtonProps {
  readonly tier: ModelSpeedTier
  readonly capability: ModelSpeedCapability
  readonly onCycle: () => void
}

export function ModelSpeedButton({ tier, capability, onCycle }: ModelSpeedButtonProps) {
  const uiText = usePrototypeText()
  if (!capability.supported || capability.tiers.length === 0) return null

  const badge = presentModelSpeedBadge(tier, capability)
  const tierName = badge.tier === 'fast'
    ? `${uiText('快速')} ${badge.multiplier}`
    : badge.tier === 'ultrafast'
      ? `${uiText('极速')} ${badge.multiplier}`
      : badge.tier === 'flex'
        ? `Flex ${badge.multiplier}`
        : uiText('标准')
  const label = uiText('调速：{{tier}}', { tier: tierName })

  return (
    <button
      type="button"
      data-speed-tier={badge.tier}
      aria-label={label}
      data-hbs-tooltip={label}
      onClick={(event) => {
        event.stopPropagation()
        onCycle()
      }}
      className={`hbs-model-speed-btn hbs-model-speed-btn--${badge.tier}`}
    >
      {badge.tier === 'standard' && (
        <svg
          width="12"
          height="12"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.75"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M13 2 4 14h7l-1 8 9-12h-7l1-8Z" />
        </svg>
      )}
      {badge.tier === 'fast' && (
        <>
          <svg width="10" height="10" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
            <path d="M13 2 4 14h7l-1 8 9-12h-7l1-8Z" />
          </svg>
          <span>{badge.multiplier}</span>
        </>
      )}
      {badge.tier === 'ultrafast' && (
        <>
          <svg width="14" height="10" viewBox="0 0 32 24" fill="currentColor" aria-hidden="true">
            <path d="M11 2 3 14h6l-1 8 8-12h-6l1-8Z" />
            <path d="M23 2 15 14h6l-1 8 8-12h-6l1-8Z" />
          </svg>
          <span>{badge.multiplier}</span>
        </>
      )}
      {badge.tier === 'flex' && (
        <>
          <svg
            width="10"
            height="10"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M5 22h14" />
            <path d="M5 2h14" />
            <path d="M17 22v-4.172a2 2 0 0 0-.586-1.414L12 12l-4.414 4.414A2 2 0 0 0 7 17.828V22" />
            <path d="M7 2v4.172a2 2 0 0 0 .586 1.414L12 12l4.414-4.414A2 2 0 0 0 17 6.172V2" />
          </svg>
          <span>{badge.multiplier}</span>
        </>
      )}
    </button>
  )
}
