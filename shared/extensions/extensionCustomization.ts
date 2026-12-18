// SPDX-License-Identifier: MPL-2.0
import type {
  ExtensionDockSide,
  ExtensionSidebarSide,
  InstalledExtension,
} from './extensionContracts'

export interface SanitizedExtensionCss {
  readonly css: string
  readonly strippedImports: number
}

export interface ResolvedExtensionStylesheet {
  readonly key: string
  readonly extensionId: string
  readonly packageId: string
  readonly source: 'manifest' | 'runtime'
  readonly styleId: string
  readonly css: string
}

export interface ResolvedExtensionsCustomization {
  readonly stylesheets: readonly ResolvedExtensionStylesheet[]
  readonly sidebarSide: ExtensionSidebarSide
  readonly dockSide: ExtensionDockSide
}

const BLOCKED_AT_RULES = new Set(['import', 'font-face', 'namespace'])
const URL_FUNCTION_NAMES = new Set(['url', 'src'])
const SAFE_DATA_IMAGE_RE = /^data:image\/(?:png|jpeg|jpg|webp|gif|avif);/iu

function isHexDigit(ch: string | undefined): boolean {
  return ch !== undefined && /^[0-9a-fA-F]$/.test(ch)
}

function isCssWhitespace(ch: string | undefined): boolean {
  return ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === '\f'
}

function isCssIdentChar(ch: string | undefined): boolean {
  if (!ch) return false
  const code = ch.charCodeAt(0)
  return code >= 0x80 || /^[A-Za-z0-9_-]$/.test(ch)
}

/** Decodes a CSS escape sequence starting after the leading backslash. */
function decodeCssEscape(input: string, slashIndex: number): { char: string; nextIndex: number } {
  const len = input.length
  const first = input[slashIndex + 1]
  if (first === undefined) return { char: '\uFFFD', nextIndex: len }
  if (isHexDigit(first)) {
    let cursor = slashIndex + 1
    let hex = ''
    while (cursor < len && hex.length < 6 && isHexDigit(input[cursor])) {
      hex += input[cursor]
      cursor += 1
    }
    if (cursor < len && isCssWhitespace(input[cursor])) {
      if (input[cursor] === '\r' && input[cursor + 1] === '\n') cursor += 2
      else cursor += 1
    }
    const cp = Number.parseInt(hex, 16)
    const char = !Number.isFinite(cp) || cp === 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)
      ? '\uFFFD'
      : String.fromCodePoint(cp)
    return { char, nextIndex: cursor }
  }
  if (first === '\r' && input[slashIndex + 2] === '\n') {
    return { char: '', nextIndex: slashIndex + 3 }
  }
  if (first === '\n' || first === '\r' || first === '\f') {
    return { char: '', nextIndex: slashIndex + 2 }
  }
  return { char: first, nextIndex: slashIndex + 2 }
}

/** Reads a CSS identifier (decoding CSS escapes) starting at `start`. */
function readCssIdent(input: string, start: number): { name: string; end: number } | null {
  const len = input.length
  let cursor = start
  let name = ''
  while (cursor < len) {
    const ch = input[cursor]
    if (ch === '\\') {
      const decoded = decodeCssEscape(input, cursor)
      name += decoded.char
      cursor = decoded.nextIndex
      continue
    }
    if (isCssIdentChar(ch)) {
      name += ch
      cursor += 1
      continue
    }
    break
  }
  return name.length > 0 ? { name, end: cursor } : null
}

function decodeCssString(raw: string): string {
  let out = ''
  for (let i = 0; i < raw.length;) {
    if (raw[i] === '\\') {
      const decoded = decodeCssEscape(raw, i)
      out += decoded.char
      i = decoded.nextIndex
      continue
    }
    out += raw[i]
    i += 1
  }
  return out
}

function isSafeCssUrlValue(rawInsideParens: string): boolean {
  let trimmed = rawInsideParens.trim()
  if (!trimmed) return true
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith('\'') && trimmed.endsWith('\''))) {
    trimmed = trimmed.slice(1, -1)
  }
  const decoded = decodeCssString(trimmed).replace(/[\u0000-\u0020]+/gu, '').trim()
  if (!decoded) return true
  if (decoded.startsWith('#')) return true
  if (SAFE_DATA_IMAGE_RE.test(decoded)) return true
  return false
}

/**
 * Strips `@import`, `@font-face`, `@namespace` (including CSS escape variants
 * such as `@\69 mport`) and blocks external `url(...)` / `src(...)` fetches
 * from plugin-supplied CSS without corrupting string literals, comments, or
 * nested CSS blocks (`@media`, `@layer`, `@scope`).
 */
export function sanitizeExtensionCss(rawCss: string): SanitizedExtensionCss {
  const input = rawCss.replace(/^\uFEFF|[\u0000-\u0008\u000b\u000e-\u001f\u007f]/gu, '')
  let strippedImports = 0
  let out = ''
  let i = 0
  const len = input.length

  const skipString = (quote: string, start: number): number => {
    let cursor = start + 1
    while (cursor < len) {
      const ch = input[cursor]
      if (ch === '\\') {
        cursor += 2
        continue
      }
      if (ch === quote) return cursor + 1
      cursor += 1
    }
    return len
  }

  const skipComment = (start: number): number => {
    const end = input.indexOf('*/', start + 2)
    return end === -1 ? len : end + 2
  }

  const skipAtRule = (startAfterKeyword: number): number => {
    let cursor = startAfterKeyword
    let braceDepth = 0
    let parenDepth = 0
    while (cursor < len) {
      const inner = input[cursor]
      if (inner === '/' && input[cursor + 1] === '*') {
        cursor = skipComment(cursor)
        continue
      }
      if (inner === '"' || inner === '\'') {
        cursor = skipString(inner, cursor)
        continue
      }
      if (inner === '(') {
        parenDepth += 1
        cursor += 1
        continue
      }
      if (inner === ')') {
        parenDepth = Math.max(0, parenDepth - 1)
        cursor += 1
        continue
      }
      if (inner === '{') {
        braceDepth += 1
        cursor += 1
        continue
      }
      if (inner === '}') {
        if (braceDepth > 0) {
          braceDepth -= 1
          cursor += 1
          if (braceDepth === 0) break
          continue
        }
        // Stop before closing an enclosing @layer/@media/@supports block.
        break
      }
      if (inner === ';' && braceDepth === 0 && parenDepth === 0) {
        cursor += 1
        break
      }
      cursor += 1
    }
    while (cursor < len && (input[cursor] === ' ' || input[cursor] === '\t')) cursor += 1
    if (input[cursor] === '\r' && input[cursor + 1] === '\n') cursor += 2
    else if (input[cursor] === '\n') cursor += 1
    return cursor
  }

  const findClosingParen = (openParenIndex: number): number => {
    let cursor = openParenIndex + 1
    let depth = 1
    while (cursor < len) {
      const ch = input[cursor]
      if (ch === '/' && input[cursor + 1] === '*') {
        cursor = skipComment(cursor)
        continue
      }
      if (ch === '"' || ch === '\'') {
        cursor = skipString(ch, cursor)
        continue
      }
      if (ch === '\\') {
        cursor += 2
        continue
      }
      if (ch === '(') depth += 1
      else if (ch === ')') {
        depth -= 1
        if (depth === 0) return cursor + 1
      }
      cursor += 1
    }
    return len
  }

  while (i < len) {
    const ch = input[i]
    if (ch === '/' && input[i + 1] === '*') {
      const next = skipComment(i)
      out += input.slice(i, next)
      i = next
      continue
    }
    if (ch === '"' || ch === '\'') {
      const next = skipString(ch, i)
      out += input.slice(i, next)
      i = next
      continue
    }
    if (ch === '@') {
      const ident = readCssIdent(input, i + 1)
      const lowered = ident?.name.toLowerCase()
      if (ident && lowered && BLOCKED_AT_RULES.has(lowered)) {
        if (lowered === 'import') strippedImports += 1
        i = skipAtRule(ident.end)
        continue
      }
      out += ch
      i += 1
      continue
    }
    if (ch === '\\' || isCssIdentChar(ch)) {
      const ident = readCssIdent(input, i)
      if (ident) {
        const lowered = ident.name.toLowerCase()
        if (URL_FUNCTION_NAMES.has(lowered) && input[ident.end] === '(') {
          const closeEnd = findClosingParen(ident.end)
          const inner = input.slice(ident.end + 1, closeEnd > ident.end + 1 && input[closeEnd - 1] === ')' ? closeEnd - 1 : closeEnd)
          out += isSafeCssUrlValue(inner) ? input.slice(i, closeEnd) : 'url("about:invalid")'
          i = closeEnd
          continue
        }
        if ((lowered === 'image-set' || lowered === '-webkit-image-set') && input[ident.end] === '(') {
          const closeEnd = findClosingParen(ident.end)
          out += 'none'
          i = closeEnd
          continue
        }
        out += input.slice(i, ident.end)
        i = ident.end
        continue
      }
    }
    out += ch
    i += 1
  }

  return { css: out, strippedImports }
}

export function resolveExtensionsCustomization(
  extensions: readonly InstalledExtension[],
  safeMode = false,
): ResolvedExtensionsCustomization {
  if (safeMode) {
    return {
      stylesheets: [],
      sidebarSide: 'left',
      dockSide: 'right',
    }
  }

  const stylesheets: ResolvedExtensionStylesheet[] = []
  let sidebarSide: ExtensionSidebarSide = 'left'
  let dockSide: ExtensionDockSide = 'right'

  for (const extension of extensions) {
    if (!extension.enabled) continue

    for (const style of extension.contributes.styles ?? []) {
      if (style.enabledBySetting !== undefined && extension.settings[style.enabledBySetting] !== true) {
        continue
      }
      const rawCss = extension.resolvedStyles?.[style.id]
      if (typeof rawCss !== 'string') continue
      const sanitized = sanitizeExtensionCss(rawCss).css
      if (!sanitized.trim()) continue
      stylesheets.push({
        key: `${extension.id}:manifest:${style.id}`,
        extensionId: extension.id,
        packageId: extension.packageId,
        source: 'manifest',
        styleId: style.id,
        css: sanitized,
      })
    }

    const runtimeCssRaw = extension.shellCustomization?.css
    if (typeof runtimeCssRaw === 'string') {
      const sanitizedRuntime = sanitizeExtensionCss(runtimeCssRaw).css
      if (sanitizedRuntime.trim()) {
        stylesheets.push({
          key: `${extension.id}:runtime`,
          extensionId: extension.id,
          packageId: extension.packageId,
          source: 'runtime',
          styleId: 'runtime',
          css: sanitizedRuntime,
        })
      }
    }

    const nextSidebar = extension.shellCustomization?.sidebarSide ?? extension.contributes.shellLayout?.sidebarSide
    if (nextSidebar === 'left' || nextSidebar === 'right') {
      sidebarSide = nextSidebar
    }

    const nextDock = extension.shellCustomization?.dockSide ?? extension.contributes.shellLayout?.dockSide
    if (nextDock === 'right' || nextDock === 'bottom') {
      dockSide = nextDock
    }
  }

  return {
    stylesheets,
    sidebarSide,
    dockSide,
  }
}
