// SPDX-License-Identifier: MPL-2.0
interface ProjectedText {
  text: string
  offsets: number[]
}
function decodeLayer(source: ProjectedText, form: boolean): ProjectedText {
  const offsets: number[] = [],
    parts: string[] = []
  let index = 0
  while (index < source.text.length) {
    const start = index,
      char = source.text[index]!
    let value = char
    index++
    if (char === '%' && /^[0-9a-f]{2}$/iu.test(source.text.slice(index, index + 2))) {
      const byte = parseInt(source.text.slice(index, index + 2), 16)
      const count =
        byte < 128
          ? 1
          : byte >= 0xc2 && byte <= 0xdf
            ? 2
            : byte >= 0xe0 && byte <= 0xef
              ? 3
              : byte >= 0xf0 && byte <= 0xf4
                ? 4
                : 0
      if (count) {
        const encoded = source.text.slice(start, start + 3 * count)
        if (encoded.length === 3 * count && /^(?:%[\da-f]{2})+$/iu.test(encoded)) {
          try {
            value = decodeURIComponent(encoded)
            index = start + encoded.length
          } catch {
            /* Preserve malformed escapes. */
          }
        }
      }
    } else if (char === '\\') {
      const escape = /^\\(?:u[0-9a-f]{4}|["\\/bfnrt])/iu.exec(source.text.slice(start, start + 6))
      if (escape) {
        try {
          value = JSON.parse('"' + escape[0] + '"') as string
          index = start + escape[0].length
        } catch {
          /* Preserve unknown escapes. */
        }
      }
    } else if (form && char === '+') value = ' '
    for (let i = 0; i < value.length; i++) offsets.push(source.offsets[start]!)
    parts.push(value)
  }
  offsets.push(source.offsets[source.text.length]!)
  return { text: parts.join(''), offsets }
}
export function redactConnectionText(text: string, values: readonly unknown[]): string {
  const secrets = values.filter((s): s is string => typeof s === 'string' && s.length > 0)
  if (!secrets.length || !text) return text
  const encoded =
    /%[0-9a-f]{2}|\\(?:u[0-9a-f]{4}|["\\/bfnrt])/iu.test(text) ||
    (text.includes('+') && secrets.some((s) => s.includes(' ')))
  if (!encoded && !secrets.some((secret) => text.includes(secret))) return text
  const spans: { start: number; end: number }[] = []
  const scan = (projection: ProjectedText) => {
    for (const secret of secrets) {
      for (let at = projection.text.indexOf(secret); at >= 0; at = projection.text.indexOf(secret, at + 1)) {
        spans.push({ start: projection.offsets[at]!, end: projection.offsets[at + secret.length]! })
      }
    }
  }
  const source = { text, offsets: Array.from({ length: text.length + 1 }, (_, i) => i) }
  scan(source)
  if (encoded)
    for (const form of [false, true]) {
      let layer = source
      for (;;) {
        const next = decodeLayer(layer, form)
        if (next.text === layer.text) break
        scan(next)
        layer = next
      }
    }
  let result = '',
    end = 0
  for (const span of spans.sort((a, b) => a.start - b.start || b.end - a.end)) {
    if (span.start >= end) {
      result += text.slice(end, span.start) + '[REDACTED]'
      end = span.end
    } else end = Math.max(end, span.end)
  }
  return result + text.slice(end)
}

export function redactConnectionValue<T>(value: T, secrets: readonly unknown[]): T {
  const activeSecrets = secrets.filter((secret): secret is string => typeof secret === 'string' && secret.length > 0)
  if (!activeSecrets.length) return value
  const visit = (item: unknown): unknown => {
    if (typeof item === 'string') return redactConnectionText(item, activeSecrets)
    if (Array.isArray(item)) return item.map(visit)
    if (item && typeof item === 'object' && Object.getPrototypeOf(item) === Object.prototype)
      return Object.fromEntries(
        Object.entries(item).map(([key, v]) => [redactConnectionText(key, activeSecrets), visit(v)]),
      )
    return item
  }
  return visit(value) as T
}
