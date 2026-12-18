// SPDX-License-Identifier: MPL-2.0

export type TextCodeSegment = Readonly<{
  text: string
  isCode: boolean
}>

function matchFenceOpen(line: string): { marker: '`' | '~'; count: number } | null {
  let indent = 0
  while (indent < line.length && indent < 3 && line[indent] === ' ') {
    indent += 1
  }
  const marker = line[indent]
  if (marker !== '`' && marker !== '~') return null
  let count = 0
  while (indent + count < line.length && line[indent + count] === marker) {
    count += 1
  }
  if (count < 3) return null
  // Per CommonMark, backtick fence info strings cannot contain backticks.
  if (marker === '`' && line.slice(indent + count).includes('`')) return null
  return { marker, count }
}

function isFenceClose(line: string, marker: '`' | '~', openCount: number): boolean {
  let indent = 0
  while (indent < line.length && indent < 3 && line[indent] === ' ') {
    indent += 1
  }
  if (line[indent] !== marker) return false
  let count = 0
  while (indent + count < line.length && line[indent + count] === marker) {
    count += 1
  }
  if (count < openCount) return false
  return line.slice(indent + count).trim().length === 0
}

function splitInlineCode(prose: string): TextCodeSegment[] {
  if (!prose.includes('`')) {
    return prose ? [{ text: prose, isCode: false }] : []
  }
  const segments: TextCodeSegment[] = []
  let plainStart = 0
  let i = 0

  while (i < prose.length) {
    if (prose[i] !== '`') {
      i += 1
      continue
    }
    let tickCount = 0
    while (i + tickCount < prose.length && prose[i + tickCount] === '`') {
      tickCount += 1
    }
    const openEnd = i + tickCount
    let search = openEnd
    let closeStart = -1
    while (search < prose.length) {
      if (prose[search] !== '`') {
        search += 1
        continue
      }
      let run = 0
      while (search + run < prose.length && prose[search + run] === '`') {
        run += 1
      }
      if (run === tickCount) {
        closeStart = search
        break
      }
      search += run
    }
    if (closeStart !== -1) {
      if (i > plainStart) {
        segments.push({ text: prose.slice(plainStart, i), isCode: false })
      }
      const closeEnd = closeStart + tickCount
      segments.push({ text: prose.slice(i, closeEnd), isCode: true })
      plainStart = closeEnd
      i = closeEnd
    } else {
      i = openEnd
    }
  }

  if (plainStart < prose.length) {
    segments.push({ text: prose.slice(plainStart), isCode: false })
  }
  return segments
}

export function splitMarkdownCodeSegments(input: string): readonly TextCodeSegment[] {
  if (!input) return []
  if (!input.includes('`') && !input.includes('~')) {
    return [{ text: input, isCode: false }]
  }

  const lines = input.split(/(?<=\n)/u)
  const segments: TextCodeSegment[] = []
  let proseBuffer = ''
  let fenceBuffer = ''
  let activeFence: { marker: '`' | '~'; count: number } | null = null

  const flushProse = () => {
    if (!proseBuffer) return
    segments.push(...splitInlineCode(proseBuffer))
    proseBuffer = ''
  }

  for (const rawLine of lines) {
    const lineNoEol = rawLine.replace(/\r?\n$/u, '')
    if (activeFence) {
      fenceBuffer += rawLine
      if (isFenceClose(lineNoEol, activeFence.marker, activeFence.count)) {
        segments.push({ text: fenceBuffer, isCode: true })
        fenceBuffer = ''
        activeFence = null
      }
      continue
    }

    const opened = matchFenceOpen(lineNoEol)
    if (opened) {
      flushProse()
      activeFence = opened
      fenceBuffer = rawLine
    } else {
      proseBuffer += rawLine
    }
  }

  if (fenceBuffer) {
    segments.push({ text: fenceBuffer, isCode: true })
  }
  flushProse()
  return segments
}

export function transformPreservingCodeBlocks(
  input: string,
  transformProse: (prose: string) => string,
): string {
  if (!input) return input
  const segments = splitMarkdownCodeSegments(input)
  let changed = false
  const parts = segments.map((segment) => {
    if (segment.isCode) return segment.text
    const next = transformProse(segment.text)
    if (next !== segment.text) changed = true
    return next
  })
  return changed ? parts.join('') : input
}
