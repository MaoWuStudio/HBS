// SPDX-License-Identifier: MPL-2.0
import { useId } from 'react'
import { Grip, Hand, Mouse } from 'lucide-react'
import { BUILTIN_SETTINGS } from '@shared/settings/settingsRegistry'
import type { ModelSelectorAppearancePreferences, ModelSelectorChannelBarSide, ModelSelectorChannelLayout } from '@/features/chat/models/modelSelectorPreferences'
import claude from '@/assets/icons/providers/claude-color.svg'
import deepseek from '@/assets/icons/providers/deepseek-color.svg'
import gemini from '@/assets/icons/providers/gemini-color.svg'
import mistral from '@/assets/icons/providers/mistral-color.svg'
import qwen from '@/assets/icons/providers/qwen-color.svg'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import './ChannelLayoutPicker.css'

const channels = [claude, deepseek, gemini, qwen, mistral]
const menuRows = ['模型', '能力路由', '推理强度', '会话预设']

function ChannelStrip({ side }: { side: ModelSelectorChannelBarSide }) {
  const vertical = side !== 'top'
  const length = vertical ? 108 : 152
  return (
    <g transform={vertical ? `translate(${side === 'left' ? 25 : 152} 0) rotate(90)` : undefined}>
      <g transform={vertical ? 'rotate(-90 8 11)' : undefined}>
        <Grip x="0" y="5" size={15} />
        <Hand x="5" y="13" size={15} fill="var(--surface-1)" stroke="var(--text-primary)" />
      </g>
      <svg x="30" width={length - 46} height="26" overflow="hidden">
        <g className="hbs-channel-layout-track">
          {channels.map((icon, index) => (
            <g key={icon} transform={`translate(${14 + index * 26} 13) rotate(${vertical ? -90 : 0})`}>
              {icon === deepseek && <>
                <rect x="-12" y="-12" width="24" height="24" rx="6" fill="var(--selected)" />
                <rect x="-6" y="10" width="12" height="2" rx="1" fill="var(--accent)" />
              </>}
              <image href={icon} x="-9" y="-9" width="18" height="18" />
            </g>
          ))}
        </g>
      </svg>
      <path d={`M26 9l-4 4 4 4 M${length - 10} 9l4 4-4 4`} fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
      <g transform={`translate(${length - 45} ${side === 'left' ? 1 : 26}) rotate(${vertical ? -90 : 0})`}>
        <Mouse x="-9" y="-9" size={18} fill="var(--surface-1)" stroke="var(--text-primary)" />
        <path className="hbs-channel-layout-wheel" d="M0-4v3" stroke="var(--accent)" strokeWidth="2.5" strokeLinecap="round" />
      </g>
    </g>
  )
}

function ChannelLayoutPreview({ channelLayout, channelBarSide }: ModelSelectorAppearancePreferences) {
  const uiText = usePrototypeText()
  const row = channelLayout === 'row'
  const vertical = !row && channelBarSide !== 'top'
  const width = vertical ? 118 : 150
  const x = vertical && channelBarSide === 'left' ? 33 : 1
  const y = row ? 4 : vertical ? 16 : 31
  return (
    <svg aria-hidden="true" viewBox="0 0 152 108" fill="currentColor" fontSize="10">
      <g transform={`translate(${x} ${y})`}>
        <rect width={width} height={row ? 103 : 76} rx="8" fill="var(--surface-1)" stroke="var(--border-strong)" />
        {row && (
          <g fill="var(--accent)">
            <rect x="4" y="4" width="142" height="23" rx="5" fill="var(--accent-soft)" />
            <text x="10" y="19">{uiText('渠道')}</text>
            <image href={deepseek} x="62" y="8" width="15" height="15" />
            <text x="80" y="19">DeepSeek</text>
            <path d="m136 12 3 3-3 3" stroke="currentColor" fill="none" />
          </g>
        )}
        {menuRows.map((label, index) => (
          <g key={label} transform={`translate(0 ${(row ? 40 : 13) + index * 17})`}>
            <foreignObject x="10" y="-8" width={width - 64} height="16">
              <span>{uiText(label)}</span>
            </foreignObject>
            {index !== 1 && <rect x={width - (index === 2 ? 38 : 52)} y="-2" width={index === 2 ? 16 : 30} height="4" rx="2" opacity=".32" />}
            <path d={`M${width - 14} -3l3 3-3 3`} stroke="currentColor" fill="none" opacity=".7" />
          </g>
        ))}
      </g>
      {!row && (
        <g className="hbs-channel-layout-strip" data-side={channelBarSide}>
          <ChannelStrip side={channelBarSide} />
        </g>
      )}
    </svg>
  )
}

export function ChannelLayoutPicker({ channelLayout, channelBarSide, onChange }: ModelSelectorAppearancePreferences & {
  onChange: (layout: ModelSelectorChannelLayout) => void
}) {
  const name = useId()
  const uiText = usePrototypeText()
  const setting = BUILTIN_SETTINGS['appearance.modelSelector.channelLayout']
  return (
    <span className="hbs-channel-layout" role="radiogroup" aria-label={uiText(setting.label)}>
      {setting.options.map(({ value, label }) => (
        <label key={value}>
          <input
            type="radio"
            name={name}
            value={value}
            aria-label={uiText(label)}
            data-hbs-tooltip={uiText(label)}
            checked={channelLayout === value}
            onChange={() => onChange(value)}
          />
          <ChannelLayoutPreview channelLayout={value} channelBarSide={channelBarSide} />
        </label>
      ))}
    </span>
  )
}
