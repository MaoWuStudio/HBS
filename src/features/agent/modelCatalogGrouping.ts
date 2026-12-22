// SPDX-License-Identifier: MPL-2.0
import { normalizeCanonicalModelSlug, stripModelNamespacePrefix } from '@shared/providers/modelIdentity'

export type ModelCatalogGroupKind = 'family' | 'aliases' | 'specialized' | 'other'

export interface ModelCatalogGroupable {
  id: string
  label?: string
  vendor?: string
  releaseDate?: string
  modelVersion?: string
}

export interface ModelCatalogGroup<T extends ModelCatalogGroupable = ModelCatalogGroupable> {
  key: string
  kind: ModelCatalogGroupKind
  /** Family stem when `kind === 'family'` (e.g. `GPT-6.2`, `Gemini 4`, `Claude 5.5`). */
  familyName?: string
  models: T[]
  latestReleaseTimestamp: number | null
}

interface FamilyDescriptor {
  key: string
  kind: ModelCatalogGroupKind
  familyName?: string
  tierOrder: number
  versionTuple: readonly [number, number]
}

const ISO_DATE_PREFIX = /^(\d{4})-(\d{2})-(\d{2})(?:$|[T\s])/u
const EMBEDDED_YYYY_MM_DD = /(?:^|[-_])(20\d{2})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])(?:$|[-_])/u
const EMBEDDED_YYYYMMDD = /(?:^|[-_])(20\d{2})(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])(?:$|[-_])/u
const EMBEDDED_MM_YYYY = /(?:^|[-_])(0[1-9]|1[0-2])-(20\d{2})(?:$|[-_])/u
const EMBEDDED_YYMMDD = /(?:^|[-_])(2[3-9]|3\d)(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])(?:$|[-_])/u

function parseIsoTimestamp(value: string | undefined): number | null {
  if (!value) return null
  const trimmed = value.trim()
  if (!ISO_DATE_PREFIX.test(trimmed)) return null
  const timestamp = Date.parse(trimmed)
  return Number.isFinite(timestamp) ? timestamp : null
}

function parseEmbeddedDateTimestamp(id: string): number | null {
  const full = EMBEDDED_YYYY_MM_DD.exec(id)
  if (full) return Date.UTC(Number(full[1]), Number(full[2]) - 1, Number(full[3]))
  const compact = EMBEDDED_YYYYMMDD.exec(id)
  if (compact) return Date.UTC(Number(compact[1]), Number(compact[2]) - 1, Number(compact[3]))
  const monthYear = EMBEDDED_MM_YYYY.exec(id)
  if (monthYear) return Date.UTC(Number(monthYear[2]), Number(monthYear[1]) - 1, 1)
  const shortCompact = EMBEDDED_YYMMDD.exec(id)
  if (shortCompact) return Date.UTC(2000 + Number(shortCompact[1]), Number(shortCompact[2]) - 1, Number(shortCompact[3]))
  return null
}

/** Resolves a model's release timestamp (ms UTC) for newest-first sorting. */
export function resolveModelReleaseTimestamp(model: Pick<ModelCatalogGroupable, 'id' | 'releaseDate' | 'modelVersion'>): number | null {
  const fromReleaseDate = parseIsoTimestamp(model.releaseDate)
  if (fromReleaseDate !== null) return fromReleaseDate
  return parseEmbeddedDateTimestamp(normalizeCanonicalModelSlug(model.id))
}

function parseVersionTuple(major: string | undefined, minor?: string | undefined): readonly [number, number] {
  const majorNum = major ? Number(major) : 0
  const minorNum = minor ? Number(minor) : 0
  return [
    Number.isFinite(majorNum) ? majorNum : 0,
    Number.isFinite(minorNum) ? minorNum : 0,
  ]
}

function extractModelVersionTuple(id: string): readonly [number, number] {
  const lower = normalizeCanonicalModelSlug(id)
  const geminiOmni = /^gemini-omni-(\d+)(?:\.(\d+))?(?:[-_]|$)/u.exec(lower)
  if (geminiOmni) return parseVersionTuple(geminiOmni[1], geminiOmni[2])
  const geminiTranscribeNamed = /^gemini-transcribe(?:[-_]live)?-(\d+)(?:\.(\d+))?(?:[-_]|$)/u.exec(lower)
  if (geminiTranscribeNamed) return parseVersionTuple(geminiTranscribeNamed[1], geminiTranscribeNamed[2])
  if (/^gemini-helium(?:[-_.]|$)/u.test(lower)) return [4, 0]
  const gemini = /^gemini-(\d+)(?:\.(\d+))?(?:[-_]|$)/u.exec(lower)
  if (gemini) return parseVersionTuple(gemini[1], gemini[2])
  const veo = /^veo-?(\d+)(?:\.(\d+))?(?:[-_]|$)/u.exec(lower)
  if (veo) return parseVersionTuple(veo[1], veo[2])
  const imagen = /^imagen-?(\d+)(?:\.(\d+))?(?:[-_]|$)/u.exec(lower)
  if (imagen) return parseVersionTuple(imagen[1], imagen[2])
  const lyria = /^lyria-?(\d+)(?:\.(\d+))?(?:[-_]|$)/u.exec(lower)
  if (lyria) return parseVersionTuple(lyria[1], lyria[2])
  const sora = /^sora[-_]?(\d+)(?:\.(\d+))?(?:[-_]|$)/u.exec(lower)
  if (sora) return parseVersionTuple(sora[1], sora[2])
  const wan = /^wanx?[-_]?(\d+)(?:\.(\d+))?(?:[-_]|$)/u.exec(lower)
  if (wan) return parseVersionTuple(wan[1], wan[2])
  const gpt = /^(?:chat)?gpt-(\d+)(?:\.(\d+))?o?(?:[-_]|$)/u.exec(lower)
  if (gpt) return parseVersionTuple(gpt[1], gpt[2])
  const claudeNew = /^claude-(?:opus|sonnet|haiku|fable)-(\d+)(?:[.-](\d+))?(?:[-_]|$)/u.exec(lower)
  if (claudeNew) return parseVersionTuple(claudeNew[1], claudeNew[2])
  const claudeOld = /^claude-(\d+)(?:[.-](\d+))?-(?:opus|sonnet|haiku)/u.exec(lower)
  if (claudeOld) return parseVersionTuple(claudeOld[1], claudeOld[2])
  const oSeries = /^o(\d+)(?:[-_]|$)/u.exec(lower)
  if (oSeries) return [0, Number(oSeries[1]) || 0]
  const generic = /(?:^|[-_v])(\d+)(?:\.(\d+))?(?:[-_]|$)/u.exec(lower)
  if (generic) return parseVersionTuple(generic[1], generic[2])
  return [0, 0]
}

function compareVersionTuplesDesc(left: readonly [number, number], right: readonly [number, number]): number {
  if (left[0] !== right[0]) return right[0] - left[0]
  if (left[1] !== right[1]) return right[1] - left[1]
  return 0
}

function variantSortPenalty(id: string): number {
  const lower = normalizeCanonicalModelSlug(id)
  let penalty = 0
  if (/(?:^|[-_])(?:healthcare|medical|enterprise|batch)(?:$|[-_])/u.test(lower)) penalty += 3
  if (/(?:^|[-_])(?:preview|exp|experimental|beta|alpha)(?:$|[-_])/u.test(lower)) penalty += 2
  if (parseEmbeddedDateTimestamp(lower) !== null) penalty += 1
  return penalty
}

function classifyModelFamily(model: ModelCatalogGroupable): FamilyDescriptor {
  const lower = normalizeCanonicalModelSlug(model.id)

  // Google Gemini & companion models
  if (lower.startsWith('gemini-') || lower.startsWith('nano-banana') || lower.startsWith('gemma-') || lower.startsWith('learnlm') || lower.startsWith('genie-')) {
    if (/^gemini-(?:pro|flash|flash-lite)(?:-latest)?$/u.test(lower) || (/^gemini-[a-z-]+-latest$/u.test(lower) && !/^gemini-\d/u.test(lower))) {
      return { key: 'aliases:google', kind: 'aliases', tierOrder: 1, versionTuple: [0, 0] }
    }
    const geminiOmni = /^gemini-omni(?:-(\d+)(?:\.(\d+))?)?(?:[-_]|$)/u.exec(lower)
    if (geminiOmni) {
      const version = geminiOmni[1]
        ? (geminiOmni[2] ? `${geminiOmni[1]}.${geminiOmni[2]}` : geminiOmni[1])
        : undefined
      return {
        key: version ? `family:gemini-omni-${version}` : 'family:gemini-omni',
        kind: 'family',
        familyName: version ? `Gemini Omni ${version}` : 'Gemini Omni',
        tierOrder: 0,
        versionTuple: parseVersionTuple(geminiOmni[1], geminiOmni[2]),
      }
    }
    if (
      lower.startsWith('nano-banana')
      || lower.startsWith('gemini-robotics')
      || lower.startsWith('gemini-exp')
      || lower.startsWith('learnlm')
      || lower.startsWith('genie-')
    ) {
      return { key: 'specialized:google', kind: 'specialized', tierOrder: 2, versionTuple: [0, 0] }
    }
    const gemma = /^gemma-(\d+(?:\.\d+)?)(?:[-_]|$)/u.exec(lower)
    if (gemma) {
      const [maj, min] = gemma[1]!.split('.')
      return {
        key: `family:gemma-${gemma[1]}`,
        kind: 'family',
        familyName: `Gemma ${gemma[1]}`,
        tierOrder: 0,
        versionTuple: parseVersionTuple(maj, min),
      }
    }
    if (/^gemini-helium(?:[-_.]|$)/u.test(lower)) {
      return {
        key: 'family:gemini-4',
        kind: 'family',
        familyName: 'Gemini 4',
        tierOrder: 0,
        versionTuple: [4, 0],
      }
    }
    const gemini = /^gemini-(\d+)(?:\.(\d+))?(?:[-_]|$)/u.exec(lower)
    if (gemini) {
      const major = Number(gemini[1])
      const minor = gemini[2]
      // Follow Google official generational grouping: Gemini 4, Gemini 3, Gemini 2.5, Gemini 2.0...
      const familyLabel = major >= 3 || !minor ? `Gemini ${major}` : `Gemini ${major}.${minor}`
      const keyVersion = major >= 3 || !minor ? `${major}` : `${major}.${minor}`
      return {
        key: `family:gemini-${keyVersion}`,
        kind: 'family',
        familyName: familyLabel,
        tierOrder: 0,
        versionTuple: major >= 3 ? [major, 0] : parseVersionTuple(gemini[1], minor),
      }
    }
    return { key: 'specialized:google', kind: 'specialized', tierOrder: 2, versionTuple: [0, 0] }
  }

  // OpenAI GPT & o-series families
  const gptDecimal = /^gpt-(\d+)\.(\d+)(?:[-_]|$)/u.exec(lower)
  if (gptDecimal) {
    const label = `GPT-${gptDecimal[1]}.${gptDecimal[2]}`
    return {
      key: `family:gpt-${gptDecimal[1]}.${gptDecimal[2]}`,
      kind: 'family',
      familyName: label,
      tierOrder: 0,
      versionTuple: parseVersionTuple(gptDecimal[1], gptDecimal[2]),
    }
  }
  const gpt4o = /^(?:chat)?gpt-4o(?:[-_]|$)/u.exec(lower)
  if (gpt4o) {
    return { key: 'family:gpt-4o', kind: 'family', familyName: 'GPT-4o', tierOrder: 0, versionTuple: [4, 0] }
  }
  const gptMajor = /^gpt-(\d+)(?:[-_]|$)/u.exec(lower)
  if (gptMajor) {
    return {
      key: `family:gpt-${gptMajor[1]}`,
      kind: 'family',
      familyName: `GPT-${gptMajor[1]}`,
      tierOrder: 0,
      versionTuple: parseVersionTuple(gptMajor[1], '0'),
    }
  }
  const oSeries = /^(o\d+)(?:[-_]|$)/u.exec(lower)
  if (oSeries) {
    const gen = Number(oSeries[1]!.slice(1))
    return {
      key: `family:${oSeries[1]}`,
      kind: 'family',
      familyName: oSeries[1]!,
      tierOrder: 0,
      versionTuple: [0, Number.isFinite(gen) ? gen : 0],
    }
  }

  // Anthropic Claude families
  const claudeNew = /^claude-(?:opus|sonnet|haiku|fable)-(\d+)(?:[.-](\d+))?(?:[-_]|$)/u.exec(lower)
  if (claudeNew) {
    const version = claudeNew[2] ? `${claudeNew[1]}.${claudeNew[2]}` : claudeNew[1]!
    return {
      key: `family:claude-${version}`,
      kind: 'family',
      familyName: `Claude ${version}`,
      tierOrder: 0,
      versionTuple: parseVersionTuple(claudeNew[1], claudeNew[2]),
    }
  }
  const claudeOld = /^claude-(\d+)(?:[.-](\d+))?-(?:opus|sonnet|haiku)/u.exec(lower)
  if (claudeOld) {
    const version = claudeOld[2] ? `${claudeOld[1]}.${claudeOld[2]}` : claudeOld[1]!
    return {
      key: `family:claude-${version}`,
      kind: 'family',
      familyName: `Claude ${version}`,
      tierOrder: 0,
      versionTuple: parseVersionTuple(claudeOld[1], claudeOld[2]),
    }
  }

  // DeepSeek
  // The Flash API ID is unversioned. Display metadata may refine its family,
  // but must never change the requested ID or confer model capabilities.
  const deepseekAlias = /^deepseek-(?:flash|pro)$/u.test(lower)
    ? [model.label, model.modelVersion].map(value => value?.trim().match(/^(?:deepseek[ -])?v(\d+)(?:\.\d+)?(?:[ -]|$)/iu)?.[1]).find(Boolean)
    : undefined
  const deepseekV = /^deepseek-v(\d+)(?:\.\d+)?(?:[-_]|$)/u.exec(lower)?.[1] ?? deepseekAlias
  if (deepseekV) {
    return {
      key: `family:deepseek-v${deepseekV}`,
      kind: 'family',
      familyName: `DeepSeek V${deepseekV}`,
      tierOrder: 0,
      versionTuple: parseVersionTuple(deepseekV),
    }
  }
  if (/^deepseek-(?:asr|tts)(?:[-_]|$)/u.test(lower)) {
    return { key: 'specialized:deepseek', kind: 'specialized', tierOrder: 2, versionTuple: [0, 0] }
  }
  const deepseekR = /^deepseek-r(\d+)(?:[-_]|$)/u.exec(lower)
  if (deepseekR) {
    return {
      key: `family:deepseek-r${deepseekR[1]}`,
      kind: 'family',
      familyName: `DeepSeek R${deepseekR[1]}`,
      tierOrder: 0,
      versionTuple: parseVersionTuple(deepseekR[1], '0'),
    }
  }

  // xAI Grok
  const grok = /^grok-(\d+)(?:\.(\d+))?(?:[-_]|$)/u.exec(lower)
  if (grok) {
    const version = grok[2] ? `${grok[1]}.${grok[2]}` : grok[1]!
    return {
      key: `family:grok-${version}`,
      kind: 'family',
      familyName: `Grok ${version}`,
      tierOrder: 0,
      versionTuple: parseVersionTuple(grok[1], grok[2]),
    }
  }

  // Qwen
  const qwen = /^qwen-?(\d+)(?:\.(\d+))?(?:[-_]|$)/u.exec(lower)
  if (qwen) {
    const version = qwen[2] ? `${qwen[1]}.${qwen[2]}` : qwen[1]!
    return {
      key: `family:qwen-${version}`,
      kind: 'family',
      familyName: `Qwen ${version}`,
      tierOrder: 0,
      versionTuple: parseVersionTuple(qwen[1], qwen[2]),
    }
  }

  // Z.AI GLM
  const glm = /^glm-(\d+)(?:\.(\d+))?(?:[-_]|$)/u.exec(lower)
  if (glm) {
    const version = glm[2] ? `${glm[1]}.${glm[2]}` : glm[1]!
    return {
      key: `family:glm-${version}`,
      kind: 'family',
      familyName: `GLM-${version}`,
      tierOrder: 0,
      versionTuple: parseVersionTuple(glm[1], glm[2]),
    }
  }

  // MiniMax
  const minimax = /^minimax-m(\d+)(?:\.(\d+))?(?:[-_]|$)/u.exec(lower)
  if (minimax) {
    const version = minimax[2] ? `${minimax[1]}.${minimax[2]}` : minimax[1]!
    return {
      key: `family:minimax-m${version}`,
      kind: 'family',
      familyName: `MiniMax M${version}`,
      tierOrder: 0,
      versionTuple: parseVersionTuple(minimax[1], minimax[2]),
    }
  }

  // Kimi / Moonshot
  const kimi = /^kimi-k(\d+)(?:\.(\d+))?(?:[-_]|$)/u.exec(lower)
  if (kimi) {
    const version = kimi[2] ? `${kimi[1]}.${kimi[2]}` : kimi[1]!
    return {
      key: `family:kimi-k${version}`,
      kind: 'family',
      familyName: `Kimi K${version}`,
      tierOrder: 0,
      versionTuple: parseVersionTuple(kimi[1], kimi[2]),
    }
  }

  // Google Veo, Imagen, Lyria
  const veo = /^veo(?:-?(\d+)(?:\.(\d+))?)?(?:[-_]|$)/u.exec(lower)
  if (veo) {
    const version = veo[1]
      ? (veo[2] && veo[2] !== '0' ? `${veo[1]}.${veo[2]}` : veo[1])
      : undefined
    return {
      key: version ? `family:veo-${version}` : 'family:veo',
      kind: 'family',
      familyName: version ? `Veo ${version}` : 'Veo',
      tierOrder: 0,
      versionTuple: parseVersionTuple(veo[1], veo[2]),
    }
  }
  const imagen = /^imagen(?:-(\d+)(?:\.(\d+))?)?(?:[-_]|$)/u.exec(lower)
  if (imagen) {
    return {
      key: imagen[1] ? `family:imagen-${imagen[1]}` : 'family:imagen',
      kind: 'family',
      familyName: imagen[1] ? `Imagen ${imagen[1]}` : 'Imagen',
      tierOrder: 1,
      versionTuple: parseVersionTuple(imagen[1], '0'),
    }
  }
  const lyria = /^lyria(?:-(\d+)(?:\.(\d+))?)?(?:[-_]|$)/u.exec(lower)
  if (lyria) {
    const major = lyria[1] !== undefined ? Number(lyria[1]) : undefined
    const version = major !== undefined
      ? (lyria[2] && lyria[2] !== '0' ? `${major}.${lyria[2]}` : String(major))
      : undefined
    return {
      key: version ? `family:lyria-${version}` : 'family:lyria',
      kind: 'family',
      familyName: version ? `Lyria ${version}` : 'Lyria',
      tierOrder: 1,
      versionTuple: major !== undefined ? parseVersionTuple(String(major), lyria[2]) : [0, 0],
    }
  }

  // OpenAI Sora
  const sora = /^sora(?:[-_]?(\d+)(?:\.(\d+))?)?(?:[-_]|$)/u.exec(lower)
  if (sora) {
    const version = sora[1]
      ? (sora[2] && sora[2] !== '0' ? `${sora[1]}.${sora[2]}` : sora[1])
      : undefined
    return {
      key: version ? `family:sora-${version}` : 'family:sora',
      kind: 'family',
      familyName: version ? `Sora ${version}` : 'Sora',
      tierOrder: 0,
      versionTuple: parseVersionTuple(sora[1], sora[2]),
    }
  }

  // Alibaba Wan
  const wan = /^wanx?(?:[-_]?(\d+)(?:\.(\d+))?)?(?:[-_]|$)/u.exec(lower)
  if (wan) {
    const version = wan[1]
      ? (wan[2] ? `${wan[1]}.${wan[2]}` : wan[1])
      : undefined
    return {
      key: version ? `family:wan-${version}` : 'family:wan',
      kind: 'family',
      familyName: version ? `Wan ${version}` : 'Wan',
      tierOrder: 0,
      versionTuple: parseVersionTuple(wan[1], wan[2]),
    }
  }

  return { key: 'other', kind: 'other', tierOrder: 3, versionTuple: [0, 0] }
}

const MS_PER_DAY = 86_400_000

function compareModelsNewestFirst<T extends ModelCatalogGroupable>(left: T, right: T): number {
  const leftTs = resolveModelReleaseTimestamp(left)
  const rightTs = resolveModelReleaseTimestamp(right)
  if (leftTs !== null && rightTs !== null) {
    const dayDiff = Math.floor(rightTs / MS_PER_DAY) - Math.floor(leftTs / MS_PER_DAY)
    if (dayDiff !== 0) return dayDiff
  } else if (leftTs !== null) {
    return -1
  } else if (rightTs !== null) {
    return 1
  }

  const versionDiff = compareVersionTuplesDesc(
    extractModelVersionTuple(left.id),
    extractModelVersionTuple(right.id),
  )
  if (versionDiff !== 0) return versionDiff

  const penaltyDiff = variantSortPenalty(left.id) - variantSortPenalty(right.id)
  if (penaltyDiff !== 0) return penaltyDiff

  if (leftTs !== null && rightTs !== null && leftTs !== rightTs) {
    return rightTs - leftTs
  }

  return left.id.localeCompare(right.id)
}

// Keep each series' positions in the release timeline. Comparing versions only
// for same-series pairs in the date comparator would make it non-transitive.
function sortVersionsWithinSeries<T extends { descriptor: FamilyDescriptor }>(buckets: T[]): void {
  const positions = new Map<string, number[]>()
  buckets.forEach(({ descriptor }, index) => {
    if (descriptor.kind !== 'family') return
    const series = descriptor.key.replace(/\d.*$/u, '')
    const indices = positions.get(series)
    if (indices) indices.push(index)
    else positions.set(series, [index])
  })

  for (const indices of positions.values()) {
    if (indices.length < 2) continue
    const ordered = indices.map((index) => buckets[index]!)
      .sort((a, b) => compareVersionTuplesDesc(a.descriptor.versionTuple, b.descriptor.versionTuple))
    indices.forEach((index, i) => {
      buckets[index] = ordered[i]!
    })
  }
}

/** Order families by release date across series and by descending version within each series. */
export function groupCatalogModelsByFamily<T extends ModelCatalogGroupable>(models: readonly T[]): ModelCatalogGroup<T>[] {
  const buckets = new Map<string, {
    descriptor: FamilyDescriptor
    models: T[]
    latestReleaseTimestamp: number | null
  }>()

  for (const model of models) {
    const descriptor = classifyModelFamily(model)
    const releaseTimestamp = resolveModelReleaseTimestamp(model)
    let bucket = buckets.get(descriptor.key)
    if (!bucket) {
      bucket = { descriptor, models: [], latestReleaseTimestamp: releaseTimestamp }
      buckets.set(descriptor.key, bucket)
    } else if (
      releaseTimestamp !== null
      && (bucket.latestReleaseTimestamp === null || releaseTimestamp > bucket.latestReleaseTimestamp)
    ) {
      bucket.latestReleaseTimestamp = releaseTimestamp
    }
    bucket.models.push(model)
  }

  const sorted = [...buckets.values()]
    .sort((left, right) => {
      if (left.descriptor.tierOrder !== right.descriptor.tierOrder) {
        return left.descriptor.tierOrder - right.descriptor.tierOrder
      }
      if (
        left.latestReleaseTimestamp !== null
        && right.latestReleaseTimestamp !== null
        && left.latestReleaseTimestamp !== right.latestReleaseTimestamp
      ) {
        return right.latestReleaseTimestamp - left.latestReleaseTimestamp
      }

      const versionDiff = compareVersionTuplesDesc(left.descriptor.versionTuple, right.descriptor.versionTuple)
      if (versionDiff !== 0) return versionDiff

      if (left.latestReleaseTimestamp !== null && right.latestReleaseTimestamp === null) return -1
      if (left.latestReleaseTimestamp === null && right.latestReleaseTimestamp !== null) return 1

      return (left.descriptor.familyName ?? left.descriptor.key).localeCompare(
        right.descriptor.familyName ?? right.descriptor.key,
      )
    })
  sortVersionsWithinSeries(sorted)
  return sorted.map((bucket) => ({
    key: bucket.descriptor.key,
    kind: bucket.descriptor.kind,
    ...(bucket.descriptor.familyName ? { familyName: bucket.descriptor.familyName } : {}),
    models: [...bucket.models].sort(compareModelsNewestFirst),
    latestReleaseTimestamp: bucket.latestReleaseTimestamp,
  }))
}

function extractModalitySubVersionTuple(id: string): readonly [number, number] {
  const lower = normalizeCanonicalModelSlug(id)
  const nanoBanana = /^(?:gemini-)?nano-banana-(\d+)(?:\.(\d+))?(?:[-_]|$)/u.exec(lower)
  if (nanoBanana) return parseVersionTuple(nanoBanana[1], nanoBanana[2])
  if (/^gemini-3\.1-flash(?:-lite)?-image(?:[-_]|$)/u.test(lower)) return [2, 0]
  if (/^(?:gemini-3-pro-image|(?:gemini-)?nano-banana-pro)(?:[-_]|$)/u.test(lower)) return [1, 9]
  const geminiOmni = /^gemini-omni-(\d+)(?:\.(\d+))?(?:[-_]|$)/u.exec(lower)
  if (geminiOmni) return parseVersionTuple(geminiOmni[1], geminiOmni[2])
  const geminiTranscribeNamed = /^gemini-transcribe(?:[-_]live)?-(\d+)(?:\.(\d+))?(?:[-_]|$)/u.exec(lower)
  if (geminiTranscribeNamed) return parseVersionTuple(geminiTranscribeNamed[1], geminiTranscribeNamed[2])
  const veo = /^veo-?(\d+)(?:\.(\d+))?(?:[-_]|$)/u.exec(lower)
  if (veo) return parseVersionTuple(veo[1], veo[2])
  const imagen = /^imagen-(\d+)(?:\.(\d+))?(?:[-_]|$)/u.exec(lower)
  if (imagen) return parseVersionTuple(imagen[1], imagen[2])
  const lyria = /^lyria-(\d+)(?:\.(\d+))?(?:[-_]|$)/u.exec(lower)
  if (lyria) return parseVersionTuple(lyria[1], lyria[2])
  const sora = /^sora[-_]?(\d+)(?:\.(\d+))?(?:[-_]|$)/u.exec(lower)
  if (sora) return parseVersionTuple(sora[1], sora[2])
  const wan = /^wanx?[-_]?(\d+)(?:\.(\d+))?(?:[-_]|$)/u.exec(lower)
  if (wan) return parseVersionTuple(wan[1], wan[2])
  const gptImage = /^gpt-image-(\d+)(?:\.(\d+))?(?:[-_]|$)/u.exec(lower)
  if (gptImage) return parseVersionTuple(gptImage[1], gptImage[2])
  const gptRealtime = /^gpt-(?:realtime|live)-(\d+)(?:\.(\d+))?(?:[-_]|$)/u.exec(lower)
  if (gptRealtime) return parseVersionTuple(gptRealtime[1], gptRealtime[2])
  const gptTranscribe = /^gpt-transcribe(?:-(\d+)(?:\.(\d+))?)?(?:[-_]|$)/u.exec(lower)
  if (gptTranscribe) {
    const [major, minor] = gptTranscribe[1] ? parseVersionTuple(gptTranscribe[1], gptTranscribe[2]) : [0, 0]
    return [10 + major, minor]
  }
  if (/^gpt-4o-transcribe(?:[-_]|$)/u.test(lower)) return [4, 1]
  if (/^gpt-4o-mini-transcribe(?:[-_]|$)/u.test(lower)) return [4, 0]
  const dallE = /^dall-e-(\d+)(?:\.(\d+))?(?:[-_]|$)/u.exec(lower)
  if (dallE) return parseVersionTuple(dallE[1], dallE[2])
  return extractModelVersionTuple(id)
}

function modalityVariantSortPenalty(id: string): number {
  const lower = normalizeCanonicalModelSlug(id)
  let penalty = variantSortPenalty(id)
  if (/(?:^|[-_])lite(?:$|[-_])/u.test(lower)) penalty += 1
  return penalty
}

function classifyModalityModelFamily(model: ModelCatalogGroupable): FamilyDescriptor {
  const lower = normalizeCanonicalModelSlug(model.id)

  // Google Nano Banana image generation series
  const nanoBanana = /^(?:gemini-)?nano-banana-(\d+)(?:\.(\d+))?(?:[-_]|$)/u.exec(lower)
  if (nanoBanana) {
    const major = Number(nanoBanana[1])
    return {
      key: `family:nano-banana-${major}`,
      kind: 'family',
      familyName: `Nano Banana ${major}`,
      tierOrder: 0,
      versionTuple: [Number.isFinite(major) ? major : 0, 0],
    }
  }
  if (/^gemini-3\.1-flash(?:-lite)?-image(?:[-_]|$)/u.test(lower)) {
    return {
      key: 'family:nano-banana-2',
      kind: 'family',
      familyName: 'Nano Banana 2',
      tierOrder: 0,
      versionTuple: [2, 0],
    }
  }
  if (/^(?:gemini-3-pro-image|(?:gemini-)?nano-banana-pro)(?:[-_]|$)/u.test(lower)) {
    return {
      key: 'family:nano-banana-pro',
      kind: 'family',
      familyName: 'Nano Banana Pro',
      tierOrder: 0,
      versionTuple: [1, 9],
    }
  }
  if (/^gemini-2(?:\.\d+)?-flash(?:[-_][a-z0-9]+)*-image(?:[-_]|$)/u.test(lower)) {
    return {
      key: 'family:nano-banana-1',
      kind: 'family',
      familyName: 'Nano Banana 1',
      tierOrder: 0,
      versionTuple: [1, 0],
    }
  }
  const imagen = /^imagen-(\d+)(?:\.(\d+))?(?:[-_]|$)/u.exec(lower)
  if (imagen) {
    return {
      key: `family:imagen-${imagen[1]}`,
      kind: 'family',
      familyName: `Imagen ${imagen[1]}`,
      tierOrder: 1,
      versionTuple: parseVersionTuple(imagen[1], '0'),
    }
  }

  // OpenAI image generation series
  const gptImage = /^gpt-image-(\d+)(?:\.(\d+))?(?:[-_]|$)/u.exec(lower)
  if (gptImage) {
    const major = Number(gptImage[1])
    const version = major >= 2 && gptImage[2] ? `${gptImage[1]}.${gptImage[2]}` : gptImage[1]!
    return {
      key: `family:gpt-image-${version}`,
      kind: 'family',
      familyName: `GPT Image ${version}`,
      tierOrder: 0,
      versionTuple: major >= 2 ? parseVersionTuple(gptImage[1], gptImage[2]) : [major, 0],
    }
  }
  if (/^chatgpt-image(?:[-_]|$)/u.test(lower)) {
    return {
      key: 'family:chatgpt-image',
      kind: 'family',
      familyName: 'ChatGPT Image',
      tierOrder: 1,
      versionTuple: [0, 0],
    }
  }
  if (/^dall-e(?:[-_]|$)/u.test(lower)) {
    return {
      key: 'family:dall-e',
      kind: 'family',
      familyName: 'DALL·E',
      tierOrder: 2,
      versionTuple: [0, 0],
    }
  }

  // Google dedicated voice (Transcribe / TTS / Live)
  // Standalone Live and Transcribe generations follow the older Gemini 4 and 3.5 families.
  const voiceSeries = /^gemini-(live|transcribe(?:[-_]live)?)-(\d+)(?:\.(\d+))?(?:[-_]|$)/u.exec(lower)
  if (voiceSeries) {
    const live = voiceSeries[1] === 'live'
    const version = voiceSeries[3] ? `${voiceSeries[2]}.${voiceSeries[3]}` : voiceSeries[2]!
    const [major, minor] = parseVersionTuple(voiceSeries[2], voiceSeries[3])
    return {
      key: `family:gemini-${live ? 'live' : 'transcribe'}-${version}`,
      kind: 'family',
      familyName: `Gemini ${live ? 'Live' : 'Transcribe'} ${version}`,
      tierOrder: 0,
      versionTuple: [10 + major, minor],
    }
  }
  const geminiTranscribe = /^gemini-(\d+)(?:\.(\d+))?(?:[-_][a-z0-9]+)*-transcribe(?:[-_]|$)/u.exec(lower)
  if (geminiTranscribe) {
    const version = geminiTranscribe[2] ? `${geminiTranscribe[1]}.${geminiTranscribe[2]}` : geminiTranscribe[1]!
    return {
      key: `family:gemini-${version}-transcribe`,
      kind: 'family',
      familyName: `Gemini ${version} Transcribe`,
      tierOrder: 0,
      versionTuple: parseVersionTuple(geminiTranscribe[1], geminiTranscribe[2]),
    }
  }
  const geminiTts = /^gemini-(\d+)(?:\.(\d+))?(?:[-_][a-z0-9]+)*-tts(?:[-_]|$)/u.exec(lower)
  if (geminiTts) {
    const version = geminiTts[2] ? `${geminiTts[1]}.${geminiTts[2]}` : geminiTts[1]!
    return {
      key: `family:gemini-${version}-tts`,
      kind: 'family',
      familyName: `Gemini ${version} TTS`,
      tierOrder: 0,
      versionTuple: parseVersionTuple(geminiTts[1], geminiTts[2]),
    }
  }
  const geminiLive = /^gemini-(\d+)(?:\.(\d+))?(?:[-_][a-z0-9]+)*-live(?:[-_]|$)/u.exec(lower)
  if (geminiLive) {
    const version = geminiLive[2] ? `${geminiLive[1]}.${geminiLive[2]}` : geminiLive[1]!
    return {
      key: `family:gemini-${version}-live`,
      kind: 'family',
      familyName: `Gemini ${version} Live`,
      tierOrder: 0,
      versionTuple: parseVersionTuple(geminiLive[1], geminiLive[2]),
    }
  }

  // OpenAI dedicated voice (Realtime / Transcribe / Whisper / TTS)
  const gptRealtime = /^gpt-(?:realtime|live)-(\d+)(?:\.(\d+))?(?:[-_]|$)/u.exec(lower)
  if (gptRealtime) {
    const version = gptRealtime[2] ? `${gptRealtime[1]}.${gptRealtime[2]}` : gptRealtime[1]!
    return {
      key: `family:gpt-${lower.startsWith('gpt-live-') ? 'live' : 'realtime'}-${version}`,
      kind: 'family',
      familyName: `GPT ${lower.startsWith('gpt-live-') ? 'Live' : 'Realtime'} ${version}`,
      tierOrder: 0,
      versionTuple: parseVersionTuple(gptRealtime[1], gptRealtime[2]),
    }
  }
  if (/^gpt-live-/u.test(lower)) return { key: 'family:gpt-live', kind: 'family', familyName: 'GPT Live', tierOrder: 0, versionTuple: [0, 0] }
  if (/^gpt-4o(?:[-_]mini)?-realtime(?:[-_]|$)/u.test(lower)) {
    return {
      key: 'family:gpt-4o-realtime',
      kind: 'family',
      familyName: 'GPT-4o Realtime',
      tierOrder: 0,
      versionTuple: [1, 0],
    }
  }
  if (/^gpt-(?:4o(?:[-_]mini)?-)?transcribe(?:[-_]|$)/u.test(lower)) {
    return {
      key: 'family:gpt-transcribe',
      kind: 'family',
      familyName: 'GPT Transcribe',
      tierOrder: 0,
      versionTuple: [2, 0],
    }
  }
  if (/^whisper(?:[-_]|$)/u.test(lower)) {
    return {
      key: 'family:whisper',
      kind: 'family',
      familyName: 'Whisper',
      tierOrder: 1,
      versionTuple: [1, 0],
    }
  }
  if (/^(?:gpt-(?:[a-z0-9.-]+-)?tts|tts-\d+)(?:[-_]|$)/u.test(lower)) {
    return {
      key: 'family:openai-tts',
      kind: 'family',
      familyName: 'OpenAI TTS',
      tierOrder: 1,
      versionTuple: [1, 0],
    }
  }

  // Google Gemini Omni / Veo / Lyria video & music series
  const geminiOmni = /^gemini-omni(?:-(\d+)(?:\.(\d+))?)?(?:[-_]|$)/u.exec(lower)
  if (geminiOmni) {
    const version = geminiOmni[1]
      ? (geminiOmni[2] ? `${geminiOmni[1]}.${geminiOmni[2]}` : geminiOmni[1])
      : undefined
    return {
      key: version ? `family:gemini-omni-${version}` : 'family:gemini-omni',
      kind: 'family',
      familyName: version ? `Gemini Omni ${version}` : 'Gemini Omni',
      tierOrder: 0,
      versionTuple: parseVersionTuple(geminiOmni[1], geminiOmni[2]),
    }
  }
  const veo = /^veo(?:-?(\d+)(?:\.(\d+))?)?(?:[-_]|$)/u.exec(lower)
  if (veo) {
    const version = veo[1]
      ? (veo[2] && veo[2] !== '0' ? `${veo[1]}.${veo[2]}` : veo[1])
      : undefined
    return {
      key: version ? `family:veo-${version}` : 'family:veo',
      kind: 'family',
      familyName: version ? `Veo ${version}` : 'Veo',
      tierOrder: 0,
      versionTuple: parseVersionTuple(veo[1], veo[2]),
    }
  }
  const lyria = /^lyria(?:-(\d+)(?:\.(\d+))?)?(?:[-_]|$)/u.exec(lower)
  if (lyria) {
    const major = lyria[1] !== undefined ? Number(lyria[1]) : undefined
    const version = major !== undefined
      ? (lyria[2] && lyria[2] !== '0' ? `${major}.${lyria[2]}` : String(major))
      : undefined
    return {
      key: version ? `family:lyria-${version}` : 'family:lyria',
      kind: 'family',
      familyName: version ? `Lyria ${version}` : 'Lyria',
      tierOrder: 1,
      versionTuple: major !== undefined ? parseVersionTuple(String(major), lyria[2]) : [0, 0],
    }
  }

  // OpenAI Sora & Alibaba Wan video series
  const sora = /^sora(?:[-_]?(\d+)(?:\.(\d+))?)?(?:[-_]|$)/u.exec(lower)
  if (sora) {
    const version = sora[1]
      ? (sora[2] && sora[2] !== '0' ? `${sora[1]}.${sora[2]}` : sora[1])
      : undefined
    return {
      key: version ? `family:sora-${version}` : 'family:sora',
      kind: 'family',
      familyName: version ? `Sora ${version}` : 'Sora',
      tierOrder: 0,
      versionTuple: parseVersionTuple(sora[1], sora[2]),
    }
  }
  const wan = /^wanx?(?:[-_]?(\d+)(?:\.(\d+))?)?(?:[-_]|$)/u.exec(lower)
  if (wan) {
    const version = wan[1]
      ? (wan[2] ? `${wan[1]}.${wan[2]}` : wan[1])
      : undefined
    return {
      key: version ? `family:wan-${version}` : 'family:wan',
      kind: 'family',
      familyName: version ? `Wan ${version}` : 'Wan',
      tierOrder: 0,
      versionTuple: parseVersionTuple(wan[1], wan[2]),
    }
  }

  // DeepSeek dedicated voice
  if (/^deepseek-(?:asr|tts)(?:[-_]|$)/u.test(lower)) {
    return {
      key: 'family:deepseek-voice',
      kind: 'family',
      familyName: 'DeepSeek',
      tierOrder: 0,
      versionTuple: [1, 0],
    }
  }

  return classifyModelFamily(model)
}

/**
 * Groups specialized modality models (image generation, STT, TTS, Live) by
 * product family in newest-generation-first order while keeping curated peer
 * order stable when generation and GA/preview priority tie.
 */
export function groupModalityModelsByFamily<T extends ModelCatalogGroupable>(
  models: readonly T[],
): ModelCatalogGroup<T>[] {
  const buckets = new Map<string, {
    descriptor: FamilyDescriptor
    entries: Array<{ model: T; index: number }>
    latestReleaseTimestamp: number | null
  }>()

  models.forEach((model, index) => {
    const descriptor = classifyModalityModelFamily(model)
    const releaseTimestamp = resolveModelReleaseTimestamp(model)
    let bucket = buckets.get(descriptor.key)
    if (!bucket) {
      bucket = { descriptor, entries: [], latestReleaseTimestamp: releaseTimestamp }
      buckets.set(descriptor.key, bucket)
    } else if (
      releaseTimestamp !== null
      && (bucket.latestReleaseTimestamp === null || releaseTimestamp > bucket.latestReleaseTimestamp)
    ) {
      bucket.latestReleaseTimestamp = releaseTimestamp
    }
    bucket.entries.push({ model, index })
  })

  return [...buckets.values()]
    .sort((left, right) => {
      if (left.descriptor.tierOrder !== right.descriptor.tierOrder) {
        return left.descriptor.tierOrder - right.descriptor.tierOrder
      }
      const versionDiff = compareVersionTuplesDesc(left.descriptor.versionTuple, right.descriptor.versionTuple)
      if (versionDiff !== 0) return versionDiff
      if (
        left.latestReleaseTimestamp !== null
        && right.latestReleaseTimestamp !== null
        && left.latestReleaseTimestamp !== right.latestReleaseTimestamp
      ) {
        return right.latestReleaseTimestamp - left.latestReleaseTimestamp
      }
      return (left.descriptor.familyName ?? left.descriptor.key).localeCompare(
        right.descriptor.familyName ?? right.descriptor.key,
      )
    })
    .map((bucket) => ({
      key: bucket.descriptor.key,
      kind: bucket.descriptor.kind,
      ...(bucket.descriptor.familyName ? { familyName: bucket.descriptor.familyName } : {}),
      models: [...bucket.entries]
        .sort((left, right) => {
          const versionDiff = compareVersionTuplesDesc(
            extractModalitySubVersionTuple(left.model.id),
            extractModalitySubVersionTuple(right.model.id),
          )
          if (versionDiff !== 0) return versionDiff
          const penaltyDiff = modalityVariantSortPenalty(left.model.id) - modalityVariantSortPenalty(right.model.id)
          if (penaltyDiff !== 0) return penaltyDiff
          return left.index - right.index
        })
        .map((entry) => entry.model),
      latestReleaseTimestamp: bucket.latestReleaseTimestamp,
    }))
}

/**
 * Formats a model's total context window using official vendor shorthand
 * (`1M`, `2M`, `512K`, `500K`, `272K`, `256K`, `200K`, `128K`, etc.).
 */
export function formatCatalogContextWindow(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return ''
  // Binary MiB multiples used by Google / open-weight catalogs (1,048,576 -> 1M, 2,097,152 -> 2M)
  if (tokens >= 1_048_576 && tokens % 524_288 === 0) {
    return `${tokens / 1_048_576}M`
  }
  // Decimal M scale (1,000,000 -> 1M, 1,050,000 -> 1.05M, 1,500,000 -> 1.5M)
  if (tokens >= 1_000_000) {
    const millions = tokens / 1_000_000
    return `${Number(millions.toFixed(millions >= 10 ? 0 : 2))}M`
  }
  // Binary KiB multiples (524,288 -> 512K, 262,144 -> 256K, 204,800 -> 200K, 131,072 -> 128K)
  if (tokens >= 1_024 && tokens % 1_024 === 0) {
    return `${tokens / 1_024}K`
  }
  // Decimal K scale (500,000 -> 500K, 272,000 -> 272K, 200,000 -> 200K, 128,000 -> 128K)
  if (tokens >= 1_000) {
    return `${Math.round(tokens / 1_000)}K`
  }
  return String(Math.trunc(tokens))
}

/** Shows family section headers in compact modality pickers only when multiple groups exist. */
export function shouldDisplayModalityFamilyGroups<T extends ModelCatalogGroupable>(
  groups: readonly ModelCatalogGroup<T>[],
): boolean {
  return groups.length >= 2
}

/** Avoids wrapping tiny catalogs (e.g. DeepSeek's 2 distinct models) in unnecessary accordions. */
export function shouldDisplayFamilyGroups<T extends ModelCatalogGroupable>(groups: readonly ModelCatalogGroup<T>[]): boolean {
  const totalModels = groups.reduce((sum, group) => sum + group.models.length, 0)
  if (totalModels === 0) return false
  if (groups.some((group) => group.kind === 'family' && group.models.length >= 2)) return true
  return groups.length >= 2 && totalModels >= 4 && groups.some((group) => group.kind === 'family')
}

const UPPERCASE_TOKENS = new Set(['gpt', 'tts', 'er', 'ai', 'vl', 'pro', 'xl'])
const SPECIAL_TOKEN_MAP: Record<string, string> = {
  gpt: 'GPT',
  chatgpt: 'ChatGPT',
  gemini: 'Gemini',
  gemma: 'Gemma',
  claude: 'Claude',
  deepseek: 'DeepSeek',
  grok: 'Grok',
  qwen: 'Qwen',
  glm: 'GLM',
  minimax: 'MiniMax',
  kimi: 'Kimi',
  doubao: 'Doubao',
  nano: 'Nano',
  banana: 'Banana',
  flash: 'Flash',
  lite: 'Lite',
  pro: 'Pro',
  mini: 'Mini',
  ultra: 'Ultra',
  max: 'Max',
  turbo: 'Turbo',
  preview: 'Preview',
  latest: 'Latest',
  healthcare: 'Healthcare',
  robotics: 'Robotics',
  thinking: 'Thinking',
  reasoning: 'Reasoning',
  reasoner: 'Reasoner',
  codex: 'Codex',
  tts: 'TTS',
  asr: 'ASR',
  live: 'Live',
  omni: 'Omni',
  er: 'ER',
  veo: 'Veo',
  sora: 'Sora',
  wan: 'Wan',
  wanx: 'Wanx',
  imagen: 'Imagen',
  lyria: 'Lyria',
  realtime: 'Realtime',
  transcribe: 'Transcribe',
  whisper: 'Whisper',
  t2v: 'T2V',
  i2v: 'I2V',
  t2i: 'T2I',
  i2i: 'I2I',
  v2v: 'V2V',
}

function titleToken(token: string): string {
  const lower = token.toLowerCase()
  if (Object.hasOwn(SPECIAL_TOKEN_MAP, lower)) return SPECIAL_TOKEN_MAP[lower]!
  if (/^v\d+(?:\.\d+)*$/u.test(lower)) return `V${lower.slice(1)}`
  if (/^r\d+$/u.test(lower)) return `R${lower.slice(1)}`
  if (/^m\d+(?:\.\d+)*$/u.test(lower)) return `M${lower.slice(1)}`
  if (/^k\d+(?:\.\d+)*$/u.test(lower)) return `K${lower.slice(1)}`
  if (/^o\d+$/u.test(lower)) return lower
  if (/^\d+(?:\.\d+)*o?$/u.test(lower)) return lower
  if (UPPERCASE_TOKENS.has(lower)) return lower.toUpperCase()
  return lower.charAt(0).toUpperCase() + lower.slice(1)
}

/**
 * Formats a clean human display name for the model catalog primary title.
 * Keeps provider-supplied labels intact (normalizing hyphenated `GPT-6.2-Sol` → `GPT-6.2 Sol`),
 * and formats known vendor model IDs when no display label was supplied.
 */
export function formatCatalogModelDisplayName(id: string, label?: string): string {
  const trimmedLabel = label?.trim()
  if (trimmedLabel && trimmedLabel !== id) {
    return trimmedLabel.replace(/^(GPT-\d+(?:\.\d+)?o?)-([A-Za-z])/u, '$1 $2')
  }

  const bare = stripModelNamespacePrefix(id)
  const lower = bare.toLowerCase()

  // Extract trailing YYYY-MM-DD snapshot date so it renders cleanly in parentheses.
  const trailingDate = /-(\d{4}-\d{2}-\d{2})$/u.exec(bare)
  const stem = trailingDate ? bare.slice(0, trailingDate.index) : bare
  const dateSuffix = trailingDate ? ` (${trailingDate[1]})` : ''

  // OpenAI GPT-*
  const gptMatch = /^(chat)?gpt-(\d+(?:\.\d+)?o?)(?:-(.+))?$/iu.exec(stem)
  if (gptMatch) {
    const prefix = gptMatch[1] ? 'ChatGPT' : 'GPT'
    const version = gptMatch[2]!
    const rest = gptMatch[3] ? gptMatch[3].split('-').filter(Boolean).map(titleToken).join(' ') : ''
    return `${prefix}-${version}${rest ? ` ${rest}` : ''}${dateSuffix}`
  }

  // OpenAI o-series (o3, o3-mini, o3-2025-04-16)
  const oMatch = /^(o\d+)(?:-(.+))?$/iu.exec(stem)
  if (oMatch) {
    const rest = oMatch[2] ? oMatch[2].split('-').filter(Boolean).map(titleToken).join(' ') : ''
    return `${oMatch[1]!.toLowerCase()}${rest ? ` ${rest}` : ''}${dateSuffix}`
  }

  // Anthropic Claude (claude-sonnet-4-6, claude-opus-5-5, claude-haiku-4-5-20251001)
  const claudeNew = /^claude-([a-z]+)-(\d+)(?:[.-](\d+))?(?:-(.+))?$/iu.exec(stem)
  if (claudeNew) {
    const variant = titleToken(claudeNew[1]!)
    const version = claudeNew[3] ? `${claudeNew[2]}.${claudeNew[3]}` : claudeNew[2]!
    const tail = claudeNew[4]
      ? claudeNew[4].split('-').filter(Boolean).map((part) => (/^\d{8}$/u.test(part) ? `(${part})` : titleToken(part))).join(' ')
      : ''
    return `Claude ${variant} ${version}${tail ? ` ${tail}` : ''}${dateSuffix}`
  }

  // Alibaba Wan (wan2.1-t2v-14b, wan-2.6-i2v-plus, wanx2.1-t2v-turbo)
  const wanCompact = /^wanx?(\d+(?:\.\d+)?)(?:-(.+))?$/iu.exec(stem)
  if (wanCompact) {
    const rest = wanCompact[2] ? wanCompact[2].split('-').filter(Boolean).map(titleToken).join(' ') : ''
    return `Wan ${wanCompact[1]}${rest ? ` ${rest}` : ''}${dateSuffix}`
  }

  // Google Gemini / Nano Banana / Gemma / Veo / Imagen / Lyria / Sora / Wan / DeepSeek / Grok / Qwen / GLM / MiniMax / Kimi
  if (/^(?:gemini|nano-banana|gemma|veo|imagen|lyria|sora|wanx?|deepseek|grok|qwen|glm|minimax|kimi)(?:-|$)/iu.test(lower)) {
    const formatted = stem
      .split('-')
      .filter(Boolean)
      .map(titleToken)
      .join(' ')
      .replace(/^GLM (\d)/u, 'GLM-$1')
    return `${formatted}${dateSuffix}`
  }

  return trimmedLabel || id
}
