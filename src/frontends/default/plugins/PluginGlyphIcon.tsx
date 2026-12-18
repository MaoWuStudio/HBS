// SPDX-License-Identifier: MPL-2.0

import { useState, type CSSProperties } from 'react'
import type { InstalledExtension } from '@shared/extensions/extensionContracts'
import type { PluginMarketplaceBrandGlyph } from '@shared/extensions/pluginMarketplaceCatalog'
import { useThemeOptional } from '@/theme/ThemeProvider'
import adapterCategoryIcon from '@/assets/icons/plugin-categories/adapter.svg'
import appCategoryIcon from '@/assets/icons/plugin-categories/app.svg'
import browserControlCategoryIcon from '@/assets/icons/plugin-categories/browser-control.svg'
import desktopControlCategoryIcon from '@/assets/icons/plugin-categories/desktop-control.svg'
import extensionCategoryIcon from '@/assets/icons/plugin-categories/extension.svg'
import hookCategoryIcon from '@/assets/icons/plugin-categories/hook.svg'
import languageCategoryIcon from '@/assets/icons/plugin-categories/language.svg'
import mcpCategoryIcon from '@/assets/icons/plugin-categories/mcp.svg'
import skillCategoryIcon from '@/assets/icons/plugin-categories/skill.svg'
import themeCategoryIcon from '@/assets/icons/plugin-categories/theme.svg'
import toolCategoryIcon from '@/assets/icons/plugin-categories/tool.svg'
import adapterCategoryDarkIcon from '@/assets/icons/plugin-categories/dark/adapter.svg'
import appCategoryDarkIcon from '@/assets/icons/plugin-categories/dark/app.svg'
import browserControlCategoryDarkIcon from '@/assets/icons/plugin-categories/dark/browser-control.svg'
import desktopControlCategoryDarkIcon from '@/assets/icons/plugin-categories/dark/desktop-control.svg'
import extensionCategoryDarkIcon from '@/assets/icons/plugin-categories/dark/extension.svg'
import hookCategoryDarkIcon from '@/assets/icons/plugin-categories/dark/hook.svg'
import languageCategoryDarkIcon from '@/assets/icons/plugin-categories/dark/language.svg'
import mcpCategoryDarkIcon from '@/assets/icons/plugin-categories/dark/mcp.svg'
import skillCategoryDarkIcon from '@/assets/icons/plugin-categories/dark/skill.svg'
import themeCategoryDarkIcon from '@/assets/icons/plugin-categories/dark/theme.svg'
import toolCategoryDarkIcon from '@/assets/icons/plugin-categories/dark/tool.svg'
import airtableIcon from '@/assets/icons/plugins/airtable.svg'
import androidIcon from '@/assets/icons/plugins/android.svg'
import anthropicIcon from '@/assets/icons/plugins/anthropic.svg'
import atlassianIcon from '@/assets/icons/plugins/atlassian.svg'
import canvaIcon from '@/assets/icons/plugins/canva.svg'
import chromeDevtoolsIcon from '@/assets/icons/plugins/chrome-devtools.svg'
import clickupIcon from '@/assets/icons/plugins/clickup.svg'
import cloudflareIcon from '@/assets/icons/plugins/cloudflare.svg'
import codegraphIcon from '@/assets/icons/plugins/codegraph.svg'
import context7Icon from '@/assets/icons/plugins/context7.svg'
import deepwikiIcon from '@/assets/icons/plugins/deepwiki.svg'
import exaIcon from '@/assets/icons/plugins/exa.svg'
import excalidrawIcon from '@/assets/icons/plugins/excalidraw.svg'
import figmaIcon from '@/assets/icons/plugins/figma.svg'
import firebaseIcon from '@/assets/icons/plugins/firebase.svg'
import firecrawlIcon from '@/assets/icons/plugins/firecrawl.svg'
import githubIcon from '@/assets/icons/plugins/github.svg'
import gitlabIcon from '@/assets/icons/plugins/gitlab.svg'
import linearIcon from '@/assets/icons/plugins/linear.svg'
import microsoftIcon from '@/assets/icons/plugins/microsoft.svg'
import miroIcon from '@/assets/icons/plugins/miro.svg'
import modernWebIcon from '@/assets/icons/plugins/modern-web-guidance.svg'
import neonIcon from '@/assets/icons/plugins/neon.svg'
import netlifyIcon from '@/assets/icons/plugins/netlify.svg'
import notionIcon from '@/assets/icons/plugins/notion.svg'
import openaiIcon from '@/assets/icons/plugins/openai.svg'
import paypalIcon from '@/assets/icons/plugins/paypal.svg'
import playwrightIcon from '@/assets/icons/plugins/playwright.svg'
import posthogIcon from '@/assets/icons/plugins/posthog.svg'
import renderIcon from '@/assets/icons/plugins/render.svg'
import sentryIcon from '@/assets/icons/plugins/sentry.svg'
import stripeIcon from '@/assets/icons/plugins/stripe.svg'
import supabaseIcon from '@/assets/icons/plugins/supabase.svg'
import superpowersIcon from '@/assets/icons/plugins/superpowers.svg'
import vercelIcon from '@/assets/icons/plugins/vercel.svg'
import webflowIcon from '@/assets/icons/plugins/webflow.svg'
import zapierIcon from '@/assets/icons/plugins/zapier.svg'
import geminiIcon from '@/assets/icons/providers/gemini-color.svg'
import huggingfaceIcon from '@/assets/icons/providers/huggingface-color.svg'

type CatalogGlyph = PluginMarketplaceBrandGlyph

export type PluginCategoryGlyph =
  | 'theme'
  | 'language'
  | 'browser-control'
  | 'desktop-control'
  | 'app'
  | 'tool'
  | 'mcp'
  | 'skill'
  | 'adapter'
  | 'hook'
  | 'extension'

const CATEGORY_ICONS: Readonly<Record<PluginCategoryGlyph, string>> = {
  theme: themeCategoryIcon,
  language: languageCategoryIcon,
  'browser-control': browserControlCategoryIcon,
  'desktop-control': desktopControlCategoryIcon,
  app: appCategoryIcon,
  tool: toolCategoryIcon,
  mcp: mcpCategoryIcon,
  skill: skillCategoryIcon,
  adapter: adapterCategoryIcon,
  hook: hookCategoryIcon,
  extension: extensionCategoryIcon,
}

const CATEGORY_ICONS_DARK: Readonly<Record<PluginCategoryGlyph, string>> = {
  theme: themeCategoryDarkIcon,
  language: languageCategoryDarkIcon,
  'browser-control': browserControlCategoryDarkIcon,
  'desktop-control': desktopControlCategoryDarkIcon,
  app: appCategoryDarkIcon,
  tool: toolCategoryDarkIcon,
  mcp: mcpCategoryDarkIcon,
  skill: skillCategoryDarkIcon,
  adapter: adapterCategoryDarkIcon,
  hook: hookCategoryDarkIcon,
  extension: extensionCategoryDarkIcon,
}

export function resolveExtensionCategoryGlyph(
  extension: Pick<InstalledExtension, 'packageId' | 'bundledCapabilities' | 'contributes'>,
  options?: { readonly hasCompanionMcp?: boolean },
): PluginCategoryGlyph {
  const { contributes, bundledCapabilities, packageId } = extension
  const tools = contributes.tools ?? []
  if (
    packageId === 'hbs.browser-control'
    || contributes.hostRuntime?.api === 'hbs.browser-control.v1'
    || tools.some(tool => tool.capability === 'browserAutomationV1' || tool.capability === 'browserPresentationV1')
  ) {
    return 'browser-control'
  }
  if (
    packageId === 'hbs.computer-use'
    || tools.some(tool => tool.capability === 'desktopAutomationV1')
  ) {
    return 'desktop-control'
  }
  if (contributes.themes.length > 0) return 'theme'
  if (contributes.languagePacks?.length) return 'language'
  if (contributes.apps.length > 0) return 'app'
  if (tools.length > 0) return 'tool'
  if (bundledCapabilities.mcp || options?.hasCompanionMcp) return 'mcp'
  if (bundledCapabilities.skills || contributes.skills?.length || contributes.skillSlots?.length) return 'skill'
  if (contributes.providerAdapters?.length) return 'adapter'
  if (contributes.hooks?.length) return 'hook'
  if (contributes.styles?.length || contributes.controlOverlays?.length || contributes.shellLayout) return 'theme'
  return 'extension'
}

function isCatalogGlyph(glyph: string | undefined): glyph is CatalogGlyph {
  return Boolean(glyph && Object.prototype.hasOwnProperty.call(OFFICIAL_BRAND_ICONS, glyph))
}

function isCategoryGlyph(glyph: string | undefined): glyph is PluginCategoryGlyph {
  return Boolean(glyph && Object.prototype.hasOwnProperty.call(CATEGORY_ICONS, glyph))
}

const OFFICIAL_BRAND_ICONS: Readonly<Record<CatalogGlyph, { readonly src: string; readonly fullBleed?: boolean }>> = {
  context7: { src: context7Icon, fullBleed: true },
  deepwiki: { src: deepwikiIcon },
  exa: { src: exaIcon },
  firecrawl: { src: firecrawlIcon },
  figma: { src: figmaIcon },
  github: { src: githubIcon, fullBleed: true },
  gitlab: { src: gitlabIcon },
  canva: { src: canvaIcon },
  miro: { src: miroIcon, fullBleed: true },
  excalidraw: { src: excalidrawIcon, fullBleed: true },
  webflow: { src: webflowIcon, fullBleed: true },
  devtools: { src: chromeDevtoolsIcon },
  playwright: { src: playwrightIcon },
  codegraph: { src: codegraphIcon, fullBleed: true },
  superpowers: { src: superpowersIcon },
  gemini: { src: geminiIcon },
  openai: { src: openaiIcon, fullBleed: true },
  microsoft: { src: microsoftIcon },
  huggingface: { src: huggingfaceIcon },
  'modern-web': { src: modernWebIcon },
  android: { src: androidIcon },
  anthropic: { src: anthropicIcon, fullBleed: true },
  posthog: { src: posthogIcon },
  cloudflare: { src: cloudflareIcon },
  vercel: { src: vercelIcon, fullBleed: true },
  supabase: { src: supabaseIcon },
  firebase: { src: firebaseIcon },
  netlify: { src: netlifyIcon },
  neon: { src: neonIcon, fullBleed: true },
  render: { src: renderIcon, fullBleed: true },
  stripe: { src: stripeIcon, fullBleed: true },
  paypal: { src: paypalIcon },
  sentry: { src: sentryIcon },
  atlassian: { src: atlassianIcon },
  linear: { src: linearIcon },
  notion: { src: notionIcon },
  airtable: { src: airtableIcon },
  zapier: { src: zapierIcon, fullBleed: true },
  clickup: { src: clickupIcon },
}

export function PluginGlyphIcon({
  iconUrl,
  iconDarkUrl,
  glyph,
  size = 40,
}: {
  iconUrl?: string
  iconDarkUrl?: string
  glyph?: CatalogGlyph | PluginCategoryGlyph | string
  accent?: string
  size?: number
}) {
  const theme = useThemeOptional()
  const isDark = theme
    ? theme.resolvedThemePreset === 'dark'
    : typeof document !== 'undefined' && document.documentElement.dataset.hbsTheme === 'dark'
  const [failedUrls, setFailedUrls] = useState<readonly string[]>([])
  const radius = size >= 46 ? 12 : size <= 24 ? 6 : 10
  const brandAsset = isCatalogGlyph(glyph) ? OFFICIAL_BRAND_ICONS[glyph] : undefined
  const candidateIconUrls = [
    ...(isDark && iconDarkUrl ? [iconDarkUrl] : []),
    ...(iconUrl ? [iconUrl] : []),
  ]
  const activeIconUrl = candidateIconUrls.find(
    (url, index) => candidateIconUrls.indexOf(url) === index && !failedUrls.includes(url),
  )

  const baseBoxStyle: CSSProperties = {
    width: size,
    height: size,
    flex: 'none',
    borderRadius: radius,
    border: '1px solid var(--border-subtle)',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'hidden',
    boxSizing: 'border-box',
  }

  if (activeIconUrl) {
    return (
      <div
        data-hbs-plugin-icon="package"
        style={{
          ...baseBoxStyle,
          background: 'var(--surface-elevated)',
        }}
      >
        <img
          src={activeIconUrl}
          alt=""
          draggable={false}
          onError={() =>
            setFailedUrls(prev => (prev.includes(activeIconUrl) ? prev : [...prev, activeIconUrl]))
          }
          style={{ width: '100%', height: '100%', display: 'block', objectFit: 'cover' }}
        />
      </div>
    )
  }

  if (brandAsset) {
    const markSize = brandAsset.fullBleed ? size : Math.round(size * 0.66)
    return (
      <div
        data-hbs-plugin-glyph={glyph}
        style={{
          ...baseBoxStyle,
          background: brandAsset.fullBleed ? 'transparent' : 'var(--surface-elevated)',
        }}
      >
        <img
          src={brandAsset.src}
          alt=""
          aria-hidden="true"
          draggable={false}
          style={{
            width: markSize,
            height: markSize,
            display: 'block',
            objectFit: brandAsset.fullBleed ? 'cover' : 'contain',
          }}
        />
      </div>
    )
  }

  const categoryGlyph: PluginCategoryGlyph = isCategoryGlyph(glyph) ? glyph : 'extension'
  const categoryIcons = isDark ? CATEGORY_ICONS_DARK : CATEGORY_ICONS
  return (
    <div
      data-hbs-plugin-glyph={categoryGlyph}
      style={{
        ...baseBoxStyle,
        background: 'transparent',
      }}
    >
      <img
        src={categoryIcons[categoryGlyph]}
        alt=""
        aria-hidden="true"
        draggable={false}
        style={{
          width: size,
          height: size,
          display: 'block',
          objectFit: 'cover',
        }}
      />
    </div>
  )
}
