// SPDX-License-Identifier: MPL-2.0
import { SearchField } from '@/components/ui/SearchField'
import { ThemedSelect } from '@/components/ui/ThemedSelect'
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { Check, Download, FolderInput, RotateCw, Trash2, X } from 'lucide-react'
import type {
  HbsBrowserLanguagePackInfo,
  HbsBrowserLanguagePacksState,
} from '@hongbaoshu/frontend-api/plugin'
import { browserUserServiceError } from '@shared/browser/browserUserServiceErrors'
import { useI18n } from '@/i18n/I18nProvider'
import { useNativeSurfaceOverlay } from '@/features/workbench/nativeSurfaceVisibility'
import { useBrowserServiceText as usePrototypeText } from './useBrowserServiceText'

type PackFilter = 'all' | 'installed' | 'available'

function formatPackBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 MB'
  const mb = bytes / (1024 * 1024)
  return mb >= 10 ? `${mb.toFixed(1)} MB` : `${mb.toFixed(2)} MB`
}

export function BrowserLanguagePacksSettings() {
  const text = usePrototypeText()
  const { runtimeLocale } = useI18n()
  const runtimeLocaleRef = useRef(runtimeLocale)
  runtimeLocaleRef.current = runtimeLocale
  const mirrorSelectId = useId()
  const customMirrorInputId = useId()
  const confirmTitleId = useId()

  const [snapshot, setSnapshot] = useState<HbsBrowserLanguagePacksState | null>(null)
  const [filter, setFilter] = useState<PackFilter>('all')
  const [search, setSearch] = useState('')
  const [mirrorDraft, setMirrorDraft] = useState('mozilla')
  const [customMirrorDraft, setCustomMirrorDraft] = useState('')
  const [busyAction, setBusyAction] = useState(false)
  const [error, setError] = useState('')
  const [statusMessage, setStatusMessage] = useState('')
  const [confirmRemovePack, setConfirmRemovePack] = useState<HbsBrowserLanguagePackInfo | null>(null)

  const confirmDialogRef = useRef<HTMLDialogElement | null>(null)
  useNativeSurfaceOverlay(Boolean(confirmRemovePack), () => [confirmDialogRef.current])

  const loadPacks = useCallback(async () => {
    const response = await window.workbench.browserTranslationRequest({ method: 'languagePacks' })
    if (response && 'packs' in response && !('importedModelIds' in response)) {
      setSnapshot(response)
      setMirrorDraft(response.mirror)
      setCustomMirrorDraft(response.customMirrorUrl ?? '')
    }
  }, [])

  useEffect(() => {
    let active = true
    void loadPacks().catch((err) => {
      if (active) setError(browserUserServiceError(err, { locale: runtimeLocaleRef.current }))
    })
    const unsubscribe = window.workbench.onBrowserLanguagePacksChanged?.((next) => {
      if (!active) return
      setSnapshot(next)
    })
    return () => {
      active = false
      unsubscribe?.()
    }
  }, [loadPacks])

  useEffect(() => {
    const dialog = confirmDialogRef.current
    if (!dialog) return
    if (confirmRemovePack && !dialog.open) {
      dialog.returnValue = ''
      dialog.showModal()
    } else if (!confirmRemovePack && dialog.open) {
      dialog.close()
    }
  }, [confirmRemovePack])

  const handleConfirmDialogClose = useCallback(() => {
    const dialog = confirmDialogRef.current
    const targetPack = confirmRemovePack
    const chosen = dialog?.returnValue ?? ''
    if (dialog) {
      dialog.returnValue = ''
    }
    setConfirmRemovePack(null)
    if (chosen === 'remove' && targetPack) {
      setError('')
      setStatusMessage('')
      setBusyAction(true)
      void window.workbench.browserTranslationRequest({
        method: 'removeLanguagePack',
        code: targetPack.code,
      }).then((next) => {
        if (next && 'packs' in next && !('importedModelIds' in next)) {
          setSnapshot(next)
        }
        setStatusMessage(`${text('已卸载语言包')}：${targetPack.label}`)
      }).catch((err) => {
        setError(browserUserServiceError(err, { locale: runtimeLocaleRef.current }))
      }).finally(() => {
        setBusyAction(false)
      })
    }
  }, [confirmRemovePack, text])

  const installPack = (pack: HbsBrowserLanguagePackInfo, direction: 'inbound' | 'bidirectional') => {
    setError('')
    setStatusMessage('')
    void window.workbench.browserTranslationRequest({
      method: 'installLanguagePack',
      code: pack.code,
      direction,
    }).then((next) => {
      if (next && 'packs' in next && !('importedModelIds' in next)) {
        setSnapshot(next)
      }
      setStatusMessage(`${text('语言包已就绪')}：${pack.label}`)
    }).catch((err) => {
      const msg = err instanceof Error ? err.message : String(err)
      if (!/abort/iu.test(msg)) {
        setError(browserUserServiceError(err, { locale: runtimeLocaleRef.current }))
      }
    })
  }

  const cancelPack = (code: string) => {
    setError('')
    void window.workbench.browserTranslationRequest({
      method: 'cancelLanguagePack',
      code,
    }).then((next) => {
      if (next && 'packs' in next && !('importedModelIds' in next)) {
        setSnapshot(next)
      }
    }).catch((err) => {
      setError(browserUserServiceError(err, { locale: runtimeLocaleRef.current }))
    })
  }

  const saveMirror = async (nextMirror: string, nextCustomUrl?: string) => {
    setError('')
    setStatusMessage('')
    setBusyAction(true)
    try {
      const next = await window.workbench.browserTranslationRequest({
        method: 'setLanguagePackMirror',
        mirror: nextMirror,
        ...(nextCustomUrl !== undefined ? { customMirrorUrl: nextCustomUrl } : {}),
      })
      if (next && 'packs' in next && !('importedModelIds' in next)) {
        setSnapshot(next)
        setMirrorDraft(next.mirror)
        setCustomMirrorDraft(next.customMirrorUrl ?? '')
      }
      setStatusMessage(text('已保存语言包下载源'))
    } catch (err) {
      setError(browserUserServiceError(err, { locale: runtimeLocaleRef.current }))
    } finally {
      setBusyAction(false)
    }
  }

  const importLocalArchive = async () => {
    setError('')
    setStatusMessage('')
    setBusyAction(true)
    try {
      const result = await window.workbench.browserTranslationRequest({ method: 'importLanguagePack' })
      if (result && 'importedModelIds' in result) {
        setSnapshot(result.snapshot)
        setStatusMessage(`${text('已从本地导入语言包')}（${result.importedModelIds.length} 个方向）`)
      }
    } catch (err) {
      setError(browserUserServiceError(err, { locale: runtimeLocaleRef.current }))
    } finally {
      setBusyAction(false)
    }
  }

  const bundledPacks = useMemo(
    () => (snapshot?.packs ?? []).filter((pack) => pack.bundled),
    [snapshot?.packs],
  )

  const extensionPacks = useMemo(() => {
    const keyword = search.trim().toLowerCase()
    return (snapshot?.packs ?? [])
      .filter((pack) => !pack.bundled)
      .filter((pack) => {
        if (filter === 'installed' && pack.installedDirection === 'none') return false
        if (filter === 'available' && pack.installedDirection !== 'none') return false
        if (!keyword) return true
        return `${pack.label} ${pack.nativeLabel} ${pack.code}`.toLowerCase().includes(keyword)
      })
  }, [snapshot?.packs, filter, search])

  return (
    <div className="hbs-browser-translation-pane">
      <div className="hbs-browser-group">
        <div className="hbs-browser-group-head">
          <span className="hbs-browser-group-title">{text('下载源与离线导入')}</span>
        </div>
        <div className="hbs-browser-settings-list">
          <div className="hbs-browser-settings-row is-stackable">
            <div className="hbs-browser-settings-row-top">
              <div>
                <label htmlFor={mirrorSelectId} className="hbs-browser-row-label">{text('语言包下载源')}</label>
                <small>{text('默认使用 Mozilla 官方全球加速源，所有文件均执行 SHA-256 完整性校验')}</small>
              </div>
              <div className="hbs-browser-row-controls">
                <ThemedSelect
                  id={mirrorSelectId}
                  className="hbs-browser-select"
                  value={mirrorDraft}
                  disabled={busyAction}
                  onChange={(event) => {
                    const nextMirror = event.target.value
                    setMirrorDraft(nextMirror)
                    if (nextMirror !== 'custom') {
                      void saveMirror(nextMirror)
                    }
                  }}
                >
                  {(snapshot?.mirrors ?? [{ id: 'mozilla', label: 'Mozilla 官方全球加速源（默认直连）', baseUrl: '' }]).map((item) => (
                    <option key={item.id} value={item.id}>{text(item.label)}</option>
                  ))}
                  <option value="custom">{text('自定义镜像地址')}</option>
                </ThemedSelect>
              </div>
            </div>
            {mirrorDraft === 'custom' && (
              <form
                className="hbs-browser-inline-add"
                onSubmit={(event) => {
                  event.preventDefault()
                  if (customMirrorDraft.trim()) {
                    void saveMirror('custom', customMirrorDraft.trim())
                  }
                }}
              >
                <input
                  id={customMirrorInputId}
                  aria-label={text('自定义镜像地址')}
                  value={customMirrorDraft}
                  spellCheck={false}
                  autoCorrect="off"
                  autoCapitalize="none"
                  placeholder="https://mirror.example.com/firefox-translations/"
                  onChange={(event) => setCustomMirrorDraft(event.target.value)}
                />
                <button
                  type="submit"
                  className="hbs-browser-outline-btn"
                  disabled={busyAction || !customMirrorDraft.trim()}
                >
                  {text('保存地址')}
                </button>
              </form>
            )}
          </div>

          <div className="hbs-browser-settings-row">
            <div>
              <strong>{text('从本地压缩包导入')}</strong>
              <small>{text('在内网或离线环境下导入包含官方 Bergamot 模型文件的 .zip 压缩包')}</small>
            </div>
            <button
              type="button"
              className="hbs-browser-outline-btn"
              disabled={busyAction}
              onClick={() => { void importLocalArchive() }}
            >
              <FolderInput size={13} aria-hidden="true" />
              {text('导入语言包…')}
            </button>
          </div>
        </div>
      </div>

      <div className="hbs-browser-group">
        <div className="hbs-browser-group-head">
          <span className="hbs-browser-group-title">{text('内置语言包')}</span>
        </div>
        <div className="hbs-browser-settings-list">
          {bundledPacks.map((pack) => (
            <div className="hbs-browser-settings-row" key={pack.code}>
              <div>
                <div className="hbs-browser-record-title-line">
                  <strong>{pack.label} ↔ English</strong>
                  <span className="hbs-browser-status-badge is-completed">
                    <Check size={11} aria-hidden="true" />
                    {text('双向就绪')}
                  </span>
                </div>
                <small>
                  {text('随安装包内置（base 档）')} · {formatPackBytes(pack.bidirectionalBytes)} · {text('断网可直接互译中英网页')}
                </small>
              </div>
              <span className="hbs-browser-pack-static-tag">{text('内置')}</span>
            </div>
          ))}
        </div>
      </div>

      <div className="hbs-browser-group">
        <div className="hbs-browser-group-head">
          <span className="hbs-browser-group-title">{text('扩展语言包')}</span>
          <div className="hbs-browser-group-actions">
            <div className="hbs-browser-mini-pills">
              {([
                ['all', '全部'],
                ['installed', '已安装'],
                ['available', '未安装'],
              ] as const).map(([id, label]) => (
                <button key={id} type="button" aria-pressed={filter === id} onClick={() => setFilter(id)}>
                  {text(label)}
                </button>
              ))}
            </div>
          </div>
        </div>

        <div role="search" className="hbs-browser-settings-bar">
          <SearchField
            spellCheck={false}
            autoCorrect="off"
            autoCapitalize="none"
            aria-label={text('搜索语言包')}
            value={search}
            onValueChange={setSearch}
            placeholder={text('搜索语言名称或代码，如 日语、ja、Français')}
          />
        </div>

        <div className="hbs-browser-settings-list">
          {extensionPacks.map((pack) => {
            const isDownloading = pack.status === 'downloading' && Boolean(pack.progress)
            const hasInbound = pack.installedDirection === 'inbound' || pack.installedDirection === 'bidirectional'
            const hasBidirectional = pack.installedDirection === 'bidirectional'
            const remainingOutboundBytes = hasInbound && !hasBidirectional ? pack.outboundBytes : pack.bidirectionalBytes

            return (
              <div className="hbs-browser-settings-row" key={pack.code}>
                <div className="hbs-browser-pack-main">
                  <div className="hbs-browser-record-title-line">
                    <strong>{pack.label}</strong>
                    <span className="hbs-browser-pack-code">{pack.nativeLabel} · {pack.code}</span>
                    {hasBidirectional && (
                      <span className="hbs-browser-status-badge is-completed">{text('双向已安装')}</span>
                    )}
                    {pack.installedDirection === 'inbound' && (
                      <span className="hbs-browser-status-badge is-completed">{text('单向已安装')}</span>
                    )}
                    {pack.installedDirection === 'outbound' && (
                      <span className="hbs-browser-status-badge">{text('反向已安装')}</span>
                    )}
                    {isDownloading && pack.progress && (
                      <span className="hbs-browser-status-badge">{text('下载中')} · {pack.progress.percent}%</span>
                    )}
                    {pack.status === 'failed' && (
                      <span className="hbs-browser-status-badge is-failed">{text('下载失败')}</span>
                    )}
                  </div>

                  {!isDownloading && (
                    <small>
                      {hasBidirectional
                        ? `${text('支持双向离线互译')} · ${formatPackBytes(pack.bidirectionalBytes)}`
                        : pack.installedDirection === 'inbound'
                          ? `${text('已支持将该语种网页离线译为中文或英文')} · ${text('补齐反向需')} ${formatPackBytes(remainingOutboundBytes)}`
                          : `${text('单向（读外文网页）')} ${formatPackBytes(pack.inboundBytes)} · ${text('双向互译')} ${formatPackBytes(pack.bidirectionalBytes)}`}
                    </small>
                  )}

                  {isDownloading && pack.progress && (
                    <div className="hbs-browser-pack-progress-wrap">
                      <progress
                        className="hbs-browser-pack-progress"
                        max={100}
                        value={pack.progress.percent}
                        aria-label={`${pack.label} ${text('下载进度')}`}
                      />
                      <small>
                        {formatPackBytes(pack.progress.transferredBytes)} / {formatPackBytes(pack.progress.totalBytes)}
                      </small>
                    </div>
                  )}

                  {pack.error && !isDownloading && (
                    <small role="alert" className="hbs-browser-record-error">
                      {browserUserServiceError(pack.error, { locale: runtimeLocale })}
                    </small>
                  )}
                </div>

                <div className="hbs-browser-library-actions">
                  {isDownloading ? (
                    <button
                      type="button"
                      className="hbs-browser-outline-btn"
                      onClick={() => cancelPack(pack.code)}
                    >
                      <X size={12} aria-hidden="true" />
                      {text('取消')}
                    </button>
                  ) : (
                    <>
                      {pack.installedDirection === 'none' && (
                        <>
                          <button
                            type="button"
                            className="hbs-browser-outline-btn"
                            disabled={busyAction}
                            data-hbs-tooltip={`${pack.label} → 中文 / English`} aria-description={`${pack.label} → 中文 / English`}
                            onClick={() => installPack(pack, 'inbound')}
                          >
                            {pack.status === 'failed' ? <RotateCw size={12} aria-hidden="true" /> : <Download size={12} aria-hidden="true" />}
                            {text('下载单向')}
                          </button>
                          <button
                            type="button"
                            className="hbs-browser-outline-btn"
                            disabled={busyAction}
                            data-hbs-tooltip={`${pack.label} ↔ 中文 / English`} aria-description={`${pack.label} ↔ 中文 / English`}
                            onClick={() => installPack(pack, 'bidirectional')}
                          >
                            <Download size={12} aria-hidden="true" />
                            {text('下载双向')}
                          </button>
                        </>
                      )}

                      {(pack.installedDirection === 'inbound' || pack.installedDirection === 'outbound') && (
                        <button
                          type="button"
                          className="hbs-browser-outline-btn"
                          disabled={busyAction}
                          onClick={() => installPack(pack, 'bidirectional')}
                        >
                          <Download size={12} aria-hidden="true" />
                          {text('补齐双向')}
                        </button>
                      )}

                      {pack.installedDirection !== 'none' && (
                        <button
                          type="button"
                          className="hbs-browser-icon-btn"
                          aria-label={`${text('卸载')} ${pack.label}`}
                          data-hbs-tooltip={`${text('卸载')} ${pack.label}`}
                          disabled={busyAction}
                          onClick={() => setConfirmRemovePack(pack)}
                        >
                          <Trash2 size={14} />
                        </button>
                      )}
                    </>
                  )}
                </div>
              </div>
            )
          })}

          {extensionPacks.length === 0 && (
            <p className="hbs-browser-settings-empty">{text('没有匹配的语言包')}</p>
          )}
        </div>
      </div>

      {statusMessage && (
        <p role="status" aria-live="polite" className="hbs-browser-pack-status-note">
          {statusMessage}
        </p>
      )}
      {error && (
        <p role="alert" className="hbs-browser-settings-error">
          {error}
        </p>
      )}

      <dialog
        ref={confirmDialogRef}
        className="hbs-browser-pack-confirm-dialog"
        aria-labelledby={confirmTitleId}
        onClose={handleConfirmDialogClose}
      >
        <h1 id={confirmTitleId} className="hbs-browser-pack-confirm-title">
          {confirmRemovePack ? `${text('卸载语言包')}「${confirmRemovePack.label}」？` : text('卸载语言包')}
        </h1>
        <p className="hbs-browser-pack-confirm-body">
          {text('卸载后将释放本地磁盘空间；后续离线翻译该语种网页需重新下载语言包，或单次改用 AI 模型翻译。已缓存的历史译本不会被删除。')}
        </p>
        <form method="dialog" className="hbs-browser-pack-confirm-actions">
          <button type="submit" value="cancel" className="hbs-browser-outline-btn" autoFocus>
            {text('取消')}
          </button>
          <button type="submit" value="remove" className="is-danger-solid">
            {text('卸载语言包')}
          </button>
        </form>
      </dialog>
    </div>
  )
}
