// SPDX-License-Identifier: MPL-2.0
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const scriptPath = fileURLToPath(import.meta.url)
const defaultRepositoryRoot = path.resolve(path.dirname(scriptPath), '../..')
const markdownExtensions = new Set(['.md', '.markdown'])
const excludedFirstPartyPrefixes = [
  'third_party/',
]

const toRepoPath = (repositoryRoot, candidate) => (
  path.relative(repositoryRoot, candidate).replaceAll('\\', '/')
)

function normalizedRepoPath(candidate) {
  return candidate.replaceAll('\\', '/').replace(/^\.\//, '')
}

export function isFirstPartyActiveMarkdown(candidate) {
  const relativePath = normalizedRepoPath(candidate)
  return markdownExtensions.has(path.posix.extname(relativePath).toLowerCase())
    && !excludedFirstPartyPrefixes.some((prefix) => relativePath.startsWith(prefix))
}

export function listTrackedMarkdownFiles(repositoryRoot) {
  const result = spawnSync(
    'git',
    ['ls-files', '--cached', '--others', '--exclude-standard', '-z'],
    {
      cwd: repositoryRoot,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
    },
  )
  if (result.error) throw result.error
  if (result.status !== 0) {
    const details = result.stderr.trim()
    throw new Error(`git ls-files failed${details ? `: ${details}` : ''}`)
  }
  return [...new Set(
    result.stdout
      .split('\0')
      .filter(Boolean)
      .map(normalizedRepoPath)
      .filter(isFirstPartyActiveMarkdown),
  )].sort()
}

function maskFencedCode(markdown) {
  let activeFence
  return markdown.split('\n').map((line) => {
    const content = line.endsWith('\r') ? line.slice(0, -1) : line
    if (activeFence) {
      const closing = /^ {0,3}(`+|~+)[ \t]*$/.exec(content)
      const closesFence = closing
        && closing[1][0] === activeFence.character
        && closing[1].length >= activeFence.length
      if (closesFence) activeFence = undefined
      return line.replace(/[^\r]/g, ' ')
    }

    const opening = /^ {0,3}(`{3,}|~{3,})/.exec(content)
    if (!opening) return line
    activeFence = {
      character: opening[1][0],
      length: opening[1].length,
    }
    return line.replace(/[^\r]/g, ' ')
  }).join('\n')
}

function isEscaped(source, index) {
  let slashCount = 0
  for (let cursor = index - 1; cursor >= 0 && source[cursor] === '\\'; cursor -= 1) {
    slashCount += 1
  }
  return slashCount % 2 === 1
}

function closingParenAfter(source, start) {
  let quote
  for (let cursor = start; cursor < source.length; cursor += 1) {
    const character = source[cursor]
    if (character === '\n' || character === '\r') return -1
    if (isEscaped(source, cursor)) continue
    if (quote) {
      if (character === quote) quote = undefined
      continue
    }
    if (character === '"' || character === "'") {
      quote = character
      continue
    }
    if (character === ')') return cursor
  }
  return -1
}

function inlineMarkdownLinkTargets(markdown) {
  const targets = []
  let cursor = 0
  while (cursor < markdown.length) {
    const marker = markdown.indexOf('](', cursor)
    if (marker === -1) break
    cursor = marker + 2
    if (isEscaped(markdown, marker)) continue

    while (cursor < markdown.length && /[ \t\r\n]/.test(markdown[cursor])) cursor += 1
    const targetStart = cursor
    let targetEnd = -1
    let closingParen = -1

    if (markdown[cursor] === '<') {
      cursor += 1
      const angleStart = cursor
      while (cursor < markdown.length) {
        if (markdown[cursor] === '>' && !isEscaped(markdown, cursor)) break
        if (markdown[cursor] === '\n' || markdown[cursor] === '\r') break
        cursor += 1
      }
      if (markdown[cursor] !== '>') continue
      targetEnd = cursor
      closingParen = closingParenAfter(markdown, cursor + 1)
      if (closingParen === -1) continue
      targets.push({ target: markdown.slice(angleStart, targetEnd), index: marker })
      cursor = closingParen + 1
      continue
    }

    let nestedParentheses = 0
    while (cursor < markdown.length) {
      const character = markdown[cursor]
      if (isEscaped(markdown, cursor)) {
        cursor += 2
        continue
      }
      if (character === '(') {
        nestedParentheses += 1
      } else if (character === ')') {
        if (nestedParentheses === 0) {
          targetEnd = cursor
          closingParen = cursor
          break
        }
        nestedParentheses -= 1
      } else if (/[ \t\r\n]/.test(character) && nestedParentheses === 0) {
        targetEnd = cursor
        closingParen = closingParenAfter(markdown, cursor)
        break
      }
      cursor += 1
    }
    if (targetEnd === -1 || closingParen === -1) continue
    targets.push({ target: markdown.slice(targetStart, targetEnd), index: marker })
    cursor = closingParen + 1
  }
  return targets
}

function referenceDefinitionTargets(markdown) {
  const targets = []
  const pattern = /^ {0,3}\[[^\]\r\n]+\]:[ \t]*(?:<([^>\r\n]+)>|([^\s<>]+))/gm
  for (const match of markdown.matchAll(pattern)) {
    targets.push({ target: match[1] ?? match[2], index: match.index })
  }
  return targets
}

function markdownLinkTargets(markdown) {
  const visibleMarkdown = maskFencedCode(markdown)
  return [
    ...inlineMarkdownLinkTargets(visibleMarkdown),
    ...referenceDefinitionTargets(visibleMarkdown),
  ].sort((left, right) => left.index - right.index)
}

function npmRunReferences(markdown) {
  const references = []
  const pattern = /\bnpm(?:\.cmd)?\s+run(?:-script)?\s+(?:(?:--[A-Za-z][A-Za-z-]*(?:=[^\s`]+)?|-s)\s+)*([A-Za-z0-9][A-Za-z0-9:._@/-]*)/g
  for (const match of markdown.matchAll(pattern)) {
    references.push({ script: match[1], index: match.index })
  }
  return references
}

function lineNumberAt(source, index) {
  let lineNumber = 1
  for (let cursor = 0; cursor < index; cursor += 1) {
    if (source[cursor] === '\n') lineNumber += 1
  }
  return lineNumber
}

function stripLeadingFrontmatter(markdown) {
  return markdown.replace(
    /^(?:---\r?\n[\s\S]*?\r?\n---|\+\+\+\r?\n[\s\S]*?\r?\n\+\+\+)(?:\r?\n|$)/u,
    (block) => block.replace(/[^\r\n]/gu, ' '),
  )
}

function extractHeadingPlainText(rawHeading) {
  let heading = rawHeading.replace(/(?:^|[ \t])#+[ \t]*$/u, '').trim()
  const codeSpans = []
  heading = heading.replace(/(`+)([\s\S]*?)\1/gu, (_match, _ticks, code) => {
    const trimmed = code.length >= 2 && code.startsWith(' ') && code.endsWith(' ') && code.trim().length > 0
      ? code.slice(1, -1)
      : code
    const placeholder = `\u0000CODE${codeSpans.length}\u0000`
    codeSpans.push(trimmed)
    return placeholder
  })
  heading = heading
    .replace(/!\[([^\]]*)\]\([^)]*\)/gu, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/gu, '$1')
    .replace(/\[([^\]]+)\]\[[^\]]*\]/gu, '$1')
  let previousHeading
  do {
    previousHeading = heading
    heading = heading.replace(/<[A-Za-z!/][^>]*>/gu, '')
  } while (heading !== previousHeading)
  heading = heading
    .replace(/(\*\*|__|\*|~~)/gu, '')
    .replace(/(?<![\p{L}\p{N}])_+|_+(?![\p{L}\p{N}])/gu, '')
    .replace(/\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])/gu, '$1')
  heading = heading.replace(/\u0000CODE(\d+)\u0000/gu, (_match, index) => codeSpans[Number(index)] ?? '')
  return heading.trim()
}

export function collectMarkdownHeadingSlugs(markdown) {
  const visible = maskFencedCode(stripLeadingFrontmatter(markdown))
  const hbsSlugs = new Set()
  const githubSlugs = new Set()
  const hbsUsed = new Set()
  const githubCounts = new Map()
  const githubUsed = new Set()

  for (const rawLine of visible.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    const match = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t]*$/u.exec(line)
    if (!match) continue
    const plain = extractHeadingPlainText(match[2] ?? '')
    const stripped = plain.toLowerCase().replace(/[^\p{L}\p{N}\p{M}\s_-]/gu, '')

    const hbsBase = stripped.replace(/\s+/gu, '-') || 'heading'
    let hbsName = hbsBase
    let hbsSuffix = 0
    while (hbsUsed.has(hbsName)) hbsName = `${hbsBase}-${++hbsSuffix}`
    hbsUsed.add(hbsName)
    hbsSlugs.add(hbsBase)
    hbsSlugs.add(hbsName)

    const githubBase = stripped.replace(/ /gu, '-')
    if (githubBase) {
      let count = githubCounts.get(githubBase) ?? 0
      let githubName = count === 0 ? githubBase : `${githubBase}-${count}`
      while (githubUsed.has(githubName)) {
        count += 1
        githubName = `${githubBase}-${count}`
      }
      githubCounts.set(githubBase, count + 1)
      githubUsed.add(githubName)
      githubSlugs.add(githubName)
    }
  }

  return { hbsSlugs, githubSlugs }
}

function parseRelativeLinkTarget(rawTarget) {
  const trimmed = rawTarget.trim()
  if (!trimmed || trimmed.startsWith('?')) return undefined
  if (trimmed.startsWith('//') || /^[A-Za-z][A-Za-z\d+.-]*:/u.test(trimmed)) return undefined

  const hashIndex = trimmed.indexOf('#')
  const beforeHash = hashIndex >= 0 ? trimmed.slice(0, hashIndex) : trimmed
  const fragment = hashIndex >= 0 ? trimmed.slice(hashIndex + 1) : undefined
  const queryIndex = beforeHash.indexOf('?')
  let filePart = queryIndex >= 0 ? beforeHash.slice(0, queryIndex) : beforeHash

  if (filePart) {
    filePart = filePart.replace(/\\([\\()[\]<> ])/gu, '$1')
    try {
      filePart = decodeURIComponent(filePart)
    } catch {
      // Keep the literal target so a malformed escape is reported as a missing path.
    }
    if (path.isAbsolute(filePart)) return undefined
  }

  return {
    relativeFile: filePart ? filePart.replaceAll('/', path.sep) : undefined,
    hasHash: hashIndex >= 0,
    fragment,
  }
}

function nearestPackageJson(repositoryRoot, markdownPath) {
  let directory = path.dirname(markdownPath)
  while (true) {
    const manifestPath = path.join(directory, 'package.json')
    if (fs.existsSync(manifestPath) && fs.statSync(manifestPath).isFile()) return manifestPath
    if (directory === repositoryRoot) return undefined
    const parent = path.dirname(directory)
    const relativeParent = path.relative(repositoryRoot, parent)
    if (parent === directory || relativeParent.startsWith('..') || path.isAbsolute(relativeParent)) {
      return undefined
    }
    directory = parent
  }
}

function packageScripts(manifestPath, cache) {
  if (cache.has(manifestPath)) return cache.get(manifestPath)
  let result
  try {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    result = {
      scripts: manifest && typeof manifest.scripts === 'object' && manifest.scripts !== null
        ? manifest.scripts
        : {},
    }
  } catch (error) {
    result = { error: error instanceof Error ? error.message : String(error) }
  }
  cache.set(manifestPath, result)
  return result
}

export function checkRepositoryDocs({
  repositoryRoot = defaultRepositoryRoot,
  markdownFiles,
} = {}) {
  const root = path.resolve(repositoryRoot)
  const files = (markdownFiles ?? listTrackedMarkdownFiles(root))
    .map(normalizedRepoPath)
    .filter(isFirstPartyActiveMarkdown)
    .sort()
  const errors = []
  const manifestCache = new Map()
  const headingSlugCache = new Map()

  const headingSlugsForFile = (targetPath, knownContent) => {
    if (headingSlugCache.has(targetPath)) return headingSlugCache.get(targetPath)
    const source = knownContent ?? fs.readFileSync(targetPath, 'utf8')
    const slugs = collectMarkdownHeadingSlugs(source)
    headingSlugCache.set(targetPath, slugs)
    return slugs
  }

  for (const relativeFile of files) {
    const markdownPath = path.resolve(root, relativeFile.replaceAll('/', path.sep))
    if (!fs.existsSync(markdownPath)) {
      errors.push(`${relativeFile} is tracked but missing from the working tree`)
      continue
    }
    const markdown = fs.readFileSync(markdownPath, 'utf8')

    for (const reference of npmRunReferences(markdown)) {
      const lineNumber = lineNumberAt(markdown, reference.index)
      const manifestPath = nearestPackageJson(root, markdownPath)
      if (!manifestPath) {
        errors.push(`${relativeFile}:${lineNumber} references npm script "${reference.script}" without a package.json owner`)
        continue
      }
      const manifest = packageScripts(manifestPath, manifestCache)
      const manifestRelative = toRepoPath(root, manifestPath)
      if (manifest.error) {
        errors.push(`${relativeFile}:${lineNumber} cannot validate npm script "${reference.script}" because ${manifestRelative} is invalid: ${manifest.error}`)
      } else if (!Object.hasOwn(manifest.scripts, reference.script)) {
        errors.push(`${relativeFile}:${lineNumber} references npm script "${reference.script}", but ${manifestRelative} does not define it`)
      }
    }

    for (const link of markdownLinkTargets(markdown)) {
      const parsed = parseRelativeLinkTarget(link.target)
      if (!parsed) continue
      const lineNumber = lineNumberAt(markdown, link.index)

      let resolvedTarget = markdownPath
      if (parsed.relativeFile) {
        resolvedTarget = path.resolve(path.dirname(markdownPath), parsed.relativeFile)
        if (!fs.existsSync(resolvedTarget)) {
          errors.push(`${relativeFile}:${lineNumber} links to missing relative path "${link.target}"`)
          continue
        }
      }

      if (!parsed.hasHash) continue

      const targetStat = fs.statSync(resolvedTarget)
      if (targetStat.isDirectory()) {
        errors.push(`${relativeFile}:${lineNumber} links to heading anchor "#${parsed.fragment ?? ''}" on directory "${link.target}"`)
        continue
      }

      const targetExt = path.extname(resolvedTarget).toLowerCase()
      if (!markdownExtensions.has(targetExt)) continue

      if (!parsed.fragment) {
        errors.push(`${relativeFile}:${lineNumber} links to empty heading anchor in "${link.target}"`)
        continue
      }

      let decodedFragment = parsed.fragment
      try {
        decodedFragment = decodeURIComponent(parsed.fragment)
      } catch {
        // Keep the raw fragment so malformed percent-escapes fail closed.
      }

      const { hbsSlugs, githubSlugs } = headingSlugsForFile(
        resolvedTarget,
        resolvedTarget === markdownPath ? markdown : undefined,
      )
      const inHbs = hbsSlugs.has(decodedFragment)
      const inGitHub = githubSlugs.has(decodedFragment)
      const targetSuffix = resolvedTarget === markdownPath ? '' : ` in ${toRepoPath(root, resolvedTarget)}`
      if (!inHbs && !inGitHub) {
        errors.push(`${relativeFile}:${lineNumber} links to missing heading anchor "#${parsed.fragment}"${targetSuffix}`)
      } else if (!inHbs || !inGitHub) {
        errors.push(`${relativeFile}:${lineNumber} links to heading anchor "#${parsed.fragment}"${targetSuffix} which diverges between HBS and GitHub heading slugs`)
      }
    }
  }

  return { checkedFiles: files, errors }
}

export function runRepositoryDocsCheck(repositoryRoot = defaultRepositoryRoot) {
  let result
  try {
    result = checkRepositoryDocs({ repositoryRoot })
  } catch (error) {
    console.error('Repository docs check failed:')
    console.error(`- ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
    return
  }

  if (result.errors.length > 0) {
    console.error('Repository docs check failed:')
    for (const error of result.errors) console.error(`- ${error}`)
    process.exitCode = 1
  } else {
    console.log(`Repository docs check passed (${result.checkedFiles.length} Markdown files).`)
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === scriptPath) {
  runRepositoryDocsCheck()
}
