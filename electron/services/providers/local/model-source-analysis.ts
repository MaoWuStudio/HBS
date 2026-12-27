// SPDX-License-Identifier: MPL-2.0
import { parseDocument } from 'yaml'

const isJsonObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)

// This index is advisory. Only selected definitions from the reviewed snapshots enter the
// signed-off manifest. The Python worker rechecks syntax, globals and names inside the sandbox.
export function sourceIndex(files: Map<string, string>) {
  const symbols = new Map<string, Map<string, string>>()
  const imports = new Map<string, Map<string, string>>()
  for (const [file, code] of files) {
    const defs = new Map<string, string>()
    const links = new Map<string, string>()
    for (const match of code.matchAll(/^from[ \t]+([\w.]+)[ \t]+import[ \t]+([^#\r\n]+)/gmu)) {
      const origin = match[1].startsWith('.') ? file.slice(0, file.lastIndexOf('/') + 1) + match[1].slice(1) : match[1]
      for (const name of match[2].split(',').map(s => s.trim())) links.set(name, origin.replaceAll('.', '/') + '.py')
    }
    for (const block of code.split(/(?=^(?:class|def)\s+)/gmu)) {
      const name = /^(?:class|def)\s+(\w+)/u.exec(block)?.[1]
      if (name) defs.set(name, block)
    }
    symbols.set(file, defs)
    imports.set(file, links)
  }
  function resolve(selected: Map<string, Set<string>>, snippets: string) {
    const linked = new Map<string, Set<string>>()
    const missing = new Set<string>()
    function add(file: string, name: string) {
      const names = linked.get(file) ?? new Set<string>()
      if (names.has(name)) return
      names.add(name)
      linked.set(file, names)
      const block = symbols.get(file)?.get(name) ?? ''
      const parent = /^class\s+\w+\s*\(([^)]*)\)/u.exec(block)?.[1]?.split(',').map(s => s.trim())
      const refs = new Set([...(parent ?? []), ...[...block.matchAll(/(?<![.\w])(\w+)\s*\(/gu)].map(m => m[1])])
      for (const ref of refs) {
        if (symbols.get(file)?.has(ref)) add(file, ref)
        const module = imports.get(file)?.get(ref)
        if (module && symbols.get(module)?.has(ref)) add(module, ref)
        else if (module && !files.has(module)) missing.add(module)
      }
    }
    for (const [file, names] of selected) for (const name of names) add(file, name)
    for (const [, name] of snippets.matchAll(/(?<![.\w])(\w+)\s*\(/gu)) {
      const matches = [...symbols].filter(([, defs]) => defs.has(name))
      if (matches.length === 1 && ![...linked.values()].some(names => names.has(name))) add(matches[0][0], name)
    }
    // A base class in another file has to exist before Python evaluates its subclass.
    const ordered = new Map<string, Set<string>>()
    const visiting = new Set<string>()
    function visit(file: string) {
      const names = linked.get(file)
      if (!names || visiting.has(file)) return
      visiting.add(file)
      for (const module of imports.get(file)?.values() ?? []) visit(module)
      ordered.set(file, names)
    }
    for (const file of linked.keys()) visit(file)
    return { linked: ordered, missing }
  }
  return { symbols, imports, resolve }
}

// Parse data only. A class_path is a lookup key into inspected source, never a dynamic import.
export function configuredComponents(documents: Map<string, string>, graph: ReturnType<typeof sourceIndex>) {
  const choices = new Map<string, { file: string; name: string; init: string }>()
  const prefixes = new Set<string>()
  const configs: Record<string, unknown>[] = []
  for (const [path, body] of documents) {
    if (!path.startsWith('hub/')) continue
    try {
      if (path.endsWith('.safetensors')) {
        const shapes: unknown = JSON.parse(body)
        if (Array.isArray(shapes)) for (const item of shapes) {
          if (Array.isArray(item) && typeof item[0] === 'string') prefixes.add(item[0].split('.')[0])
        }
      } else if (/\.(?:yaml|yml|json)$/iu.test(path)) {
        const doc = parseDocument(body, { schema: 'core', resolveKnownTags: false })
        if (doc.errors.length || doc.warnings.length) continue
        const value: unknown = doc.toJS({ maxAliasCount: 0 })
        if (isJsonObject(value)) configs.push(value)
      }
    } catch { /* Custom YAML or incomplete data requires an explicit adapter. */ }
  }
  const unresolved = new Set<string>()
  const ambiguous = new Set<string>()
  for (const config of configs) for (const [key, row] of Object.entries(config)) {
    if (!prefixes.has(key) || !/^[a-zA-Z][a-zA-Z0-9_]*$/u.test(key) || !isJsonObject(row)
      || typeof row.class_path !== 'string' || !isJsonObject(row.init_args)) continue
    const parts = row.class_path.split('.')
    const name = parts.pop()!
    const file = parts.join('/') + '.py'
    if (!/^[A-Z]\w*$/u.test(name)) continue
    if (!graph.symbols.has(file)) unresolved.add(file)
    if (!graph.symbols.get(file)?.get(name)?.startsWith('class ')) continue
    if (choices.has(key)) ambiguous.add(key)
    choices.set(key, { file, name, init: JSON.stringify(row.init_args) })
  }
  for (const key of ambiguous) choices.delete(key)
  return { choices, unresolved }
}
