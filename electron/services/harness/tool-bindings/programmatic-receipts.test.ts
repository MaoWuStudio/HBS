// SPDX-License-Identifier: MPL-2.0
import { describe, expect, it, vi } from 'vitest'
import type { HarnessToolResult, JsonObject } from '@hongbaoshu/harness-core'
import { runProgrammaticCode } from '../../tools/programmatic/programmatic-runtime'
import { createHbsHarnessProgrammaticTools } from './programmatic-tools'

vi.mock('../../tools/programmatic/programmatic-runtime', () => ({ runProgrammaticCode: vi.fn() }))

describe('PTC receipts and retained results', () => {
  it('discloses settled exceptions and retained windows even when the program handles all errors', async () => {
    const image: HarnessToolResult = { status: 'completed', content: [{ type: 'image', source: { type: 'base64', mediaType: 'image/png', data: 'AQ==' } }],
      metadata: { hbsProgramData: { delivery: 'file_only', path: 'base.png' } } }
    const tools = createHbsHarnessProgrammaticTools(['generate_image', 'web_fetch'].map(name => ({
      name, inputSchema: { type: 'object', properties: {} }, execute: () => image,
    })))
    vi.mocked(runProgrammaticCode).mockImplementationOnce(async input => {
      await Promise.allSettled(['generate_image','web_fetch'].map(name => input.executeTool(name, {}, input.signal, 'hbs')))
      return { status: 'completed', value: null, logs: [], pendingCalls: 0 }
    })
    const base = { sessionId: 's', turnId: 't', modelTurn: 1, callId: 'p', signal: new AbortController().signal }
    const result = await tools.find(tool => tool.name === 'run_tool_script')!.execute({
      ...base, arguments: { code: 'batch' }, invokeTool: async call => call.name === 'generate_image' ? image : { status: 'indeterminate', content: [] },
    })
    expect(result.status).toBe('completed')
    expect(result.content).toHaveLength(1)
    expect(JSON.parse((result.content[0] as { text: string }).text)).toMatchObject({
      summary: { total: 2, completed: 1, failed: 0, indeterminate: 1 },
      toolCalls: [{ toolName: 'web_fetch', status: 'indeterminate', resultRef: expect.stringMatching(/^tool-result:/u) }],
    })
    for (const [flag, retention] of [['sourceTruncated', 'source_truncated'], ['hasMore', 'partial']] as const) {
      const read = await tools.find(tool => tool.name === 'read_tool_result')!.execute({
        ...base, arguments: { resultRef: 'tool-result:saved' },
        readToolResult: () => ({ toolName: 'web_fetch', status: 'completed', content: [], metadata: { hbsProgramData: { [flag]: true } } }),
      })
      expect(JSON.parse((read.content[0] as { text: string }).text)).toMatchObject({ retention, notice: expect.any(String) })
    }
  })

  it('compresses consecutive completed references on failure without losing order, exceptions or recovery', async () => {
    const tools = createHbsHarnessProgrammaticTools(['inspect', 'write', 'generate_image'].map(name => ({
      name, inputSchema: { type: 'object' }, execute: () => ({ status: 'completed' as const, content: [] }),
    })))
    vi.mocked(runProgrammaticCode).mockImplementationOnce(async input => {
      for (let i = 0; i < 15; i++) await input.executeTool('inspect', {}, input.signal, 'hbs')
      await input.executeTool('write', {}, input.signal, 'hbs')
      await input.executeTool('generate_image', {}, input.signal, 'hbs')
      await Promise.allSettled([input.executeTool('inspect', { fail: true }, input.signal, 'hbs')])
      return { status: 'failed', error: { name: 'ToolError', message: 'Check state.' }, logs: [], pendingCalls: 0 }
    })
    const base = { sessionId: 's', turnId: 't', modelTurn: 1, callId: 'p', signal: new AbortController().signal }
    const result = await tools.find(t => t.name === 'run_tool_script')!.execute({
      ...base, arguments: { code: 'batch' }, invokeTool: async call => ({
        status: call.arguments?.fail ? 'indeterminate' : 'completed', content: [],
        ...(call.name === 'generate_image' && { metadata: { hbsProgramData: { partial: true } } }),
      }),
    })
    const full = result.metadata!.programCalls as JsonObject[]
    expect(full).toHaveLength(18)
    const report = JSON.parse((result.content[0] as { text: string }).text)
    expect(report.summary).toMatchObject({ total: 18, completed: 17, indeterminate: 1 })
    expect(report.toolCalls).toEqual([
      { ...full[0], consecutiveCompleted: 15, throughResultRef: full[14]!.resultRef }, ...full.slice(15),
    ])
    expect(report.rangeNote).toContain('tools.results.read')
    expect(full[16]?.partial).toBe(true)
    const readToolResult = vi.fn(() => ({ status: 'completed' as const, content: [{ type: 'text' as const, text: 'Retained' }] }))
    const ref = report.toolCalls[0].resultRef.replace(/_1$/u, '_9')
    const read = await tools.find(t => t.name === 'read_tool_result')!.execute({ ...base, arguments: { resultRef: ref }, readToolResult })
    expect(readToolResult).toHaveBeenCalledWith(full[8]!.callId)
    expect(JSON.stringify(read.content)).toContain('Retained')
  })

  it('preserves media and reports unawaited work as a failed program while keeping child facts', async () => {
    vi.mocked(runProgrammaticCode).mockImplementation(async input => {
      await input.executeTool('image', {}, input.signal, 'hbs')
      return { status: 'completed', value: null, logs: [], pendingCalls: 1 }
    })
    const image: HarnessToolResult = { status: 'completed', content: [{ type: 'image', source: { type: 'base64', mediaType: 'image/png', data: 'AQ==' } }] }
    const tools = createHbsHarnessProgrammaticTools([{ name: 'image', inputSchema: { type: 'object', properties: {} }, execute: () => image }])
    const result = await tools.find(tool => tool.name === 'run_tool_script')!.execute({ sessionId: 's', turnId: 't', modelTurn: 1, callId: 'p', arguments: { code: 'program' }, signal: new AbortController().signal, invokeTool: async () => image })
    expect(result.status).toBe('failed')
    expect(result.content[1]).toEqual(image.content[0])
    expect(result.metadata?.programCalls).toMatchObject([{ status: 'completed' }])
    expect(JSON.parse((result.content[0] as { text: string }).text).toolCalls).toEqual(result.metadata?.programCalls)
  })

  it.each(['generate_image', 'view_image', 'access_tool_catalog', 'run_tool_script'])('keeps stored %s pixels out of script results', async toolName => {
    const tools = createHbsHarnessProgrammaticTools([], true, false, undefined, { provider: 'google', model: 'vision' })
    vi.mocked(runProgrammaticCode).mockImplementationOnce(async input => {
      const view = await input.executeTool('read', { resultRef: 'tool-result:old' }, input.signal, 'results')
      return { status: 'completed', value: view, logs: [], pendingCalls: 0 }
    })
    const result = await tools.find(tool => tool.name === 'run_tool_script')!.execute({
      sessionId: 's', turnId: 't', modelTurn: 1, callId: 'check', arguments: { code: 'read' },
      signal: new AbortController().signal, invokeTool: vi.fn(),
      readToolResult: () => ({ toolName, status: 'completed', content: [
        { type: 'text', text: 'saved.png' }, { type: 'image', source: { type: 'base64', mediaType: 'image/png', data: 'AQ==' } },
      ] }),
    })
    expect(result.content.map(part => part.type)).toEqual(['text'])
    expect(JSON.stringify(result.content)).toContain('view_image')
    expect(JSON.stringify(result.content)).toContain('saved.png')
  })
})
