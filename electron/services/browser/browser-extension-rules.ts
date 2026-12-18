// SPDX-License-Identifier: MPL-2.0
import { MessageChannelMain, type WebContents } from 'electron'
import fs from 'node:fs/promises'
import { validateHeaderName, validateHeaderValue } from 'node:http'
import { extensionFile, object, strings, type ChromeExtensionManifest } from './browser-extension-packages'

export interface RuleExtension {
  id: string; permissions: string[]; enabled: boolean; manifest: ChromeExtensionManifest
  directory: string; grants?: string[]
}
type Rule = Record<string, unknown>
export interface Match { owner: string; action: Rule; priority: number; scoped: boolean }
export interface RuleRequest {
  url: string; type: string; tabId: number; method: string; topUrl?: string; initiator?: string
}
type Headers = Record<string, string[]>

class ResponseFields {
  readonly names = new Set<string>()
  private checkMissing = false

  add(conditions: Rule[]) {
    for (const condition of conditions) {
      if (!condition.responseHeaders && condition.excludedResponseHeaders) this.checkMissing = true
      for (const list of [condition.responseHeaders, condition.excludedResponseHeaders]) {
        if (Array.isArray(list)) for (const item of list) {
          const name = object(item).header
          if (typeof name === 'string') this.names.add(name.toLowerCase())
        }
      }
    }
  }

  matches(headers: Headers) {
    return this.checkMissing || this.names.size > 0 && Object.keys(headers).some(name => this.names.has(name.toLowerCase()))
  }
}

// Electron's unpacked extensions have access to Chromium's compiled matcher.
// Keep one private channel per registration. No extension scripts receive a
// port, and no URL matching or extension-provided regex runs in the main process.
export class BrowserExtensionRules {
  private readonly files = new Map<string, Promise<Map<number, Rule>>>()
  private readonly conditions = new Map<string, Promise<Rule[]>>()
  private readonly pending = new Map<number, (result: unknown) => void>()
  private readonly channel = new MessageChannelMain()
  private sequence = 0
  private revision = 0
  response = new ResponseFields()
  private closed = false
  constructor(private readonly ext: RuleExtension, contents: WebContents, stop: () => void) {
    const { port1, port2 } = this.channel
    port1.on('message', ({ data }: { data: unknown }) => {
      if (!Array.isArray(data) || typeof data[0] !== 'number') return
      const resolve = this.pending.get(data[0])
      resolve?.(data[1])
    })
    port1.once('close', stop)
    port1.start()
    contents.once('destroyed', stop)
    contents.once('render-process-gone', stop)
    contents.on('will-navigate', event => event.preventDefault())
    contents.setWindowOpenHandler(() => ({ action: 'deny' }))
    if (contents.getURL() !== 'chrome-extension://' + ext.id + '/hbs-extension-management.html') throw new Error('Invalid extension management document.')
    contents.mainFrame.postMessage('hbs:extension-match-rules', null, [port2])
  }

  close() {
    this.closed = true
    this.channel.port1.close()
    for (const resolve of this.pending.values()) resolve([])
    this.pending.clear()
    this.files.clear()
    this.conditions.clear()
  }

  private async query(input: (RuleRequest & { responseHeaders?: Headers }) | 'install' | 'refresh') {
    if (this.closed) return []
    const sequence = ++this.sequence
    const result = await new Promise<unknown>(resolve => {
      this.pending.set(sequence, resolve)
      this.channel.port1.postMessage([sequence, input])
    }).finally(() => this.pending.delete(sequence))
    if (!Array.isArray(result)) throw new Error('Failed to match declarative network rules.')
    return result
  }

  private async read(set: string) {
    const ext = this.ext
    const resources = object(ext.manifest.declarative_net_request).rule_resources
    if (!Array.isArray(resources)) throw new Error('Invalid static ruleset.')
    const file = resources.map(object).find(item => item.id === set)?.path
    if (typeof file !== 'string') throw new Error('Unknown static ruleset.')
    return (await fs.readFile(extensionFile(ext.directory, file.replace(/^\/+/u, '')), 'utf8')).replace(/^\uFEFF/u, '')
  }

  private async load(set: string, source?: string) {
    const raw: unknown = JSON.parse(source ?? await this.read(set))
    if (!Array.isArray(raw)) throw new Error('Invalid declarative rules.')
    const result = new Map<number, Rule>()
    for (const rule of raw.map(object)) if (typeof rule.id === 'number') result.set(rule.id, rule)
    return result
  }

  // Avoid a second matcher round trip for extensions without response
  // conditions. Index only header names, never the browsing data itself.
  private async staticFields(set: string) {
    const raw = await this.read(set)
    if (!/"(?:responseHeaders|excludedResponseHeaders)"/u.test(raw)) return []
    const file = this.files.get(set) ?? this.load(set, raw)
    this.files.set(set, file)
    return [...(await file).values()].map(rule => object(rule.condition)).filter(rule => rule.responseHeaders || rule.excludedResponseHeaders)
  }

  async refresh(installed: boolean) {
    const current = ++this.revision
    const [sets, conditions, scopes] = await this.query(installed ? 'install' : 'refresh')
    if (this.closed) return
    if (!Array.isArray(conditions) || !Array.isArray(scopes)) throw new Error('Invalid extension rule metadata.')
    const response = new ResponseFields()
    response.add(conditions.map(object))
    for (const set of strings(sets)) {
      const fields = this.conditions.get(set) ?? this.staticFields(set)
      this.conditions.set(set, fields)
      try { response.add(await fields) }
      catch (error) { console.warn('[browser-extensions] Cannot inspect static rule conditions:', this.ext.id, set, error) }
    }
    if (this.closed || this.revision !== current) return
    this.response = response
    return scopes.map(object)
  }

  async match(input: RuleRequest, response?: Headers) {
    // Chromium 156 validates TestResponseHeaders values as header *names*.
    // Preserve presence for non-token values instead of rejecting all rules
    // on ordinary responses such as Content-Type: text/html; charset=utf-8.
    const invalid = new Set<string>()
    const responseHeaders = response && Object.fromEntries(Object.entries(response)
      .filter(([key]) => this.response.names.has(key.toLowerCase()))
      .map(([key, values]) => [key, values.filter(value => {
        try { validateHeaderName(value); return true } catch { invalid.add(key.toLowerCase()); return false }
      })]))
    const results = await this.query(responseHeaders ? { ...input, responseHeaders } : input)
    const matches: Match[] = []
    for (const entry of results.map(object)) {
      if (typeof entry.ruleId !== 'number' || typeof entry.rulesetId !== 'string') continue
      let rule: Rule | undefined
      if (entry.rulesetId === '_dynamic' || entry.rulesetId === '_session') {
        if (entry.rule) rule = object(entry.rule)
      } else {
        const file = this.files.get(entry.rulesetId) ?? this.load(entry.rulesetId)
        this.files.set(entry.rulesetId, file)
        rule = (await file).get(entry.ruleId)
      }
      if (!rule) continue
      const action = object(rule.action), condition = object(rule.condition)
      const conditional = !!(condition.responseHeaders || condition.excludedResponseHeaders)
      if (conditional && !response) continue
      if (conditional && invalid.size && [condition.responseHeaders, condition.excludedResponseHeaders].some(list =>
        Array.isArray(list) && list.map(object).some(item => invalid.has(String(item.header).toLowerCase()) && (item.values || item.excludedValues)))) continue
      matches.push({ owner: this.ext.id, action, priority: typeof rule.priority === 'number' ? rule.priority : 1,
        scoped: condition.tabIds !== undefined || condition.excludedTabIds !== undefined })
    }
    return matches
  }
}

function redirect(match: Match, raw: string) {
  const url = new URL(raw)
  if (match.action.type === 'upgradeScheme') {
    if (url.protocol !== 'http:') return
    url.protocol = 'https:'
    return url.href
  }
  const change = object(match.action.redirect)
  if (typeof change.url === 'string') return change.url
  if (typeof change.extensionPath === 'string') {
    const target = new URL(change.extensionPath, 'chrome-extension://' + match.owner + '/')
    if (target.protocol === 'chrome-extension:' && target.host === match.owner) return target.href
    return
  }
  if (change.transform) {
    const fields = object(change.transform)
    if (typeof fields.scheme === 'string') url.protocol = fields.scheme + ':'
    if (typeof fields.host === 'string') url.hostname = fields.host
    if (typeof fields.port === 'string') url.port = fields.port
    if (typeof fields.path === 'string') url.pathname = fields.path
    if (typeof fields.query === 'string') url.search = fields.query
    if (typeof fields.fragment === 'string') url.hash = fields.fragment
    if (fields.queryTransform) {
      const query = object(fields.queryTransform)
      if (Array.isArray(query.removeParams)) for (const key of query.removeParams) if (typeof key === 'string') url.searchParams.delete(key)
      if (Array.isArray(query.addOrReplaceParams)) for (const item of query.addOrReplaceParams.map(object)) {
        if (typeof item.key === 'string' && typeof item.value === 'string' && (!item.replaceOnly || url.searchParams.has(item.key))) url.searchParams.set(item.key, item.value)
      }
    }
    return url.href
  }
}

export function decision(rules: Match[], url: string) {
  if (rules.some(rule => rule.action.type === 'block')) return { cancel: true }
  for (const rule of rules) {
    if (rule.action.type !== 'redirect' && rule.action.type !== 'upgradeScheme') continue
    try {
      const redirectURL = redirect(rule, url)
      if (redirectURL && redirectURL !== url) return { cancel: false, redirectURL }
    } catch { /* A malformed rule must not affect other extensions. */ }
  }
  return { cancel: false }
}

export function changeHeaders(matches: Match[], stage: 'requestHeaders' | 'responseHeaders', input: Record<string, string | string[]>) {
  if (!matches.some(match => match.action[stage])) return
  const result: Headers = Object.create(null)
  for (const [key, value] of Object.entries(input)) result[key] = [value].flat()
  const applied = new Map<string, { operation: string; owner: string }>()
  for (const { action, owner } of matches) {
    const changes = action[stage]
    if (!Array.isArray(changes)) continue
    for (const change of changes) {
      const { header, value, operation } = object(change)
      if (typeof header !== 'string' || typeof operation !== 'string') continue
      validateHeaderName(header)
      const name = header.toLowerCase(), previous = applied.get(name)
      if (previous && (previous.operation === 'remove' || operation !== 'append'
        || previous.operation === 'set' && previous.owner !== owner)) continue
      const key = Object.keys(result).find(item => item.toLowerCase() === name) ?? header
      if (operation === 'remove') delete result[key]
      else if (typeof value === 'string') {
        validateHeaderValue(header, value)
        result[key] = operation === 'append' ? [...result[key] ?? [], value] : [value]
      }
      if (!previous) applied.set(name, { operation, owner })
    }
  }
  return result
}
