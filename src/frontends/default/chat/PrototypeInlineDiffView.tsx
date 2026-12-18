// SPDX-License-Identifier: MPL-2.0
import type { WorkspaceTextDiff } from '@shared/workspace/workspaceTextDiff'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import './PrototypeEditedFiles.css'

export function mergeFrozenDiffsForPreview(
  diffs: readonly WorkspaceTextDiff[] | undefined,
): WorkspaceTextDiff | undefined {
  if (!diffs || diffs.length === 0) return undefined
  if (diffs.length === 1) return diffs[0]
  return {
    lines: diffs.flatMap((diff) => diff.lines),
    additions: diffs.reduce((sum, diff) => sum + diff.additions, 0),
    deletions: diffs.reduce((sum, diff) => sum + diff.deletions, 0),
    truncated: diffs.some((diff) => diff.truncated),
  }
}

export function PrototypeInlineDiffView({
  diffs,
  diffTooLarge = false,
  canOpenDiffSurface = false,
  onOpenDiffSurface,
}: {
  readonly diffs?: readonly WorkspaceTextDiff[]
  readonly diffTooLarge?: boolean
  readonly canOpenDiffSurface?: boolean
  readonly onOpenDiffSurface?: () => void
}) {
  const uiText = usePrototypeText()

  if (!diffs || diffs.length === 0) {
    return (
      <div className="hbs-inline-diff__notice">
        <span>{uiText(diffTooLarge ? '此文件变更较大，点击「在差异面板中查看」浏览完整对比。' : '此历史记录未保存行级差异快照。')}</span>
        {canOpenDiffSurface && onOpenDiffSurface && (
          <button
            type="button"
            className="hbs-inline-diff__action"
            onClick={onOpenDiffSurface}
          >
            {uiText('在差异面板中查看')}
          </button>
        )}
      </div>
    )
  }

  const anyTruncated = diffs.some((diff) => diff.truncated) || diffTooLarge

  return (
    <div className="hbs-inline-diff">
      <div className="hbs-inline-diff__scroll">
        <div className="hbs-inline-diff__table">
          {diffs.map((diff, dIdx) => (
            <div key={dIdx} className="hbs-inline-diff__hunk">
              {dIdx > 0 && <div className="hbs-inline-diff__separator" aria-hidden="true">···</div>}
              {diff.lines.map((line, lIdx) => {
                const prev = lIdx > 0 ? diff.lines[lIdx - 1] : undefined
                const hasGapSeparator = Boolean(
                  prev
                  && prev.type === 'context'
                  && line.type === 'context'
                  && (
                    (prev.oldLineNumber !== undefined && line.oldLineNumber !== undefined && line.oldLineNumber > prev.oldLineNumber + 1)
                    || (prev.newLineNumber !== undefined && line.newLineNumber !== undefined && line.newLineNumber > prev.newLineNumber + 1)
                  ),
                )
                const lineNum = line.type === 'remove'
                  ? line.oldLineNumber
                  : (line.newLineNumber ?? line.oldLineNumber)
                const sign = line.type === 'add' ? '+' : line.type === 'remove' ? '−' : ' '
                return (
                  <div key={`${dIdx}-${line.id}-${lIdx}`}>
                    {hasGapSeparator && <div className="hbs-inline-diff__separator" aria-hidden="true">···</div>}
                    <div
                      className={`hbs-inline-diff__row hbs-inline-diff__row--${line.type}`}
                    >
                      <span className="hbs-inline-diff__gutter" aria-hidden="true">
                        {lineNum ?? ''}
                      </span>
                      <span className="hbs-inline-diff__sign" aria-hidden="true">
                        {sign}
                      </span>
                      <span className="hbs-inline-diff__code">
                        {line.content === '' ? ' ' : line.content}
                      </span>
                    </div>
                  </div>
                )
              })}
            </div>
          ))}
        </div>
      </div>
      {anyTruncated && (
        <div className="hbs-inline-diff__footer">
          <span>{uiText('仅显示前段变更片段，完整对比可在差异面板查看。')}</span>
          {canOpenDiffSurface && onOpenDiffSurface && (
            <button
              type="button"
              className="hbs-inline-diff__action"
              onClick={onOpenDiffSurface}
            >
              {uiText('在差异面板中查看')}
            </button>
          )}
        </div>
      )}
    </div>
  )
}
