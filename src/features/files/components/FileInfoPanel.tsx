// SPDX-License-Identifier: MPL-2.0
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import { useI18n } from '@/i18n/I18nProvider'
import { useWorkbenchStore } from '@/store'
import type { WorkspaceFileOpenKind, WorkspaceFileResource } from '@shared/workspace/workspaceFiles'
import type { WorkspaceResourceIndexSnapshot } from '@shared/workspace/workspaceResources'
import { formatBytes, resolvePreviewSourceLabel } from './fileViewerFormatting'
import './CodeViewer.css'

export interface FileInfoPanelRow {
  key: string
  label: string
  value: ReactNode
}

interface FileInfoPanelProps {
  file: WorkspaceFileResource
  fileKind: WorkspaceFileOpenKind
  workspacePath?: string | null
  onOpenInSystem?: (() => void) | null
  extraRows?: FileInfoPanelRow[]
  message?: {
    title: string
    description: string
  } | null
}

export function FileInfoPanel({
  file,
  fileKind,
  workspacePath = null,
  onOpenInSystem = null,
  extraRows = [],
  message = null,
}: FileInfoPanelProps) {
  const { t } = useI18n()
  const showPreviewPolicy = file.readMode === 'metadata' || Boolean(file.maxInlinePreviewBytes)
  const previewSourceLabel = resolvePreviewSourceLabel(file)
  const [resourceSnapshot, setResourceSnapshot] = useState<WorkspaceResourceIndexSnapshot | null>(null)
  const [resourceLoading, setResourceLoading] = useState(false)
  const [resourceError, setResourceError] = useState<string | null>(null)
  const setActiveView = useWorkbenchStore((state) => state.setActiveView)
  const setPlanDocumentFocus = useWorkbenchStore((state) => state.setPlanDocumentFocus)

  const openPlanUsage = useCallback((usage: WorkspaceResourceIndexSnapshot['usages'][number]) => {
    if (usage.ownerType !== 'plan' && usage.ownerType !== 'plan-block') {
      return
    }

    setPlanDocumentFocus({
      planId: usage.ownerId,
      ...(usage.ownerType === 'plan-block' && usage.blockId ? { blockId: usage.blockId } : {}),
      source: 'files',
    })
    setActiveView('plan')
  }, [setActiveView, setPlanDocumentFocus])

  useEffect(() => {
    let cancelled = false
    const workbench = window.workbench

    if (!workspacePath || !file.path || !workbench?.getWorkspaceResourceIndex) {
      setResourceSnapshot(null)
      setResourceLoading(false)
      setResourceError(null)
      return () => {
        cancelled = true
      }
    }

    setResourceLoading(true)
    setResourceError(null)
    setResourceSnapshot(null)

    void workbench.getWorkspaceResourceIndex(workspacePath, file.path)
      .then((snapshot) => {
        if (!cancelled) {
          setResourceSnapshot(snapshot)
        }
      })
      .catch((error) => {
        if (!cancelled) {
          setResourceSnapshot(null)
          setResourceError(error instanceof Error ? error.message : String(error))
        }
      })
      .finally(() => {
        if (!cancelled) {
          setResourceLoading(false)
        }
      })

    return () => {
      cancelled = true
    }
  }, [file.path, workspacePath])

  const resourceRows = useMemo<FileInfoPanelRow[]>(() => {
    if (!workspacePath) {
      return []
    }

    if (resourceLoading) {
      return [{
        key: 'resource-index-loading',
        label: t('codeViewer.info.resourceId'),
        value: t('codeViewer.info.resourceIndexLoading'),
      }]
    }

    if (resourceError) {
      return [{
        key: 'resource-index-error',
        label: t('codeViewer.info.resourceId'),
        value: t('codeViewer.info.resourceIndexUnavailable', { message: resourceError }),
      }]
    }

    if (!resourceSnapshot) {
      return []
    }

    const { resource, derivedArtifacts, extractionJobs, usages } = resourceSnapshot

    return [
      {
        key: 'resource-id',
        label: t('codeViewer.info.resourceId'),
        value: resource.resourceId,
      },
      {
        key: 'resource-origin',
        label: t('codeViewer.info.resourceOrigin'),
        value: humanizeInternalLabel(resource.origin),
      },
      {
        key: 'resource-source-of-truth',
        label: t('codeViewer.info.sourceOfTruth'),
        value: humanizeInternalLabel(resource.sourceOfTruth),
      },
      {
        key: 'resource-artifacts',
        label: t('codeViewer.info.derivedArtifacts'),
        value: summarizeArtifacts(derivedArtifacts, t('codeViewer.info.resourceIndexNone')),
      },
      {
        key: 'resource-jobs',
        label: t('codeViewer.info.extractionJobs'),
        value: summarizeJobs(extractionJobs, t('codeViewer.info.resourceIndexNone')),
      },
      {
        key: 'resource-usages',
        label: t('codeViewer.info.resourceUsages'),
        value: renderUsages(
          usages,
          t('codeViewer.info.resourceIndexNone'),
          t('codeViewer.info.resourceIndexMore', { count: Math.max(0, usages.length - 4) }),
          t('codeViewer.action.openPlan'),
          t('codeViewer.action.openPlanBlock'),
          openPlanUsage,
        ),
      },
    ]
  }, [openPlanUsage, resourceError, resourceLoading, resourceSnapshot, t, workspacePath])

  return (
    <div className="code-viewer__info-panel">
      <div className="code-viewer__info-card">
        <strong>{t('codeViewer.info.title')}</strong>
        <div className="code-viewer__info-grid">
          <div className="code-viewer__info-row">
            <span>{t('codeViewer.info.kind')}</span>
            <strong>{fileKind}</strong>
          </div>
          <div className="code-viewer__info-row">
            <span>{t('codeViewer.info.mime')}</span>
            <strong>{file.mimeType || 'application/octet-stream'}</strong>
          </div>
          <div className="code-viewer__info-row">
            <span>{t('codeViewer.info.size')}</span>
            <strong>{formatBytes(file.byteLength)}</strong>
          </div>
          <div className="code-viewer__info-row">
            <span>{t('codeViewer.info.path')}</span>
            <strong>{file.path || '-'}</strong>
          </div>
          <div className="code-viewer__info-row">
            <span>{t('codeViewer.info.absolutePath')}</span>
            <strong>{file.absolutePath || '-'}</strong>
          </div>
          {extraRows.map((row) => (
            <div key={row.key} className="code-viewer__info-row">
              <span>{row.label}</span>
              <div className="code-viewer__info-value">{row.value}</div>
            </div>
          ))}
          {resourceRows.map((row) => (
            <div key={row.key} className="code-viewer__info-row">
              <span>{row.label}</span>
              <div className="code-viewer__info-value">{row.value}</div>
            </div>
          ))}
          {file.encoding ? (
            <div className="code-viewer__info-row">
              <span>{t('codeViewer.info.encoding')}</span>
              <strong>{file.encoding}</strong>
            </div>
          ) : null}
          {showPreviewPolicy ? (
            <div className="code-viewer__info-row">
              <span>{t('codeViewer.info.previewPolicy')}</span>
              <strong>
                {file.readMode === 'metadata'
                  ? t('codeViewer.info.metadataOnly')
                  : t('codeViewer.info.inlinePreview')}
                {typeof file.maxReadableBytes === 'number'
                  ? ` / ${t('codeViewer.info.maxTextRead', { size: formatBytes(file.maxReadableBytes) })}`
                  : ''}
                {typeof file.maxInlinePreviewBytes === 'number'
                  ? ` / ${t('codeViewer.info.maxInlinePreview', { size: formatBytes(file.maxInlinePreviewBytes) })}`
                  : ''}
              </strong>
            </div>
          ) : null}
          {file.fallbackReason ? (
            <div className="code-viewer__info-row">
              <span>{t('codeViewer.info.reason')}</span>
              <strong>{t(`codeViewer.reason.${file.fallbackReason}` as any)}</strong>
            </div>
          ) : null}
          {previewSourceLabel && previewSourceLabel !== 'embedded' ? (
            <div className="code-viewer__info-row">
              <span>{t('codeViewer.info.previewSource')}</span>
              <strong>{previewSourceLabel}</strong>
            </div>
          ) : null}
          {previewSourceLabel === 'embedded' ? (
            <div className="code-viewer__info-row">
              <span>{t('codeViewer.info.inlineData')}</span>
              <strong>{t('codeViewer.info.embeddedPreview')}</strong>
            </div>
          ) : null}
          {file.readMode === 'metadata' ? (
            <div className="code-viewer__info-row">
              <span>{t('codeViewer.info.contentStatus')}</span>
              <strong>{t('codeViewer.info.metadataOnly')}</strong>
            </div>
          ) : null}
          <div className="code-viewer__info-row">
            <span>{t('codeViewer.info.previewable')}</span>
            <strong>{file.isPreviewable ? t('codeViewer.info.yes') : t('codeViewer.info.no')}</strong>
          </div>
        </div>
      </div>

      {message && (
        <div className="code-viewer__info-card">
          <strong>{message.title}</strong>
          <p>{message.description}</p>
          {onOpenInSystem && (
            <button type="button" className="code-viewer__state-action" onClick={onOpenInSystem}>
              <span>{t('codeViewer.action.openExternal')}</span>
            </button>
          )}
        </div>
      )}
    </div>
  )
}

function humanizeInternalLabel(value?: string | null) {
  const normalized = (value ?? '').trim()
  if (!normalized) {
    return '-'
  }

  return normalized.replace(/[-_]+/g, ' ')
}

function truncateSummaryValue(value: string, maxLength = 48) {
  if (value.length <= maxLength) {
    return value
  }
  return `${value.slice(0, maxLength - 3)}...`
}

function summarizeArtifacts(
  artifacts: WorkspaceResourceIndexSnapshot['derivedArtifacts'],
  emptyLabel: string,
) {
  if (!artifacts.length) {
    return emptyLabel
  }

  const head = artifacts
    .slice(0, 3)
    .map((artifact) => {
      const locator = artifact.relativePath
        ? ` - ${truncateSummaryValue(artifact.relativePath.split('/').pop() || artifact.relativePath, 20)}`
        : ''
      return `${humanizeInternalLabel(artifact.kind)} (${humanizeInternalLabel(artifact.status)})${locator}`
    })
    .join(' / ')

  return artifacts.length > 3
    ? `${head} / +${artifacts.length - 3}`
    : head
}

function summarizeJobs(
  jobs: WorkspaceResourceIndexSnapshot['extractionJobs'],
  emptyLabel: string,
) {
  if (!jobs.length) {
    return emptyLabel
  }

  const head = jobs
    .slice(0, 3)
    .map((job) => `${humanizeInternalLabel(job.jobKind)} (${humanizeInternalLabel(job.status)})`)
    .join(' / ')

  return jobs.length > 3
    ? `${head} / +${jobs.length - 3}`
    : head
}

function renderUsages(
  usages: WorkspaceResourceIndexSnapshot['usages'],
  emptyLabel: string,
  moreLabel: string,
  openPlanLabel: string,
  openPlanBlockLabel: string,
  onOpenPlanUsage: (usage: WorkspaceResourceIndexSnapshot['usages'][number]) => void,
): ReactNode {
  if (!usages.length) {
    return emptyLabel
  }

  const visibleUsages = usages.slice(0, 4)

  return (
    <div className="code-viewer__resource-usage-list">
      {visibleUsages.map((usage) => {
        const fallbackOwnerLabel = usage.ownerType === 'plan-block' && usage.blockId
          ? `${truncateSummaryValue(usage.ownerId, 16)}#${truncateSummaryValue(usage.blockId, 12)}`
          : truncateSummaryValue(usage.ownerId, 20)
        const ownerLabel = truncateSummaryValue(usage.ownerTitle?.trim() || fallbackOwnerLabel, 48)
        const blockSummary = usage.ownerType === 'plan-block' && usage.blockSummary?.trim()
          ? truncateSummaryValue(usage.blockSummary.trim(), 72)
          : null
        const canOpenPlan = usage.ownerType === 'plan' || usage.ownerType === 'plan-block'

        return (
          <div key={usage.usageId} className="code-viewer__resource-usage-item">
            <div className="code-viewer__resource-usage-copy">
              <span className="code-viewer__resource-usage-label">
                {ownerLabel}
              </span>
              <span className="code-viewer__resource-usage-meta">
                {`${humanizeInternalLabel(usage.ownerType)} / ${humanizeInternalLabel(usage.usageKind)}`}
              </span>
              {blockSummary ? (
                <span className="code-viewer__resource-usage-meta">
                  {blockSummary}
                </span>
              ) : null}
            </div>
            {canOpenPlan ? (
              <button
                type="button"
                className="code-viewer__state-action"
                onClick={() => {
                  onOpenPlanUsage(usage)
                }}
              >
                <span>{usage.ownerType === 'plan-block' && usage.blockId ? openPlanBlockLabel : openPlanLabel}</span>
              </button>
            ) : null}
          </div>
        )
      })}
      {usages.length > visibleUsages.length ? (
        <span className="code-viewer__resource-usage-more">{moreLabel}</span>
      ) : null}
    </div>
  )
}
