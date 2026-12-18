// SPDX-License-Identifier: MPL-2.0
const SENSITIVE_KEY = /(?:^|[_.-])(?:api[_-]?key|secret|password|passwd|(?:[a-z0-9]+[_-])?token|pat|jwt|private[_-]?key|signing[_-]?key|session[_-]?key|encryption[_-]?key|client[_-]?secret|credentials?|authorization|cookie)(?:$|[_.-])/iu
const TOKEN_METRIC = /(?:^|[_.-])(?:max|min|context|prompt|output|input|total)[_.-]?tokens?(?:$|[_.-])|(?:^|[_.-])tokens?[_.-]?(?:limit|budget|count|size|window)(?:$|[_.-])/iu

export function isSensitiveConfigEntry(key: string, spec?: unknown): boolean {
  if (spec && typeof spec === 'object') {
    if (('sensitive' in spec && spec.sensitive === true) || ('secret' in spec && spec.secret === true) || ('isSecret' in spec && spec.isSecret === true)) return true
    const type = 'type' in spec && typeof spec.type === 'string' ? spec.type.toLowerCase() : ''
    if (type === 'secret' || type === 'password') return true
    if (['boolean', 'number', 'integer'].includes(type)) return false
  }
  if (typeof spec === 'boolean' || typeof spec === 'number') return false
  const name = key.trim().replace(/([a-z0-9])([A-Z])/gu, '$1_$2')
  return !TOKEN_METRIC.test(name) && SENSITIVE_KEY.test(name)
}

export function sensitiveDeclaredSettingIds(settings: unknown): Set<string> {
  const ids = new Set<string>()
  if (!Array.isArray(settings)) return ids
  for (const entry of settings) {
    if (entry && typeof entry.id === 'string' && isSensitiveConfigEntry(entry.id, entry)) ids.add(entry.id.trim())
  }
  return ids
}
