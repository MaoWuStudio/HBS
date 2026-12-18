// SPDX-License-Identifier: MPL-2.0
import type { ReactNode } from 'react'
import { ChevronRight, Loader2 } from 'lucide-react'
import { useI18n } from '@/i18n/I18nProvider'
import { FileTypeIcon } from './FileTypeIcon'
import './CodeViewer.css'

export interface FileViewerTab<T extends string = string> {
  key: T
  label: string
}

export interface FileViewerMetaItem {
  key: string
  content: ReactNode
  align?: 'left' | 'right'
}

interface FileViewerFrameProps<T extends string = string> {
  className?: string
  filePath: string
  dirty?: boolean
  tabs: Array<FileViewerTab<T>>
  activeTab: T
  onTabChange: (nextTab: T) => void
  metaItems: FileViewerMetaItem[]
  headerMetaItems?: FileViewerMetaItem[]
  headerActions?: ReactNode
  statusBarItems?: FileViewerMetaItem[]
  loading?: boolean
  actions?: ReactNode
  focusBanner?: ReactNode
  children: ReactNode
}

function PathBreadcrumb({ path, dirty = false }: { path: string; dirty?: boolean }) {
  const parts = path.split('/')
  return (
    <div className="code-viewer__breadcrumb">
      {parts.map((part, index) => (
        <span key={`${part}-${index}`} className="code-viewer__breadcrumb-segment">
          {index > 0 && <ChevronRight size={12} className="code-viewer__breadcrumb-sep" />}
          {index === parts.length - 1 ? (
            <span className="code-viewer__breadcrumb-file">
              <FileTypeIcon path={path} size={16} />
              <span className="code-viewer__breadcrumb-file-label">{part}</span>
              {dirty ? <span className="code-viewer__dirty-dot" aria-label="Unsaved changes" /> : null}
            </span>
          ) : (
            <span>{part}</span>
          )}
        </span>
      ))}
    </div>
  )
}

export function FileViewerFrame<T extends string = string>({
  className,
  filePath,
  dirty = false,
  tabs,
  activeTab,
  onTabChange,
  metaItems,
  headerMetaItems = [],
  headerActions,
  statusBarItems = [],
  loading = false,
  actions,
  focusBanner,
  children,
}: FileViewerFrameProps<T>) {
  const { t } = useI18n()
  const leftStatusBarItems = statusBarItems.filter((item) => item.align !== 'right')
  const rightStatusBarItems = statusBarItems.filter((item) => item.align === 'right')

  return (
    <div className={className ? `code-viewer ${className}` : 'code-viewer'}>
      <div className="code-viewer__header">
        <div className="code-viewer__header-main">
          <PathBreadcrumb path={filePath} dirty={dirty} />
        </div>

        {(headerMetaItems.length > 0 || headerActions) ? (
          <div className="code-viewer__header-side">
            {headerMetaItems.length > 0 ? (
              <div className="code-viewer__header-meta">
                {headerMetaItems.map((item) => (
                  <span key={item.key} className="code-viewer__meta-chip">
                    {item.content}
                  </span>
                ))}
              </div>
            ) : null}
            {headerActions ? (
              <div className="code-viewer__header-actions">
                {headerActions}
              </div>
            ) : null}
          </div>
        ) : null}
      </div>

      {(tabs.length > 1 || metaItems.length > 0 || actions) ? (
        <div className="code-viewer__toolbar">
          <div className="code-viewer__mode-tabs">
            {tabs.map((tab) => (
              <button
                key={tab.key}
                type="button"
                className={`code-viewer__mode-tab ${activeTab === tab.key ? 'code-viewer__mode-tab--active' : ''}`}
                onClick={() => onTabChange(tab.key)}
              >
                {tab.label}
              </button>
            ))}
          </div>

          <div className="code-viewer__toolbar-sep" />

          <div className="code-viewer__actions">
            {metaItems.map((item) => (
              <span key={item.key} className="code-viewer__meta-chip">
                {item.content}
              </span>
            ))}
            {actions}
          </div>
        </div>
      ) : null}

      {focusBanner}

      {loading && (
        <div className="code-viewer__loading-strip">
          <Loader2 size={13} className="code-viewer__state-spinner" />
          <span>{t('codeViewer.loading.sync')}</span>
        </div>
      )}

      {children}

      {statusBarItems.length > 0 ? (
        <div className="code-viewer__statusbar">
          {leftStatusBarItems.length > 0 ? (
            <div className="code-viewer__statusbar-group code-viewer__statusbar-group--left">
              {leftStatusBarItems.map((item, index) => (
                <div key={item.key} className="code-viewer__statusbar-entry">
                  {index > 0 ? <span className="code-viewer__statusbar-sep" aria-hidden="true" /> : null}
                  <div className="code-viewer__statusbar-item">
                    {item.content}
                  </div>
                </div>
              ))}
            </div>
          ) : null}
          <div className="code-viewer__statusbar-spacer" />
          {rightStatusBarItems.length > 0 ? (
            <div className="code-viewer__statusbar-group code-viewer__statusbar-group--right">
              {rightStatusBarItems.map((item, index) => (
                <div key={item.key} className="code-viewer__statusbar-entry">
                  {index > 0 ? <span className="code-viewer__statusbar-sep" aria-hidden="true" /> : null}
                  <div className="code-viewer__statusbar-item">
                    {item.content}
                  </div>
                </div>
              ))}
            </div>
          ) : null}
          {leftStatusBarItems.length === 0 && rightStatusBarItems.length === 0 ? (
            statusBarItems.map((item, index) => (
              <div key={item.key} className="code-viewer__statusbar-entry">
                {index > 0 ? <span className="code-viewer__statusbar-sep" aria-hidden="true" /> : null}
                <div className="code-viewer__statusbar-item">
                  {item.content}
                </div>
              </div>
            ))
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
