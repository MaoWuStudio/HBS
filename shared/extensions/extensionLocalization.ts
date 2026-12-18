// SPDX-License-Identifier: MPL-2.0
import type {
  ExtensionI18nCatalog,
  ExtensionLocaleMessages,
  ExtensionSettingContribution,
  InstalledExtension,
} from './extensionContracts'

function isTraditionalChineseLocaleTag(tag: string): boolean {
  return /(?:^|-)(?:hant|tw|hk|mo)(?:$|-)/iu.test(tag.trim())
}

function pickNonEmpty(bundle: ExtensionLocaleMessages, key: string, fallback: string): string {
  const candidate = bundle[key]
  return typeof candidate === 'string' && candidate.trim().length > 0 ? candidate : fallback
}

function pickOptional(bundle: ExtensionLocaleMessages, key: string, fallback: string | undefined): string | undefined {
  const candidate = bundle[key]
  return typeof candidate === 'string' && candidate.trim().length > 0 ? candidate : fallback
}

/**
 * Resolves the effective flat translation map for `locale` from an extension's `i18n` catalog.
 * Fallback order (merged from least to most specific):
 * 1. Primary language subtag match (`en`), or first regional variant (`en-*`) when no bare primary exists
 * 2. Case-insensitive full tag match (`en-us` / `en-US`)
 */
export function resolveExtensionLocaleBundle(
  i18n: ExtensionI18nCatalog | undefined,
  locale: string,
): ExtensionLocaleMessages | undefined {
  if (!i18n) return undefined
  const trimmed = locale.trim()
  if (!trimmed) return undefined
  const keys = Object.keys(i18n)
  if (keys.length === 0) return undefined

  const lowerTarget = trimmed.toLowerCase()
  const primary = lowerTarget.split('-')[0] ?? lowerTarget
  const isChinese = primary === 'zh'
  const targetIsTraditional = isChinese && isTraditionalChineseLocaleTag(lowerTarget)

  const exactKey = keys.find((key) => key.toLowerCase() === lowerTarget)
  const primaryKey = isChinese
    ? (!targetIsTraditional ? keys.find((key) => key.toLowerCase() === 'zh') : undefined)
    : keys.find((key) => key.toLowerCase() === primary)
  const regionalFallbackKey = !exactKey && !primaryKey
    ? [...keys]
        .sort((a, b) => a.localeCompare(b, 'en'))
        .find((key) => {
          const lowerKey = key.toLowerCase()
          if (!lowerKey.startsWith(`${primary}-`)) return false
          return !isChinese || isTraditionalChineseLocaleTag(lowerKey) === targetIsTraditional
        })
    : undefined

  if (!exactKey && !primaryKey && !regionalFallbackKey) {
    if (primary !== 'zh') {
      const englishKey = keys.find((key) => key.toLowerCase() === 'en-us')
        ?? keys.find((key) => key.toLowerCase() === 'en')
        ?? [...keys].sort((a, b) => a.localeCompare(b, 'en')).find((key) => key.toLowerCase().startsWith('en-'))
      if (englishKey) return i18n[englishKey]
    }
    return undefined
  }
  if (exactKey && !primaryKey) return i18n[exactKey]
  if (primaryKey && !exactKey) return i18n[primaryKey]
  if (regionalFallbackKey) return i18n[regionalFallbackKey]
  return { ...i18n[primaryKey!], ...i18n[exactKey!] }
}

function localizeSetting(setting: ExtensionSettingContribution, bundle: ExtensionLocaleMessages): ExtensionSettingContribution {
  const label = pickNonEmpty(bundle, `settings.${setting.id}.label`, setting.label)
  const description = pickOptional(bundle, `settings.${setting.id}.description`, setting.description)
  if (setting.type === 'choice') {
    const options = setting.options.map((option) => ({
      ...option,
      label: pickNonEmpty(bundle, `settings.${setting.id}.options.${option.value}`, option.label),
    }))
    return {
      ...setting,
      label,
      ...(description !== undefined ? { description } : {}),
      options,
    }
  }
  return {
    ...setting,
    label,
    ...(description !== undefined ? { description } : {}),
  }
}

/**
 * Pure UI projection: localizes display labels/titles/descriptions for `locale` without
 * mutating `id`, `packageId`, `setting.id`, `option.value`, or persisted setting values.
 */
export function localizeInstalledExtension(extension: InstalledExtension, locale: string): InstalledExtension {
  const bundle = resolveExtensionLocaleBundle(extension.i18n, locale)
  if (!bundle) return extension

  const name = pickNonEmpty(bundle, 'displayName', extension.name)
  const description = pickOptional(bundle, 'description', extension.description)
  const { contributes } = extension

  return {
    ...extension,
    name,
    ...(description !== undefined ? { description } : {}),
    contributes: {
      ...contributes,
      apps: contributes.apps.map((app) => {
        const appDescription = pickOptional(bundle, `apps.${app.id}.description`, app.description)
        const starterPrompts = app.starterPrompts?.map((prompt, index) =>
          pickNonEmpty(bundle, `apps.${app.id}.starterPrompts.${index}`, prompt),
        )
        return {
          ...app,
          title: pickNonEmpty(bundle, `apps.${app.id}.title`, app.title),
          ...(appDescription !== undefined ? { description: appDescription } : {}),
          ...(starterPrompts ? { starterPrompts } : {}),
        }
      }),
      ...(contributes.slashCommands && {
        slashCommands: contributes.slashCommands.map(command => ({
          ...command,
          label: pickNonEmpty(bundle, `slashCommands.${command.id}.label`, command.label),
          description: pickOptional(bundle, `slashCommands.${command.id}.description`, command.description),
        })),
      }),
      ...(contributes.agents && {
        agents: contributes.agents.map(agent => ({
          ...agent,
          name: pickNonEmpty(bundle, `agents.${agent.id}.name`, agent.name),
          description: pickNonEmpty(bundle, `agents.${agent.id}.description`, agent.description),
        })),
      }),
      ...(contributes.sessionProfiles && {
        sessionProfiles: contributes.sessionProfiles.map(profile => ({
          ...profile,
          name: pickNonEmpty(bundle, `sessionProfiles.${profile.id}.name`, profile.name),
          description: pickOptional(bundle, `sessionProfiles.${profile.id}.description`, profile.description),
        })),
      }),
      ...(contributes.regexRulePacks && {
        regexRulePacks: contributes.regexRulePacks.map(pack => ({
          ...pack,
          name: pickNonEmpty(bundle, `regexRulePacks.${pack.id}.name`, pack.name),
          description: pickOptional(bundle, `regexRulePacks.${pack.id}.description`, pack.description),
          rules: pack.rules.map(rule => ({ ...rule, name: pickNonEmpty(bundle, `regexRulePacks.${pack.id}.rules.${rule.id}.name`, rule.name) })),
        })),
      }),
      ...(contributes.promptModules && {
        promptModules: contributes.promptModules.map(module => ({
          ...module,
          name: pickNonEmpty(bundle, `promptModules.${module.id}.name`, module.name),
          description: pickNonEmpty(bundle, `promptModules.${module.id}.description`, module.description),
        })),
      }),
      actions: contributes.actions.map((action) => {
        const actionDesc = pickOptional(bundle, `actions.${action.id}.description`, action.description)
        return {
          ...action,
          label: pickNonEmpty(bundle, `actions.${action.id}.label`, action.label),
          ...(actionDesc !== undefined ? { description: actionDesc } : {}),
        }
      }),
      ...(contributes.widgets
        ? {
            widgets: contributes.widgets.map((widget) => {
              const widgetDesc = pickOptional(bundle, `widgets.${widget.id}.description`, widget.description)
              return {
                ...widget,
                label: pickNonEmpty(bundle, `widgets.${widget.id}.label`, widget.label),
                ...(widgetDesc !== undefined ? { description: widgetDesc } : {}),
              }
            }),
          }
        : {}),
      ...(contributes.surfaceSlots ? { surfaceSlots: contributes.surfaceSlots.map(slot => ({ ...slot, label: pickNonEmpty(bundle, `surfaceSlots.${slot.id}.label`, slot.label), description: pickOptional(bundle, `surfaceSlots.${slot.id}.description`, slot.description) })) } : {}),
      ...(contributes.surfaceViews ? { surfaceViews: contributes.surfaceViews.map(view => ({ ...view, title: pickNonEmpty(bundle, `surfaceViews.${view.id}.title`, view.title), description: pickOptional(bundle, `surfaceViews.${view.id}.description`, view.description) })) } : {}),
      settings: contributes.settings.map((setting) => localizeSetting(setting, bundle)),
      themes: contributes.themes.map((theme) => ({
        ...theme,
        label: pickNonEmpty(bundle, `themes.${theme.id}.label`, theme.label),
      })),
      ...(contributes.styles
        ? {
            styles: contributes.styles.map((style) => {
              const styleLabel = pickOptional(bundle, `styles.${style.id}.label`, style.label)
              const styleDesc = pickOptional(bundle, `styles.${style.id}.description`, style.description)
              return {
                ...style,
                ...(styleLabel !== undefined ? { label: styleLabel } : {}),
                ...(styleDesc !== undefined ? { description: styleDesc } : {}),
              }
            }),
          }
        : {}),
      ...(contributes.controlOverlays
        ? {
            controlOverlays: contributes.controlOverlays.map((overlay) => {
              const overlayDesc = pickOptional(bundle, `controlOverlays.${overlay.id}.description`, overlay.description)
              return {
                ...overlay,
                label: pickNonEmpty(bundle, `controlOverlays.${overlay.id}.label`, overlay.label),
                ...(overlayDesc !== undefined ? { description: overlayDesc } : {}),
              }
            }),
          }
        : {}),
      ...(contributes.languagePacks
        ? {
            languagePacks: contributes.languagePacks.map((pack) => {
              const packDesc = pickOptional(bundle, `languagePacks.${pack.id}.description`, pack.description)
              return {
                ...pack,
                label: pickNonEmpty(bundle, `languagePacks.${pack.id}.label`, pack.label),
                ...(packDesc !== undefined ? { description: packDesc } : {}),
              }
            }),
          }
        : {}),
      ...(contributes.skillSlots
        ? {
            skillSlots: contributes.skillSlots.map((slot) => {
              const slotDesc = pickOptional(bundle, `skillSlots.${slot.id}.description`, slot.description)
              return {
                ...slot,
                name: pickNonEmpty(bundle, `skillSlots.${slot.id}.name`, slot.name),
                ...(slotDesc !== undefined ? { description: slotDesc } : {}),
              }
            }),
          }
        : {}),
      ...(contributes.workspaceSlots
        ? {
            workspaceSlots: contributes.workspaceSlots.map((slot) => {
              const slotDesc = pickOptional(bundle, `workspaceSlots.${slot.id}.description`, slot.description)
              return {
                ...slot,
                name: pickNonEmpty(bundle, `workspaceSlots.${slot.id}.name`, slot.name),
                ...(slotDesc !== undefined ? { description: slotDesc } : {}),
              }
            }),
          }
        : {}),
      ...(contributes.skills
        ? {
            skills: contributes.skills.map((skill) => {
              const displayName = pickOptional(bundle, `skillPresentation.${skill.id}.displayName`, skill.displayName)
              return {
                ...skill,
                ...(displayName !== undefined ? { displayName } : {}),
              }
            }),
          }
        : {}),
      ...(contributes.controls
        ? {
            controls: contributes.controls.map((control) => ({
              ...control,
              label: pickNonEmpty(bundle, `controls.${control.id}.label`, control.label),
            })),
          }
        : {}),
    },
  }
}
