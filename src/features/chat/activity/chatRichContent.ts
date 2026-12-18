// SPDX-License-Identifier: MPL-2.0
/**
 * 聊天富内容检测与规范化（纯逻辑，无 React / 无 IPC 依赖）
 *
 * 本模块只负责"识别"和"规范化"，不产生任何执行事实（execution fact），
 * 不写 ledger，不读 runtime。它的输出仅供渲染层做展示增强：
 *   - 把 prose 文本里的 workspace 文件引用识别成可点击 token；
 *   - 校验路径是否落在 workspace 内（containment）；
 *   - 解析围栏 ```diff 块为结构化 +/- 行（纯展示，不等于"真的改了文件"）。
 */

/* ─── 文件引用检测 ─────────────────────────────────────────── */

/** 从文本中识别出的 workspace 文件引用 */
export interface ChatFileReference {
  annotationId?: string
  /** 原始文本（用于显示，例如 `src/foo.ts:123`） */
  raw: string
  /** 纯路径部分（例如 `src/foo.ts`） */
  path: string
  /** 起始行（1-based），可选 */
  line?: number
  /** 结束行（用于 #L12-L20 之类范围），可选 */
  endLine?: number
  /** 列（1-based），可选；当前 worksurface 仅按行聚焦，列只做保留 */
  column?: number
  /** Inferred inline/prose paths stay plain text until the workspace confirms they exist. */
  implicit?: boolean
  /** Explicit Host-backed file origin, used by delivered artifacts. */
  workspacePath?: string
}

export type ChatTextToken =
  | { kind: 'text'; value: string }
  | { kind: 'url'; value: string }
  | { kind: 'file'; ref: ChatFileReference }

/**
 * 文件引用核心正则。安全约束：
 *  - 路径必须包含至少一个 `/`（避免把 `node.js`、`README.md` 这类裸文件名或
 *    `and/or`、`TCP/IP` 误判）；
 *  - 末段必须有以字母开头的扩展名（避免 `1.2/3.4` 这类数字误判）；
 *  - 负向后顾避免从 URL / email / 更长 token 的中间截取。
 *  - 可选定位后缀：`:123`、`:123:4`、`#L123`、`#L12-L20`、` (line 123)`。
 */
const FILE_REFERENCE_PATTERN =
  /(?<![\w@./\\-])(?:\.{0,2}\/)?(?:[\w.@-]+\/)+[\w.@-]+\.[A-Za-z][A-Za-z0-9]{0,9}(?::\d+(?:-\d+|:\d+)?|#L\d+(?:-L?\d+)?|\s\(line\s+\d+\))?/g

/** 仅在末尾把"行/列定位后缀"拆出来 */
function splitLocationSuffix(raw: string): ChatFileReference {
  // (line 123)
  const lineParen = raw.match(/^(.*?)\s\(line\s+(\d+)\)$/)
  if (lineParen) {
    return { raw, path: lineParen[1], line: Number(lineParen[2]) }
  }
  // #L12 或 #L12-L20 / #L12-20
  const hashLine = raw.match(/^(.*?)#L(\d+)(?:-L?(\d+))?$/)
  if (hashLine) {
    const ref: ChatFileReference = { raw, path: hashLine[1], line: Number(hashLine[2]) }
    if (hashLine[3]) ref.endLine = Number(hashLine[3])
    return ref
  }
  // :123 或 :123:4
  const range = raw.match(/^(.*?):(\d+)-(\d+)$/)
  if (range) return { raw, path: range[1], line: Number(range[2]), endLine: Number(range[3]) }
  const colon = raw.match(/^(.*?):(\d+)(?::(\d+))?$/)
  if (colon) {
    const ref: ChatFileReference = { raw, path: colon[1], line: Number(colon[2]) }
    if (colon[3]) ref.column = Number(colon[3])
    return ref
  }
  return { raw, path: raw }
}

/** 解析单个文件引用 token（已确认整体匹配 FILE_REFERENCE_PATTERN） */
export function parseFileReferenceToken(raw: string): ChatFileReference | null {
  if (!raw) return null
  const ref = splitLocationSuffix(raw)
  if (!ref.path.includes('/') || !validReferenceLocation(ref)) return null
  return ref
}

export interface MarkdownFileContext {
  workspacePath: string
  relativePath: string
  operationContext?: import('@shared/workspace/workspaceFiles').WorkspaceFileOperationContext | null
}

function validReferenceLocation(reference: ChatFileReference) {
  return [reference.line, reference.endLine, reference.column].every((value) => value === undefined || (Number.isSafeInteger(value) && value > 0))
    && (reference.endLine === undefined || (reference.line !== undefined && reference.endLine >= reference.line))
}

/** Explicit Markdown targets may name a root file and include a line or line range. */
export function parseMarkdownFileReference(href: string, label?: string, fileContext?: MarkdownFileContext): ChatFileReference | null {
  if (!href || href.startsWith('#') || href.startsWith('?')) return null
  let decoded: string
  try { decoded = decodeURIComponent(href) } catch { return null }
  const reference = splitLocationSuffix(decoded)
  if (fileContext) return contextualizeFileReference({ ...reference, raw: label || decoded }, fileContext)
  if (!resolveWorkspaceReference(reference.path).ok || !validReferenceLocation(reference)) return null
  return { ...reference, raw: label || decoded }
}

function contextualizeFileReference(reference: ChatFileReference, context: MarkdownFileContext): ChatFileReference | null {
  if (!context.workspacePath.trim()) return null
  if (!validReferenceLocation(reference)) return null
  const target = reference.path.replace(/\\/g, '/')
  if (/^[a-z][a-z0-9+.-]*:/i.test(target) && !/^[a-z]:\//i.test(target)) return null
  const root = context.workspacePath.replace(/\\/g, '/').replace(/\/+$/, '')
  const isAbsolute = /^[a-z]:\//i.test(target) || target.startsWith('/')
  let candidate: string
  if (isAbsolute) {
    if (!target.toLocaleLowerCase().startsWith(`${root.toLocaleLowerCase()}/`)) return null
    candidate = target.slice(root.length + 1)
  } else {
    const base = context.relativePath.replace(/\\/g, '/').split('/').slice(0, -1).join('/')
    candidate = [base, target].filter(Boolean).join('/')
  }
  const resolved = resolveWorkspaceReference(candidate)
  if (!resolved.ok) return null
  const segments: string[] = []
  for (const segment of resolved.relativePath.split('/')) {
    if (segment === '..') segments.pop()
    else segments.push(segment)
  }
  if (segments.length === 0) return null
  return { ...reference, path: segments.join('/'), workspacePath: context.workspacePath }
}

/**
 * 把一段纯文本切分成 plain / url / file token。
 * URL 检测仅为完整性与测试覆盖；在 react-markdown 链路里 URL 早已被
 * remark-gfm 自动链接，rehype 阶段会跳过 <a> 内文本，因此不会重复加链接。
 */
export function detectChatReferences(text: string): ChatTextToken[] {
  if (!text) return []
  const tokens: ChatTextToken[] = []
  let lastIndex = 0

  // 先按 URL 切，URL 段不再做文件检测；非 URL 段再做文件检测。
  const urlPattern = /\bhttps?:\/\/[^\s<>()]+[^\s<>().,;:!?'"]/g
  const urlSlices: Array<{ start: number; end: number }> = []
  for (const m of text.matchAll(urlPattern)) {
    urlSlices.push({ start: m.index ?? 0, end: (m.index ?? 0) + m[0].length })
  }

  const pushFileScan = (slice: string) => {
    let cursor = 0
    for (const m of slice.matchAll(FILE_REFERENCE_PATTERN)) {
      const idx = m.index ?? 0
      const ref = parseFileReferenceToken(m[0])
      if (!ref) continue
      if (idx > cursor) {
        tokens.push({ kind: 'text', value: slice.slice(cursor, idx) })
      }
      tokens.push({ kind: 'file', ref })
      cursor = idx + m[0].length
    }
    if (cursor < slice.length) {
      tokens.push({ kind: 'text', value: slice.slice(cursor) })
    }
  }

  for (const url of urlSlices) {
    if (url.start > lastIndex) {
      pushFileScan(text.slice(lastIndex, url.start))
    }
    tokens.push({ kind: 'url', value: text.slice(url.start, url.end) })
    lastIndex = url.end
  }
  if (lastIndex < text.length) {
    pushFileScan(text.slice(lastIndex))
  }

  // 合并相邻 text token，保持输出紧凑
  return tokens.reduce<ChatTextToken[]>((acc, token) => {
    const prev = acc[acc.length - 1]
    if (token.kind === 'text' && prev && prev.kind === 'text') {
      prev.value += token.value
      return acc
    }
    acc.push(token)
    return acc
  }, [])
}

/* ─── workspace containment 校验 ───────────────────────────── */

export type WorkspaceContainmentResult =
  | { ok: true; relativePath: string }
  | { ok: false; reason: 'empty' | 'absolute' | 'remote' | 'escape' }

/**
 * 校验一个引用路径是否安全地落在 workspace 内部。
 * 引用本就是 workspace 相对路径，这里拒绝：空、绝对路径、盘符、URL scheme、
 * 以及通过 `..` 逃逸到根之外的路径。主进程 assertWorkspaceFileAccess 还有一层
 * 兜底校验，本函数是渲染层的第一道防线。
 */
export function resolveWorkspaceReference(rawPath: string): WorkspaceContainmentResult {
  const trimmed = (rawPath ?? '').trim()
  if (!trimmed) return { ok: false, reason: 'empty' }
  const normalizedSlashes = trimmed.replace(/\\/g, '/')
  // 绝对盘符路径，例如 C:/Windows/...
  if (/^[a-z]:\//i.test(normalizedSlashes)) return { ok: false, reason: 'absolute' }
  // URL scheme，例如 http://、file://、mailto:
  if (/^[a-z][a-z0-9+.-]*:(\/\/|[^/])/i.test(trimmed)) return { ok: false, reason: 'remote' }
  // 绝对 POSIX 路径
  if (normalizedSlashes.startsWith('/')) return { ok: false, reason: 'absolute' }

  const segments = normalizedSlashes.split('/').filter((seg) => seg.length > 0 && seg !== '.')
  let depth = 0
  for (const seg of segments) {
    if (seg === '..') {
      depth -= 1
      if (depth < 0) return { ok: false, reason: 'escape' }
    } else {
      depth += 1
    }
  }
  const relativePath = segments.join('/')
  if (!relativePath) return { ok: false, reason: 'empty' }
  return { ok: true, relativePath }
}

/* ─── 围栏 diff 块解析（纯展示） ───────────────────────────── */

export type DiffBlockLineType = 'add' | 'del' | 'context' | 'meta' | 'hunk'

export interface DiffBlockLine {
  type: DiffBlockLineType
  content: string
}

export interface ParsedDiffBlock {
  lines: DiffBlockLine[]
  filePaths: string[]
  additions: number
  deletions: number
}

export interface ParsedDiffBlockPreview extends ParsedDiffBlock {
  totalLines: number
  truncated: boolean
}

export const DIFF_BLOCK_INLINE_PREVIEW_MAX_LINES = 200

function appendDiffFilePath(rawHeaderBody: string, filePaths: string[]): void {
  const path = rawHeaderBody.trimStart().replace(/^[ab]\//, '').trim()
  if (path && path !== '/dev/null' && !filePaths.includes(path)) {
    filePaths.push(path)
  }
}

function parseSingleDiffLine(line: string, filePaths: string[]): DiffBlockLine {
  if (/^@@\s/.test(line)) {
    return { type: 'hunk', content: line }
  }
  if (/^diff --git /.test(line) || /^index [0-9a-f]/.test(line)) {
    return { type: 'meta', content: line }
  }
  if (/^\+\+\+ /.test(line) || /^--- /.test(line)) {
    appendDiffFilePath(line.slice(4), filePaths)
    return { type: 'meta', content: line }
  }
  if (line.startsWith('+')) {
    return { type: 'add', content: line.slice(1) }
  }
  if (line.startsWith('-')) {
    return { type: 'del', content: line.slice(1) }
  }
  return { type: 'context', content: line.startsWith(' ') ? line.slice(1) : line }
}

/**
 * Computes exact +/- counts, file paths, and total line count across the full
 * diff while materializing at most `maxLines` rendered line objects when collapsed.
 */
export function parseDiffBlockPreview(
  raw: string,
  options: { maxLines?: number } = {},
): ParsedDiffBlockPreview {
  const maxLines = Math.max(
    1,
    Math.floor(options.maxLines ?? DIFF_BLOCK_INLINE_PREVIEW_MAX_LINES),
  )
  const end = raw.endsWith('\n') ? raw.length - 1 : raw.length
  const lines: DiffBlockLine[] = []
  const filePaths: string[] = []
  let additions = 0
  let deletions = 0
  let totalLines = 0
  let pos = 0

  while (true) {
    const newline = raw.indexOf('\n', pos)
    const lineEnd = newline < 0 || newline >= end ? end : newline
    const hasMoreLines = newline >= 0 && newline < end
    totalLines += 1

    if (lines.length < maxLines) {
      const parsedLine = parseSingleDiffLine(raw.slice(pos, lineEnd), filePaths)
      if (parsedLine.type === 'add') additions += 1
      else if (parsedLine.type === 'del') deletions += 1
      lines.push(parsedLine)
    } else if (pos < lineEnd) {
      const firstCode = raw.charCodeAt(pos)
      if (firstCode === 0x2b) {
        if (pos + 4 <= lineEnd && raw.startsWith('+++ ', pos)) {
          appendDiffFilePath(raw.slice(pos + 4, lineEnd), filePaths)
        } else {
          additions += 1
        }
      } else if (firstCode === 0x2d) {
        if (pos + 4 <= lineEnd && raw.startsWith('--- ', pos)) {
          appendDiffFilePath(raw.slice(pos + 4, lineEnd), filePaths)
        } else {
          deletions += 1
        }
      }
    }

    if (!hasMoreLines) break
    pos = newline + 1
  }

  return {
    lines,
    totalLines,
    filePaths,
    additions,
    deletions,
    truncated: totalLines > lines.length,
  }
}

/**
 * 解析一个围栏 ```diff / ```patch 块为带 +/- 类型的展示行。
 * 这是**纯展示**：不依赖 typed editDiff，不产生事实。无 `@@` 头也能工作，
 * 只按行首 +/-/空格/元信息着色。
 */
export function parseDiffBlock(raw: string): ParsedDiffBlock {
  const lines = raw.replace(/\n$/, '').split('\n')
  const result: DiffBlockLine[] = []
  const filePaths: string[] = []
  let additions = 0
  let deletions = 0

  for (const line of lines) {
    const parsedLine = parseSingleDiffLine(line, filePaths)
    if (parsedLine.type === 'add') additions += 1
    else if (parsedLine.type === 'del') deletions += 1
    result.push(parsedLine)
  }

  return { lines: result, filePaths, additions, deletions }
}

/* ─── rehype 插件：把 prose 里的文件引用变成可点击 <a> ───────── */

interface MinimalHastNode {
  type: string
  tagName?: string
  value?: string
  properties?: Record<string, unknown>
  children?: MinimalHastNode[]
}

/** 冻结区：这些标签内部的文本绝不改写（fenced 代码块、已有链接） */
const REFERENCE_FREEZE_TAGS = new Set(['pre', 'a'])

/** 编码到 data 属性，渲染组件再 JSON.parse 回 ChatFileReference */
export function encodeFileReference(ref: ChatFileReference): string {
  return JSON.stringify(ref)
}

export function decodeFileReference(value: unknown): ChatFileReference | null {
  if (typeof value !== 'string') return null
  try {
    const parsed = JSON.parse(value) as ChatFileReference
    if (parsed && typeof parsed.path === 'string' && typeof parsed.raw === 'string' && resolveWorkspaceReference(parsed.path).ok && validReferenceLocation(parsed)) {
      return parsed
    }
  } catch {
    /* ignore */
  }
  return null
}

function buildFileReferenceElement(ref: ChatFileReference, options?: { code?: boolean }): MinimalHastNode {
  return {
    type: 'element',
    tagName: 'a',
    properties: {
      className: options?.code ? ['hbs-fileref', 'hbs-fileref-code'] : ['hbs-fileref'],
      dataHbsRef: encodeFileReference({ ...ref, implicit: true }),
    },
    children: [{ type: 'text', value: ref.raw }],
  }
}

/** 读取一个 hast 节点（含其子树）拼接出的纯文本 */
function collectHastText(node: MinimalHastNode): string {
  if (node.type === 'text') return typeof node.value === 'string' ? node.value : ''
  if (!node.children) return ''
  return node.children.map(collectHastText).join('')
}

/**
 * 判断一个内联 <code> 是否「整段恰好是一个文件引用」。
 * 只有整段命中（如 `src/foo.ts:12`）才增强，部分命中或包含其它字符一律不动，
 * 既符合"安全、明确时才增强"，也保证复制出的文本仍是原始路径。
 */
function inlineCodeWholeFileReference(node: MinimalHastNode): ChatFileReference | null {
  if (node.type !== 'element' || node.tagName !== 'code') return null
  if (Array.isArray(node.properties?.className) && node.properties.className.includes('language-math')) return null
  const text = collectHastText(node).trim()
  if (!text) return null
  if (/^[^\s<>]+\.[\w-]+(?::\d+(?:-\d+|:\d+)?|#L\d+(?:-L?\d+)?)?$/.test(text)) {
    const candidate = parseMarkdownFileReference(text)
    if (candidate) return candidate
  }
  const tokens = detectChatReferences(text)
  if (tokens.length === 1 && tokens[0].kind === 'file' && tokens[0].ref.raw === text) {
    return tokens[0].ref
  }
  return null
}

/**
 * rehype 插件工厂。遍历 hast：
 *  - <pre> / <a> 内部一律冻结，不改写（fenced 代码块、已有链接）；
 *  - 内联 <code> 若整段恰为文件引用 → 整体替换为可点击引用（保留等宽样式、不破坏复制），
 *    否则其内部文本同样冻结，不做部分识别；
 *  - 其余 text 节点里识别到的文件引用替换成 className=hbs-fileref 的 <a>。
 */
export function rehypeChatFileReferences(options?: { fileContext?: MarkdownFileContext }) {
  return (tree: MinimalHastNode) => {
    const visit = (node: MinimalHastNode, frozen: boolean) => {
      if (!frozen && node.tagName === 'a' && typeof node.properties?.href === 'string') {
        const reference = parseMarkdownFileReference(node.properties.href, collectHastText(node), options?.fileContext)
        if (reference) node.properties.dataHbsRef = encodeFileReference(reference)
      }
      if (!node.children || node.children.length === 0) return
      const isCode = node.tagName === 'code'
      // 冻结上下文：pre/a 内部，或任意 code 内部（仅整段替换在父层处理）
      const childFrozen = frozen || isCode || (node.tagName ? REFERENCE_FREEZE_TAGS.has(node.tagName) : false)
      const allowInlineCode = !frozen && node.tagName !== 'pre'

      const newChildren: MinimalHastNode[] = []
      for (const child of node.children) {
        // 内联 code 整段命中 → 整体替换为等宽可点击引用
        if (allowInlineCode && child.type === 'element' && child.tagName === 'code') {
          const source = inlineCodeWholeFileReference(child)
          const ref = source && options?.fileContext ? contextualizeFileReference(source, options.fileContext) : source
          if (ref) {
            newChildren.push(buildFileReferenceElement(ref, { code: true }))
            continue
          }
        }

        if (!childFrozen && child.type === 'text' && typeof child.value === 'string') {
          const tokens = detectChatReferences(child.value)
          const hasFile = tokens.some((token) => token.kind === 'file')
          if (!hasFile) {
            newChildren.push(child)
            continue
          }
          for (const token of tokens) {
            if (token.kind === 'file') {
              const reference = options?.fileContext ? contextualizeFileReference(token.ref, options.fileContext) : token.ref
              newChildren.push(reference ? buildFileReferenceElement(reference) : { type: 'text', value: token.ref.raw })
            } else {
              newChildren.push({ type: 'text', value: token.value })
            }
          }
        } else {
          visit(child, childFrozen)
          newChildren.push(child)
        }
      }
      node.children = newChildren
    }
    visit(tree, false)
    return tree
  }
}

/* ─── 点击打开编排器（注入依赖，便于测试） ─────────────────── */

export interface OpenChatFileReferenceContext {
  /** 在 worksurface 中打开（store.openFileInWorksurface 的薄封装） */
  openInWorksurface: (relativePath: string, focus?: { startLine?: number; endLine?: number }) => void
  /** 切换到 files 视图 */
  navigateToFiles: () => void
  /** 轻量提示：路径在 workspace 外 / 文件不存在 */
  notify: (kind: 'outside' | 'missing', ref: ChatFileReference) => void
  /** 可选存在性探测：'exists' | 'missing' | 'unknown'；缺省则乐观打开 */
  probeExists?: (relativePath: string) => Promise<'exists' | 'missing' | 'unknown'>
}

/**
 * 处理点击文件引用：先做 containment 校验，再可选探测存在性，
 * 最后打开 + 跳转。任何拒绝都只走轻量 notify，不抛全局错误。
 */
export async function openChatFileReference(
  ref: ChatFileReference,
  ctx: OpenChatFileReferenceContext,
): Promise<void> {
  const resolved = resolveWorkspaceReference(ref.path)
  if (!resolved.ok) {
    ctx.notify('outside', ref)
    return
  }
  if (ctx.probeExists) {
    let state: 'exists' | 'missing' | 'unknown' = 'unknown'
    try {
      state = await ctx.probeExists(resolved.relativePath)
    } catch {
      state = 'unknown'
    }
    if (state === 'missing') {
      ctx.notify('missing', ref)
      return
    }
  }
  const focus = typeof ref.line === 'number'
    ? { startLine: ref.line, endLine: ref.endLine ?? ref.line }
    : undefined
  ctx.openInWorksurface(resolved.relativePath, focus)
  ctx.navigateToFiles()
}
