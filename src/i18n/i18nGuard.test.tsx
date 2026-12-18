// SPDX-License-Identifier: MPL-2.0
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { HbsFrontendErrorCode } from '@hongbaoshu/frontend-api/experimental'
import type { ExtensionsSnapshot, InstalledExtension } from '@shared/extensions/extensionContracts'
import { createTranslator, getActiveExtensionPluginMessages } from '@shared/i18n/core'
import { frontendErrorTranslationKey } from '@/features/frontend-api/frontendErrorPresentation'
import { I18nProvider, useI18n } from './I18nProvider'
import { usePrototypeText } from './usePrototypeText'

function LocaleProbe({ extPref }: { extPref?: `ext:${string}:${string}` }) {
  const { locale, systemLocale, setLocalePreference, t } = useI18n()
  const uiText = usePrototypeText()
  return (
    <div>
      <span data-testid="active-locale">{locale}</span>
      <span data-testid="system-locale">{systemLocale}</span>
      <span data-testid="user-label">{t('common.user')}</span>
      <span data-testid="market-shelf">{uiText('精选推荐')}</span>
      <button type="button" data-testid="switch-ja" onClick={() => void setLocalePreference('ja-JP')}>
        switch-ja
      </button>
      <button type="button" data-testid="switch-zh-tw" onClick={() => void setLocalePreference('zh-TW')}>
        switch-zh-tw
      </button>
      <button type="button" data-testid="switch-system" onClick={() => void setLocalePreference('system')}>
        switch-system
      </button>
      {extPref && (
        <button type="button" data-testid="switch-ext" onClick={() => void setLocalePreference(extPref)}>
          switch-ext
        </button>
      )}
    </div>
  )
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error('Timed out waiting for condition')
    }
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25))
    })
  }
}

describe('I18nProvider document lang, lazy locale sync, and extension language pack toggle', () => {
  let root: Root
  let container: HTMLDivElement
  const originalWorkbench = window.workbench

  beforeEach(() => {
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(() => {
    act(() => {
      root.unmount()
    })
    container.remove()
    Object.defineProperty(window, 'workbench', { configurable: true, value: originalWorkbench })
  })

  it('syncs <html lang> dynamically with active AppLocale and loads lazy locale bundles', async () => {
    await act(async () => {
      root.render(
        <I18nProvider>
          <LocaleProbe />
        </I18nProvider>,
      )
    })

    expect(document.documentElement.lang).toBe('en-US')
    expect(container.querySelector('[data-testid="market-shelf"]')?.textContent).toBe('Featured')

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="switch-zh-tw"]')?.click()
    })
    await waitForCondition(() => document.documentElement.lang === 'zh-TW')
    expect(container.querySelector('[data-testid="market-shelf"]')?.textContent).toBe('精選推薦')

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="switch-ja"]')?.click()
    })
    await waitForCondition(() => document.documentElement.lang === 'ja-JP')
    expect(container.querySelector('[data-testid="user-label"]')?.textContent).not.toBe('User')
  })

  it('activates an AI-generated language pack plugin and smoothly falls back when disabled in Plugin Management', async () => {
    const extId = '11111111-2222-3333-4444-555555555555'
    const extPref = `ext:${extId}:ru-RU` as const
    const makeExt = (enabled: boolean): InstalledExtension => ({
      id: extId,
      packageId: 'local.lang-ru-ru',
      name: 'Русский 语言包',
      version: '0.1.0',
      enabled,
      installedAt: '2026-11-29T00:00:00Z',
      source: 'local',
      settings: {},
      bundledCapabilities: { skills: false, mcp: false },
      contributes: {
        actions: [],
        apps: [],
        settings: [],
        themes: [],
        languagePacks: [
          {
            id: 'ru-RU',
            label: 'Русский',
            fallbackLocale: 'en-US',
            messages: 'locales/ui-messages.json',
          },
        ],
      },
    })

    let extensionsListener: ((snapshot: ExtensionsSnapshot) => void) | null = null
    Object.defineProperty(window, 'workbench', {
      configurable: true,
      value: {
        getLocalePreference: vi.fn(async () => 'en-US'),
        setLocalePreference: vi.fn(async () => {}),
        extensionsList: vi.fn(async () => ({ ok: true as const, value: { extensions: [makeExt(true)] } })),
        onExtensionsChanged: vi.fn((cb: (snapshot: ExtensionsSnapshot) => void) => {
          extensionsListener = cb
          return () => {
            extensionsListener = null
          }
        }),
        extensionsReadLanguagePack: vi.fn(async () => ({
          ok: true as const,
          value: {
            extensionId: extId,
            packageId: 'local.lang-ru-ru',
            packId: 'ru-RU',
            label: 'Русский',
            fallbackLocale: 'en-US' as const,
            messages: {
              'common.user': 'Пользователь',
            },
            sourceOverrides: {
              精选推荐: 'Рекомендуемые',
            },
            pluginMessages: {
              browser: { 新建标签页: 'Новая вкладка' },
            },
          },
        })),
      },
    })

    await act(async () => {
      root.render(
        <I18nProvider>
          <LocaleProbe extPref={extPref} />
        </I18nProvider>,
      )
    })

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="switch-ext"]')?.click()
    })

    await waitForCondition(() => document.documentElement.lang === 'ru-RU')
    expect(container.querySelector('[data-testid="user-label"]')?.textContent).toBe('Пользователь')
    expect(container.querySelector('[data-testid="market-shelf"]')?.textContent).toBe('Рекомендуемые')
    expect(getActiveExtensionPluginMessages('hbs.browser')?.['新建标签页']).toBe('Новая вкладка')

    // User toggles the language pack plugin OFF in Plugin Management -> falls back cleanly to en-US
    await act(async () => {
      extensionsListener?.({ extensions: [makeExt(false)] })
    })
    await waitForCondition(() => document.documentElement.lang === 'en-US')
    expect(container.querySelector('[data-testid="user-label"]')?.textContent).toBe('User')
    expect(container.querySelector('[data-testid="market-shelf"]')?.textContent).toBe('Featured')
    expect(getActiveExtensionPluginMessages('hbs.browser')).toBeNull()

    // User toggles the language pack plugin back ON in Plugin Management -> restores Russian immediately
    await act(async () => {
      extensionsListener?.({ extensions: [makeExt(true)] })
    })
    await waitForCondition(() => document.documentElement.lang === 'ru-RU')
    expect(container.querySelector('[data-testid="user-label"]')?.textContent).toBe('Пользователь')
  })

  it('prefers host OS preferred system languages when localePreference is system', async () => {
    const getSystemLanguages = vi.fn(async () => ['ja-JP', 'en-US'])
    const setLocalePreference = vi.fn(async (pref: string) => pref)
    Object.defineProperty(window, 'workbench', {
      configurable: true,
      value: {
        getLocalePreference: vi.fn(async () => 'system'),
        getSystemLanguages,
        setLocalePreference,
      },
    })

    await act(async () => {
      root.render(
        <I18nProvider>
          <LocaleProbe />
        </I18nProvider>,
      )
    })

    await waitForCondition(() => document.documentElement.lang === 'ja-JP')
    expect(getSystemLanguages).toHaveBeenCalledTimes(1)
    expect(container.querySelector('[data-testid="system-locale"]')?.textContent).toBe('ja-JP')
    expect(container.querySelector('[data-testid="active-locale"]')?.textContent).toBe('ja-JP')

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="switch-zh-tw"]')?.click()
    })
    await waitForCondition(() => document.documentElement.lang === 'zh-TW')
    expect(container.querySelector('[data-testid="system-locale"]')?.textContent).toBe('ja-JP')

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="switch-system"]')?.click()
    })
    await waitForCondition(() => document.documentElement.lang === 'ja-JP')
    expect(setLocalePreference).toHaveBeenLastCalledWith('system')
  })
})

describe('frontend error presentation i18n keys', () => {
  it('maps every public error code to localizable text', () => {
    const zh = createTranslator('zh-CN')
    const en = createTranslator('en-US')
    const codes: HbsFrontendErrorCode[] = [
      'invalid_input',
      'not_ready',
      'not_found',
      'cancelled',
      'unavailable',
      'unknown',
    ]

    for (const code of codes) {
      const key = frontendErrorTranslationKey(code)
      expect(zh(key)).not.toBe(key)
      expect(en(key)).not.toBe(key)
      expect(zh(key)).not.toBe(en(key))
    }
  })
})
