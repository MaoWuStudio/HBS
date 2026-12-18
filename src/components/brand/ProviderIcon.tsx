// SPDX-License-Identifier: MPL-2.0
import { isProviderIconDataUrl } from '@shared/contracts/providerConfig'
import { providerReferenceIcon } from '@/features/content/referenceIconAssets'
import { AssetGlyph } from '@/components/ui/AssetGlyph'
import { useProviderCustomIcon } from './providerCustomIcons'
import azureColor from '@/assets/icons/providers/azure-color.svg'
import baichuanColor from '@/assets/icons/providers/baichuan-color.svg'
import bedrockColor from '@/assets/icons/providers/bedrock-color.svg'
import claudeColor from '@/assets/icons/providers/claude-color.svg'
import cohereColor from '@/assets/icons/providers/cohere-color.svg'
import copilotColor from '@/assets/icons/providers/copilot-color.svg'
import deepseekColor from '@/assets/icons/providers/deepseek-color.svg'
import doubaoColor from '@/assets/icons/providers/doubao-color.svg'
import geminiColor from '@/assets/icons/providers/gemini-color.svg'
import googleColor from '@/assets/icons/providers/google-color.svg'
import huggingfaceColor from '@/assets/icons/providers/huggingface-color.svg'
import hunyuanColor from '@/assets/icons/providers/hunyuan-color.svg'
import kimiColor from '@/assets/icons/providers/kimi-color.svg'
import metaColor from '@/assets/icons/providers/meta-color.svg'
import minimaxColor from '@/assets/icons/providers/minimax-color.svg'
import mistralColor from '@/assets/icons/providers/mistral-color.svg'
import openrouterColor from '@/assets/icons/providers/openrouter-color.svg'
import perplexityColor from '@/assets/icons/providers/perplexity-color.svg'
import qwenColor from '@/assets/icons/providers/qwen-color.svg'
import siliconcloudColor from '@/assets/icons/providers/siliconcloud-color.svg'
import stepfunColor from '@/assets/icons/providers/stepfun-color.svg'
import vertexaiColor from '@/assets/icons/providers/vertexai-color.svg'
import volcengineColor from '@/assets/icons/providers/volcengine-color.svg'
import xiaomimimoColor from '@/assets/icons/providers/xiaomimimo-color.svg'
import yiColor from '@/assets/icons/providers/yi-color.svg'
import zhipuColor from '@/assets/icons/providers/zhipu-color.svg'

const colors: Record<string, string> = {
  azure: azureColor,
  baichuan: baichuanColor,
  bedrock: bedrockColor,
  claude: claudeColor,
  cohere: cohereColor,
  copilot: copilotColor,
  deepseek: deepseekColor,
  doubao: doubaoColor,
  gemini: geminiColor,
  google: googleColor,
  huggingface: huggingfaceColor,
  hunyuan: hunyuanColor,
  kimi: kimiColor,
  meta: metaColor,
  minimax: minimaxColor,
  mistral: mistralColor,
  openrouter: openrouterColor,
  perplexity: perplexityColor,
  qwen: qwenColor,
  siliconcloud: siliconcloudColor,
  stepfun: stepfunColor,
  vertexai: vertexaiColor,
  volcengine: volcengineColor,
  xiaomimimo: xiaomimimoColor,
  yi: yiColor,
  zhipu: zhipuColor,
}

export function ProviderIcon({
  provider,
  model,
  customIcon,
  size = 14,
  className,
  label,
  fallback,
  variant = 'mono',
}: {
  provider?: string
  model?: string
  customIcon?: string | null
  size?: number
  className?: string
  label?: string
  fallback?: string
  variant?: 'mono' | 'color'
}) {
  const storedCustomIcon = useProviderCustomIcon(customIcon === undefined ? provider : undefined)
  const resolvedCustom = customIcon === null ? undefined : (customIcon ?? storedCustomIcon)
  if (resolvedCustom && isProviderIconDataUrl(resolvedCustom)) {
    return (
      <img
        src={resolvedCustom}
        width={size}
        height={size}
        className={className}
        alt={label ?? ''}
        aria-hidden={label ? undefined : true}
        draggable={false}
        style={{
          display: 'block',
          flexShrink: 0,
          width: size,
          height: size,
          objectFit: 'contain',
          borderRadius: Math.max(2, Math.round(size * 0.22)),
        }}
      />
    )
  }
  const icon = providerReferenceIcon(provider, model)
  if (variant === 'color' && icon && colors[icon.key]) {
    return (
      <img
        src={colors[icon.key]}
        width={size}
        height={size}
        className={className}
        alt={label ?? ''}
        aria-hidden={label ? undefined : true}
        draggable={false}
        style={{ display: 'block', flexShrink: 0 }}
      />
    )
  }
  return icon
    ? <AssetGlyph asset={icon.asset} size={size} className={className} label={label} />
    : fallback
      ? <span className={className} aria-hidden="true">{fallback}</span>
      : null
}
