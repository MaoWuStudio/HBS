// SPDX-License-Identifier: MPL-2.0
import path from 'node:path'
import { isPathEqualOrInside } from './structured-workspace-path-support'
import { normalizeGlobPath } from './workspace-glob-pattern'

const GITIGNORE_REGEX_FLAGS = process.platform === 'win32' || process.platform === 'darwin' ? 'i' : ''

export interface GitignoreRule {
  readonly negated: boolean
  readonly directoryOnly: boolean
  readonly anchored: boolean
  readonly matcher: RegExp
}

interface GitignoreLayer {
  readonly basePath: string
  readonly rules: ReadonlyArray<GitignoreRule>
}

function normalizeHostComparablePath(targetPath: string): string {
  const resolved = path.resolve(targetPath)
  return process.platform === 'win32' ? resolved.toLocaleLowerCase() : resolved
}

function sameHostPath(left: string, right: string): boolean {
  return normalizeHostComparablePath(left) === normalizeHostComparablePath(right)
}

function isStrictDescendantPath(parentPath: string, candidatePath: string): boolean {
  return isPathEqualOrInside(parentPath, candidatePath) && !sameHostPath(parentPath, candidatePath)
}

function escapeRegexChar(value: string): string {
  return value.replace(/[|\\{}()[\]^$+*?.]/g, '\\$&')
}

function stripUnescapedTrailingSpaces(line: string): string {
  let end = line.length
  while (end > 0 && line[end - 1] === ' ') {
    let slashes = 0
    for (let index = end - 2; index >= 0 && line[index] === '\\'; index -= 1) {
      slashes += 1
    }
    if (slashes % 2 === 1) break
    end -= 1
  }
  return end === line.length ? line : line.slice(0, end)
}

function stripUnescapedTrailingSlashes(body: string): { stripped: string; hadTrailingSlash: boolean } {
  let end = body.length
  let hadTrailingSlash = false
  while (end > 0 && body[end - 1] === '/') {
    let slashes = 0
    for (let index = end - 2; index >= 0 && body[index] === '\\'; index -= 1) {
      slashes += 1
    }
    if (slashes % 2 === 1) break
    hadTrailingSlash = true
    end -= 1
  }
  return { stripped: end === body.length ? body : body.slice(0, end), hadTrailingSlash }
}

function hasUnescapedSlash(body: string): boolean {
  for (let index = 0; index < body.length; index += 1) {
    if (body[index] === '\\') {
      index += 1
      continue
    }
    if (body[index] === '/') return true
  }
  return false
}

function parseGitignoreCharacterClass(pattern: string, start: number): { source: string; end: number } | undefined {
  let first = start + 1
  const negate = pattern[first] === '!' || pattern[first] === '^'
  if (negate) first += 1
  let end = first + (pattern[first] === ']' ? 1 : 0)
  while (end < pattern.length) {
    if (pattern[end] === '\\' && end + 1 < pattern.length) {
      end += 2
      continue
    }
    if (pattern[end] === ']') break
    end += 1
  }
  if (end >= pattern.length || end === first) return undefined
  const members = pattern.slice(first, end)
  if (members.includes('/')) return undefined
  const escapedMembers = members.replace(/\\(.)/g, (_match, ch: string) => escapeRegexChar(ch))
  const source = `(?!/)[${negate ? '^' : ''}${escapedMembers}]`
  try {
    new RegExp(source)
    return { source, end }
  } catch {
    return undefined
  }
}

function gitignoreBodyToRegExp(body: string, anchored: boolean): RegExp | null {
  let source = ''
  for (let index = 0; index < body.length; index += 1) {
    const char = body[index]!
    if (char === '\\' && index + 1 < body.length) {
      source += escapeRegexChar(body[index + 1]!)
      index += 1
      continue
    }
    if (char === '[') {
      const group = parseGitignoreCharacterClass(body, index)
      if (group) {
        source += group.source
        index = group.end
        continue
      }
    }
    if (char === '*' && body[index + 1] === '*') {
      const atSegmentStart = index === 0 || body[index - 1] === '/'
      if (atSegmentStart && body[index + 2] === '/') {
        source += '(?:.*/)?'
        index += 2
        continue
      }
      if (atSegmentStart && index + 2 === body.length) {
        source += '.+'
        index += 1
        continue
      }
      source += '.*'
      index += 1
      continue
    }
    if (char === '*') {
      source += '[^/]*'
      continue
    }
    if (char === '?') {
      source += '[^/]'
      continue
    }
    source += escapeRegexChar(char)
  }
  const prefix = anchored ? '^' : '^(?:.*/)?'
  try {
    return new RegExp(`${prefix}${source}$`, GITIGNORE_REGEX_FLAGS)
  } catch {
    return null
  }
}

export function parseGitignoreContent(content: string): ReadonlyArray<GitignoreRule> {
  const rules: GitignoreRule[] = []
  for (const rawLine of content.split('\n')) {
    const withoutCr = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    const line = stripUnescapedTrailingSpaces(withoutCr)
    if (!line || line.startsWith('#')) continue
    let negated = false
    let body = line
    if (body.startsWith('!')) {
      negated = true
      body = body.slice(1)
    }
    const { stripped, hadTrailingSlash } = stripUnescapedTrailingSlashes(body)
    if (!stripped) continue
    let anchored = false
    let patternBody = stripped
    if (patternBody.startsWith('/')) {
      anchored = true
      patternBody = patternBody.slice(1)
    } else if (hasUnescapedSlash(patternBody)) {
      anchored = true
    }
    if (!patternBody) continue
    const matcher = gitignoreBodyToRegExp(patternBody, anchored)
    if (!matcher) continue
    rules.push({
      negated,
      directoryOnly: hadTrailingSlash,
      anchored,
      matcher,
    })
  }
  return rules
}

export class GitignoreRuleStack {
  readonly layers: ReadonlyArray<GitignoreLayer>

  constructor(layers: ReadonlyArray<GitignoreLayer> = []) {
    this.layers = layers
  }

  get isEmpty(): boolean {
    return this.layers.length === 0
  }

  extend(basePath: string, content: string): GitignoreRuleStack {
    const rules = parseGitignoreContent(content)
    if (rules.length === 0) return this
    const resolvedBase = path.resolve(basePath)
    if (this.layers.some((layer) => sameHostPath(layer.basePath, resolvedBase))) {
      return this
    }
    return new GitignoreRuleStack([...this.layers, { basePath: resolvedBase, rules }])
  }

  evaluateDirect(absolutePath: string, kind: 'file' | 'directory', floorPath?: string): boolean {
    if (this.layers.length === 0) return false
    let ignored = false
    for (const layer of this.layers) {
      if (floorPath && !isPathEqualOrInside(floorPath, layer.basePath)) continue
      if (!isStrictDescendantPath(layer.basePath, absolutePath)) continue
      const relativePath = normalizeGlobPath(path.relative(layer.basePath, absolutePath))
      if (!relativePath || relativePath.startsWith('..')) continue
      for (const rule of layer.rules) {
        if (rule.directoryOnly && kind !== 'directory') continue
        if (rule.matcher.test(relativePath)) {
          ignored = !rule.negated
        }
      }
    }
    return ignored
  }

  isPathOrAncestorIgnored(ceilingPath: string, absolutePath: string, kind: 'file' | 'directory'): boolean {
    if (this.layers.length === 0) return false
    const resolvedCeiling = path.resolve(ceilingPath)
    const resolvedTarget = path.resolve(absolutePath)
    if (!isStrictDescendantPath(resolvedCeiling, resolvedTarget)) return false
    const relativeSegments = normalizeGlobPath(path.relative(resolvedCeiling, resolvedTarget))
      .split('/')
      .filter(Boolean)
    let current = resolvedCeiling
    for (let index = 0; index < relativeSegments.length; index += 1) {
      current = path.join(current, relativeSegments[index]!)
      const stepKind = index === relativeSegments.length - 1 ? kind : 'directory'
      if (this.evaluateDirect(current, stepKind)) return true
    }
    return false
  }
}

export function extractExplicitGlobLiteralTarget(
  searchRootAbsolutePath: string,
  requestedGlob?: string,
): string | null {
  if (!requestedGlob) return null
  const normalized = normalizeGlobPath(requestedGlob.trim())
  if (!normalized || normalized.startsWith('/')) return null
  const segments = normalized.split('/').filter(Boolean)
  const literalSegments: string[] = []
  for (const segment of segments) {
    if (segment === '.') continue
    if (segment === '..' || /[*?[\]{}]/u.test(segment)) break
    literalSegments.push(segment)
  }
  if (literalSegments.length === 0) return null
  return path.resolve(searchRootAbsolutePath, ...literalSegments)
}

export function collectExplicitGitignoreTargets(
  ceilingPath: string,
  searchRootAbsolutePath: string,
  requestedGlob?: string,
): ReadonlyArray<string> {
  const targets: string[] = []
  if (!sameHostPath(searchRootAbsolutePath, ceilingPath)) {
    targets.push(path.resolve(searchRootAbsolutePath))
  }
  const globTarget = extractExplicitGlobLiteralTarget(searchRootAbsolutePath, requestedGlob)
  if (globTarget && !targets.some((existing) => sameHostPath(existing, globTarget))) {
    targets.push(globTarget)
  }
  return targets
}

export function shouldSkipGitignoreCandidate(input: {
  stack: GitignoreRuleStack
  ceilingPath: string
  candidateAbsolutePath: string
  candidateKind: 'file' | 'directory'
  explicitTargets: ReadonlyArray<string>
}): boolean {
  const { stack, ceilingPath, candidateAbsolutePath, candidateKind, explicitTargets } = input
  if (stack.isEmpty) return false
  if (!stack.evaluateDirect(candidateAbsolutePath, candidateKind)) return false
  for (const explicitPath of explicitTargets) {
    if (isPathEqualOrInside(candidateAbsolutePath, explicitPath)) {
      return false
    }
    if (
      isPathEqualOrInside(explicitPath, candidateAbsolutePath)
      && (
        stack.isPathOrAncestorIgnored(ceilingPath, explicitPath, 'directory')
        || stack.isPathOrAncestorIgnored(ceilingPath, explicitPath, 'file')
      )
    ) {
      return stack.evaluateDirect(candidateAbsolutePath, candidateKind, explicitPath)
    }
  }
  return true
}
