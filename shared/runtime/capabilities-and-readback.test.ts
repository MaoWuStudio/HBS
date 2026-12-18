// SPDX-License-Identifier: MPL-2.0
import { describe, expect, it } from 'vitest'

import type { McpServerAsset } from '../assets/assetContracts'
import { appendChatMessages, beginMessageArrayUpdate, unchangedMessagePrefix } from '../chat/messageArrayUpdate'
import type { ChatMessage } from '../chat/workbenchMessageProtocol'
import type { McpDiscoveredItem, McpServerInspectionMetadata } from '../extensions/mcp'
import {
  HBS_COMMAND_APPROVAL_EVIDENCE_SCHEMA_VERSION,
  HBS_COMMAND_REVIEWER_APPROVAL_REASON_CODE,
  HBS_COMMAND_REVIEWER_APPROVAL_SAFE_SUMMARY,
} from '../permissions/commandApprovalEvidence'
import { PROJECT_MEMORY_RELATIVE_PATH } from '../workspace/projectMemory'
import {
  getRuntimeCapabilityChainItems,
  hydrateRuntimeCapabilityChains,
} from './capabilities/runtimeCapabilityChatChain'
import {
  buildToolCallDisplayJson,
  mergeToolCallDisplayJson,
  projectToolCallDisplayJson,
  readToolCallBrowserDisplay,
  readToolCallDisplayJsonFromMetadata,
  readToolCallMcpDisplay,
  readToolCallProjectMemory,
  readToolCallSourceIcons,
  TOOL_CALL_DISPLAY_MAX_ICONS,
  TOOL_CALL_DISPLAY_METADATA_KEY,
} from './readback/toolCallDisplay'
import { isRedactedWebSourceUrl, projectWebSourceUrl } from './readback/webSourceUrl'
import { createRuntimeRecoveryPolicy } from './recoveryPolicy'
import type { RuntimeCapabilityExecutionResult } from './runtimeCapabilityExecution'
import {
  normalizeMcpInspectionMetadata,
  projectEnvironmentMcpRuntimeCapabilities,
} from './runtimeCapabilityRegistry'
import {
  classifyRuntimeCapabilityResult,
  projectToolResultForModel,
} from './tool-results/toolResultTaxonomy'

describe('runtime capability chat chain output replay', () => {
  it('reuses the plain input array on optimistic append and streaming tail replacement, including middle-row corrections', () => {
    const initial: ChatMessage[] = Array.from({ length: 4 }, (_, index) => ({ id: String(index), role: 'assistant', timestamp: index, content: 'ok' }))
    expect(hydrateRuntimeCapabilityChains(initial)).toBe(initial)
    const appended = [...initial, { id: 'optimistic', role: 'user' as const, timestamp: 5, content: 'next' }]
    expect(hydrateRuntimeCapabilityChains(appended)).toBe(appended)
    const streaming = [...appended, { id: 'live', role: 'assistant' as const, timestamp: 6, content: 'hello' }]
    hydrateRuntimeCapabilityChains(streaming)
    const updated = [...streaming.slice(0, -1), { ...streaming.at(-1)!, content: 'hello world' }]
    expect(hydrateRuntimeCapabilityChains(updated)).toBe(updated)
    const corrected = [...updated]
    corrected[2] = { ...corrected[2]!, content: 'corrected' }
    corrected[corrected.length - 1] = { ...updated.at(-1)!, content: 'done' }
    expect(hydrateRuntimeCapabilityChains(corrected)).toBe(corrected)
  })

  it('checks a constant number of prefix elements after marked appends and skipped streaming frames', () => {
    let reads = 0
    const rows = Array.from({ length: 4_000 }, (_, i): ChatMessage => ({ id: `prefix-${i}`, role: 'assistant', content: 'text', timestamp: i }))
    const source = new Proxy(rows, {
      get(target, key, receiver) {
        if (typeof key === 'string' && /^\d+$/u.test(key)) reads++
        return Reflect.get(target, key, receiver)
      },
    })
    hydrateRuntimeCapabilityChains(source)
    const tail = source.length - 1
    const first = beginMessageArrayUpdate(source)
    first.replace(tail, { ...source[tail]!, content: 'first' })
    const second = beginMessageArrayUpdate(first.finish())
    second.replace(tail, { ...source[tail]!, content: 'second' })
    const updated = second.finish()
    expect(unchangedMessagePrefix(source, updated)).toBe(tail)
    reads = 0
    expect(hydrateRuntimeCapabilityChains(updated)).toBe(updated)
    expect(reads).toBeLessThan(12)

    const appended = appendChatMessages(source, [{ ...source[tail]!, id: 'appended' }])
    reads = 0
    expect(hydrateRuntimeCapabilityChains(appended)).toBe(appended)
    expect(reads).toBeLessThan(12)

    const edit = beginMessageArrayUpdate(updated)
    edit.replace(23, { ...updated[23]!, content: 'corrected' })
    edit.replace(tail, { ...updated[tail]!, content: 'complete' })
    expect(unchangedMessagePrefix(updated, edit.finish())).toBe(0)
  })

  it('does not attach a standalone carrier to a later unrelated assistant', () => {
    const messages: ChatMessage[] = [{
      id: 'standalone-runtime-carrier',
      role: 'system',
      content: 'Runtime capability 执行完成：run_command',
      timestamp: 1,
      isComplete: true,
      meta: {
        runtimeCapabilityExecution: {
          id: 'standalone-runtime-carrier',
          attachmentState: 'standalone',
          capabilityId: 'builtin:run_command',
          capabilityName: 'run_command',
          status: 'completed',
          ok: true,
        },
      },
    }, {
      id: 'later-user',
      role: 'user',
      content: 'Start another turn',
      timestamp: 2,
      isComplete: true,
    }, {
      id: 'later-assistant',
      role: 'assistant',
      content: 'Unrelated answer',
      timestamp: 3,
      isComplete: true,
    }]

    const hydrated = hydrateRuntimeCapabilityChains(messages)

    expect(getRuntimeCapabilityChainItems(hydrated[2]!)).toEqual([])
  })

  it('keeps a crash-before-terminal carrier dangling instead of re-parenting it', () => {
    const previousAssistant: ChatMessage = {
      id: 'previous-assistant',
      role: 'assistant',
      content: 'Previous turn',
      timestamp: 1,
      isComplete: true,
    }
    const carrier: ChatMessage = {
      id: 'runtime-carrier-before-terminal',
      role: 'system',
      content: 'Runtime capability 执行完成：file_read',
      timestamp: 2,
      isComplete: true,
      meta: {
        runtimeCapabilityExecution: {
          id: 'runtime-carrier-before-terminal',
          attachmentState: 'assistant',
          attachedToMessageId: 'assistant-not-yet-terminal',
          capabilityId: 'builtin:file_read',
          capabilityName: 'file_read',
          status: 'completed',
          ok: true,
        },
      },
    }

    const hydrated = hydrateRuntimeCapabilityChains([previousAssistant, carrier])
    expect(getRuntimeCapabilityChainItems(hydrated[0]!)).toEqual([])

    const terminalAssistant: ChatMessage = {
      id: 'assistant-not-yet-terminal',
      role: 'assistant',
      content: 'Recovered terminal',
      timestamp: 3,
      isComplete: true,
    }
    const recovered = hydrateRuntimeCapabilityChains([previousAssistant, carrier, terminalAssistant])
    expect(getRuntimeCapabilityChainItems(recovered[0]!)).toEqual([])
    expect(getRuntimeCapabilityChainItems(recovered[2]!)).toHaveLength(1)
  })

  it('does not attach a paged carrier when its explicit target is outside the window', () => {
    const carrier: ChatMessage = {
      id: 'runtime-carrier-paged',
      role: 'system',
      content: 'Runtime capability 执行完成：file_read',
      timestamp: 2,
      isComplete: true,
      meta: {
        runtimeCapabilityExecution: {
          id: 'runtime-carrier-paged',
          attachmentState: 'assistant',
          attachedToMessageId: 'assistant-on-older-page',
          capabilityId: 'builtin:file_read',
          capabilityName: 'file_read',
          status: 'completed',
          ok: true,
        },
      },
    }
    const visibleAssistant: ChatMessage = {
      id: 'assistant-on-current-page',
      role: 'assistant',
      content: 'Different turn',
      timestamp: 3,
      isComplete: true,
    }

    const hydrated = hydrateRuntimeCapabilityChains([carrier, visibleAssistant])
    expect(getRuntimeCapabilityChainItems(hydrated[1]!)).toEqual([])
  })

  it('replays an anchored runtime segment between text emitted before and after execution', () => {
    const assistant: ChatMessage = {
      id: 'assistant-anchored',
      role: 'assistant',
      content: 'beforeafter',
      timestamp: 1,
      isComplete: true,
      segments: [{ type: 'text', content: 'beforeafter' }],
    }
    const carrier: ChatMessage = {
      id: 'runtime-carrier-anchored',
      role: 'system',
      content: 'Runtime capability 执行完成：file_read',
      timestamp: 2,
      isComplete: true,
      meta: {
        runtimeCapabilityExecution: {
          id: 'runtime-carrier-anchored',
          attachmentState: 'assistant',
          attachedToMessageId: assistant.id,
          orderAnchor: { segmentIndex: 0, textOffset: 6, ordinal: 0 },
          capabilityId: 'builtin:file_read',
          capabilityName: 'file_read',
          status: 'completed',
          ok: true,
        },
      },
    }

    const messages = [assistant, carrier]
    const hydrated = hydrateRuntimeCapabilityChains(messages)

    expect(hydrated[0]?.segments).toEqual([
      { type: 'text', content: 'before' },
      { type: 'runtime-capability', itemId: carrier.id },
      { type: 'text', content: 'after' },
    ])
    expect(getRuntimeCapabilityChainItems(hydrated[0]!)[0]?.orderAnchor).toEqual({
      segmentIndex: 0,
      textOffset: 6,
      ordinal: 0,
    })
    const next: ChatMessage = { id: 'next-user', role: 'user', content: 'Follow-up', timestamp: 3 }
    const appended = hydrateRuntimeCapabilityChains([...messages, next])
    expect(appended[0]).toBe(hydrated[0])
    expect(appended.at(-1)).toBe(next)
  })

  it('sanitizes terminal controls before redacting persisted command output', () => {
    const message = {
      id: 'assistant-1',
      role: 'assistant',
      content: '',
      meta: {
        runtimeCapabilityChain: {
          items: [{
            id: 'execution-1',
            capabilityId: 'run-command',
            capabilityName: 'run_command',
            status: 'completed',
            ok: true,
            outputSummary: {
              toolName: 'run_command',
              stdoutPreview: '\u001b[31mred\u001b[0m',
              stderrPreview: 'token sk-\u001b[31mabcdefgh\u001b[0m',
            },
          }],
        },
      },
    } as unknown as ChatMessage

    const [item] = getRuntimeCapabilityChainItems(message)
    expect(item?.outputSummary).toMatchObject({
      stdoutPreview: 'red',
      stderrPreview: 'token [redacted]',
      stderrPreviewRedacted: true,
    })
  })

  it('drops a chain item whose Provider reference is present but malformed', () => {
    const message = {
      id: 'assistant-malformed-reference',
      role: 'assistant',
      content: '',
      meta: {
        runtimeCapabilityChain: {
          items: [{
            id: 'execution-1',
            capabilityId: 'run-command',
            capabilityName: 'run_command',
            status: 'completed',
            ok: true,
            providerToolCallRef: undefined,
          }],
        },
      },
    } as unknown as ChatMessage

    expect(getRuntimeCapabilityChainItems(message)).toEqual([])
  })

  it('preserves bounded target-process outcome truth for command readback', () => {
    const message = {
      id: 'assistant-outcome-unknown',
      role: 'assistant',
      content: '',
      meta: {
        runtimeCapabilityChain: {
          items: [{
            id: 'execution-outcome-unknown',
            capabilityId: 'run-command',
            capabilityName: 'run_command',
            status: 'unavailable',
            ok: false,
            outputSummary: {
              toolName: 'run_command',
              status: 'unavailable',
              targetProcessSpawnState: 'unknown',
              targetProcessFinalStateKnown: false,
            },
          }],
        },
      },
    } as unknown as ChatMessage

    const [item] = getRuntimeCapabilityChainItems(message)
    expect(item?.outputSummary).toMatchObject({
      targetProcessSpawnState: 'unknown',
      targetProcessFinalStateKnown: false,
    })
  })

  it('preserves only allowlisted Windows ACL diagnostics in replayed summaries', () => {
    const message = {
      id: 'assistant-acl-failure',
      role: 'assistant',
      content: '',
      meta: {
        runtimeCapabilityChain: {
          items: [{
            id: 'execution-acl-failure',
            capabilityId: 'runtime.command.execute',
            capabilityName: 'run_command',
            status: 'unavailable',
            ok: false,
            outputSummary: {
              toolName: 'run_command',
              status: 'unavailable',
              reasonCode: 'runtime_sandbox_acl_refresh_failed',
              targetProcessSpawnState: 'not_started',
              targetProcessFinalStateKnown: true,
              windowsErrorCode: 87,
              setupIssueCodes: ['runtime_acl_application_failed', 'acl_provision_failed'],
              rawPath: 'D:\\private\\workspace',
            },
          }],
        },
      },
    } as unknown as ChatMessage

    const [item] = getRuntimeCapabilityChainItems(message)
    expect(item?.outputSummary).toMatchObject({
      reasonCode: 'runtime_sandbox_acl_refresh_failed',
      targetProcessSpawnState: 'not_started',
      targetProcessFinalStateKnown: true,
      windowsErrorCode: 87,
      setupIssueCodes: ['acl_provision_failed', 'runtime_acl_application_failed'],
    })
    expect(item?.outputSummary).not.toHaveProperty('rawPath')

    const [rejected] = getRuntimeCapabilityChainItems({
      id: 'assistant-forged-acl-failure',
      role: 'assistant',
      content: '',
      meta: {
        runtimeCapabilityChain: {
          items: [{
            id: 'execution-forged-acl-failure',
            capabilityId: 'runtime.command.execute',
            capabilityName: 'run_command',
            status: 'unavailable',
            ok: false,
            outputSummary: {
              toolName: 'run_command',
              status: 'unavailable',
              windowsErrorCode: -1,
              setupIssueCodes: ['runtime_acl_application_failed', 'secret_path=D:\\private'],
            },
          }],
        },
      },
    } as unknown as ChatMessage)
    expect(rejected?.outputSummary).not.toHaveProperty('windowsErrorCode')
    expect(rejected?.outputSummary).not.toHaveProperty('setupIssueCodes')
  })

  it('replays only the strict approval evidence projection in outputSummary', () => {
    const approvalEvidence = {
      schemaVersion: HBS_COMMAND_APPROVAL_EVIDENCE_SCHEMA_VERSION,
      source: 'independent_reviewer',
      authorizationPath: 'reviewer',
      outcome: 'allow',
      grantScope: 'once',
      riskLevel: 'low',
      userAuthorization: 'high',
      authorizationDisposition: 'not_explicitly_denied',
      attemptCount: 1,
      requestIdHash: `sha256:${'a'.repeat(64)}`,
      decisionDigest: `sha256:${'b'.repeat(64)}`,
      reasonCode: HBS_COMMAND_REVIEWER_APPROVAL_REASON_CODE,
      safeSummary: HBS_COMMAND_REVIEWER_APPROVAL_SAFE_SUMMARY,
    }
    const buildMessage = (evidence: unknown) => ({
      id: 'assistant-approval-evidence',
      role: 'assistant',
      content: '',
      meta: {
        runtimeCapabilityChain: {
          items: [{
            id: 'execution-approved',
            capabilityId: 'runtime.command.execute',
            capabilityName: 'run_command',
            status: 'completed',
            ok: true,
            outputSummary: {
              toolName: 'run_command',
              status: 'completed',
              approvalEvidence: evidence,
            },
          }],
        },
      },
    } as unknown as ChatMessage)

    expect(getRuntimeCapabilityChainItems(
      JSON.parse(JSON.stringify(buildMessage(approvalEvidence))),
    )[0]?.outputSummary?.approvalEvidence).toEqual(approvalEvidence)
    expect(getRuntimeCapabilityChainItems(buildMessage({
      ...approvalEvidence,
      rationale: 'raw Reviewer response with token',
    }))[0]?.outputSummary).not.toHaveProperty('approvalEvidence')
  })
})

describe('MCP runtime capability registry stable catalog boundary', () => {
  function tool(index: number): McpDiscoveredItem {
    return {
      name: `tool-${index}`,
      description: `Tool ${index}`,
      inputSchema: { type: 'object', properties: {} },
    }
  }

  function metadata(discoveredTools: McpDiscoveredItem[]): McpServerInspectionMetadata {
    return {
      checkedAt: '2026-08-21T00:00:00.000Z',
      ok: true,
      status: 'ok',
      durationMs: 1,
      discoveredTools,
      discoveredResources: [],
      discoveredPrompts: [],
      errors: [],
    }
  }

  const asset: McpServerAsset = {
    id: 'mcp.registry-parity',
    kind: 'mcp-server',
    schemaVersion: 1,
    version: '1.0.0',
    name: 'Registry parity',
    source: 'local',
    scope: 'workspace',
    enabled: true,
    transport: 'http',
    url: 'https://mcp.example.test',
  }

  it('keeps distinct raw tool names distinct and retains their reverse routing identity', () => {
    const names = ['a b', 'a_b', 'a:b', 'a%3Ab', 'a\\nb', 'a\nb', '\ud800']
    const capabilities = projectEnvironmentMcpRuntimeCapabilities({
      asset,
      manifestPath: 'installed/mcp.json',
      inspection: metadata(names.map((name) => ({ name, inputSchema: { type: 'object' } }))),
    })
    expect(new Set(capabilities.map((item) => item.id)).size).toBe(names.length)
    expect(capabilities.map((item) => item.name)).toEqual(names)
    expect(capabilities.every((item) => item.sourceRef.id === asset.id)).toBe(true)
  })

  it('does not project retired SSE assets as executable MCP tools', () => {
    const capabilities = projectEnvironmentMcpRuntimeCapabilities({
      asset: { ...asset, transport: 'sse' },
      manifestPath: 'old/mcp.json',
      inspection: metadata([tool(0)]),
    })
    expect(capabilities[0].audit.executable).toBe(false)
  })

  it('retains protocol schemas and vendor fields through persisted discovery projection', () => {
    const declared = { ...tool(0), outputSchema: { anyOf: [{ type: 'null' }, { type: 'array' }] }, _meta: { vendor: { revision: 2 } }, annotations: { readOnlyHint: true, title: 'Query' } }
    const input = {
      ...metadata([declared]),
      discoveredResources: [{ name: 'doc', uri: 'doc://one', mimeType: 'text/plain' }],
      discoveredPrompts: [{ name: 'review', arguments: [{ name: 'subject', required: true }] }],
    }
    expect(normalizeMcpInspectionMetadata(input)).toMatchObject({
      discoveredTools: [declared],
      discoveredResources: input.discoveredResources,
      discoveredPrompts: input.discoveredPrompts,
    })
  })

  it.each([2_048, 2_049, 4_096])('preserves %i discovered tools through persisted model projection', (count) => {
    const input = metadata(Array.from({ length: count }, (_value, index) => tool(index)))
    const normalized = normalizeMcpInspectionMetadata(JSON.parse(JSON.stringify(input)))!
    expect(normalized.discoveredTools).toHaveLength(count)
    const projected = projectEnvironmentMcpRuntimeCapabilities({ asset, manifestPath: 'installed/mcp.json', inspection: normalized })
    expect(projected).toHaveLength(count)
    expect(projected.every((entry) => entry.audit.executable)).toBe(true)
    expect(projected.at(-1)?.name).toBe(`tool-${count - 1}`)
  })

  it('retains valid persisted entries and incomplete diagnostics without authorizing failed initialization', () => {
    const input = { ...metadata([tool(0), tool(1)]), discoveredTools: [tool(0), null, { name: 'bad', inputSchema: [] }, tool(1)] }
    const normalized = normalizeMcpInspectionMetadata(input)!
    expect(normalized).toMatchObject({
      ok: false,
      status: 'capability_failed',
      discoveredTools: [tool(0), tool(1)],
      errors: [
        'tools/list incomplete: invalid persisted item 2',
        'tools/list incomplete: invalid persisted item 3',
      ],
    })
    const projected = projectEnvironmentMcpRuntimeCapabilities({ asset, manifestPath: 'installed/mcp.json', inspection: normalized })
    expect(projected.map((entry) => entry.audit)).toEqual([0, 1].map(() => expect.objectContaining({ executable: true, warnings: normalized.errors })))
    for (const status of ['startup_failed', 'initialize_failed', 'timeout'] as const) {
      expect(projectEnvironmentMcpRuntimeCapabilities({ asset, manifestPath: 'installed/mcp.json', inspection: { ...normalized, status } })
        .every((entry) => !entry.audit.executable)).toBe(true)
    }
  })

  it('preserves long raw names, descriptions, and schemas into executable projection', () => {
    let nested: Record<string, unknown> = { type: 'string' }
    for (let index = 0; index < 32; index += 1) nested = { nested }
    const inputSchema = {
      type: 'object',
      description: 's'.repeat(600 * 1024),
      properties: { value: nested },
    }
    const rawTool = { name: `raw-${'n'.repeat(600)}`, description: 'd'.repeat(5_000), inputSchema }
    const normalized = normalizeMcpInspectionMetadata(metadata([rawTool]))

    expect(normalized).not.toBeNull()
    expect(normalized?.discoveredTools[0]).toMatchObject({ name: rawTool.name, description: rawTool.description })
    expect(normalized?.discoveredTools[0]?.inputSchema).toBe(inputSchema)

    const capabilities = projectEnvironmentMcpRuntimeCapabilities({
      asset,
      manifestPath: 'D:\\workspace\\mcp.json',
      inspection: normalized!,
    })
    expect(capabilities).toHaveLength(1)
    expect(capabilities[0]).toMatchObject({
      name: rawTool.name,
      inputSchema,
      audit: { executable: true, state: 'ready' },
    })
  })

  it('does not reject the full snapshot solely because raw tool names repeat', () => {
    const duplicate = tool(1)
    const normalized = normalizeMcpInspectionMetadata(metadata([duplicate, duplicate]))
    expect(normalized?.discoveredTools.map((item) => item.name)).toEqual([duplicate.name, duplicate.name])
  })

  it('does not reject capability metadata because identity, errors, or stderr exceed HBS display caps', () => {
    const input = {
      ...metadata([tool(1)]),
      protocolVersion: 'p'.repeat(256),
      instructions: '{"resource":"docs://guide"}\n' + 'i'.repeat(80_000),
      serverInfo: { name: 'n'.repeat(600), version: 'v'.repeat(256) },
      errors: Array.from({ length: 65 }, (_value, index) => `error-${index}-${'e'.repeat(1_024)}`),
      lastError: 'l'.repeat(2_048),
      stderr: 's'.repeat(6_000),
    }

    const normalized = normalizeMcpInspectionMetadata(input)
    expect(normalized).not.toBeNull()
    expect(normalized).toMatchObject({
      protocolVersion: input.protocolVersion,
      instructions: input.instructions,
      serverInfo: input.serverInfo,
      errors: input.errors,
      lastError: input.lastError,
      stderr: input.stderr,
    })
    expect(normalized?.errors).not.toBe(input.errors)
    expect(Object.isFrozen(input.errors)).toBe(false)
  })

  it('keeps task-only operations out of the model catalog when a plugin MCP service is also mounted', () => {
    const capabilities = projectEnvironmentMcpRuntimeCapabilities({
      asset: { ...asset, metadata: { backgroundOperations: ['tool-2'] } },
      manifestPath: 'package/mcp.json',
      inspection: metadata([tool(1), tool(2), tool(3)]),
    })
    expect(capabilities.map((item) => item.name)).toEqual(['tool-1', 'tool-3'])
  })
})

describe('tool result taxonomy and model projection', () => {
  function pathNotFoundResult(): RuntimeCapabilityExecutionResult {
    return {
      ok: false,
      status: 'failed',
      capabilityId: 'runtime.workspace.file_read',
      capabilityName: 'file_read',
      startedAt: '2026-08-09T00:00:00.000Z',
      completedAt: '2026-08-09T00:00:00.001Z',
      durationMs: 1,
      output: {
        ok: false,
        toolName: 'file_read',
        error: { code: 'path_not_found', message: 'File not found: books/missing.txt' },
      },
      auditEvents: [],
    }
  }

  it.each([
    ['web_fetch_rate_limited', true, 'failed_retryable', 'retry_different_args'],
    ['web_fetch_no_readable_content', false, 'requires_observation', 'observe'],
    ['web_fetch_http_error', false, 'failed_terminal', 'stop'],
  ] as const)('keeps %s status and retryability consistent even with a generic retryable receipt', (reasonCode, retryable, status, nextAction) => {
    const result = {
      ...pathNotFoundResult(),
      capabilityName: 'web_fetch',
      output: { toolName: 'web_fetch', data: { status: 'failed', reasonCode, retryable, message: 'Read the actual recovery information.' } },
    }
    const projected = projectToolResultForModel({
      kind: 'runtime-capability',
      result,
      harnessResult: { id: 'result', hostToolIntentRef: 'intent', status: 'failed', executed: true, retryable: true, userActionRequired: false, source: 'runtime-capability' },
    })
    expect(projected).toMatchObject({ status, retryable, nextAction: { kind: nextAction } })
  })

  it.each(['web_fetch_cursor_invalid', 'web_fetch_snapshot_unavailable', 'web_fetch_snapshot_url_mismatch'])('keeps %s correctable without disabling web_fetch', (reasonCode) => {
    const result = {
      ...pathNotFoundResult(),
      capabilityName: 'web_fetch',
      output: { toolName: 'web_fetch', data: { status: 'failed', reasonCode, message: 'Fetch the URL without a cursor to capture a new version.' } },
    }
    expect(projectToolResultForModel({ kind: 'runtime-capability', result })).toMatchObject({
      status: 'failed_retryable',
      reason: { code: reasonCode, safeSummary: expect.stringContaining('without a cursor') },
      nextAction: { kind: 'retry_different_args' },
    })
  })

  it.each(['text_match_not_found', 'text_multiple_matches'] as const)('keeps %s as an argument correction with its specific cause', (kind) => {
    const policy = createRuntimeRecoveryPolicy({
      code: 'edit_argument_error',
      kind,
      scope: 'filesystem',
      severity: 'warning',
      retryable: true,
      action: 'refine_file_edit_then_retry',
      title: 'File edit did not apply',
      summary: 'Text to replace did not uniquely match edits[0].',
      modelInstruction: 'Correct edits[0].old_string using exact current file text.',
    })
    const result = {
      ...pathNotFoundResult(),
      capabilityName: 'file_edit',
      recoveryPolicy: policy,
      output: { ok: false, toolName: 'file_edit', data: { reasonCode: policy.code } },
    }
    expect(projectToolResultForModel({ kind: 'runtime-capability', result })).toMatchObject({
      status: 'failed_retryable',
      retryable: true,
      userActionRequired: false,
      reason: { kind, title: policy.title, safeSummary: policy.summary },
      nextAction: { kind: 'retry_different_args', instruction: policy.modelInstruction },
    })
    const observation = { ...result, recoveryPolicy: { ...policy, kind: 'workspace_file_observation_required' as const } }
    expect(projectToolResultForModel({ kind: 'runtime-capability', result: observation })).toMatchObject({
      status: 'requires_observation',
      nextAction: { kind: 'observe' },
    })
  })

  it('allows correcting a command permission argument without weakening actual denials', () => {
    const result: RuntimeCapabilityExecutionResult = {
      ...pathNotFoundResult(),
      capabilityName: 'run_command',
      runtimeDecision: { toolName: 'run_command', outcome: 'unavailable', reasonCode: 'hbs_command_approval_policy_mismatch' },
      output: { toolName: 'run_command', data: { status: 'unavailable', reasonCode: 'hbs_command_approval_policy_mismatch', message: 'Permission arguments are not allowed under policy never.' } },
    }
    expect(projectToolResultForModel({ kind: 'runtime-capability', result })).toMatchObject({
      status: 'failed_retryable', retryable: true, userActionRequired: false, nextAction: { kind: 'retry_different_args' },
    })
    const denied = { ...result, status: 'blocked' as const, output: { toolName: 'run_command', data: { status: 'blocked', reasonCode: 'hbs_command_approval_denied' } } }
    expect(projectToolResultForModel({ kind: 'runtime-capability', result: denied })).toMatchObject({ status: 'blocked', nextAction: { kind: 'stop' } })
    const unavailable = { ...result, output: { toolName: 'run_command', data: { status: 'unavailable', reasonCode: 'sandbox_backend_unavailable' } } }
    expect(projectToolResultForModel({ kind: 'runtime-capability', result: unavailable })).toMatchObject({ status: 'unavailable', nextAction: { kind: 'stop' } })
  })

  it('keeps a missing path as a model-correctable failure without recovery policy state', () => {
    const result = pathNotFoundResult()
    expect(classifyRuntimeCapabilityResult(result)).toBe('failed_retryable')
    expect(projectToolResultForModel({ kind: 'runtime-capability', result })).toMatchObject({
      status: 'failed_retryable',
      retryable: true,
      userActionRequired: false,
      reason: { code: 'path_not_found', safeSummary: 'File not found: books/missing.txt' },
      nextAction: { kind: 'retry_different_args' },
    })
  })

  it('never emits retryable:true alongside failed_terminal or stop for terminal upstream protocol errors', () => {
    const policy = createRuntimeRecoveryPolicy({
      code: 'upstream_protocol_error',
      kind: 'provider_error',
      scope: 'tool',
      severity: 'error',
      retryable: false,
      action: 'stop',
      title: 'transcribe_media failed',
      summary: 'HTTP 400: Unsupported media format',
      modelInstruction: 'Do not retry transcribe_media with unchanged media.',
    })
    const result: RuntimeCapabilityExecutionResult = {
      ...pathNotFoundResult(),
      capabilityId: 'builtin:modality:transcribe_media',
      capabilityName: 'transcribe_media',
      recoveryPolicy: policy,
      output: { ok: false, toolName: 'transcribe_media', data: { status: 'failed', reasonCode: 'upstream_protocol_error', retryable: false } },
    }

    for (const candidate of [result, { ...result, recoveryPolicy: undefined }]) {
      const projected = projectToolResultForModel({
        kind: 'runtime-capability',
        result: candidate,
        harnessResult: { id: 'result', hostToolIntentRef: 'intent', status: 'failed', executed: true, retryable: true, userActionRequired: false, source: 'runtime-capability' },
      })
      expect(projected).toMatchObject({ status: 'failed_terminal', retryable: false, nextAction: { kind: 'stop' } })
    }
  })
})

describe('tool call display channel and web source URL projection', () => {
  const icon = 'data:image/png;base64,AAAA'
  const searchOutput = (rows: unknown[]) => ({ toolName: 'web_search', data: { results: rows } })

  it('accepts bounded Host MCP identity alongside other projections and ignores spoofed output', () => {
    const mcp = { serverId: 'code-index', serverName: 'Codegraph', toolName: 'codegraph_explore' }
    const source = 'web-search-source:aaaa1111'
    const output = searchOutput([{ sourceId: source, favicon: icon }])
    const final = buildToolCallDisplayJson(output, { mcp })
    expect(readToolCallMcpDisplay(final)).toEqual(mcp)
    expect(readToolCallSourceIcons(final).get(source)).toBe(icon)
    expect(readToolCallMcpDisplay(buildToolCallDisplayJson({ data: { mcp } }))).toBeUndefined()
    const merged = mergeToolCallDisplayJson(buildToolCallDisplayJson(undefined, { mcp }), buildToolCallDisplayJson(output))
    expect(merged).toBe(projectToolCallDisplayJson(final))
    for (const key of Object.keys(mcp)) {
      for (const invalid of [' ', 'embedded\nline', 'x'.repeat(513), null, 42]) {
        expect(readToolCallMcpDisplay({ mcp: { ...mcp, [key]: invalid } })).toBeUndefined()
      }
    }
  })

  it('retains Host-issued memory purpose and ignores a marker in arbitrary tool output', () => {
    const projectMemory = { workspacePath: 'D:\\project', relativePath: PROJECT_MEMORY_RELATIVE_PATH, operation: 'read', sourceVersion: 'sha256:source' } as const
    const output = { toolName: 'file_read', data: { path: PROJECT_MEMORY_RELATIVE_PATH, projectMemory } }
    expect(buildToolCallDisplayJson(output)).toBeUndefined()
    const display = buildToolCallDisplayJson(output, { projectMemory })
    expect(readToolCallProjectMemory(readToolCallDisplayJsonFromMetadata({ [TOOL_CALL_DISPLAY_METADATA_KEY]: display }))).toEqual(projectMemory)
    expect(readToolCallProjectMemory(JSON.stringify({ projectMemory: { ...projectMemory, relativePath: '../MEMORY.md' } }))).toBeUndefined()
    expect(readToolCallProjectMemory(JSON.stringify({ projectMemory: { ...projectMemory, operation: 'execute' } }))).toBeUndefined()
  })

  it('retains exact browser page identity through persistence without depending on a hashed MCP tool name', () => {
    const target = { engine: 'headless', sessionId: 'child', connectionId: 'connection-1', tabId: 'page-1' }
    const json = buildToolCallDisplayJson({ toolName: 'browser_click', data: { result: { _meta: { 'hbs.browser': { ...target, activeTabId: 'page-2', controlledTabId: 'page-1' } } } } })
    const reloaded = readToolCallDisplayJsonFromMetadata({ [TOOL_CALL_DISPLAY_METADATA_KEY]: json })
    expect(readToolCallBrowserDisplay(reloaded)).toEqual({ action: 'browser_click', pages: [target] })
    expect(readToolCallBrowserDisplay(buildToolCallDisplayJson({ toolName: 'browser', data: { action: 'click', tabId: 'native-1' } }))).toEqual({ action: 'click', pages: [{ engine: 'embedded', tabId: 'native-1' }] })
  })

  it('extracts embedded favicons for web_search and web_fetch while rejecting empty, remote, or malformed payloads', () => {
    const searchJson = buildToolCallDisplayJson(searchOutput([
      { sourceId: 'web-search-source:aaaa1111', url: 'https://a.example.com', favicon: icon },
      { sourceId: 'web-search-source:bbbb2222', url: 'https://b.example.com' },
    ]))
    expect(new Map(readToolCallSourceIcons(searchJson))).toEqual(new Map([['web-search-source:aaaa1111', icon]]))
    expect(readToolCallDisplayJsonFromMetadata({ reasonCode: 'ok', [TOOL_CALL_DISPLAY_METADATA_KEY]: searchJson })).toBe(searchJson)
    expect(readToolCallDisplayJsonFromMetadata({ reasonCode: 'ok' })).toBeUndefined()
    expect(readToolCallDisplayJsonFromMetadata(undefined)).toBeUndefined()

    const fetchJson = buildToolCallDisplayJson({ toolName: 'web_fetch', data: { sourceId: 'web-source:cccc3333', favicon: icon } })
    expect(readToolCallSourceIcons(fetchJson).get('web-source:cccc3333')).toBe(icon)

    expect(buildToolCallDisplayJson(searchOutput([{ sourceId: 'web-search-source:aaaa1111' }]))).toBeUndefined()
    expect(buildToolCallDisplayJson({ toolName: 'file_read', data: { path: 'a.ts' } })).toBeUndefined()
    expect(buildToolCallDisplayJson(undefined)).toBeUndefined()
    expect(buildToolCallDisplayJson(searchOutput([{ sourceId: 'web-search-source:aaaa1111', favicon: 'https://cdn.example.com/a.png' }]))).toBeUndefined()

    expect(projectToolCallDisplayJson(JSON.stringify({ sourceIcons: { 'javascript:alert(1)': icon, '../../etc': icon } }))).toBeUndefined()
    expect(projectToolCallDisplayJson('not json')).toBeUndefined()
    expect(projectToolCallDisplayJson(JSON.stringify({ other: 1 }))).toBeUndefined()
    expect(projectToolCallDisplayJson(undefined)).toBeUndefined()
    expect(readToolCallSourceIcons(undefined).size).toBe(0)
    expect(readToolCallSourceIcons('{}').size).toBe(0)

    const many = Object.fromEntries(
      Array.from({ length: TOOL_CALL_DISPLAY_MAX_ICONS + 8 }, (_, index) => [`web-search-source:${String(index).padStart(8, '0')}`, icon]),
    )
    const projected = projectToolCallDisplayJson(JSON.stringify({ sourceIcons: many }))
    expect(readToolCallSourceIcons(projected).size).toBe(TOOL_CALL_DISPLAY_MAX_ICONS)
  })

  it('keeps ordinary web source query parameters usable while redacting credentials and rejecting non-http schemes', () => {
    expect(projectWebSourceUrl('https://docs.example/page?version=2&language=zh#quick-start')).toBe('https://docs.example/page?version=2&language=zh#quick-start')
    expect(projectWebSourceUrl('https://search.example/?q=hello%20world')).toBe('https://search.example/?q=hello%20world')
    const publicUrl = 'https://example.com/?postcode=SW1A&zipcode=10001&source_code=example&author=Alice&token_count=42'
    expect(projectWebSourceUrl(publicUrl)).toBe(publicUrl)

    for (const url of [
      'https://example.com/?api_key=private-value',
      'https://example.com/?redirect=https%3A%2F%2Fother.example%2F%3Faccess_token%3Dprivate-value',
      'https://example.com/?credential=private-value',
      'https://example.com/?client_secret=private-value',
      'https://example.com/?refreshToken=private-value',
      'https://example.com/?clientSecret=private-value',
      'https://example.com/?x-amz-security-token=private-value',
      'https://example.com/?authorization_code=private-value',
      'https://user:private-value@example.com/',
      'https://example.com/#access_token=private-value',
    ]) {
      const projected = projectWebSourceUrl(url)!
      expect(projected).not.toContain('private-value')
      expect(isRedactedWebSourceUrl(projected)).toBe(true)
    }

    expect(projectWebSourceUrl('file:///private/file')).toBeUndefined()
    expect(projectWebSourceUrl('javascript:alert(1)')).toBeUndefined()
    expect(isRedactedWebSourceUrl('https://example.com/page?%5Bredacted%5D')).toBe(true)
    expect(isRedactedWebSourceUrl('https://example.com/page?q=%5Bredacted%5D')).toBe(false)
  })
})
