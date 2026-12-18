// SPDX-License-Identifier: MPL-2.0
/** Keep a measured partial hit distinguishable from both zero and a full hit. */
export function formatCacheHitRate(cached: number, input: number, locale: string): string {
  if (input <= 0) return '—'
  if (cached <= 0) return '0%'
  if (cached >= input) return '100%'
  const percent = cached / input * 100
  if (percent < 0.1) return `<${(0.1).toLocaleString(locale)}%`
  for (let digits = 1; digits <= 12; digits++) {
    const unit = 10 ** digits
    if (Math.round(percent * unit) < 100 * unit) {
      return `${percent.toLocaleString(locale, { maximumFractionDigits: digits })}%`
    }
  }
  return `${(99.999999999999).toLocaleString(locale, { maximumFractionDigits: 12 })}%`
}
