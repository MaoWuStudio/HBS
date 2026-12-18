// SPDX-License-Identifier: MPL-2.0
/** Terms are typed or explicitly corrected by the user. Never infer them from accepted speech. */
export interface DictationTerm {
  readonly from: string
  readonly to: string
  readonly kind: 'context' | 'fixed'
  readonly source: 'manual' | 'correction'
  readonly pending: boolean
  readonly workspaceId?: string
  readonly workspacePath?: string
}

export interface DictationPolicy {
  readonly mode: 'faithful' | 'natural' | 'polish' | 'intent'
  readonly model?: { readonly provider: string; readonly model: string } | null
  readonly localOnly: boolean
  readonly realtime: boolean
  readonly useProfile: boolean
  readonly style: string
  readonly inputBudget?: number
  readonly outputBudget?: number
  readonly allowExternal: boolean
  readonly allowExtensions: boolean
  readonly useDictionary: boolean
  readonly collectCorrections: boolean
  readonly autoApply: boolean
  readonly terms: readonly DictationTerm[]
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function token(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || /[\0\r\n]/u.test(value)) throw new TypeError('听写词条或模型标识无效。')
  return value.trim()
}

function term(value: unknown): DictationTerm {
  if (!record(value) || value.kind !== 'context' && value.kind !== 'fixed'
    || value.source !== 'manual' && value.source !== 'correction' || typeof value.pending !== 'boolean') {
    throw new TypeError('听写词条无效。')
  }
  const from = value.from === '' && value.kind === 'context' && value.source === 'manual' ? '' : token(value.from)
  const to = token(value.to)
  if (from === to) throw new TypeError('请填写不同的原词和目标词。')
  return {
    from, to, kind: value.kind, source: value.source, pending: value.pending,
    ...(value.workspaceId !== undefined || value.workspacePath !== undefined
      ? { workspaceId: token(value.workspaceId), workspacePath: token(value.workspacePath) } : {}),
  }
}

function budget(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) throw new TypeError('听写预算必须是正整数。')
  return value
}

const flags = ['allowExternal', 'allowExtensions', 'realtime', 'useProfile', 'localOnly', 'useDictionary', 'collectCorrections', 'autoApply'] as const

/** Strict for edits. A damaged explicit model must never silently follow a session route. */
export function parseDictationPolicy(raw: unknown): DictationPolicy {
  if (!record(raw) || flags.some(key => raw[key] !== undefined && typeof raw[key] !== 'boolean')
    || raw.mode !== undefined && raw.mode !== 'faithful' && raw.mode !== 'natural' && raw.mode !== 'polish' && raw.mode !== 'intent'
    || raw.model != null && !record(raw.model) || raw.style !== undefined && typeof raw.style !== 'string'
    || raw.terms !== undefined && !Array.isArray(raw.terms)) throw new TypeError('听写设置无效。')
  const model = raw.model == null ? null : { provider: token(raw.model.provider), model: token(raw.model.model) }
  return {
    mode: raw.mode ?? 'faithful', model, style: raw.style?.trim() ?? '',
    allowExternal: raw.allowExternal === true, localOnly: raw.localOnly === true,
    allowExtensions: raw.allowExtensions === true, realtime: raw.realtime === true,
    useProfile: raw.useProfile === true, useDictionary: raw.useDictionary === true,
    collectCorrections: raw.collectCorrections === true, autoApply: raw.autoApply === true,
    terms: raw.terms?.map(term) ?? [],
    ...(raw.inputBudget !== undefined ? { inputBudget: budget(raw.inputBudget) } : {}),
    ...(raw.outputBudget !== undefined ? { outputBudget: budget(raw.outputBudget) } : {}),
  }
}

export function resolveDictationPolicy(raw: unknown): DictationPolicy {
  try { return parseDictationPolicy(raw ?? {}) }
  catch {
    // Keep the stored document intact. One unreadable entry should not suppress
    // every other verified spelling or silently change the selected model.
    if (record(raw) && Array.isArray(raw.terms)) {
      const terms = raw.terms.flatMap((entry: unknown) => {
        try { return [term(entry)] } catch { return [] }
      })
      try { return parseDictationPolicy({ ...raw, terms }) } catch { /* Invalid policy, use raw transcription. */ }
    }
    return parseDictationPolicy({})
  }
}
