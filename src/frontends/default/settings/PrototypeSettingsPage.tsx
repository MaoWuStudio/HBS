// SPDX-License-Identifier: MPL-2.0
import { ConfigurationTemplate } from '../templates/ConfigurationTemplate'
import { PrototypeFileIcon } from '../content/PrototypeFileIcon'
import {
  useAboutSettings, useHotkeysSettings, useLanguageSettings, useNotificationSettings,
  useVoiceSettings, useWindowSettings,
} from './usePrototypeSettingsModel'
import { useAccountProfileSettings } from './useAccountProfileSettings'
import { useAppearanceSettings } from './useAppearanceSettings'
import { useConversationSettings } from './useConversationSettings'
import { useExtensionSettings, useSecretarySettingsSection } from './useExtensionSettings'
import { SettingsDraftContext } from './settingsSectionDrafts'
import { usePageDrafts } from '@/features/configuration/sectionDrafts'
import { useSettingsSectionForm, type SettingsSectionForm, type SettingsSectionModel } from './settingsSectionForm'
import { normBlocks } from '@/features/configuration/prototypeFormModel'
import { PROTOTYPE_SETTINGS_NAMES } from '../prototypePresentation'
import { StorageSettingsSection } from './StorageSettingsSection'
import { usePrototypeWorktrees } from './usePrototypeWorktrees'
import { hasSecretarySettings, type PrototypeSettingsSection } from './prototypeSettingsNavigation'
import { useInstalledExtensions } from '@/features/extensions/ExtensionRegistry'
import type { InstalledExtension } from '@shared/extensions/extensionContracts'
import { useArchiveSettings, useWorkspaceSettings } from './usePrototypeSettingsData'
import { useNativeSurfaceOverlay } from '@/features/workbench/nativeSurfaceVisibility'
import { hasDroppedFiles, useGlobalDragReset } from '@/lib/useGlobalDragReset'
import { useCallback, useEffect, useRef, useState } from 'react'
import { Navigate, useLocation } from 'react-router-dom'
import { BrowserUserDataSettings } from '@/features/browser/BrowserUserDataSettings'
import { BrowserSettings } from '@/features/browser/BrowserSettings'
import { RegexSettingsSection } from './RegexSettingsSection'
import { ConfiguredModelPicker } from '@/features/chat/models/ConfiguredModelPicker'

export function PrototypeSettingsPage({ section }: { section: PrototypeSettingsSection }) {
  const { hash } = useLocation()
  if (section === 'profile' && hash.startsWith('#userProfile.')) {
    return <Navigate to={{ pathname: '/settings', search: '?section=conversation', hash }} replace />
  }
  if ((section as string) === 'search') {
    return <Navigate to="/agent?section=route" replace />
  }
  if (section === 'passwords' || section === 'browser' || section === 'regex') {
    return <div key={section} style={{ flex: 1, minWidth: 0, minHeight: 0, overflowY: 'auto' }}>
      {section === 'passwords' ? <BrowserUserDataSettings /> : section === 'regex' ? <RegexSettingsSection /> : <BrowserSettings />}
    </div>
  }
  return <StandardSettingsSections section={section} />
}

function StandardSettingsSections({ section }: { section: PrototypeSettingsSection }) {
  const drafts = usePageDrafts('settings')
  const Controller = section in controllers
    ? controllers[section as keyof typeof controllers]
    : ExtensionController
  return <SettingsDraftContext.Provider value={drafts}><Controller key={section} section={section} /></SettingsDraftContext.Provider>
}

// Each component type owns one fixed hook tree, including during direct section-to-section navigation.
function controller<P extends { section: PrototypeSettingsSection }>(useSection: (form: SettingsSectionForm, props: P) => SettingsSectionModel) {
  return function SettingsSectionController(props: P) {
    const form = useSettingsSectionForm()
    const model = useSection(form, props)
    return <SettingsForm section={props.section} form={form} model={model} />
  }
}

const controllers = {
  appearance: controller(useAppearanceSettings),
  conversation: controller(useConversationSettings),
  language: controller(useLanguageSettings),
  voice: controller(useVoiceSettings),
  hotkeys: controller(useHotkeysSettings),
  notify: controller(useNotificationSettings),
  window: controller(useWindowSettings),
  profile: controller(useAccountProfileSettings),
  about: controller(useAboutSettings),
  archive: controller(useArchiveSettings),
  workspaces: controller(useWorkspaceSettings),
  worktrees: controller(useWorktreeSettings),
  storage: controller(() => ({ blocks: [{ content: <StorageSettingsSection /> }] })),
}
function useWorktreeSettings() {
  return usePrototypeWorktrees(true)
}
type ExtensionSectionProps = { section: PrototypeSettingsSection; extension?: InstalledExtension }
const SecretarySection = controller<ExtensionSectionProps>(useSecretarySettingsSection)
const ExtensionSection = controller<ExtensionSectionProps>(useExtensionSettings)

function ExtensionController({ section }: { section: PrototypeSettingsSection }) {
  const { extensions } = useInstalledExtensions()
  const extension = extensions.find(item => item.enabled && section === `ext:${item.id}`)
  const Section = hasSecretarySettings(extension) ? SecretarySection : ExtensionSection
  return <Section section={section} extension={extension} />
}

function SettingsForm({ section, model, form }: {
  section: PrototypeSettingsSection
  model: SettingsSectionModel
  form: SettingsSectionForm
}) {
  const { uiText, error, menu, setMenu, run } = form
  const { predictionModelPicker, importDroppedSettingFile, reset } = model
  const page = useRef<HTMLDivElement>(null)
  const location = useLocation()
  const { readingWidth, theme: { fullWidthPage } } = form
  const title = model.title ?? uiText(PROTOTYPE_SETTINGS_NAMES[section as keyof typeof PROTOTYPE_SETTINGS_NAMES] ?? '设置')
  const values = { v: {
    isFormView: true, isSettings: true, formTopbarLabel: uiText('设置 顶栏'), setTitle: title, setShowBody: true,
    formBodyMax: fullWidthPage ? '100%' : `${readingWidth}px`,
    setBlocks: normBlocks([...model.blocks, ...(error ? [{ isNote: true, note: error, noteBg: 'var(--warning-soft)' }] : [])]),
    closeSetMenu: () => setMenu(null), setMenuOpen: menu === 'page', setMenuBg: menu === 'page' ? 'var(--hover)' : 'transparent',
    toggleSetMenu: () => setMenu(menu === 'page' ? null : 'page'),
    setResetLabel: uiText('恢复本页默认设置'),
    askResetPage: reset && (() => { setMenu(null); void run(reset) }),
    ...model.values,
  } }
  const modalOpen = Boolean(values.v.edShow)
  const canDropFile = !modalOpen && section === 'appearance'
  const [dropActive, setDropActive] = useState(false)
  const clearDropActive = useCallback(() => setDropActive(false), [])
  useGlobalDragReset(dropActive, clearDropActive)
  useEffect(() => {
    if (!canDropFile) setDropActive(false)
  }, [canDropFile, section])
  useNativeSurfaceOverlay(modalOpen)
  useEffect(() => {
    if (!location.hash || !page.current) return
    let key: string
    try { key = decodeURIComponent(location.hash.slice(1)) } catch { return }
    let target: HTMLElement | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    const observer = new MutationObserver(() => locate())
    const locate = () => {
      const rows = [...page.current!.querySelectorAll<HTMLElement>('[data-setting-key]')]
      target = rows.find((row) => row.dataset.settingKey === key)
      if (!target && key === 'appearance.extensionTheme') target = rows.find((row) => row.dataset.settingKey === 'appearance.themePreset')
      if (!target && key === 'appearance.contentFontStyle') target = rows.find((row) => row.dataset.settingKey === 'appearance.contentFontFamily')
      if (!target && key === 'appearance.codeFontStyle') target = rows.find((row) => row.dataset.settingKey === 'appearance.codeFontFamily')
      // Reading width slider only renders when full-width page is off; opening a search result never toggles full-width off.
      if (!target && key === 'appearance.readingWidth') target = rows.find((row) => row.dataset.settingKey === 'appearance.fullWidthPage')
      if (!target && key === 'appearance.modelSelector.channelBarSide') target = rows.find((row) => row.dataset.settingKey === 'appearance.modelSelector.channelLayout')
      // The start/end controls only exist when quiet hours are enabled. Opening a search result never enables them.
      if (!target && (key === 'workbenchNotifications.quietHours.start' || key === 'workbenchNotifications.quietHours.end')) {
        target = rows.find((row) => row.dataset.settingKey === 'workbenchNotifications.quietHours.enabled')
      }
      if (!target && key === 'instructionPrediction.profileAutoUpdateThreshold') {
        target = rows.find((row) => row.dataset.settingKey === 'instructionPrediction.profileAutoUpdateEnabled')
      }
      if (!target) return
      observer.disconnect()
      target.scrollIntoView?.({ block: 'center' })
      target.focus({ preventScroll: true })
      target.classList.add('hbs-setting-target')
      timer = setTimeout(() => target?.classList.remove('hbs-setting-target'), 1600)
    }
    observer.observe(page.current, { childList: true, subtree: true })
    locate()
    return () => { observer.disconnect(); clearTimeout(timer); target?.classList.remove('hbs-setting-target') }
  }, [location.hash, location.key, section])
  const dropHint = uiText('松开导入外观主题 (.json)')
  return <div
    ref={page}
    style={{ position: 'relative', flex: 1, height: '100%', minWidth: 0, minHeight: 0, display: 'flex', flexDirection: 'column' }}
    onDragOver={canDropFile ? (event) => {
      if (!hasDroppedFiles(event.dataTransfer)) return
      event.preventDefault()
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
      setDropActive(true)
    } : undefined}
    onDragLeave={canDropFile ? (event) => {
      if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) {
        setDropActive(false)
      }
    } : undefined}
    onDrop={canDropFile ? (event) => {
      setDropActive(false)
      const file = event.dataTransfer?.files?.[0]
      if (!file) return
      if (importDroppedSettingFile?.(file)) {
        event.preventDefault()
        event.stopPropagation()
      }
    } : undefined}
  >
    {dropActive && canDropFile && (
      <div
        data-hbs-page-dropzone="1"
        aria-hidden="true"
        style={{
          position: 'absolute',
          inset: '50px 10px 10px',
          zIndex: 30,
          pointerEvents: 'none',
          borderRadius: '12px',
          border: '1.5px dashed var(--accent)',
          background: 'color-mix(in srgb, color-mix(in srgb, var(--surface-1) 90%, var(--accent) 10%) 76%, transparent)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          color: 'var(--accent)',
          fontSize: '13px',
          fontWeight: 500,
        }}
      >
        {dropHint}
      </div>
    )}
    <ConfigurationTemplate values={values} slots={{ FileIcon: (props) => <PrototypeFileIcon {...props} /> }} />
    {predictionModelPicker && <ConfiguredModelPicker {...predictionModelPicker} />}
  </div>
}
