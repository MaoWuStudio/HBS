// SPDX-License-Identifier: MPL-2.0
import { useEffect, useState } from 'react'
import type { InstalledExtension } from '@shared/extensions/extensionContracts'
import { useAgentToolsText } from '@/features/agent/useAgentToolsText'
import { useThemeOptional } from '@/theme/ThemeProvider'

export function ExtensionAppearance({ extension, installed }: { extension: InstalledExtension; installed: readonly InstalledExtension[] }) {
  const t = useAgentToolsText()
  const theme = useThemeOptional()
  const preview = theme?.setThemePreview
  const [trying, setTrying] = useState('')
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  useEffect(() => () => preview?.(null), [preview])
  const { themes, styles, shellLayout } = extension.contributes
  const other = installed.filter(item => item.id !== extension.id && item.enabled && (styles?.length && item.contributes.styles?.length || shellLayout && item.contributes.shellLayout))
  if (!extension.enabled || !theme || !themes.length && !other.length) return null
  const mode = theme.activeMode
  const profile = theme.modeThemes?.[mode]
  const selection = theme.separateModeThemes && profile?.extensionTheme !== undefined ? profile.extensionTheme : theme.extensionTheme
  const useVariant = async (id: string) => {
    const next = { extensionId: extension.id, themeId: id }
    setSaving(true)
    setError('')
    try {
      if (theme.separateModeThemes) {
        await theme.updateAppearancePatch({ modeThemes: { ...theme.modeThemes, [mode]: { ...profile, extensionTheme: next } } })
      } else {
        await theme.setExtensionTheme(next)
      }
      preview?.(null)
      setTrying('')
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)) }
    finally { setSaving(false) }
  }
  return <section className="hbs-plugin-doc-section">
    {!!other.length && <p className="hbs-plugin-doc-p">{t('以下皮肤同时启用，样式或布局可能相互覆盖。')} {other.map(item => item.name).join('、')}</p>}
    {!!themes.length && <h3 className="hbs-plugin-doc-h3">{t('包含主题变体')}</h3>}
    {themes.map(variant => {
      const active = selection?.extensionId === extension.id && selection.themeId === variant.id
      const live = trying === variant.id
      return <div className="hbs-plugin-theme-actions" key={variant.id}>
        <span aria-hidden="true" className="hbs-plugin-theme-chip" style={{ backgroundColor: variant.tokens['--accent'] ?? 'var(--accent)' }} />
        <strong>{variant.label} · {variant.baseTheme ?? t('默认')}</strong>
        {active ? <span>{t('当前使用中')}</span> : <>
          <button type="button" className="hbs-plugin-btn" aria-pressed={live} disabled={saving}
            onClick={() => {
              preview?.(live ? null : { extensionId: extension.id, themeId: variant.id })
              setTrying(live ? '' : variant.id)
            }}>{t(live ? '恢复原外观' : '试用主题')}</button>
          <button type="button" className="hbs-plugin-btn hbs-plugin-btn-primary" disabled={saving}
            onClick={() => void useVariant(variant.id)}>{t('应用主题')}</button>
        </>}
      </div>
    })}
    {error && <p role="alert">{error}</p>}
  </section>
}
