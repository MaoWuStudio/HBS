// SPDX-License-Identifier: MPL-2.0
import { useMemo } from 'react'
import { useMessagePresentationState } from '@/features/chat/activity/messagePresentationState'
import { ChevronDown, Minus, Plus, WrapText } from 'lucide-react'
import { useWorkbenchStore } from '@/store'
import { useI18n } from '@/i18n/I18nProvider'
import { CopyButton } from '@/components/ui/CopyButton'
import { useCodeBlockWrapping } from '@/features/content/codeBlockWrapping'
import { useChatFileOpener } from '@/features/chat/attachments/useChatFileOpener'
import { parseDiffBlock, parseDiffBlockPreview, resolveWorkspaceReference, type ChatFileReference, type MarkdownFileContext } from '@/features/chat/activity/chatRichContent'
import './MarkdownDiffBlock.css'

const DIFF_BLOCK_PREVIEW_LINES = 30

/** 围栏 ```diff / ```patch 块的纯展示渲染 —— 清晰 +/-，大 diff 折叠，复制 / 打开文件 */
export function MarkdownDiffBlock({ raw, fileContext, preferenceScope }: { raw: string; fileContext?: MarkdownFileContext | null; preferenceScope?: string }) {
  const { t } = useI18n()
  const openFile = useChatFileOpener()
  const [expanded, setExpanded] = useMessagePresentationState('diff-expanded', false)
  const sessionId = useWorkbenchStore((state) => state.currentSessionId)
  const [wrap, setWrap] = useCodeBlockWrapping(preferenceScope ?? sessionId ?? undefined, 'code')
  const preview = useMemo(
    () => (expanded ? null : parseDiffBlockPreview(raw, { maxLines: DIFF_BLOCK_PREVIEW_LINES })),
    [expanded, raw],
  )
  const full = useMemo(
    () => (expanded ? parseDiffBlock(raw) : null),
    [expanded, raw],
  )
  const parsed = full ?? preview!
  const totalLines = preview ? preview.totalLines : parsed.lines.length
  const isLarge = totalLines > DIFF_BLOCK_PREVIEW_LINES
  const visibleLines = parsed.lines
  const hiddenCount = Math.max(0, totalLines - visibleLines.length)

  const openableFile = useMemo<ChatFileReference | null>(() => {
    const candidate = parsed.filePaths[0]
    if (!candidate) return null
    const resolved = resolveWorkspaceReference(candidate)
    return resolved.ok ? { raw: candidate, path: resolved.relativePath, ...(fileContext ? { workspacePath: fileContext.workspacePath } : {}) } : null
  }, [parsed.filePaths, fileContext])

  return (
    <div className="message__diff-block" data-wrap={wrap}>
      <div className="message__diff-header">
        <span className="message__diff-stat message__diff-stat--add">+{parsed.additions}</span>
        <span className="message__diff-stat message__diff-stat--del">−{parsed.deletions}</span>
        {parsed.filePaths[0] && (
          <span className="message__diff-file" data-hbs-tooltip={parsed.filePaths.join(', ')}>{parsed.filePaths[0]}</span>
        )}
        <div className="message__diff-spacer" />
        <button type="button" className="message__diff-action" aria-label={t('content.code.wrap')} data-hbs-tooltip={t('content.code.wrap')} aria-pressed={wrap} onClick={() => setWrap(!wrap)}><WrapText size={14} /></button>
        {openableFile && (
          <button
            type="button"
            className="message__diff-action"
            onClick={() => openFile(openableFile)}
          >
            {t('chat.diff.openFile')}
          </button>
        )}
        <CopyButton text={raw} />
      </div>
      <div className="message__diff-body">
        {visibleLines.map((line, index) => (
          <div key={index} className={`message__diff-line message__diff-line--${line.type}`}>
            <span className="message__diff-sign" aria-hidden="true">
              {line.type === 'add' && <Plus size={10} />}
              {line.type === 'del' && <Minus size={10} />}
            </span>
            <code className="message__diff-code">{line.content.length > 0 ? line.content : ' '}</code>
          </div>
        ))}
      </div>
      {isLarge && (
        <button type="button" className="message__diff-more" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          <ChevronDown size={12} />
          <span>{expanded ? t('content.code.collapse') : t('chat.diff.showMore', { count: hiddenCount })}</span>
        </button>
      )}
    </div>
  )
}
