// SPDX-License-Identifier: MPL-2.0
import { useEffect, useState } from 'react'
import { HEADLESS_BROWSER_CHANNELS, type HeadlessBrowserSettings, type HeadlessBrowserSetup } from '@shared/browser/headlessBrowser'
import { useI18n } from '@/i18n/I18nProvider'
import { segList, type PrototypeFormItemInput, type PrototypeFormValues } from '@/features/configuration/prototypeFormModel'
import { prototypeInputValue } from './prototypeAgentResources'

const browserNames = { msedge: 'Microsoft Edge', chrome: 'Google Chrome', firefox: 'Firefox', webkit: 'WebKit' }

export function useHeadlessBrowserSetup(active: boolean, managePlugin: (installationId: string) => void) {
  const { t } = useI18n()
  const [setup, setSetup] = useState<HeadlessBrowserSetup | null>(null)
  const [draft, setDraft] = useState<HeadlessBrowserSettings>({ schemaVersion: 1, browser: 'msedge', retainSession: true })
  const [enabled, setEnabled] = useState(true)
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    if (!active) return
    let disposed = false
    let revision = 0
    const refresh = async () => {
      const request = ++revision
      try { const value = await window.workbench.getHeadlessBrowserSetup(); if (!disposed && request === revision) { setSetup(value); setError(null) } }
      catch (failure) { if (!disposed && request === revision) setError(String(failure)) }
    }
    void refresh()
    const unsubscribe = window.workbench.onExtensionsChanged?.(() => { void refresh() })
    return () => { disposed = true; unsubscribe?.() }
  }, [active])

  const configure = () => {
    const configured = setup?.configured ?? setup?.installed ?? false
    setDraft(setup?.settings ?? { schemaVersion: 1, browser: 'msedge', retainSession: true })
    setEnabled(configured ? setup?.configuredEnabled ?? setup?.enabled ?? false : true)
    setOpen(true)
  }
  const save = async () => {
    if (busy) return
    setBusy(true); setError(null)
    try {
      const saved = await window.workbench.saveHeadlessBrowserSetup({ settings: draft, enabled })
      setSetup(saved)
      setOpen(false)
    } catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)) }
    finally { setBusy(false) }
  }
  const yes = t('prototype.headless.yes'), no = t('prototype.headless.no')
  const canConfigure = setup !== null && setup.pluginInstalled !== false && setup.pluginEnabled !== false && setup.pluginReady !== false && !setup.pluginNeedsUpdate
  const booleanSegments = (value: boolean, change: (value: boolean) => void) => segList([yes, no], value ? yes : no, label => change(label === yes))
  const item: PrototypeFormItemInput = {
    title: t('prototype.headless.title'), sub: t('prototype.headless.description'), origin: 'MCP',
    meta: !setup ? t(error ? 'prototype.headless.statusError' : 'prototype.headless.loading')
      : setup.pluginInstalled === false ? t('prototype.headless.pluginMissing')
      : setup.pluginNeedsUpdate ? t('prototype.headless.pluginNeedsUpdate')
      : setup.pluginEnabled === false ? t('prototype.headless.pluginDisabled')
      : setup.pluginReady === false ? t('prototype.headless.pluginUnavailable')
      : setup.pluginError ? t('prototype.headless.configurationUnavailable')
      : setup.installed ? t(setup.enabled ? 'prototype.headless.enabled' : 'prototype.headless.disabled') : t('prototype.headless.notInstalled'),
    rowClick: configure, hasChev: true, chevClick: configure,
  }
  const values: PrototypeFormValues = {
    edShow: open, edClose: () => { if (!busy) setOpen(false) }, edCrumb: t('prototype.headless.title'), edTag: 'Playwright', edShowMeta: true, edHasFoot: true,
    edMetas: [
      { label: t('prototype.headless.browser'), hasSegs: true, segs: segList(HEADLESS_BROWSER_CHANNELS.map(channel => browserNames[channel]), browserNames[draft.browser], name => {
        const browser = HEADLESS_BROWSER_CHANNELS.find(channel => browserNames[channel] === name)!
        setDraft({ ...draft, browser })
      }) },
      { label: t('prototype.headless.executable'), isLine: true, text: draft.executablePath ?? '', ph: t('prototype.headless.executableHint'), change: event => {
        const value = prototypeInputValue(event).trim(); const next = { ...draft }; delete next.executablePath
        setDraft(value ? { ...next, executablePath: value } : next)
      } },
      { label: t('prototype.headless.retain'), hasSegs: true, segs: booleanSegments(draft.retainSession, retainSession => setDraft({ ...draft, retainSession })) },
      { label: t('prototype.headless.enable'), hasSegs: true, segs: booleanSegments(enabled, setEnabled) },
    ],
    edFootHint: error ?? (setup?.pluginNeedsUpdate ? t('prototype.headless.updateHint') : setup?.pluginError)
      ?? (setup?.pluginEnabled === false ? t('prototype.headless.enableHint') : t('prototype.headless.hint')),
    edActs: [
      ...(setup?.pluginInstalled === false ? [{ label: '安装浏览器控制插件', click: () => {
        if (!busy) void window.workbench.extensionsInstallFromPicker().then(async (result) => { if (!result.ok) { setError(result.error.message); return }; setSetup(await window.workbench.getHeadlessBrowserSetup()) }).catch((failure) => setError(String(failure)))
      } }] : []),
      ...(setup?.pluginId && !canConfigure ? [{ label: t(setup.pluginNeedsUpdate ? 'prototype.headless.updateAction' : 'prototype.headless.manageAction'), click: () => {
        if (!busy) { setOpen(false); managePlugin(setup.pluginId!) }
      } }] : []),
      ...(setup?.installed ? [{ label: t('prototype.headless.closeAll'), click: () => {
        if (!busy) void window.workbench.closeHeadlessBrowserSessions().catch(failure => setError(String(failure)))
      } }] : []),
      ...(canConfigure ? [{ label: t(busy ? 'prototype.headless.saving' : 'prototype.headless.save'), bg: 'var(--accent)', fg: 'var(--accent-contrast)', bd: 'none', click: () => { void save() } }] : []),
    ],
  }
  return { setup, item, values, error }
}
