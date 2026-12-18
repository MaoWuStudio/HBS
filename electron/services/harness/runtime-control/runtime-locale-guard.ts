// SPDX-License-Identifier: MPL-2.0
import {
  RUNTIME_LOCALE_GUARD_SCHEMA_VERSION,
  type RuntimeCommandLocaleGuardInput,
  type RuntimeCommandLocaleGuardResult,
  type RuntimeEnvironment,
  type RuntimeLocaleGuardHost,
  type RuntimeLocaleGuardSnapshot,
  type RuntimeOutputDecoder,
  type RuntimeOutputDecodingSummary,
  type RuntimeProcessLocaleGuardInput,
  type RuntimeProcessLocaleGuardResult,
  type RuntimeShellKind,
} from '@shared/runtime/runtimeLocaleGuard'
import {
  installProviderRuntimeLocaleGuardPort,
} from '../../providers/cli/runtime-locale-guard-port'
import {
  installToolsRuntimeLocaleGuardPort,
} from '../../tools/runtime-command/runtime-locale-guard-port'
import {
  installWorkspaceRuntimeLocaleGuardPort,
} from '../../workspace/registry/runtime-locale-guard-port'

const UTF8_ENV_OVERRIDES: Record<string, string> = {
  PYTHONIOENCODING: 'utf-8',
  PYTHONUTF8: '1',
}

const FALLBACK_ENCODINGS = [
  'gb18030',
  'big5',
  'shift_jis',
  'euc-kr',
  'windows-1251',
  'windows-1252',
  'ibm866',
]

function uniqueFallbackEncodings(encodings: string[]) {
  return [...new Set(encodings)]
}

function resolveFallbackEncodingPlan(input: {
  codePage?: number
  locale?: string
}): { encodings: string[]; hint?: string } {
  const codePage = typeof input.codePage === 'number' && Number.isFinite(input.codePage)
    ? Math.trunc(input.codePage)
    : undefined
  const locale = (input.locale ?? '').toLowerCase()
  const byCodePage: Record<number, string> = {
    936: 'gb18030',
    54936: 'gb18030',
    950: 'big5',
    932: 'shift_jis',
    949: 'euc-kr',
    866: 'ibm866',
    1251: 'windows-1251',
    1252: 'windows-1252',
  }
  const hint = codePage ? byCodePage[codePage] : undefined
  const localeHint = !hint
    ? locale.includes('ja')
      ? 'shift_jis'
      : locale.includes('ko')
        ? 'euc-kr'
        : /zh[_-]?(tw|hk|mo)|big5/.test(locale)
          ? 'big5'
          : locale.includes('zh')
            ? 'gb18030'
            : /(ru|uk|bg|sr|mk|be)[_.-]/.test(locale)
              ? 'windows-1251'
              : undefined
    : undefined
  const preferred = hint ?? localeHint
  return {
    encodings: uniqueFallbackEncodings([
      ...(preferred ? [preferred] : []),
      ...FALLBACK_ENCODINGS,
    ]),
    ...(preferred ? { hint: preferred } : {}),
  }
}

function normalizeShellKind(shell: string | undefined, platform: string): RuntimeShellKind {
  const normalized = (shell ?? '').replace(/\\/g, '/').toLocaleLowerCase()
  if (normalized.includes('pwsh')) return 'pwsh'
  if (normalized.includes('powershell')) return 'powershell'
  if (normalized.includes('cmd.exe') || normalized.endsWith('/cmd')) return 'cmd'
  if (platform === 'win32') return 'cmd'
  if (normalized) return 'posix'
  return 'unknown'
}

interface RuntimeTextDecoder {
  decode(input?: Uint8Array, options?: { stream?: boolean }): string
}

interface RuntimeTextDecoderConstructor {
  new(encoding?: string, options?: { fatal?: boolean }): RuntimeTextDecoder
}

function readAmbientProcess() {
  const candidate = globalThis as typeof globalThis & {
    process?: {
      env?: RuntimeEnvironment
      platform?: unknown
    }
  }
  return {
    env: candidate.process?.env ?? {},
    platform: typeof candidate.process?.platform === 'string'
      ? candidate.process.platform
      : 'unknown',
  }
}

function readLocale(env: RuntimeEnvironment) {
  return env.LC_ALL || env.LC_CTYPE || env.LANG || undefined
}

function isLegacyAsciiLocale(value: string | undefined) {
  const normalized = (value ?? '').trim().toLowerCase()
  return normalized === 'c' || normalized === 'posix' || normalized.includes('ansi_x3.4-1968')
}

function buildUtf8EnvOverrides(
  env: RuntimeEnvironment,
  platform: string,
) {
  const envOverrides: Record<string, string> = {
    ...UTF8_ENV_OVERRIDES,
  }
  const locale = readLocale(env)
  if (!locale) {
    envOverrides.LANG = 'C.UTF-8'
    envOverrides.LC_CTYPE = 'C.UTF-8'
  } else if (isLegacyAsciiLocale(env.LC_ALL)) {
    envOverrides.LC_ALL = 'C.UTF-8'
  } else if (!env.LC_CTYPE && isLegacyAsciiLocale(locale)) {
    envOverrides.LC_CTYPE = 'C.UTF-8'
  }
  if (platform === 'win32') {
    envOverrides.POWERSHELL_TELEMETRY_OPTOUT = '1'
  }
  return envOverrides
}

function readShell(env: RuntimeEnvironment, platform: string) {
  return platform === 'win32'
    ? env.ComSpec || env.SHELL || undefined
    : env.SHELL || undefined
}

function commandAlreadySetsUtf8CodePage(command: string) {
  return /^\s*chcp\s+65001\b/i.test(command)
}

export function createRuntimeCommandLocaleGuard(input: RuntimeCommandLocaleGuardInput): RuntimeCommandLocaleGuardResult {
  const ambientProcess = readAmbientProcess()
  const platform = input.platform ?? ambientProcess.platform
  const env = {
    ...(input.inheritProcessEnv === false ? {} : ambientProcess.env),
    ...(input.env ?? {}),
  }
  const shell = readShell(env, platform)
  const shellKind = normalizeShellKind(shell, platform)
  const isWindows = platform === 'win32'
  const envOverrides = buildUtf8EnvOverrides(env, platform)

  const utf8ShimApplied = isWindows && !commandAlreadySetsUtf8CodePage(input.command)
  const guardedCommand = utf8ShimApplied
    ? `chcp 65001 >NUL && ${input.command}`
    : input.command
  const fallbackPlan = resolveFallbackEncodingPlan({
    codePage: input.codePage,
    locale: readLocale(env),
  })

  return {
    command: guardedCommand,
    env: {
      ...env,
      ...envOverrides,
    },
    snapshot: {
      schemaVersion: RUNTIME_LOCALE_GUARD_SCHEMA_VERSION,
      platform,
      shellKind,
      ...(shell ? { shell } : {}),
      ...(typeof input.codePage === 'number' && Number.isFinite(input.codePage) ? { codePage: input.codePage } : {}),
      ...(readLocale(env) ? { locale: readLocale(env) } : {}),
      preferredEncoding: 'utf-8',
      fallbackEncodings: fallbackPlan.encodings,
      ...(fallbackPlan.hint ? { fallbackEncodingHint: fallbackPlan.hint } : {}),
      utf8ShimApplied,
      ...(utf8ShimApplied ? { shim: 'cmd_chcp_65001' as const } : {}),
      envOverrides,
    },
  }
}

export function createRuntimeProcessLocaleGuard(input: RuntimeProcessLocaleGuardInput = {}): RuntimeProcessLocaleGuardResult {
  const ambientProcess = readAmbientProcess()
  const platform = input.platform ?? ambientProcess.platform
  const env = {
    ...(input.inheritProcessEnv === false ? {} : ambientProcess.env),
    ...(input.env ?? {}),
  }
  const shell = input.shell ?? readShell(env, platform)
  const shellKind = input.shellKind ?? normalizeShellKind(shell, platform)
  const envOverrides = input.applyUtf8EnvironmentOverrides === false
    ? {}
    : buildUtf8EnvOverrides(env, platform)
  const fallbackPlan = resolveFallbackEncodingPlan({
    codePage: input.codePage,
    locale: readLocale(env),
  })

  return {
    env: {
      ...env,
      ...envOverrides,
    },
    snapshot: {
      schemaVersion: RUNTIME_LOCALE_GUARD_SCHEMA_VERSION,
      platform,
      shellKind,
      ...(shell ? { shell } : {}),
      ...(typeof input.codePage === 'number' && Number.isFinite(input.codePage) ? { codePage: input.codePage } : {}),
      ...(readLocale(env) ? { locale: readLocale(env) } : {}),
      preferredEncoding: 'utf-8',
      fallbackEncodings: fallbackPlan.encodings,
      ...(fallbackPlan.hint ? { fallbackEncodingHint: fallbackPlan.hint } : {}),
      utf8ShimApplied: false,
      envOverrides,
    },
  }
}

function makeTextDecoder(encoding: string): RuntimeTextDecoder | null {
  try {
    const Decoder = (globalThis as typeof globalThis & {
      TextDecoder?: RuntimeTextDecoderConstructor
    }).TextDecoder
    return Decoder ? new Decoder(encoding, { fatal: false }) : null
  } catch {
    return null
  }
}

function decodeUtf8Fallback(chunk: Uint8Array) {
  let text = ''
  for (let index = 0; index < chunk.length;) {
    const first = chunk[index] ?? 0
    if (first < 0x80) {
      text += String.fromCodePoint(first)
      index += 1
      continue
    }

    const width = first >= 0xc2 && first <= 0xdf
      ? 2
      : first >= 0xe0 && first <= 0xef
        ? 3
        : first >= 0xf0 && first <= 0xf4
          ? 4
          : 0
    const continuation = width > 0
      ? Array.from(chunk.slice(index + 1, index + width))
      : []
    const validContinuation = continuation.length === width - 1
      && continuation.every((byte) => byte >= 0x80 && byte <= 0xbf)

    if (!validContinuation) {
      text += '\uFFFD'
      index += 1
      continue
    }

    const codePoint = width === 2
      ? ((first & 0x1f) << 6) | (continuation[0]! & 0x3f)
      : width === 3
        ? ((first & 0x0f) << 12) | ((continuation[0]! & 0x3f) << 6) | (continuation[1]! & 0x3f)
        : ((first & 0x07) << 18)
          | ((continuation[0]! & 0x3f) << 12)
          | ((continuation[1]! & 0x3f) << 6)
          | (continuation[2]! & 0x3f)
    const invalidScalar = codePoint > 0x10ffff
      || (codePoint >= 0xd800 && codePoint <= 0xdfff)
      || (width === 3 && codePoint < 0x800)
      || (width === 4 && codePoint < 0x10000)
    text += invalidScalar ? '\uFFFD' : String.fromCodePoint(codePoint)
    index += width
  }
  return text
}

function countReplacementCharacters(text: string) {
  return (text.match(/\uFFFD/g) ?? []).length
}

function countMatches(text: string, pattern: RegExp) {
  return Array.from(text.matchAll(pattern)).length
}

function scoreDecodedText(text: string, encoding: string, replacementCount: number) {
  const cjkCount = countMatches(text, /[\u3400-\u9fff]/gu)
  const fullWidthKanaCount = countMatches(text, /[\u3040-\u30ff]/gu)
  const halfWidthKanaCount = countMatches(text, /[\uff66-\uff9f]/gu)
  const hangulCount = countMatches(text, /[\uac00-\ud7af]/gu)
  const cyrillicCount = countMatches(text, /[\u0400-\u04ff]/gu)
  const latinExtendedCount = countMatches(text, /[\u00c0-\u024f]/gu)
  const controlCount = countMatches(text, /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu)
  const normalized = encoding.toLowerCase()
  let scriptScore = 0
  if (normalized === 'gb18030' || normalized === 'big5') {
    // Prefer coherent CJK pairs over single-byte Cyrillic/Latin fallbacks when
    // UTF-8 is malformed and no Host code-page fact exists.  Command execution
    // must not launch an untracked `chcp` probe merely to bias this decoder.
    scriptScore = cjkCount * 20 - fullWidthKanaCount * 3 - halfWidthKanaCount * 3 - hangulCount * 3
  } else if (normalized === 'shift_jis') {
    scriptScore = fullWidthKanaCount * 14 + halfWidthKanaCount * 2 + cjkCount - hangulCount * 3
  } else if (normalized === 'euc-kr') {
    scriptScore = hangulCount * 14 - fullWidthKanaCount * 3 - halfWidthKanaCount * 3
  } else if (normalized === 'windows-1251' || normalized === 'ibm866') {
    scriptScore = cyrillicCount * 8
  } else if (normalized === 'windows-1252') {
    scriptScore = latinExtendedCount * 2
  }
  return scriptScore - replacementCount * 100 - controlCount * 20
}

function decodeOnce(chunk: Uint8Array, encoding: string) {
  const decoder = makeTextDecoder(encoding)
  return decoder?.decode(chunk) ?? decodeUtf8Fallback(chunk)
}

function chooseFallbackDecode(
  chunk: Uint8Array,
  fallbackEncodings: string[],
  primaryReplacementCount: number,
  fallbackEncodingHint?: string,
) {
  let best: { encoding: string; text: string; replacementCount: number; score: number } | null = null
  for (const encoding of fallbackEncodings) {
    const text = decodeOnce(chunk, encoding)
    const replacementCount = countReplacementCharacters(text)
    const score = scoreDecodedText(text, encoding, replacementCount)
      + (fallbackEncodingHint && encoding === fallbackEncodingHint ? 50 : 0)
    if (!best || score > best.score || (score === best.score && replacementCount < best.replacementCount)) {
      best = { encoding, text, replacementCount, score }
    }
  }
  return best && best.replacementCount < primaryReplacementCount && best.score > -primaryReplacementCount * 100
    ? best
    : null
}

export function createRuntimeOutputDecoder(
  guard: RuntimeLocaleGuardSnapshot,
  options: { primaryEncoding?: string } = {},
): RuntimeOutputDecoder {
  const primaryEncoding = options.primaryEncoding ?? guard.preferredEncoding ?? 'utf-8'
  let currentEncoding = primaryEncoding
  let currentDecoder = makeTextDecoder(primaryEncoding)
  let fallbackEncoding: string | undefined
  let fallbackDecodeCount = 0
  let replacementCount = 0
  let corruptionDetected = false

  const decodeWithCurrent = (chunk: Uint8Array, stream: boolean) => {
    if (!currentDecoder) {
      return decodeUtf8Fallback(chunk)
    }
    return currentDecoder.decode(chunk, { stream })
  }

  return {
    decode(chunk: Uint8Array) {
      const primaryText = decodeWithCurrent(chunk, true)
      const primaryReplacementCount = countReplacementCharacters(primaryText)
      replacementCount += primaryReplacementCount

      if (currentEncoding !== primaryEncoding || primaryReplacementCount === 0) {
        return primaryText
      }

      const fallback = chooseFallbackDecode(
        chunk,
        guard.fallbackEncodings,
        primaryReplacementCount,
        guard.fallbackEncodingHint,
      )
      if (!fallback) {
        return primaryText
      }

      currentEncoding = fallback.encoding
      currentDecoder = makeTextDecoder(fallback.encoding)
      fallbackEncoding = fallback.encoding
      fallbackDecodeCount += 1
      corruptionDetected = true
      replacementCount -= primaryReplacementCount
      replacementCount += fallback.replacementCount
      return currentDecoder?.decode(chunk, { stream: true }) ?? fallback.text
    },
    flush() {
      if (!currentDecoder) {
        return ''
      }
      const text = currentDecoder.decode()
      replacementCount += countReplacementCharacters(text)
      return text
    },
    summary() {
      return {
        primaryEncoding,
        currentEncoding,
        ...(fallbackEncoding ? { fallbackEncoding } : {}),
        fallbackDecodeCount,
        replacementCount,
        corruptionDetected,
      }
    },
  }
}

export function mergeRuntimeOutputDecodingSummaries(
  stdout: RuntimeOutputDecodingSummary,
  stderr: RuntimeOutputDecodingSummary,
): RuntimeOutputDecodingSummary {
  const fallbackEncoding = stdout.fallbackEncoding ?? stderr.fallbackEncoding
  const currentEncoding = fallbackEncoding ?? stdout.currentEncoding
  return {
    primaryEncoding: stdout.primaryEncoding,
    currentEncoding,
    ...(fallbackEncoding ? { fallbackEncoding } : {}),
    fallbackDecodeCount: stdout.fallbackDecodeCount + stderr.fallbackDecodeCount,
    replacementCount: stdout.replacementCount + stderr.replacementCount,
    corruptionDetected: stdout.corruptionDetected || stderr.corruptionDetected,
  }
}

const runtimeLocaleGuardHost: RuntimeLocaleGuardHost = Object.freeze({
  createRuntimeCommandLocaleGuard,
  createRuntimeProcessLocaleGuard,
  createRuntimeOutputDecoder,
  mergeRuntimeOutputDecodingSummaries,
})

export function installRuntimeLocaleGuardHostPorts(): void {
  installProviderRuntimeLocaleGuardPort(runtimeLocaleGuardHost)
  installToolsRuntimeLocaleGuardPort(runtimeLocaleGuardHost)
  installWorkspaceRuntimeLocaleGuardPort(runtimeLocaleGuardHost)
}
