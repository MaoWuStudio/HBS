// SPDX-License-Identifier: MPL-2.0
import type { InstructionPredictionMode } from '@shared/agents/instructionPrediction'

// Polite prefixes are shared by both speakers. Check only newly generated text.
const ASSISTANT_LABEL = /^(?:assistant|助手|智能助手|AI)\s*[:：]/iu
const GREETING = /^(?:好的|当然|没问题|可以|sure|certainly|of course)[，,。！!.\s]+/iu
const ASSISTANT_VOICE = /^(?:让我来(?:帮|为)|我(?:来|可以|会|将)(?:帮|为)(?:你|您)|(?:我来|接下来我会|让我先)(?:检查|审查|运行|验证|梳理|核实|修复)|下面我将|以下是(?:你|您)|作为(?:一个|一名)?(?:AI|助手)|here(?:'s| is| are) (?:your|the|a)\b|let me (?:help|check|review|look|run|investigate)\b|i(?:'ll| will| can) (?:help|assist|check|review|investigate|look into|run|implement)\b)/iu

export function normalizeCompletionSuffix(draftPrefix: string, rawCandidate: string): string {
  let candidate = rawCandidate.replace(/\r\n/g, '\n').replace(/^\n+|\n+$/gu, '')
  if (!candidate.trim()) return ''

  // Strip surrounding quotation marks only if the draft itself isn't unmatched quotes.
  if (
    (candidate.startsWith('"') && candidate.endsWith('"'))
    || (candidate.startsWith('“') && candidate.endsWith('”'))
  ) {
    candidate = candidate.slice(1, -1)
  }

  // Full prefix echo removal.
  const trimmedDraft = draftPrefix.trimStart()
  let echoed = false
  if (draftPrefix && candidate.startsWith(draftPrefix)) {
    candidate = candidate.slice(draftPrefix.length)
    echoed = true
  } else if (trimmedDraft && candidate.startsWith(trimmedDraft)) {
    candidate = candidate.slice(trimmedDraft.length)
    echoed = true
  } else if (draftPrefix.length >= 2) {
    // Suffix-prefix overlap removal (e.g., draft="帮我把刚才改的文件", candidate="刚才改的文件跑一下单测").
    const maxOverlap = Math.min(draftPrefix.length, candidate.length, 48)
    for (let len = maxOverlap; len >= 2; len -= 1) {
      if (draftPrefix.endsWith(candidate.slice(0, len))) {
        candidate = candidate.slice(len)
        echoed = true
        break
      }
    }
  }

  if (!candidate.trim()) return ''

  // Ensure word-boundary space for Latin words when draft ends with ASCII alphanumeric and suffix starts with one.
  if (!echoed && /[A-Za-z0-9]$/u.test(draftPrefix) && /^[A-Za-z0-9]/u.test(candidate)) {
    candidate = ` ${candidate}`
  }

  return candidate
}

function candidateStrings(output: string): string[] {
  const body = output.trim().replace(/^\x60\x60\x60(?:json)?\s*/iu, '').replace(/\s*\x60\x60\x60$/u, '').trim()
  if (!body) return []
  const start = body.indexOf('{')
  const embeddedObject = start >= 0 && body.includes('"candidates"')
  if (body.startsWith('{') || body.startsWith('[') || embeddedObject) {
    try {
      const parsed: unknown = JSON.parse(embeddedObject && !body.startsWith('[') ? body.slice(start, body.lastIndexOf('}') + 1) : body)
      const rows: unknown = parsed && typeof parsed === 'object' && 'candidates' in parsed ? parsed.candidates : parsed
      return Array.isArray(rows) ? rows.filter((row): row is string => typeof row === 'string') : []
    } catch {
      return [] // Never reinterpret a partial structured response as prose.
    }
  }
  return body.split('\n').map(line => line.replace(/^\s*(?:[-*•]|\d+[.)、])\s*/u, '').trim())
}

function dedupeKey(text: string) {
  return text.trim().normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').replace(/[.!?。]+$/gu, '')
}

export function parsePredictionModelOutput(
  rawOutput: string,
  mode: InstructionPredictionMode,
  draftText: string,
  count = 3,
  exclude: readonly string[] = [],
  rolePlay = false,
): readonly string[] {
  const deduped: string[] = []
  const seenKeys = new Set(exclude.map(dedupeKey))
  for (const raw of candidateStrings(rawOutput)) {
    if (deduped.length >= count) break
    const text = raw.replace(/\r\n/g, '\n').replace(/^\s*(?:用户|User)\s*[:：]\s*/iu, '')
    const normalized = mode === 'completion'
      ? normalizeCompletionSuffix(draftText, text)
      : text.trim().replace(/^(?:"([\s\S]*)"|“([\s\S]*)”)$/u, '$1$2').trim()
    const generated = normalized.trimStart()
    if (!generated || generated.includes('\0') || ASSISTANT_LABEL.test(generated)) continue
    if (!rolePlay && ASSISTANT_VOICE.test(generated.replace(GREETING, ''))) continue
    const key = dedupeKey(normalized)
    if (!key || seenKeys.has(key) || (mode === 'completion' && seenKeys.has(dedupeKey(draftText + normalized)))) continue
    seenKeys.add(key)
    deduped.push(normalized)
  }
  return deduped
}
