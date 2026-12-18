// SPDX-License-Identifier: MPL-2.0

const PROBE_TOKEN = '__HBS_FORK_BASE__'

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

/**
 * Formats a branched session title without stacking repeated `· 分叉 · 分叉` / `· Branch · Branch` suffixes.
 * First fork produces `Title · 分叉`; subsequent forks increment `Title · 分叉 2`, `Title · 分叉 3`, etc.
 */
export function formatForkSessionTitle(
  rawTitle: string | undefined,
  fallbackTitle: string,
  formatBranch: (baseTitle: string) => string,
): string {
  const normalized = rawTitle?.trim() || fallbackTitle
  const formattedProbe = formatBranch(PROBE_TOKEN)
  if (!formattedProbe.startsWith(PROBE_TOKEN)) {
    return formatBranch(normalized)
  }
  const suffix = formattedProbe.slice(PROBE_TOKEN.length)
  if (!suffix) {
    return formatBranch(normalized)
  }

  const suffixPattern = new RegExp(`(?:${escapeRegExp(suffix)}(?:\\s+(\\d+))?)+$`, 'u')
  const match = normalized.match(suffixPattern)
  if (!match) {
    return formatBranch(normalized)
  }

  const base = normalized.slice(0, normalized.length - match[0].length).trim() || fallbackTitle
  const singlePattern = new RegExp(`${escapeRegExp(suffix)}(?:\\s+(\\d+))?`, 'gu')
  let count = 0
  for (const part of match[0].matchAll(singlePattern)) {
    const parsed = part[1] ? Number.parseInt(part[1], 10) : 1
    count += Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 1
  }
  const nextNumber = Math.max(2, count + 1)
  return `${formatBranch(base)} ${nextNumber}`
}
