// SPDX-License-Identifier: MPL-2.0
import { describe, expect, it } from 'vitest'
import type { ChatMessage, ToolCall } from '@shared/chat/workbenchMessageProtocol'
import { MCP_REISSUED_CALL_MESSAGE, MCP_UNKNOWN_COMPLETION_MESSAGE } from '@shared/extensions/mcp'
import { createTranslator } from '@shared/i18n/core'
import { getRuntimeCapabilityChainItems, type RuntimeCapabilityChainItem } from '@shared/runtime/capabilities/runtimeCapabilityChatChain'
import { summarizeRuntimeCapabilityOutput } from '@shared/runtime/capabilities/runtimeCapabilityTraceProjection'
import {
  readToolCallDisplayData,
  readToolCallDisplayJsonFromMetadata,
  readToolCallFileChange,
  TOOL_CALL_DISPLAY_METADATA_KEY,
} from '@shared/runtime/readback/toolCallDisplay'
import { TODO_WRITE_TOOL_NAME } from '@shared/runtime/runtimeTodoContracts'
import { CANONICAL_TOOL_REGISTRY } from '@shared/tools/canonicalToolRegistry'
import {
  describeRuntimeCapabilityShortLine,
  getRuntimeShortLineKind,
  summarizeRuntimeCapabilityShortLine,
} from '@/features/runtime/runtimeCapabilityShortLine'
import { appResourceLabel } from './appResourcePresentation'
import {
  describeToolActivity,
  describeToolCallTitle,
  formatToolArgumentsPreview,
  getResultSummary,
  getToolSummary,
  isRecord,
  isRunningToolCall,
  parseToolResultRecord,
  readMcpReissueCount,
  readString,
  summarizeToolCallNames,
  type Translator,
} from './toolCallPresentation'

const t: Translator = (key, params) => (params ? `${key} ${JSON.stringify(params)}` : key)

function makeToolCall(overrides: Partial<ToolCall> = {}): ToolCall {
  return { id: 'tool-1', name: 'custom_tool', arguments: {}, status: 'completed', ...overrides }
}

describe('tool call presentation', () => {
  it('replays retired tools and localizes every canonical registered tool in both locales', () => {
    const args = { questions: [], file: { legacy: true }, command: [], input: 'archived input' }
    const retired = makeToolCall({ name: 'evaluate_decisions', arguments: args, result: '{"answers":[]}' })
    expect(describeToolActivity(retired, createTranslator('zh-CN'))).toMatchObject({ kind: 'runtime', completedLabel: retired.name })
    expect(getToolSummary(retired.name, args, t)).toBe('archived input')
    expect(parseToolResultRecord(retired)).toEqual({ answers: [] })

    for (const entry of CANONICAL_TOOL_REGISTRY) {
      for (const locale of ['zh-CN', 'en-US'] as const) {
        const activity = describeToolActivity(makeToolCall({ name: entry.wireName }), createTranslator(locale))
        for (const label of [activity.runningLabel, activity.completedLabel, activity.failedLabel]) {
          expect(label, `${locale} ${entry.wireName}`).not.toMatch(/(?:tool\.presentation\.|[a-z]+_[a-z]+)/u)
        }
      }
    }
  })

  it.each([
    ['run_command', 'exec_command', '执行命令'],
    ['task_output', 'control_command', '控制命令'],
  ])('displays %s as %s without rewriting the call or its command text', (name, displayName, action) => {
    const call = makeToolCall({ name })
    expect(describeToolCallTitle(name, 'running')).toBe(`正在${action}`)
    const activity = describeToolActivity(call, createTranslator('zh-CN'))
    expect(activity.runningLabel).toContain(action)
    expect(activity.completedLabel).toContain(action)
    expect(activity.failedLabel).toContain(action)
    expect(summarizeToolCallNames([call, makeToolCall({ name: displayName })])).toBe(`${displayName} x2`)
    expect(call.name).toBe(name)
    const command = 'echo run_command task_output'
    expect(describeToolActivity(makeToolCall({ name, arguments: { command } }), t).target).toBe(command)
  })

  it.each([
    ['transport', 'unknown', '结果未知：操作可能已生效，请先检查实际状态'],
    ['transport', 'not-started', 'MCP 连接失败'],
    ['unsupported-version', 'rejected', 'MCP 协议版本不支持'],
    ['needs-auth', 'rejected', 'MCP 需要认证'],
    ['forbidden', 'rejected', 'MCP 权限不足'],
    ['tool', 'completed', 'MCP 工具明确返回失败'],
  ])('shows MCP %s/%s diagnostics in the result summary', (kind, completion, expected) => {
    const result = JSON.stringify({ ok: false, toolName: 'write', data: { serverId: 'peer', ok: false, diagnostic: { kind, completion } } })
    expect(getResultSummary('write', result, 'failed', createTranslator('zh-CN'))).toBe(expected)
  })

  it('keeps unknown MCP completion and protocol reissue counts visible without leaking internal debug strings', () => {
    const zh = createTranslator('zh-CN')
    expect(getResultSummary('write', `network failure; ${MCP_UNKNOWN_COMPLETION_MESSAGE}`, 'failed', zh)).toContain('操作可能已生效')

    const call = { toolName: 'write', ok: true, status: 'ok', errors: [], reissued: 1, warnings: [MCP_REISSUED_CALL_MESSAGE] }
    expect(readMcpReissueCount(JSON.stringify({ ok: true, status: 'completed', data: { ok: true, toolName: 'write', data: call } }))).toBe(1)
    expect(readMcpReissueCount(JSON.stringify({ ok: true, toolName: 'write', data: call }))).toBe(1)
    expect(readMcpReissueCount(JSON.stringify({ data: { data: { ...call, reissued: '1' } } }))).toBe(0)
    expect(readMcpReissueCount('plain "reissued" text')).toBe(0)
    expect(readMcpReissueCount(undefined)).toBe(0)
    expect(zh('messageList.mcp.reissued', { count: 1 })).toBe('响应中断后已按协议重发 1 次，操作可能执行了不止一次')

    const summary = summarizeRuntimeCapabilityOutput({
      ok: false,
      toolName: 'write',
      data: {
        serverId: 'peer', toolName: 'write', ok: false, status: 'tool_call_failed',
        errors: [MCP_UNKNOWN_COMPLETION_MESSAGE],
        diagnostic: { kind: 'transport', completion: 'unknown', message: 'Host-only debug value' },
      },
    })
    expect(JSON.stringify(summary)).not.toContain('Host-only debug value')
    const message = {
      id: 'message', role: 'assistant', content: '',
      meta: { runtimeCapabilityChain: { items: [{ id: 'execution', capabilityId: 'mcp:profile:peer:write', capabilityName: 'write', status: 'failed', ok: false, outputSummary: summary }] } },
    } as unknown as ChatMessage
    const [item] = getRuntimeCapabilityChainItems(message)
    expect(item).toBeDefined()
    expect(describeRuntimeCapabilityShortLine(item!, zh)).toMatchObject({ state: 'failed', label: '结果未知：操作可能已生效，请先检查实际状态' })
  })

  it('normalizes basic tool metadata primitives, running states, and title fallbacks', () => {
    expect([isRecord(null), isRecord([]), isRecord({ ok: true })]).toEqual([false, false, true])
    expect([readString('  ready  '), readString('   '), readString(1)]).toEqual(['ready', undefined, undefined])
    expect(parseToolResultRecord(makeToolCall({ result: undefined }))).toBeNull()
    expect(parseToolResultRecord(makeToolCall({ result: ' ' }))).toBeNull()
    expect(parseToolResultRecord(makeToolCall({ result: '{bad json' }))).toBeNull()
    expect(parseToolResultRecord(makeToolCall({ result: '[1,2]' }))).toBeNull()
    expect(parseToolResultRecord(makeToolCall({ result: '{"status":" completed "}' }))).toEqual({ status: ' completed ' })
    expect(['pending', 'running', 'completed', 'failed'].map(status => isRunningToolCall(makeToolCall({ status: status as ToolCall['status'] })))).toEqual([true, true, false, false])
    expect(describeToolCallTitle('file_read', 'running')).toBe('正在读取文件')
    expect(describeToolCallTitle('file_read', 'done')).toBe('读取文件')
    expect(describeToolCallTitle('unknown_tool', 'error')).toBe('unknown_tool')
  })

  it('normalizes command targets, caps long targets, and classifies specialized tool surfaces', () => {
    expect(describeToolActivity(makeToolCall({ name: 'shell_exec', arguments: { command: '  npm   test\n -- --runInBand  ' }, status: 'running' }), t)).toEqual({
      kind: 'command',
      target: 'npm test -- --runInBand',
      compactTarget: 'npm test -- --runInBand',
      monoTarget: 'npm test -- --runInBand',
      concreteTarget: true,
      runningLabel: 'messageList.toolActivity.runningCommand {"target":"npm test -- --runInBand"}',
      completedLabel: 'messageList.toolActivity.completedCommand {"target":"npm test -- --runInBand"}',
      failedLabel: 'messageList.toolActivity.failedCommand {"target":"npm test -- --runInBand"}',
    })

    const longCommand = describeToolActivity(makeToolCall({ name: 'shell_exec', arguments: { command: `echo ${'x'.repeat(200)}` }, status: 'completed' }), t)
    expect([...(longCommand.target ?? '')].length).toBe(205)
    expect([...(longCommand.compactTarget ?? '')].length).toBe(72)
    expect(longCommand.compactTarget?.endsWith('…')).toBe(true)
    expect(longCommand.completedLabel).toContain('…')

    expect(describeToolActivity(makeToolCall({ name: TODO_WRITE_TOOL_NAME }), t)).toMatchObject({ kind: 'todo', completedLabel: 'messageList.toolActivity.completedTodo' })

    const zh = createTranslator('zh-CN')
    expect(describeToolActivity(makeToolCall({ name: 'move', arguments: { items: [{ path: 'a.ts', destination_path: 'b.ts' }] }, status: 'running' }), zh))
      .toMatchObject({ kind: 'edit', runningLabel: zh('files.batch.running'), failedLabel: zh('files.batch.failed') })
    expect(describeToolActivity(makeToolCall({ name: 'run_tool_script', arguments: { code: 'return 1' }, status: 'running' }), zh))
      .toMatchObject({ kind: 'runtime', runningLabel: '正在运行工具编排脚本' })
    expect(describeToolActivity(makeToolCall({ name: 'query_lsp', arguments: { server_command: ['tsserver'], operation: 'definition', path: 'src/app.ts' }, status: 'running' }), zh))
      .toMatchObject({ kind: 'search', concreteTarget: true, runningLabel: '查询代码语义 · definition · app.ts', completedLabel: '查询代码语义 · definition · app.ts' })

    expect(describeToolActivity(makeToolCall({
      name: 'apply_patch',
      arguments: { patch: ['*** Update File: src/a.ts', '*** Add File: src/b.ts', '*** Update File: src/a.ts'].join('\n') },
    }), t)).toMatchObject({
      kind: 'edit',
      target: 'messageList.toolActivity.editFileCount {"count":2}',
      targets: ['src/a.ts', 'src/b.ts'],
      concreteTarget: true,
    })
  })

  it('summarizes arguments, results, repeated tool names, and bounded argument previews', () => {
    expect(getToolSummary('file_write', { file_path: 'src/features/chat/a.ts' }, t)).toBe('→ a.ts')
    expect(getToolSummary('file_edit', { path: 'src/a.ts', old_string: 'abcd' }, t)).toBe('a.ts (messageList.replaceChars {"count":4})')
    expect(getToolSummary('search_files', { pattern: 'needle' }, t)).toBe('"needle"')

    expect(getResultSummary('shell_exec', 'one\ntwo', 'completed', t)).toBe('messageList.lines {"count":2}')
    expect(getResultSummary('file_read', 'one\ntwo\nthree', 'completed', t)).toBe('messageList.lines {"count":3}')
    expect(getResultSummary('search_files', 'one\n\ntwo', 'completed', t)).toBe('messageList.matches {"count":2}')
    expect(getResultSummary('file_edit', 'ok', 'completed', t)).toBe('messageList.applied')
    expect(getResultSummary('custom_tool', 'ignored', 'running', t)).toBe('')

    expect(summarizeToolCallNames([
      makeToolCall({ id: '1', name: 'read' }),
      makeToolCall({ id: '2', name: 'write' }),
      makeToolCall({ id: '3', name: 'read' }),
      makeToolCall({ id: '4', name: 'search' }),
      makeToolCall({ id: '5', name: 'write' }),
      makeToolCall({ id: '6', name: 'other' }),
    ])).toBe('read x2 / write x2 / other')

    expect(formatToolArgumentsPreview({ path: 'src/a.ts', line: 3 })).toBe(JSON.stringify({ path: 'src/a.ts', line: 3 }, null, 2))
    const preview = formatToolArgumentsPreview({ patch: '*** Begin Patch\n' + 'x'.repeat(2_000_000) })
    expect(preview.length).toBeLessThanOrEqual(2_000)
    expect(preview).toContain('...')
    expect(preview).not.toContain('x'.repeat(4_000))
  })

  it('classifies access_tool_catalog lookups, artifact deliveries, image generation, and runtime chain rows', () => {
    const zh = createTranslator('zh-CN')
    expect(describeToolActivity(makeToolCall({ name: 'access_tool_catalog', arguments: { name: 'view_image' }, status: 'completed' }), zh))
      .toMatchObject({ kind: 'runtime', completedLabel: '工具目录' })
    expect(describeToolActivity(makeToolCall({ name: 'access_tool_catalog', arguments: { name: 'view_image', arguments_json: '{bad' }, status: 'failed' }), zh))
      .toMatchObject({ kind: 'runtime', failedLabel: '工具目录 失败' })
    expect(describeToolActivity(makeToolCall({ name: 'access_tool_catalog', arguments: { name: 'view_image', arguments_json: JSON.stringify({ path: 'portraits/a.png' }) }, status: 'running' }), zh))
      .toMatchObject({ kind: 'image', runningLabel: '正在查看图像 · a.png' })
    expect(describeToolActivity(makeToolCall({ name: 'cat_file' }), zh).kind).toBe('read')

    expect(describeToolActivity(makeToolCall({
      name: 'deliver_artifact', arguments: { path: 'assets/lineup.png', name: '0. 三姝新180°大露背同框总览' }, status: 'completed',
      result: JSON.stringify({ type: 'hbs.artifact_delivery', schemaVersion: 1, artifact: { id: 'art-1', kind: 'image', path: 'E:\\凡人修仙传\\assets\\lineup.png', name: '0. 三姝新180°大露背同框总览' } }),
    }), zh)).toMatchObject({ kind: 'delivery', runningLabel: '正在交付产出物 · 0. 三姝新180°大露背同框总览', completedLabel: '已交付产出物 · 0. 三姝新180°大露背同框总览', parentLabel: '已交付产出物' })
    expect(describeToolActivity(makeToolCall({ name: 'deliver_artifact', arguments: { path: 'reports/final_summary.md' }, status: 'failed', result: 'ENOENT' }), zh))
      .toMatchObject({ kind: 'delivery', failedLabel: '交付失败 · final_summary.md', parentLabel: '已交付产出物' })

    expect(describeToolActivity(makeToolCall({
      name: 'generate_image', arguments: { prompt: 'xianxia heroine', title: '草稿标题' }, status: 'completed',
      result: JSON.stringify({ type: 'hbs.artifact_delivery', schemaVersion: 1, artifact: { id: 'gen-1', kind: 'image', path: 'E:\\凡人修仙传\\generated-images\\su.png', name: '苏婉清 · 180°大露背重绘' }, model: 'gpt-image-2.6-sunburst' }),
    }), zh)).toMatchObject({ kind: 'image', runningLabel: '正在生成图片 · 苏婉清 · 180°大露背重绘', completedLabel: '已生成图片 · 苏婉清 · 180°大露背重绘', parentLabel: '已生成图片' })
    expect(describeToolActivity(makeToolCall({ name: 'generate_image', arguments: { outputPath: 'generated-images/hero_sheet.png' }, status: 'running' }), zh))
      .toMatchObject({ kind: 'image', runningLabel: '正在生成图片 · hero_sheet.png', parentLabel: '已生成图片' })
    const failedGen = describeToolActivity(makeToolCall({
      name: 'generate_image', arguments: { prompt: 'Full-body studio turnaround portrait of a celestial cultivator in flowing white silk robes' }, status: 'failed', result: 'image safety policy rejected',
    }), zh)
    expect(failedGen).toMatchObject({ kind: 'image', concreteTarget: false, parentLabel: '已生成图片' })
    expect(failedGen.failedLabel).toContain('生成图片失败 · Full-body studio')
    expect(failedGen.failedLabel.endsWith('…')).toBe(true)

    for (const deleteName of ['file_delete', 'delete', 'trash_files']) {
      const item: RuntimeCapabilityChainItem = { id: 'trash', capabilityId: 'file.delete', capabilityName: 'file_delete', dispatch: { toolName: deleteName }, status: 'completed', ok: true }
      expect(getRuntimeShortLineKind(item)).toBe('delete')
      expect(summarizeRuntimeCapabilityShortLine([item], zh).iconKind).toBe('delete')
    }
    const chain = (id: string, status = 'completed'): RuntimeCapabilityChainItem => ({
      id, capabilityId: 'builtin:deliver_artifact', capabilityName: 'deliver_artifact', dispatch: { toolName: 'deliver_artifact' }, status, ok: status === 'completed',
    })
    expect(describeRuntimeCapabilityShortLine(chain('report', 'running'), zh).label).toBe('正在交付产出物')
    expect(describeRuntimeCapabilityShortLine(chain('report', 'failed'), zh).label).toBe('交付失败')
    expect(describeRuntimeCapabilityShortLine(chain('report', 'blocked'), zh).label).not.toContain('已交付')
    expect(summarizeRuntimeCapabilityShortLine([chain('one'), chain('two')], zh)).toMatchObject({ label: '已交付 2 项', iconKind: 'delivery' })
  })

  it('labels desktop app resources and caches projected ToolCallDisplayData by WeakMap identity', () => {
    const zh = createTranslator('zh-CN')
    for (const address of ['hongbaoshu://book/fp-tide?ch=57&p=66', 'hongbaoshu://doc/tnote?block=c14-p2']) {
      expect(appResourceLabel(address, 'read', true, zh)).toBeNull()
    }
    expect(appResourceLabel('hongbaoshu://session/one', 'read', true, zh)).toBe('已读取会话')
    expect(appResourceLabel('hongbaoshu://help/zh-CN/index.md', 'read', true, zh)).toBe('已读取说明')

    const attachmentPath = 'hongbaoshu://attachment/attachment%3Aopaque-id'
    expect(appResourceLabel(attachmentPath, 'read', false, zh)).toBe('正在读取附件')
    expect(appResourceLabel(attachmentPath, 'read', true, zh, { name: '合同.txt' })).toBe('已读取附件 · 合同.txt')
    expect(appResourceLabel('hongbaoshu://attachment', 'read', true, zh)).toBe('已读取附件')
    expect(appResourceLabel(attachmentPath, 'read', true, createTranslator('en-US'), { name: 'notes.txt' })).toBe('Read Attachments · notes.txt')
    expect(describeToolActivity({ id: 'read-attachment', name: 'read', status: 'completed', arguments: { path: attachmentPath }, result: JSON.stringify({ path: attachmentPath, name: '合同.txt' }) }, zh))
      .toMatchObject({ kind: 'read', completedLabel: '已读取附件 · 合同.txt' })

    const displayPayload = {
      fileChange: {
        path: 'src/app.ts',
        frozenDiff: {
          lines: [
            { id: 'l1', type: 'remove', content: 'const a = 1', oldLineNumber: 1 },
            { id: 'l2', type: 'add', content: 'const a = 2', newLineNumber: 1 },
          ],
          additions: 1, deletions: 1, truncated: false,
        },
      },
    }
    const metadata = { [TOOL_CALL_DISPLAY_METADATA_KEY]: JSON.stringify(displayPayload) }
    const first = readToolCallDisplayData(displayPayload)
    expect(first).toBeDefined()
    expect(readToolCallDisplayData(displayPayload)).toBe(first)
    expect(Object.isFrozen(first)).toBe(true)
    const diff = readToolCallFileChange(displayPayload)
    expect(diff).toBeDefined()
    expect(readToolCallFileChange(displayPayload)).toBe(diff)
    expect(Object.isFrozen(diff)).toBe(true)
    const json = readToolCallDisplayJsonFromMetadata(metadata)
    expect(json).toBeDefined()
    expect(readToolCallDisplayJsonFromMetadata(metadata)).toBe(json)
  })
})
