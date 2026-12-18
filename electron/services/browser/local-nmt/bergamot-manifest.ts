// SPDX-License-Identifier: MPL-2.0
import rawManifest from '../../../../third_party/bergamot/manifest.json'

export type BergamotModelFileType = 'model' | 'lex' | 'vocab' | 'srcvocab' | 'trgvocab'

export interface BergamotModelFileSpec {
  readonly fileType: BergamotModelFileType
  readonly fileName: string
  readonly location: string
  readonly size: number
  readonly sha256: string
}

export interface BergamotModelSpec {
  readonly id: string
  readonly fromLang: string
  readonly toLang: string
  readonly version: string
  readonly tier: 'base'
  readonly bundled: boolean
  readonly totalBytes: number
  readonly files: readonly BergamotModelFileSpec[]
}

export interface BergamotLanguageSpec {
  readonly code: string
  readonly label: string
  readonly nativeLabel: string
  readonly bundled: boolean
  readonly aliases: readonly string[]
  readonly inboundModelId: string
  readonly outboundModelId: string
}

export interface BergamotMirrorSpec {
  readonly id: string
  readonly label: string
  readonly baseUrl: string
}

export interface BergamotManifest {
  readonly schemaVersion: number
  readonly package: string
  readonly license: string
  readonly cdnBaseUrl: string
  readonly mirrors: readonly BergamotMirrorSpec[]
  readonly runtime: {
    readonly release: string
    readonly version: string
    readonly jsLoader: {
      readonly fileName: string
      readonly localPath: string
      readonly size: number
      readonly sha256: string
    }
    readonly wasm: {
      readonly fileName: string
      readonly location: string
      readonly size: number
      readonly sha256: string
    }
  }
  readonly pivotLanguage: {
    readonly code: 'en'
    readonly label: string
    readonly nativeLabel: string
    readonly aliases: readonly string[]
  }
  readonly bundledModelIds: readonly string[]
  readonly languages: readonly BergamotLanguageSpec[]
  readonly models: Readonly<Record<string, BergamotModelSpec>>
}

export const bergamotManifest: BergamotManifest = rawManifest as unknown as BergamotManifest

const aliasToCanonicalCode = (() => {
  const map = new Map<string, string>()
  const register = (canonical: string, values: readonly string[]) => {
    map.set(canonical.toLowerCase(), canonical)
    for (const alias of values) {
      map.set(alias.trim().toLowerCase(), canonical)
    }
  }
  register(bergamotManifest.pivotLanguage.code, [
    bergamotManifest.pivotLanguage.label,
    bergamotManifest.pivotLanguage.nativeLabel,
    ...bergamotManifest.pivotLanguage.aliases,
  ])
  for (const lang of bergamotManifest.languages) {
    register(lang.code, [lang.label, lang.nativeLabel, ...lang.aliases])
  }
  return map
})()

const languageSpecByCode = new Map<string, BergamotLanguageSpec>(
  bergamotManifest.languages.map((lang) => [lang.code, lang]),
)

export function getBergamotLanguageSpec(code: string): BergamotLanguageSpec | undefined {
  return languageSpecByCode.get(code)
}

export function getBergamotLanguageLabel(code: string): string {
  if (code === bergamotManifest.pivotLanguage.code) {
    return `${bergamotManifest.pivotLanguage.label} (${bergamotManifest.pivotLanguage.nativeLabel})`
  }
  const spec = languageSpecByCode.get(code)
  if (!spec) return code
  return spec.label === spec.nativeLabel ? spec.label : `${spec.label} (${spec.nativeLabel})`
}

export function normalizeBergamotLanguage(raw: string | undefined | null): string | null {
  if (typeof raw !== 'string') return null
  const cleaned = raw.trim().replaceAll('_', '-')
  if (!cleaned) return null
  const lower = cleaned.toLowerCase()

  const exact = aliasToCanonicalCode.get(lower)
  if (exact) return exact

  if (lower.startsWith('zh')) {
    if (lower.includes('hant') || lower.includes('-tw') || lower.includes('-hk') || lower.includes('-mo')) {
      return 'zh-Hant'
    }
    return 'zh-Hans'
  }

  const baseTag = lower.split('-')[0]
  if (baseTag) {
    const byBase = aliasToCanonicalCode.get(baseTag)
    if (byBase) return byBase
  }
  return null
}

const TRADITIONAL_ONLY_HAN_SAMPLE = /[繁體臺灣國語學開發瀏覽翻譯設定頁選擇載點]/gu
const SIMPLIFIED_ONLY_HAN_SAMPLE = /[简体台湾国语学开发浏览翻译设定页选择载点欢无网]/gu

const LATIN_LANGUAGE_HINTS: readonly {
  readonly code: string
  readonly chars?: RegExp
  readonly stopwords: ReadonlySet<string>
}[] = [
  {
    code: 'vi',
    chars: /[ăâđêôơưĂÂĐÊÔƠƯảẩẳẩẵễểỉỏổởủửỷ]/gu,
    stopwords: new Set(['của', 'và', 'các', 'trong', 'cho', 'với', 'được', 'không', 'này', 'một']),
  },
  {
    code: 'tr',
    chars: /[ğışİçöüĞŞÇÖÜ]/gu,
    stopwords: new Set(['bir', 've', 'için', 'ile', 'olan', 'olarak', 'daha', 'gibi', 'veya', 'bu']),
  },
  {
    code: 'pl',
    chars: /[ąćęłńóśźżĄĆĘŁŃÓŚŹŻ]/gu,
    stopwords: new Set(['oraz', 'jest', 'się', 'nie', 'dla', 'jako', 'przez', 'jego', 'aby', 'tylko']),
  },
  {
    code: 'fr',
    stopwords: new Set(['les', 'des', 'est', 'dans', 'pour', 'une', 'sur', 'avec', 'plus', 'sont', 'pas', 'nous', 'vous']),
  },
  {
    code: 'de',
    stopwords: new Set(['der', 'die', 'das', 'und', 'nicht', 'mit', 'auf', 'für', 'von', 'ist', 'sich', 'auch', 'dem', 'den']),
  },
  {
    code: 'es',
    stopwords: new Set(['los', 'las', 'del', 'para', 'con', 'una', 'por', 'como', 'más', 'pero', 'sus', 'esta', 'este']),
  },
  {
    code: 'pt',
    stopwords: new Set(['para', 'com', 'uma', 'dos', 'das', 'não', 'mais', 'como', 'pelo', 'pela', 'são', 'seu', 'sua']),
  },
  {
    code: 'it',
    stopwords: new Set(['della', 'delle', 'degli', 'nel', 'nella', 'con', 'per', 'una', 'sono', 'anche', 'più', 'questo', 'questa']),
  },
  {
    code: 'nl',
    stopwords: new Set(['het', 'een', 'van', 'voor', 'met', 'niet', 'aan', 'ook', 'naar', 'door', 'zijn', 'wordt', 'deze']),
  },
  {
    code: 'id',
    stopwords: new Set(['yang', 'dan', 'untuk', 'dari', 'dengan', 'pada', 'tidak', 'ini', 'dalam', 'akan', 'atau', 'dapat']),
  },
]

const ENGLISH_STOPWORDS = new Set(['the', 'and', 'with', 'from', 'that', 'this', 'your', 'have', 'for', 'are', 'you', 'will'])

export function inferBergamotSourceLanguage(
  declaredLanguage: string | undefined | null,
  paragraphs: readonly { text: string }[],
): { code: string | null; raw: string } {
  const trimmedDeclared = (declaredLanguage ?? '').trim()
  const sample = paragraphs.slice(0, 28).map((p) => p.text).join(' ').slice(0, 2000)

  // If the page explicitly declared a non-generic tag (anything other than empty or heuristic 'en'/'zh'), trust it first.
  if (trimmedDeclared && trimmedDeclared !== 'en' && trimmedDeclared !== 'zh') {
    return { code: normalizeBergamotLanguage(trimmedDeclared), raw: trimmedDeclared }
  }

  if (sample) {
    if (/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(sample)) {
      return { code: 'ja', raw: trimmedDeclared || 'ja' }
    }
    if (/[\p{Script=Hangul}]/u.test(sample)) {
      return { code: 'ko', raw: trimmedDeclared || 'ko' }
    }
    if (/[\p{Script=Thai}]/u.test(sample)) {
      return { code: 'th', raw: trimmedDeclared || 'th' }
    }
    if (/[\p{Script=Arabic}]/u.test(sample)) {
      return { code: 'ar', raw: trimmedDeclared || 'ar' }
    }
    const cyrillicMatches = sample.match(/\p{Script=Cyrillic}/gu) ?? []
    if (cyrillicMatches.length >= 6) {
      if (/[іїєґІЇЄҐ]/u.test(sample)) return { code: 'uk', raw: trimmedDeclared || 'uk' }
      return { code: 'ru', raw: trimmedDeclared || 'ru' }
    }
    const hanMatches = sample.match(/\p{Script=Han}/gu) ?? []
    const latinMatches = sample.match(/[A-Za-z]/g) ?? []
    if (hanMatches.length > 8 && hanMatches.length * 2 >= latinMatches.length) {
      const tradHits = (sample.match(TRADITIONAL_ONLY_HAN_SAMPLE) ?? []).length
      const simpHits = (sample.match(SIMPLIFIED_ONLY_HAN_SAMPLE) ?? []).length
      if (tradHits >= 2 && tradHits > simpHits * 2) {
        return { code: 'zh-Hant', raw: trimmedDeclared || 'zh-Hant' }
      }
      return { code: 'zh-Hans', raw: trimmedDeclared || 'zh-Hans' }
    }

    // Check strong Latin-script signals when <html lang> was missing (browserPageContent heuristic returns 'en' or '').
    const words = sample.toLowerCase().match(/\p{L}{2,}/gu) ?? []
    if (words.length >= 10) {
      let enScore = 0
      for (const word of words) {
        if (ENGLISH_STOPWORDS.has(word)) enScore += 1
      }
      let bestCode: string | null = null
      let bestScore = 0
      for (const candidate of LATIN_LANGUAGE_HINTS) {
        let score = 0
        for (const word of words) {
          if (candidate.stopwords.has(word)) score += 1
        }
        if (candidate.chars) {
          score += Math.min(4, (sample.match(candidate.chars) ?? []).length)
        }
        if (score > bestScore) {
          bestScore = score
          bestCode = candidate.code
        }
      }
      if (bestCode && bestScore >= 4 && bestScore >= (enScore + 1) * 2) {
        return { code: bestCode, raw: bestCode }
      }
    }
  }

  if (trimmedDeclared) {
    return { code: normalizeBergamotLanguage(trimmedDeclared), raw: trimmedDeclared }
  }
  return { code: 'en', raw: 'en' }
}

export type BergamotRouteResolution =
  | {
      readonly status: 'ready'
      readonly sourceLang: string
      readonly targetLang: string
      readonly modelIds: readonly [string] | readonly [string, string]
    }
  | {
      readonly status: 'same-language'
      readonly sourceLang: string
      readonly targetLang: string
    }
  | {
      readonly status: 'missing-pack'
      readonly sourceLang: string
      readonly targetLang: string
      readonly missingModelIds: readonly string[]
      readonly packCode: string
      readonly packLabel: string
      readonly requiredDirection: 'inbound' | 'outbound' | 'bidirectional'
    }
  | {
      readonly status: 'unsupported-language'
      readonly sourceLang: string | null
      readonly targetLang: string | null
      readonly rawSource: string
      readonly rawTarget: string
    }

export function resolveBergamotRoute(
  sourceInput: { code: string | null; raw: string },
  rawTargetLanguage: string,
  installedModelIds: Pick<ReadonlySet<string>, 'has'>,
): BergamotRouteResolution {
  const sourceLang = sourceInput.code
  const targetLang = normalizeBergamotLanguage(rawTargetLanguage)

  if (!sourceLang || !targetLang) {
    return {
      status: 'unsupported-language',
      sourceLang,
      targetLang,
      rawSource: sourceInput.raw,
      rawTarget: rawTargetLanguage,
    }
  }

  if (sourceLang === targetLang) {
    return { status: 'same-language', sourceLang, targetLang }
  }

  const pivot = bergamotManifest.pivotLanguage.code
  let plannedModelIds: readonly [string] | readonly [string, string]
  if (sourceLang === pivot) {
    const targetSpec = getBergamotLanguageSpec(targetLang)
    if (!targetSpec) {
      return { status: 'unsupported-language', sourceLang, targetLang, rawSource: sourceInput.raw, rawTarget: rawTargetLanguage }
    }
    plannedModelIds = [targetSpec.outboundModelId]
  } else if (targetLang === pivot) {
    const sourceSpec = getBergamotLanguageSpec(sourceLang)
    if (!sourceSpec) {
      return { status: 'unsupported-language', sourceLang, targetLang, rawSource: sourceInput.raw, rawTarget: rawTargetLanguage }
    }
    plannedModelIds = [sourceSpec.inboundModelId]
  } else {
    const sourceSpec = getBergamotLanguageSpec(sourceLang)
    const targetSpec = getBergamotLanguageSpec(targetLang)
    if (!sourceSpec || !targetSpec) {
      return { status: 'unsupported-language', sourceLang, targetLang, rawSource: sourceInput.raw, rawTarget: rawTargetLanguage }
    }
    plannedModelIds = [sourceSpec.inboundModelId, targetSpec.outboundModelId]
  }

  const missingModelIds = plannedModelIds.filter((id) => !installedModelIds.has(id))
  if (missingModelIds.length === 0) {
    return {
      status: 'ready',
      sourceLang,
      targetLang,
      modelIds: plannedModelIds,
    }
  }

  // Attribute the primary missing pack to the non-bundled language involved so UI can guide the user accurately.
  const firstMissingModel = bergamotManifest.models[missingModelIds[0]]
  const primaryLangCode = firstMissingModel
    ? (firstMissingModel.fromLang === pivot ? firstMissingModel.toLang : firstMissingModel.fromLang)
    : (sourceLang !== pivot ? sourceLang : targetLang)
  const primarySpec = getBergamotLanguageSpec(primaryLangCode)
  const needsInbound = primarySpec ? missingModelIds.includes(primarySpec.inboundModelId) : false
  const needsOutbound = primarySpec ? missingModelIds.includes(primarySpec.outboundModelId) : false
  const requiredDirection: 'inbound' | 'outbound' | 'bidirectional' = needsInbound && needsOutbound
    ? 'bidirectional'
    : needsOutbound
      ? 'outbound'
      : 'inbound'

  return {
    status: 'missing-pack',
    sourceLang,
    targetLang,
    missingModelIds,
    packCode: primaryLangCode,
    packLabel: primarySpec?.label ?? primaryLangCode,
    requiredDirection,
  }
}
