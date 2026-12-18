// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import { isSpecType } from '@modelcontextprotocol/client'
import type { ComposerMcpPrompt, ComposerMcpQuery, ComposerMcpResult } from '@shared/extensions/composerMcp'
import { MCP_REISSUED_CALL_MESSAGE, MCP_UNKNOWN_COMPLETION_MESSAGE, type McpDiscoveredItem } from '@shared/extensions/mcp'
import { requestOptionalList } from './mcp-catalog'
import type { McpClientConnection } from './mcp-client'
import { describeMcpFailure } from './mcp-diagnostics'

/** Only local, hand-authored messages may cross the IPC diagnostic boundary. */
export class ComposerMcpError extends Error {}

export function projectComposerPrompts(
  items: readonly McpDiscoveredItem[],
  warnings: string[],
  bindingDigest: string,
): ComposerMcpPrompt[] {
  const names = new Set<string>(),
    ambiguous = new Set<string>()
  for (const item of items) {
    if (names.has(item.name)) ambiguous.add(item.name)
    names.add(item.name)
  }
  if (ambiguous.size) warnings.push('已跳过同一服务中重名的提示模板。')
  return items.flatMap((item) => {
    if (ambiguous.has(item.name)) return []
    const declared: unknown = item
    if (!isSpecType.Prompt(declared) || !item.name.trim()) {
      warnings.push('已跳过声明无效的提示模板。')
      return []
    }
    const args = (declared.arguments ?? []).map((arg) => ({
      name: arg.name,
      required: arg.required === true,
      ...(arg.description && { description: arg.description }),
    }))
    if (new Set(args.map((arg) => arg.name)).size !== args.length || args.some((arg) => !arg.name.trim())) {
      warnings.push('已跳过参数重名或缺少名称的提示模板。')
      return []
    }
    return [
      {
        name: item.name,
        ...(item.description && { description: item.description }),
        args,
        revision: createHash('sha256')
          .update(JSON.stringify([bindingDigest, item.name, item.title, item.description, args]))
          .digest('hex'),
      },
    ]
  })
}

/** Roles remain labels in user-editable external material. Never turn a message into a Host instruction or load a URI. */
export function presentMcpPrompt(raw: unknown, source: string, name: string) {
  if (raw && typeof raw === 'object' && 'resultType' in raw && raw.resultType === 'input_required') {
    throw new ComposerMcpError('该模板要求多轮交互，当前无法继续。没有自动填入或再次发送参数。')
  }
  if (!isSpecType.GetPromptResult(raw) || !raw.messages.length) throw new ComposerMcpError('服务返回的提示模板格式无效。')
  const blocks = raw.messages.map(({ role, content }) => {
    let text: string
    if (content.type === 'text') text = content.text
    else if (content.type === 'resource' && 'text' in content.resource) {
      text = JSON.stringify(content.resource.uri) + '\n' + content.resource.text
    } else if (content.type === 'resource_link') {
      text = JSON.stringify(content.uri)
    } else {
      // Never silently submit a partial multimodal template or persist encoded blobs as text.
      throw new ComposerMcpError('该模板含图片、音频或二进制资源，无法完整插入文本草稿。')
    }
    return (
      '[' +
      role +
      ']\n' +
      text
        .split(/\r\n?|\n/u)
        .map((line) => '> ' + line)
        .join('\n')
    )
  })
  return '【MCP 外部资料 ' + JSON.stringify([source, name]) + '】\n' + blocks.join('\n\n') + '\n【外部资料结束】'
}

export async function getComposerPrompt(
  client: Pick<McpClientConnection, 'request'>,
  request: Extract<ComposerMcpQuery, { type: 'prompt' }>,
  options: { signal: AbortSignal; timeoutMs: number; assertCurrent: () => void; bindingDigest: string },
): Promise<Extract<ComposerMcpResult, { type: 'prompt' }>> {
  // A user may keep the picker open after the inspector connection was closed.
  // Re-read all pages under the current identity on the exact connection used for get.
  const errors: string[] = [],
    warnings: string[] = []
  const items = await requestOptionalList(client, 'prompts/list', 'prompts', errors, options.timeoutMs, options.signal, warnings)
  if (errors.length) throw new ComposerMcpError('无法核对完整的提示模板目录，请重新加载。')
  const prompt = projectComposerPrompts(items, warnings, options.bindingDigest).find(
    (item) => item.name === request.name && item.revision === request.promptRevision,
  )
  if (!prompt) throw new ComposerMcpError('模板或参数已变更，请重新选择。')
  const args = request.args
  if (
    Object.keys(args).some((name) => !prompt.args.some((arg) => arg.name === name) || typeof args[name] !== 'string') ||
    prompt.args.some((arg) => arg.required && (!Object.hasOwn(args, arg.name) || !args[arg.name]?.trim()))
  ) {
    throw new ComposerMcpError('请检查模板参数和必填项。')
  }
  options.signal.throwIfAborted()
  options.assertCurrent()
  let raw: unknown
  try {
    raw = await client.request('prompts/get', { name: prompt.name, arguments: args }, options.timeoutMs, options.signal, {
      privateDiagnostics: true,
      onReissue: () => {
        if (!warnings.includes(MCP_REISSUED_CALL_MESSAGE)) warnings.push(MCP_REISSUED_CALL_MESSAGE)
      },
    })
  } catch (error) {
    const diagnostic = describeMcpFailure(error, true)
    if (diagnostic.kind === 'unsupported-interaction')
      throw new ComposerMcpError('该模板需要未支持的多轮交互。没有自动代填或重试。')
    if (diagnostic.completion === 'unknown') throw new ComposerMcpError(MCP_UNKNOWN_COMPLETION_MESSAGE)
    throw new ComposerMcpError('获取模板失败，请检查授权和参数。')
  }
  options.signal.throwIfAborted()
  options.assertCurrent()
  return { type: 'prompt', text: presentMcpPrompt(raw, request.serverId, request.name), warnings }
}
