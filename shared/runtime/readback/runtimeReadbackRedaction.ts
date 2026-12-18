// SPDX-License-Identifier: MPL-2.0
/**
 * Runtime readback 展示投影的敏感信息脱敏与 diff hunk 折叠。
 *
 * 只服务「聊天工具活动展开」的展示投影：
 * ① 写时——extractFrozenDisplayFields 在冻结 content/editDiff 进消息 meta 之前脱敏；
 * ② 读时——normalizeOutputSummary 对已持久化的旧数据回放时兜底脱敏。
 * 不改变 executor 输出、模型可见结果或 RuntimeEvent 语义。
 */

import type { WorkspaceTextDiffLine } from '../../workspace/workspaceTextDiff'

/** 敏感字段 key（apiKey/apiKeys/oauth/token/secret/bearer/password/credential/authorization 及其变体）。 */
const SENSITIVE_KEY_RE = /(api[_-]?keys?|access[_-]?keys?|oauth|token|secret|bearer|passwd|password|credential|authorization)/i

/** 无论 key 是否敏感都要遮蔽的秘钥字面量（sk- 前缀 key、Bearer token）。 */
const SECRET_LITERAL_RES: readonly RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{8,}/g,
  /\bbearer\s+[A-Za-z0-9._+/=-]{8,}/gi,
]

/** 非 JSON 赋值（.env / header 风格）里像不透明秘钥的值。 */
const OPAQUE_ASSIGNMENT_VALUE_RE = /^(?:["'][^"']{4,}["']|[A-Za-z0-9+/=_.-]{12,}),?$/

/** 敏感配置文件里，任意 key 下超过该长度的字符串值一律遮蔽（防未知 key 携带 auth material）。 */
const SENSITIVE_PATH_OPAQUE_VALUE_MIN_CHARS = 20
const JSON_STRING_VALUE_RE = /^"((?:[^"\\]|\\.)*)",?$/

const JSON_KEY_LINE_RE = /^(\s*)"((?:[^"\\]|\\.)+)"\s*:\s*(.*)$/
const PLAIN_ASSIGNMENT_LINE_RE = /^(\s*)([$A-Za-z0-9_.-]{1,200})\s*([:=])\s*(\S.*)$/
const PURE_CLOSER_LINE_RE = /^[}\]]+,?$/

const REDACTED_VALUE = '"[redacted]"'
const REDACTED_LINE = '[redacted]'

const DEFAULT_DIFF_CONTEXT_RADIUS = 2

/** settings.json（任意目录层级）或 .config/ 下的文件按敏感配置对待。 */
export function isSensitiveConfigDisplayPath(path: string | undefined): boolean {
  if (typeof path !== 'string' || !path.trim()) {
    return false
  }
  const segments = path.replace(/\\/g, '/').toLowerCase().split('/').filter(Boolean)
  const basename = segments[segments.length - 1] ?? ''
  return basename === 'settings.json' || segments.includes('.config')
}

/** 去掉字符串字面量后统计括号增减，避免值内容里的括号干扰容器跟踪。 */
function bracketDelta(line: string): number {
  const stripped = line.replace(/"(?:[^"\\]|\\.)*"/g, '""')
  let delta = 0
  for (const char of stripped) {
    if (char === '{' || char === '[') delta += 1
    else if (char === '}' || char === ']') delta -= 1
  }
  return delta
}

function redactSecretLiterals(line: string): { line: string; redacted: boolean } {
  let redacted = false
  let out = line
  for (const pattern of SECRET_LITERAL_RES) {
    pattern.lastIndex = 0
    if (pattern.test(out)) {
      pattern.lastIndex = 0
      out = out.replace(pattern, REDACTED_LINE)
      redacted = true
    }
  }
  return { line: out, redacted }
}

/**
 * 按行脱敏的状态机：敏感 key 的标量值替换为 [redacted]；
 * 敏感 key 打开的对象/数组（如 "apiKeys": {…}）内部整行遮蔽直到括号闭合。
 * 对同一序列重复执行是幂等的（已脱敏行不再包含可命中的原值）。
 */
function createSensitiveLineRedactor(sensitivePath: boolean): (line: string) => { line: string; redacted: boolean } {
  let sensitiveDepth = 0

  return (rawLine: string) => {
    const hadCarriageReturn = rawLine.endsWith('\r')
    const line = hadCarriageReturn ? rawLine.slice(0, -1) : rawLine
    const restore = (value: string, redacted: boolean) => ({
      line: hadCarriageReturn ? `${value}\r` : value,
      redacted,
    })
    const indent = line.match(/^\s*/)?.[0] ?? ''

    if (sensitiveDepth > 0) {
      const nextDepth = sensitiveDepth + bracketDelta(line)
      const closesContainer = nextDepth <= 0
      sensitiveDepth = Math.max(0, nextDepth)
      if (closesContainer && PURE_CLOSER_LINE_RE.test(line.trim())) {
        return restore(line, true)
      }
      return restore(`${indent}${REDACTED_LINE}`, true)
    }

    const jsonKeyMatch = line.match(JSON_KEY_LINE_RE)
    if (jsonKeyMatch) {
      const value = jsonKeyMatch[3].trim()
      const trailingComma = value.endsWith(',') ? ',' : ''
      if (SENSITIVE_KEY_RE.test(jsonKeyMatch[2])) {
        if (value.startsWith('{') || value.startsWith('[')) {
          const depth = bracketDelta(value)
          if (depth > 0) {
            sensitiveDepth = depth
            return restore(`${indent}"${jsonKeyMatch[2]}": ${value[0]}`, true)
          }
        }
        return restore(`${indent}"${jsonKeyMatch[2]}": ${REDACTED_VALUE}${trailingComma}`, true)
      }
      // 敏感配置文件里，未知 key 下的长字符串值也一律遮蔽（可能是 provider auth material）。
      const stringValueMatch = sensitivePath ? value.match(JSON_STRING_VALUE_RE) : null
      if (stringValueMatch && stringValueMatch[1].length >= SENSITIVE_PATH_OPAQUE_VALUE_MIN_CHARS) {
        return restore(`${indent}"${jsonKeyMatch[2]}": ${REDACTED_VALUE}${trailingComma}`, true)
      }
    }

    const assignmentMatch = line.match(PLAIN_ASSIGNMENT_LINE_RE)
    if (
      assignmentMatch
      && SENSITIVE_KEY_RE.test(assignmentMatch[2])
      && OPAQUE_ASSIGNMENT_VALUE_RE.test(assignmentMatch[4].trim())
    ) {
      const trailingComma = assignmentMatch[4].trim().endsWith(',') ? ',' : ''
      return restore(`${assignmentMatch[1]}${assignmentMatch[2]}${assignmentMatch[3]} ${REDACTED_LINE}${trailingComma}`, true)
    }

    const literal = redactSecretLiterals(line)
    return restore(literal.line, literal.redacted)
  }
}

/** 对冻结 readback 文本（file_read 内容等）做行级敏感字段脱敏，保留非敏感结构可读。 */
export function redactSensitiveReadbackText(
  text: string,
  options: { path?: string } = {},
): { text: string; redacted: boolean } {
  const redactLine = createSensitiveLineRedactor(isSensitiveConfigDisplayPath(options.path))
  let redacted = false
  const lines = text.split('\n').map((line) => {
    const result = redactLine(line)
    if (result.redacted) {
      redacted = true
    }
    return result.line
  })
  return redacted ? { text: lines.join('\n'), redacted } : { text, redacted: false }
}

export type ReadbackDiffDisplayProjection = {
  lines: WorkspaceTextDiffLine[]
  /** 有敏感内容被遮蔽或折叠掉（含被折叠丢弃的敏感 context 行）。 */
  redacted: boolean
  /** 远离变更的 context 行被折叠成 hunk 视图。 */
  collapsed: boolean
}

/**
 * 把整文件行序列 diff 投影成 patch 风格的变更 hunk：
 * 只保留 add/remove 行及其前后 contextRadius 行 context，其余 context 折叠掉；
 * 保留下来的行按敏感规则脱敏。additions/deletions 统计由调用方自持，不受折叠影响。
 */
export function projectReadbackDiffLinesForDisplay(
  lines: readonly WorkspaceTextDiffLine[],
  options: { path?: string; contextRadius?: number } = {},
): ReadbackDiffDisplayProjection {
  const contextRadius = options.contextRadius ?? DEFAULT_DIFF_CONTEXT_RADIUS
  const redactLine = createSensitiveLineRedactor(isSensitiveConfigDisplayPath(options.path))

  let redacted = false
  const redactedLines = lines.map((line) => {
    const result = redactLine(line.content)
    if (result.redacted) {
      redacted = true
    }
    return result.line === line.content ? line : { ...line, content: result.line }
  })

  const keep = new Array<boolean>(redactedLines.length).fill(false)
  for (let index = 0; index < redactedLines.length; index += 1) {
    if (redactedLines[index].type === 'context') {
      continue
    }
    const start = Math.max(0, index - contextRadius)
    const end = Math.min(redactedLines.length - 1, index + contextRadius)
    for (let keepIndex = start; keepIndex <= end; keepIndex += 1) {
      keep[keepIndex] = true
    }
  }

  const kept = redactedLines.filter((_, index) => keep[index])
  return {
    lines: kept,
    redacted,
    collapsed: kept.length < redactedLines.length,
  }
}
