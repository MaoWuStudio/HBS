// SPDX-License-Identifier: MPL-2.0
export type StructuredToolsRequestClass =
  | 'command'
  | 'file'
  | 'tool'
  | 'network'

export type StructuredToolsRequestIntent = {
  required: boolean
  requestClass?: StructuredToolsRequestClass
}

const COMMAND_INTENT_PATTERNS = [
  /\b(?:hbs_)?run_command\b/i,
  /(?:执行|运行|调用|测试|验收|检查).{0,48}(?:命令|终端|shell|powershell|cmd|bash)/i,
  /(?:命令|终端|shell|powershell|cmd|bash).{0,48}(?:执行|运行|调用|测试|验收|检查)/i,
  /\b(?:execute|run|invoke|test|verify)\b[\s\S]{0,64}\b(?:command|shell|powershell|cmd|bash)\b/i,
] as const

const FILE_EXT_TARGET = String.raw`(?<![\w.-])[\w.-]{1,255}\.(?:json|tsx?|jsx?|mjs|cjs|md|py|rs|go|java|toml|ya?ml|txt)\b`
const FILE_TARGET_EN = String.raw`(?:\b(?:file|directory|folder|path|workspace|current\s+directory)\b|${FILE_EXT_TARGET})`
const FILE_TARGET_ZH = String.raw`(?:文件|目录|文件夹|路径|工作区|当前目录|${FILE_EXT_TARGET})`
const FILE_VERB_ZH = String.raw`(?:读取|查看|看|打开|检查|列出|搜索|查找|修改|编辑|写入|创建|删除)`

const FILE_INTENT_PATTERNS = [
  new RegExp(`${FILE_VERB_ZH}.{0,80}${FILE_TARGET_ZH}`, 'i'),
  new RegExp(`${FILE_TARGET_ZH}.{0,80}${FILE_VERB_ZH}`, 'i'),
  new RegExp(String.raw`\b(?:read|open|inspect|list|search|find|edit|modify|write|create|delete)\b[\s\S]{0,96}${FILE_TARGET_EN}`, 'i'),
] as const

const TOOL_INTENT_PATTERNS = [
  /(?:能力申请|工具调用|调用工具|调用能力|启用工具|使用工具)/i,
  /\b(?:call|invoke|enable|use)\b[\s\S]{0,64}\b(?:tool|capability)\b/i,
] as const

const NETWORK_INTENT_PATTERNS = [
  /(?:联网|访问网址|搜索网络|网页搜索)/i,
  /\b(?:browse|fetch|search)\b[\s\S]{0,48}\b(?:web|internet|url|site)\b/i,
] as const

/**
 * Host-authored, linear-time intent signal used only to choose whether a degraded
 * provider must fail fast or may continue with a text-only request shape.
 * It grants no execution authority and never parses provider output.
 */
export function resolveStructuredToolsRequestIntent(input: {
  content?: string
}): StructuredToolsRequestIntent {
  const content = (input.content ?? '').trim()
  if (!content) return { required: false }

  if (COMMAND_INTENT_PATTERNS.some((pattern) => pattern.test(content))) {
    return { required: true, requestClass: 'command' }
  }
  if (FILE_INTENT_PATTERNS.some((pattern) => pattern.test(content))) {
    return { required: true, requestClass: 'file' }
  }
  if (TOOL_INTENT_PATTERNS.some((pattern) => pattern.test(content))) {
    return { required: true, requestClass: 'tool' }
  }
  if (NETWORK_INTENT_PATTERNS.some((pattern) => pattern.test(content))) {
    return { required: true, requestClass: 'network' }
  }
  return { required: false }
}
