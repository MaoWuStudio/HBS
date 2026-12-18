// SPDX-License-Identifier: MPL-2.0
import { Copy, Check } from 'lucide-react'
import { useI18n } from '@/i18n/I18nProvider'
import { useWorkbenchStore } from '@/store'
import { useCopyFeedback } from '@/hooks/useCopyFeedback'

/**
 * 复制按钮 — 点击把 text 写入剪贴板，2 秒内显示"已复制"。
 * 从 MessageList 抽出为公共叶子组件，供聊天 markdown 渲染与工具结果共用。
 */
export function CopyButton({ text, label, className = 'tool-call__copy-btn' }: { text: string; label?: string; className?: string }) {
  const { t } = useI18n()
  const { copied, copy } = useCopyFeedback(text)
  const name = copied ? t('messageList.copied') : label ?? t('messageList.copy')
  const handleCopy = async (e: React.MouseEvent) => {
    e.stopPropagation()
    try {
      await copy(() => navigator.clipboard.writeText(text))
    } catch {
      useWorkbenchStore.getState().addToast({ type: 'error', message: t('messageList.action.copyFailed') })
    }
  }

  return (
    <button
      className={className}
      onClick={handleCopy}
      data-hbs-tooltip={name}
      data-copied={copied ? '' : undefined}
      aria-label={name}
      type="button"
    >
      {copied ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
    </button>
  )
}
