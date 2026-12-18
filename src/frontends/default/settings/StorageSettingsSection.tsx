// SPDX-License-Identifier: MPL-2.0
import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react'
import { useNavigate } from 'react-router-dom'
import {
  STORAGE_CATEGORY_IDS,
  type StorageBreakdownItemId,
  type StorageCategoryDto,
  type StorageCategoryId,
  type StorageCleanupTarget,
  type StorageDirectoryTarget,
  type StorageUsageSnapshotDto,
} from '@shared/contracts/storageManagement'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { useI18n } from '@/i18n/I18nProvider'
import { DiagnosticExportButton } from '@/components/common/DiagnosticExportButton'
import { usePrototypeUi } from '../shell/PrototypeUi'
import './StorageSettingsSection.css'

export function formatStorageByteSize(bytes: number): string {
  const safe = Number.isFinite(bytes) && bytes > 0 ? bytes : 0
  if (safe < 1024) return `${Math.round(safe)} B`
  const kb = safe / 1024
  if (kb < 1024) return `${kb < 10 ? kb.toFixed(1) : Math.round(kb)} KB`
  const mb = kb / 1024
  if (mb < 1024) return `${mb < 100 ? mb.toFixed(1) : Math.round(mb)} MB`
  const gb = mb / 1024
  return `${gb.toFixed(2)} GB`
}

function categoryLabelKey(id: StorageCategoryId): string {
  switch (id) {
    case 'chats':
      return '聊天与会话'
    case 'voiceMedia':
      return '语音与媒体缓存'
    case 'worktrees':
      return '工作树'
    case 'browserExtensions':
      return '浏览器与扩展'
    case 'other':
      return '其他'
  }
}

function breakdownLabelKey(id: StorageBreakdownItemId): string {
  switch (id) {
    case 'activeChats':
      return '聊天会话'
    case 'subagents':
      return '子智能体'
    case 'archivedChats':
      return '已归档的会话'
    case 'chatAttachments':
      return '会话附件与原件'
    case 'generativeUi':
      return '交互视图与预览卡片'
    case 'sharedDatabase':
      return '共享历史记录数据库'
    case 'ttsCache':
      return '语音朗读（TTS）持久化缓存'
    case 'liveVoiceRecordings':
      return '实时通话原声录音'
    case 'dictationRecordings':
      return '最近听写暂存录音'
    case 'installedExtensions':
      return '已安装插件与私有数据'
    case 'authoredPluginSources':
      return '自建插件受管源码'
    case 'browserRuntimeData':
      return '内置浏览器与网页扩展'
  }
}

function findCategory(
  snapshot: StorageUsageSnapshotDto | null,
  id: StorageCategoryId,
): StorageCategoryDto | undefined {
  return snapshot?.categories.find((entry) => entry.id === id)
}

function findBreakdownBytes(
  category: StorageCategoryDto | undefined,
  itemId: StorageBreakdownItemId,
): number {
  return category?.items?.find((item) => item.id === itemId)?.bytes ?? 0
}

export function StorageSettingsSection() {
  const { t } = useI18n()
  const uiText = usePrototypeText()
  const ui = usePrototypeUi()
  const navigate = useNavigate()

  const [snapshot, setSnapshot] = useState<StorageUsageSnapshotDto | null>(null)
  const [loading, setLoading] = useState(false)
  const [cleaningTarget, setCleaningTarget] = useState<StorageCleanupTarget | null>(null)
  const [openingTarget, setOpeningTarget] = useState<StorageDirectoryTarget | null>(null)
  const [error, setError] = useState<string | null>(null)
  const epochRef = useRef(0)

  const refresh = useCallback(async () => {
    if (typeof window === 'undefined' || typeof window.workbench?.inspectStorageUsage !== 'function') {
      return
    }
    const requestEpoch = ++epochRef.current
    setLoading(true)
    setError(null)
    try {
      const next = await window.workbench.inspectStorageUsage()
      if (requestEpoch !== epochRef.current) return
      setSnapshot(next)
    } catch (failure) {
      if (requestEpoch !== epochRef.current) return
      setError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      if (requestEpoch === epochRef.current) {
        setLoading(false)
      }
    }
  }, [])

  useEffect(() => {
    void refresh()
    return () => {
      epochRef.current += 1
    }
  }, [refresh])

  const handleOpenDirectory = async (target: StorageDirectoryTarget) => {
    if (openingTarget || typeof window.workbench?.openStorageDirectory !== 'function') return
    setOpeningTarget(target)
    try {
      const result = await window.workbench.openStorageDirectory({ target })
      if (!result.ok) {
        ui.notify(result.error ?? uiText('无法打开目标存储文件夹。'), 'error')
      }
    } catch (failure) {
      ui.notify(failure instanceof Error ? failure.message : String(failure), 'error')
    } finally {
      setOpeningTarget(null)
    }
  }

  const handleClearTtsCache = async () => {
    if (cleaningTarget || typeof window.workbench?.clearStorageCache !== 'function') return
    const confirmed = await ui.confirm({
      title: uiText('清理语音朗读缓存'),
      body: uiText('将删除此设备上缓存的语音朗读（TTS）音频文件。会话聊天记录、渠道密钥与朗读偏好均不受影响。'),
      label: uiText('清理缓存'),
    })
    if (!confirmed) return
    setCleaningTarget('tts_cache')
    setError(null)
    try {
      const result = await window.workbench.clearStorageCache({ target: 'tts_cache' })
      if (!result.ok) {
        setError(result.error ?? uiText('清理语音朗读缓存失败。'))
        return
      }
      if (result.snapshot) {
        setSnapshot(result.snapshot)
      } else {
        await refresh()
      }
      ui.notify(
        uiText('已清理语音朗读缓存，释放 {{size}}。', {
          size: formatStorageByteSize(result.freedBytes),
        }),
        'info',
      )
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setCleaningTarget(null)
    }
  }

  const handleClearVoiceRecordings = async () => {
    if (cleaningTarget || typeof window.workbench?.clearStorageCache !== 'function') return
    const confirmed = await ui.confirm({
      title: uiText('清理本地录音缓存'),
      body: uiText('将永久删除本地暂存的最近听写录音与实时通话原声缓存。已写入会话历史的文字消息与通话纪要会完整保留。'),
      label: uiText('清理录音缓存'),
    })
    if (!confirmed) return
    setCleaningTarget('voice_recordings')
    setError(null)
    try {
      const result = await window.workbench.clearStorageCache({ target: 'voice_recordings' })
      if (!result.ok) {
        setError(result.error ?? uiText('清理本地录音缓存失败。'))
        return
      }
      if (result.snapshot) {
        setSnapshot(result.snapshot)
      } else {
        await refresh()
      }
      ui.notify(
        uiText('已清理本地录音缓存，释放 {{size}}。', {
          size: formatStorageByteSize(result.freedBytes),
        }),
        'info',
      )
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setCleaningTarget(null)
    }
  }

  const chatsCategory = findCategory(snapshot, 'chats')
  const voiceCategory = findCategory(snapshot, 'voiceMedia')
  const worktreesCategory = findCategory(snapshot, 'worktrees')
  const browserExtensionsCategory = findCategory(snapshot, 'browserExtensions')

  const ttsCacheBytes = findBreakdownBytes(voiceCategory, 'ttsCache')
  const liveRecordingBytes = findBreakdownBytes(voiceCategory, 'liveVoiceRecordings')
  const dictationBytes = findBreakdownBytes(voiceCategory, 'dictationRecordings')
  const voiceRecordingTotalBytes = liveRecordingBytes + dictationBytes
  const archivedChatBytes = findBreakdownBytes(chatsCategory, 'archivedChats')
  const extensionsGovernanceBytes =
    findBreakdownBytes(browserExtensionsCategory, 'installedExtensions')
    + findBreakdownBytes(browserExtensionsCategory, 'authoredPluginSources')

  const orderedCategories = STORAGE_CATEGORY_IDS.map((id) => ({
    id,
    bytes: findCategory(snapshot, id)?.bytes ?? 0,
  }))
  const nonZeroSegments = orderedCategories.filter((entry) => entry.bytes > 0)

  const appDataDirEntry = snapshot?.directories.find((dir) => dir.target === 'app_data')
  const extensionsDirEntry = snapshot?.directories.find((dir) => dir.target === 'extensions_root')
  const authoringPluginsDirEntry = snapshot?.directories.find((dir) => dir.target === 'authoring_plugins_root')
  const worktreesDirEntry = snapshot?.directories.find((dir) => dir.target === 'worktrees_root')

  const renderBreakdownCount = (id: StorageBreakdownItemId, count: number | undefined) => {
    if (typeof count !== 'number') return null
    if (id === 'activeChats' || id === 'archivedChats') {
      return uiText('{{count}} 个会话', { count })
    }
    if (id === 'subagents') {
      return uiText('{{count}} 个子会话', { count })
    }
    if (id === 'dictationRecordings') {
      return uiText('{{count}} 段录音', { count })
    }
    return null
  }

  const busy = loading || cleaningTarget !== null

  return (
    <div className="hbs-storage-settings" data-testid="storage-settings-section">
      <div className="hbs-storage-group">
        <div className="hbs-storage-card">
          <div className="hbs-storage-row">
            <div className="hbs-storage-row-main">
              <div className="hbs-storage-row-label">{t('diagnostics.title')}</div>
              <div className="hbs-storage-row-desc">{t('diagnostics.description')}</div>
            </div>
            <div className="hbs-storage-row-right">
              <DiagnosticExportButton settings target={{ kind: 'recent' }} />
            </div>
          </div>
        </div>
      </div>
      {/* 1. 此设备 */}
      <div className="hbs-storage-group">
        <div className="hbs-storage-group-head">
          <div className="hbs-storage-group-title">{uiText('此设备')}</div>
          <div className="hbs-storage-group-sub">
            {uiText('管理存储在此电脑上的聊天记录、音频缓存与工作树')}
          </div>
        </div>
        <div className="hbs-storage-card">
          <div className="hbs-storage-overview-body">
            <div className="hbs-storage-summary-head">
              <div className="hbs-storage-total-title">
                {snapshot
                  ? uiText('鸿宝书 占用 {{size}}', { size: formatStorageByteSize(snapshot.totalBytes) })
                  : uiText('正在统计存储空间…')}
              </div>
              <button
                type="button"
                className="hbs-storage-btn"
                disabled={busy}
                onClick={() => {
                  void refresh()
                }}
              >
                {loading ? uiText('正在刷新…') : uiText('刷新')}
              </button>
            </div>

            <div className="hbs-storage-bar" aria-hidden="true">
              {nonZeroSegments.map((segment) => (
                <div
                  key={segment.id}
                  className="hbs-storage-bar-segment"
                  data-category={segment.id}
                  style={{ '--hbs-storage-grow': Math.max(segment.bytes, 1) } as CSSProperties}
                />
              ))}
            </div>

            <ul className="hbs-storage-legend" role="list">
              {orderedCategories.map((entry) => (
                <li key={entry.id} className="hbs-storage-legend-item">
                  <div className="hbs-storage-legend-top">
                    <span className="hbs-storage-dot" data-category={entry.id} aria-hidden="true" />
                    <span className="hbs-storage-legend-label">{uiText(categoryLabelKey(entry.id))}</span>
                  </div>
                  <div className="hbs-storage-legend-size">{formatStorageByteSize(entry.bytes)}</div>
                </li>
              ))}
            </ul>

            <div className="hbs-storage-breakdowns">
              <details className="hbs-storage-details" open>
                <summary className="hbs-storage-summary">{uiText('聊天存储占用明细')}</summary>
                <ul className="hbs-storage-breakdown-list" role="list">
                  {(chatsCategory?.items ?? []).map((item) => {
                    const countText = renderBreakdownCount(item.id, item.itemCount)
                    return (
                      <li key={item.id} className="hbs-storage-breakdown-row">
                        <span className="hbs-storage-breakdown-name">
                          <span>{uiText(breakdownLabelKey(item.id))}</span>
                          {countText ? (
                            <span className="hbs-storage-breakdown-count">{countText}</span>
                          ) : null}
                        </span>
                        <span className="hbs-storage-breakdown-bytes">
                          {formatStorageByteSize(item.bytes)}
                        </span>
                      </li>
                    )
                  })}
                </ul>
              </details>

              {snapshot?.sessionStorage && <details className="hbs-storage-details">
                <summary className="hbs-storage-summary">{uiText('会话数据库明细（已计入聊天存储）')}</summary>
                <ul className="hbs-storage-breakdown-list" role="list">
                  {([
                    ['历史记录', snapshot.sessionStorage.historyBytes],
                    ['回退附加数据', snapshot.sessionStorage.rewindBytes],
                    ['去重图片', snapshot.sessionStorage.imageBytes],
                    ['去重正文', snapshot.sessionStorage.textBytes],
                    ['正文压缩已节省', snapshot.sessionStorage.compressionSavingsBytes],
                  ] as const).map(([label, bytes]) => (
                    <li key={label} className="hbs-storage-breakdown-row">
                      <span className="hbs-storage-breakdown-name">{uiText(label)}</span>
                      <span className="hbs-storage-breakdown-bytes">{formatStorageByteSize(bytes)}</span>
                    </li>
                  ))}
                </ul>
              </details>}

              <details className="hbs-storage-details">
                <summary className="hbs-storage-summary">{uiText('语音与媒体缓存明细')}</summary>
                <ul className="hbs-storage-breakdown-list" role="list">
                  {(voiceCategory?.items ?? []).map((item) => {
                    const countText = renderBreakdownCount(item.id, item.itemCount)
                    return (
                      <li key={item.id} className="hbs-storage-breakdown-row">
                        <span className="hbs-storage-breakdown-name">
                          <span>{uiText(breakdownLabelKey(item.id))}</span>
                          {countText ? (
                            <span className="hbs-storage-breakdown-count">{countText}</span>
                          ) : null}
                        </span>
                        <span className="hbs-storage-breakdown-bytes">
                          {formatStorageByteSize(item.bytes)}
                        </span>
                      </li>
                    )
                  })}
                </ul>
              </details>

              {browserExtensionsCategory?.items?.length ? (
                <details className="hbs-storage-details">
                  <summary className="hbs-storage-summary">{uiText('浏览器与扩展明细')}</summary>
                  <ul className="hbs-storage-breakdown-list" role="list">
                    {browserExtensionsCategory.items.map((item) => {
                      const countText = renderBreakdownCount(item.id, item.itemCount)
                      return (
                        <li key={item.id} className="hbs-storage-breakdown-row">
                          <span className="hbs-storage-breakdown-name">
                            <span>{uiText(breakdownLabelKey(item.id))}</span>
                            {countText ? (
                              <span className="hbs-storage-breakdown-count">{countText}</span>
                            ) : null}
                          </span>
                          <span className="hbs-storage-breakdown-bytes">
                            {formatStorageByteSize(item.bytes)}
                          </span>
                        </li>
                      )
                    })}
                  </ul>
                </details>
              ) : null}
            </div>
          </div>
        </div>
      </div>

      {/* 2. 各文件夹的存储用量 */}
      <div className="hbs-storage-group">
        <div className="hbs-storage-group-head">
          <div className="hbs-storage-group-title">{uiText('各文件夹的存储用量')}</div>
        </div>
        <div className="hbs-storage-card">
          <div className="hbs-storage-row">
            <div className="hbs-storage-row-main">
              <div className="hbs-storage-row-label">{uiText('应用数据文件夹')}</div>
              <code className="hbs-storage-path">{appDataDirEntry?.path ?? snapshot?.appDataPath ?? '—'}</code>
            </div>
            <div className="hbs-storage-row-right">
              <span className="hbs-storage-size-strong">
                {formatStorageByteSize(appDataDirEntry?.bytes ?? snapshot?.appDataBytes ?? 0)}
              </span>
              <button
                type="button"
                className="hbs-storage-btn"
                aria-label={uiText('浏览应用数据文件夹')}
                disabled={!snapshot || openingTarget !== null}
                onClick={() => {
                  void handleOpenDirectory('app_data')
                }}
              >
                {uiText('浏览')}
              </button>
            </div>
          </div>

          {extensionsDirEntry ? (
            <div className="hbs-storage-row">
              <div className="hbs-storage-row-main">
                <div className="hbs-storage-row-label">{uiText('扩展与插件文件夹')}</div>
                <code className="hbs-storage-path">{extensionsDirEntry.path}</code>
              </div>
              <div className="hbs-storage-row-right">
                <span className="hbs-storage-size-strong">
                  {formatStorageByteSize(extensionsDirEntry.bytes)}
                </span>
                <button
                  type="button"
                  className="hbs-storage-btn"
                  aria-label={uiText('浏览扩展与插件文件夹')}
                  disabled={openingTarget !== null}
                  onClick={() => {
                    void handleOpenDirectory('extensions_root')
                  }}
                >
                  {uiText('浏览')}
                </button>
              </div>
            </div>
          ) : null}

          {authoringPluginsDirEntry ? (
            <div className="hbs-storage-row">
              <div className="hbs-storage-row-main">
                <div className="hbs-storage-row-label">{uiText('自建插件源码文件夹')}</div>
                <code className="hbs-storage-path">{authoringPluginsDirEntry.path}</code>
              </div>
              <div className="hbs-storage-row-right">
                <span className="hbs-storage-size-strong">
                  {formatStorageByteSize(authoringPluginsDirEntry.bytes)}
                </span>
                <button
                  type="button"
                  className="hbs-storage-btn"
                  aria-label={uiText('浏览自建插件源码文件夹')}
                  disabled={openingTarget !== null}
                  onClick={() => {
                    void handleOpenDirectory('authoring_plugins_root')
                  }}
                >
                  {uiText('浏览')}
                </button>
              </div>
            </div>
          ) : null}

          {worktreesDirEntry ? (
            <div className="hbs-storage-row">
              <div className="hbs-storage-row-main">
                <div className="hbs-storage-row-label">{uiText('工作树默认文件夹')}</div>
                <code className="hbs-storage-path">{worktreesDirEntry.path}</code>
              </div>
              <div className="hbs-storage-row-right">
                <span className="hbs-storage-size-strong">
                  {formatStorageByteSize(worktreesDirEntry.bytes)}
                </span>
                <button
                  type="button"
                  className="hbs-storage-btn"
                  aria-label={uiText('浏览工作树默认文件夹')}
                  disabled={openingTarget !== null}
                  onClick={() => {
                    void handleOpenDirectory('worktrees_root')
                  }}
                >
                  {uiText('浏览')}
                </button>
              </div>
            </div>
          ) : null}
        </div>
      </div>

      {/* 3. 语音与音频缓存清理 */}
      <div className="hbs-storage-group">
        <div className="hbs-storage-group-head">
          <div className="hbs-storage-group-title">{uiText('语音与音频缓存')}</div>
        </div>
        <div className="hbs-storage-card">
          <div className="hbs-storage-row">
            <div className="hbs-storage-row-main">
              <div className="hbs-storage-row-label">{uiText('语音朗读（TTS）持久化缓存')}</div>
              <div className="hbs-storage-row-desc">
                {uiText('清理已缓存到本地磁盘的模型朗读音频（当前 {{size}}），不影响会话消息与朗读设置', {
                  size: formatStorageByteSize(ttsCacheBytes),
                })}
              </div>
            </div>
            <div className="hbs-storage-row-right">
              <button
                type="button"
                className="hbs-storage-btn"
                disabled={busy || ttsCacheBytes === 0}
                onClick={() => {
                  void handleClearTtsCache()
                }}
              >
                {cleaningTarget === 'tts_cache' ? uiText('正在清理…') : uiText('清理缓存')}
              </button>
            </div>
          </div>

          <div className="hbs-storage-row">
            <div className="hbs-storage-row-main">
              <div className="hbs-storage-row-label">{uiText('本地听写与通话录音缓存')}</div>
              <div className="hbs-storage-row-desc">
                {uiText(
                  '管理最近听写防丢录音（{{dictationSize}}）与实时通话原声缓存（{{liveSize}}），已写入会话的文字记录会保留',
                  {
                    dictationSize: formatStorageByteSize(dictationBytes),
                    liveSize: formatStorageByteSize(liveRecordingBytes),
                  },
                )}
              </div>
            </div>
            <div className="hbs-storage-row-right">
              <button
                type="button"
                className="hbs-storage-link-btn"
                onClick={() => navigate('/settings?section=voice')}
              >
                {uiText('前往语音设置 ›')}
              </button>
              <button
                type="button"
                className="hbs-storage-btn"
                disabled={busy || voiceRecordingTotalBytes === 0}
                onClick={() => {
                  void handleClearVoiceRecordings()
                }}
              >
                {cleaningTarget === 'voice_recordings' ? uiText('正在清理…') : uiText('清理录音缓存')}
              </button>
            </div>
          </div>
        </div>
      </div>

      {/* 4. 联动治理 */}
      <div className="hbs-storage-group">
        <div className="hbs-storage-group-head">
          <div className="hbs-storage-group-title">{uiText('数据与工作树治理')}</div>
        </div>
        <div className="hbs-storage-card">
          <div className="hbs-storage-row">
            <div className="hbs-storage-row-main">
              <div className="hbs-storage-row-label">{uiText('管理扩展与插件')}</div>
              <div className="hbs-storage-row-desc">
                {uiText('查看已安装扩展、自建插件源码或清理卸载后保留的插件数据（当前 {{size}}）', {
                  size: formatStorageByteSize(extensionsGovernanceBytes || (extensionsDirEntry?.bytes ?? 0)),
                })}
              </div>
            </div>
            <div className="hbs-storage-row-right">
              <button
                type="button"
                className="hbs-storage-btn"
                aria-label={uiText('管理扩展与插件')}
                onClick={() => navigate('/plugins?tab=installed')}
              >
                {uiText('管理')}
              </button>
            </div>
          </div>

          <div className="hbs-storage-row">
            <div className="hbs-storage-row-main">
              <div className="hbs-storage-row-label">{uiText('管理工作树')}</div>
              <div className="hbs-storage-row-desc">
                {uiText('查看工作树副本（当前 {{count}} 个 · {{size}}），并选择要保留的旧工作树数量', {
                  count: snapshot?.counts.managedWorktreeCount ?? 0,
                  size: formatStorageByteSize(worktreesCategory?.bytes ?? 0),
                })}
              </div>
            </div>
            <div className="hbs-storage-row-right">
              <button
                type="button"
                className="hbs-storage-btn"
                aria-label={uiText('管理工作树')}
                onClick={() => navigate('/settings?section=worktrees')}
              >
                {uiText('管理')}
              </button>
            </div>
          </div>

          <div className="hbs-storage-row">
            <div className="hbs-storage-row-main">
              <div className="hbs-storage-row-label">{uiText('已归档对话')}</div>
              <div className="hbs-storage-row-desc">
                {uiText('恢复、查看或永久清理已归档对话（当前 {{count}} 个 · 约 {{size}}）', {
                  count: snapshot?.counts.archivedSessionCount ?? 0,
                  size: formatStorageByteSize(archivedChatBytes),
                })}
              </div>
            </div>
            <div className="hbs-storage-row-right">
              <button
                type="button"
                className="hbs-storage-btn"
                aria-label={uiText('管理已归档对话')}
                onClick={() => navigate('/settings?section=archive')}
              >
                {uiText('管理')}
              </button>
            </div>
          </div>
        </div>
      </div>

      {error ? (
        <div className="hbs-storage-banner" role="alert">
          {error}
        </div>
      ) : null}

      {snapshot && snapshot.issues.length > 0 ? (
        <div className="hbs-storage-banner" role="status">
          {uiText('部分目录或状态在统计时未能读取（共 {{count}} 项），其余数据仍正常显示。', {
            count: snapshot.issues.length,
          })}
        </div>
      ) : null}
    </div>
  )
}
