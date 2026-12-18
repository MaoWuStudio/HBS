// SPDX-License-Identifier: MPL-2.0
import Anthropic from '@anthropic-ai/sdk'
import { cloneFrozenJsonValue as coreClone, isJsonObject as coreIsObject } from '@hongbaoshu/harness-core'
import { describe, expect, it, vi } from 'vitest'

import {
  HBS_COMMAND_APPROVAL_EVIDENCE_SCHEMA_VERSION,
  HBS_COMMAND_REVIEWER_APPROVAL_REASON_CODE,
  HBS_COMMAND_REVIEWER_APPROVAL_SAFE_SUMMARY,
} from '../permissions/commandApprovalEvidence'
import { normalizeProviderMessageMetadata } from './messageMetadata'
import {
  extractProviderContextWindowOverflowEvidence,
  isProviderContextWindowExceeded,
} from './provider-context-window-error'
import {
  FLEX_STREAM_IDLE_TIMEOUT_MIN_MS,
  ProviderStreamIdleTimeoutError,
  resolveProviderStreamIdleTimeoutMs,
  withProviderStreamIdleTimeout,
  type ProviderStreamIdleTimers,
} from './provider-stream-idle-timeout'
import {
  normalizeProviderActivities,
  normalizeProviderActivity,
  normalizeProviderReportedUsage,
} from './providerActivity'
import { cloneFrozenJsonValue, isJsonObject, type JsonObject } from './providerContinuationJson'
import {
  buildRuntimeCapabilityModelVisibleResult,
  parseRuntimeCapabilityModelVisibleResult,
  projectRuntimeCapabilityResultToSyntheticToolCall,
} from './runtimeCapabilityResultTranscript'

describe('Provider context window error classification', () => {
  it('recognizes explicit machine-readable overflow codes', () => {
    expect(isProviderContextWindowExceeded({
      status: 400,
      error: {
        code: 'context_length_exceeded',
        message: 'This model maximum context length was exceeded.',
      },
    })).toBe(true)
    expect(isProviderContextWindowExceeded({
      status: 400,
      error: { type: 'model_context_window_exceeded' },
    })).toBe(true)
  })

  it('uses only narrow message rules selected by an explicit Provider adapter', () => {
    expect(isProviderContextWindowExceeded(Object.assign(
      new Error('prompt is too long: 210000 tokens > 200000 maximum'),
      { status: 400 },
    ), 'anthropic-messages')).toBe(true)
    expect(isProviderContextWindowExceeded(Object.assign(
      new Error('400 The input token count (1196265) exceeds the maximum number of tokens allowed (1048575).'),
      { status: 400, error: { code: 400, message: 'The input token count (1196265) exceeds the maximum number of tokens allowed (1048575).', status: 'INVALID_ARGUMENT' } },
    ), 'google-openai-compatible')).toBe(true)
    expect(isProviderContextWindowExceeded({
      status: 400,
      message: 'Input token count (1,196,265) exceeds the maximum number of tokens (1,048,575)',
    }, 'google-openai-compatible')).toBe(true)
    expect(isProviderContextWindowExceeded({
      errorMessage: 'Your input exceeds the context window of this model.',
    }, 'openai-codex')).toBe(true)
    expect(isProviderContextWindowExceeded(
      'Your input exceeds the context window of this model.',
      'openai-codex',
    )).toBe(true)
    expect(isProviderContextWindowExceeded(
      'Your input exceeds the context window of this model.',
    )).toBe(false)
  })

  it.each([
    'The input token count (1196265) exceeds the maximum number of tokens allowed (1048575)',
    "This model's maximum prompt length is 131072 but the request contains 537812 tokens",
    'Please reduce the length of the messages or completion',
    'The request exceeds the available context size, try increasing it',
    'Tokens to keep from the initial prompt is greater than the context length',
    'Your request exceeded model token limit: 131072 (requested: 200000)',
  ])('does not guess from unstructured provider wording: %s', (message) => {
    expect(isProviderContextWindowExceeded({ status: 400, message }, 'openai-compatible'))
      .toBe(false)
  })

  it('does not misclassify output limits or unrelated failures', () => {
    expect(isProviderContextWindowExceeded({ status: 400, message: 'max_tokens must be less than 16384' })).toBe(false)
    expect(isProviderContextWindowExceeded({ status: 500, message: 'request too large' })).toBe(false)
    expect(isProviderContextWindowExceeded({ status: 400, message: 'Rate limit exceeded: too many requests' })).toBe(false)
  })

  it('extracts bounded numeric evidence from structured fields and adapter-confirmed strict messages', () => {
    const evidence = extractProviderContextWindowOverflowEvidence({
      status: 400,
      error: {
        code: 'context_length_exceeded',
        maxContextTokens: 131_072,
        requestedTokens: 140_000,
        message: 'sensitive provider detail',
      },
    }, 'openai-compatible')
    expect(evidence).toEqual({
      schemaVersion: 1,
      adapter: 'openai-compatible',
      evidenceKind: 'structured_field',
      limitKind: 'total',
      maximumTokens: 131_072,
      requestedTokens: 140_000,
    })
    expect(evidence).not.toHaveProperty('message')
    expect(evidence).not.toHaveProperty('error')

    expect(extractProviderContextWindowOverflowEvidence({
      status: 422,
      code: 'input_too_long',
      details: { max_input_tokens: '200,000', prompt_tokens: '210,000' },
    }, 'anthropic-messages')).toEqual({
      schemaVersion: 1,
      adapter: 'anthropic-messages',
      evidenceKind: 'structured_field',
      limitKind: 'input',
      maximumTokens: 200_000,
      requestedTokens: 210_000,
    })

    expect(extractProviderContextWindowOverflowEvidence(Object.assign(
      new Error('prompt is too long: 210000 tokens > 200000 maximum'),
      { status: 400 },
    ), 'anthropic-messages')).toEqual({
      schemaVersion: 1,
      adapter: 'anthropic-messages',
      evidenceKind: 'strict_message',
      limitKind: 'input',
      maximumTokens: 200_000,
      requestedTokens: 210_000,
    })

    expect(extractProviderContextWindowOverflowEvidence(Object.assign(
      new Error('400 The input token count (1196265) exceeds the maximum number of tokens allowed (1048575).'),
      { status: 400, error: { code: 400, status: 'INVALID_ARGUMENT', message: 'The input token count (1196265) exceeds the maximum number of tokens allowed (1048575).' } },
    ), 'google-openai-compatible')).toEqual({
      schemaVersion: 1,
      adapter: 'google-openai-compatible',
      evidenceKind: 'strict_message',
      limitKind: 'input',
      maximumTokens: 1_048_575,
      requestedTokens: 1_196_265,
    })

    const msg = 'The input token count (140000) exceeds the maximum number of tokens allowed (131072)'
    expect(extractProviderContextWindowOverflowEvidence({
      status: 400,
      code: 'context_length_exceeded',
      message: msg,
    }, 'openai-compatible')).toMatchObject({
      evidenceKind: 'strict_message',
      limitKind: 'input',
      maximumTokens: 131_072,
      requestedTokens: 140_000,
    })
    expect(extractProviderContextWindowOverflowEvidence({ status: 400, message: msg }, 'openai-compatible')).toBeUndefined()
  })

  it.each([
    { code: 'context_length_exceeded', maxContextTokens: 131_072, requestedTokens: 131_072 },
    { code: 'context_length_exceeded', maxContextTokens: Number.MAX_SAFE_INTEGER + 1, requestedTokens: Number.MAX_SAFE_INTEGER + 3 },
    { code: 'rate_limit_exceeded', maxContextTokens: 131_072, requestedTokens: 140_000 },
  ])('rejects invalid or unconfirmed numeric claims: %o', (error) => {
    expect(extractProviderContextWindowOverflowEvidence({ status: 400, ...error }, 'xai-responses')).toBeUndefined()
  })

  it('recognizes Gemini input overflow and rejects structured maximums not exceeded by requested count', () => {
    expect(isProviderContextWindowExceeded({
      status: 400,
      error: {
        code: 400,
        message: 'The input token count (1196265) exceeds the maximum number of tokens allowed (1048575).',
        status: 'INVALID_ARGUMENT',
      },
    }, 'google-generate-content')).toBe(true)
    expect(extractProviderContextWindowOverflowEvidence({
      status: 400,
      message: 'The input token count (1196265) exceeds the maximum number of tokens allowed (1048575).',
    }, 'google-generate-content')).toMatchObject({
      adapter: 'google-generate-content',
      maximumTokens: 1_048_575,
      requestedTokens: 1_196_265,
    })
    expect(extractProviderContextWindowOverflowEvidence({
      status: 400,
      code: 'context_length_exceeded',
      maxContextTokens: 131_072,
      message: 'The input token count (120000) exceeds the maximum number of tokens allowed (131072)',
    }, 'openai-compatible')).toBeUndefined()
  })

  it('detects and extracts overflow evidence from real @anthropic-ai/sdk BadRequestError instances', () => {
    const err = Anthropic.APIError.generate(
      400,
      { type: 'error', error: { type: 'invalid_request_error', message: 'prompt is too long: 210000 tokens > 200000 maximum' }, request_id: 'req_test' },
      undefined,
      new Headers(),
    )
    expect(isProviderContextWindowExceeded(err, 'anthropic-messages')).toBe(true)
    expect(extractProviderContextWindowOverflowEvidence(err, 'anthropic-messages')).toEqual({
      schemaVersion: 1,
      adapter: 'anthropic-messages',
      evidenceKind: 'strict_message',
      limitKind: 'input',
      maximumTokens: 200_000,
      requestedTokens: 210_000,
    })

    const unrelated = Anthropic.APIError.generate(
      400,
      { type: 'error', error: { type: 'invalid_request_error', message: 'max_tokens must be less than 16384' }, request_id: 'req_other' },
      undefined,
      new Headers(),
    )
    expect(isProviderContextWindowExceeded(unrelated, 'anthropic-messages')).toBe(false)
    expect(extractProviderContextWindowOverflowEvidence(unrelated, 'anthropic-messages')).toBeUndefined()

    const nested = Anthropic.APIError.generate(
      400,
      {
        type: 'error',
        error: {
          type: 'invalid_request_error',
          message: 'Prompt exceeded context window.',
          details: { error_code: 'prompt_too_long', max_input_tokens: 200_000, input_tokens: 215_000 },
        },
        request_id: 'req_nested',
      },
      undefined,
      new Headers(),
    )
    expect(isProviderContextWindowExceeded(nested, 'anthropic-messages')).toBe(true)
    expect(extractProviderContextWindowOverflowEvidence(nested, 'anthropic-messages')).toEqual({
      schemaVersion: 1,
      adapter: 'anthropic-messages',
      evidenceKind: 'structured_field',
      limitKind: 'input',
      maximumTokens: 200_000,
      requestedTokens: 215_000,
    })
  })

  it.each([
    'input length and `max_tokens` exceed context limit: 187254 + 16384 > 200000, decrease input length or `max_tokens` and try again',
    'input length and max_tokens exceed context limit: 187,254 + 16,384 > 200,000',
  ])('classifies Anthropic combined input + max_tokens overflow message: %s', (message) => {
    const err = Anthropic.APIError.generate(
      400,
      { type: 'error', error: { type: 'invalid_request_error', message }, request_id: 'req_combined' },
      undefined,
      new Headers(),
    )
    expect(isProviderContextWindowExceeded(err, 'anthropic-messages')).toBe(true)
    expect(extractProviderContextWindowOverflowEvidence(err, 'anthropic-messages')).toEqual({
      schemaVersion: 1,
      adapter: 'anthropic-messages',
      evidenceKind: 'strict_message',
      limitKind: 'total',
      maximumTokens: 200_000,
      requestedTokens: 203_638,
    })
  })
})

describe('runtime capability result transcript', () => {
  const commandResult = {
    schemaVersion: 1,
    type: 'runtime_capability_result',
    source: 'runtime_capability_execution',
    messageId: 'message-1',
    chainItemId: 'chain-1',
    capabilityId: 'builtin:run_command',
    capabilityName: 'run_command',
    status: 'completed',
    ok: true,
    recordedAt: 1,
    resultState: 'content',
    truncated: false,
    contentKind: 'command_output_tail',
    content: '\u001b[31;1mred\u001b[0m',
  } as const

  it('sanitizes command output on build and synthetic tool-call replay', () => {
    const built = buildRuntimeCapabilityModelVisibleResult({
      messageId: 'message-1',
      chainItemId: 'chain-1',
      capabilityId: 'builtin:run_command',
      capabilityName: 'run_command',
      status: 'completed',
      ok: true,
      recordedAt: 1,
      output: { data: { status: 'completed', outputTailPreview: commandResult.content } },
    })
    expect(built.content).toBe('red')

    const parsed = parseRuntimeCapabilityModelVisibleResult(commandResult)
    const synthetic = projectRuntimeCapabilityResultToSyntheticToolCall(commandResult)
    expect(parsed?.content).toBe('red')
    expect(synthetic.name).toBe('exec_command')
    expect(synthetic.arguments).toMatchObject({ capabilityId: 'runtime.command.execute', capabilityName: 'exec_command' })
    expect(synthetic.result).not.toContain('\\u001b')
    expect(JSON.parse(synthetic.result ?? '{}')).toMatchObject({
      capabilityId: 'runtime.command.execute',
      capabilityName: 'exec_command',
      contentKind: 'command_output_tail',
      content: 'red',
    })
  })

  it('preserves only allowlisted Windows sandbox setup diagnostics and safe approval provenance', () => {
    const built = buildRuntimeCapabilityModelVisibleResult({
      messageId: 'message-acl-failure',
      chainItemId: 'chain-acl-failure',
      capabilityId: 'runtime.command.execute',
      capabilityName: 'run_command',
      status: 'unavailable',
      ok: false,
      recordedAt: 2,
      output: {
        data: {
          status: 'unavailable',
          reasonCode: 'runtime_sandbox_acl_refresh_failed',
          windowsErrorCode: 87,
          setupIssueCodes: ['runtime_acl_application_failed', 'acl_provision_failed'],
          rawPath: 'D:\\private\\workspace',
          message: 'must never cross the durable transcript boundary',
        },
      },
    })
    expect(built).toMatchObject({
      resultState: 'content-cleared',
      reasonCode: 'runtime_sandbox_acl_refresh_failed',
      windowsErrorCode: 87,
      setupIssueCodes: ['acl_provision_failed', 'runtime_acl_application_failed'],
    })
    expect(built).not.toHaveProperty('rawPath')
    expect(built).not.toHaveProperty('message')
    expect(parseRuntimeCapabilityModelVisibleResult(built)).toMatchObject({
      windowsErrorCode: 87,
      setupIssueCodes: ['acl_provision_failed', 'runtime_acl_application_failed'],
    })
    const rejected = parseRuntimeCapabilityModelVisibleResult({
      ...built,
      windowsErrorCode: 0,
      setupIssueCodes: ['runtime_acl_application_failed', 'secret_path=D:\\private'],
    })
    expect(rejected).not.toHaveProperty('windowsErrorCode')
    expect(rejected).not.toHaveProperty('setupIssueCodes')

    const approvalEvidence = {
      schemaVersion: HBS_COMMAND_APPROVAL_EVIDENCE_SCHEMA_VERSION,
      source: 'independent_reviewer',
      authorizationPath: 'reviewer',
      outcome: 'allow',
      grantScope: 'once',
      riskLevel: 'medium',
      userAuthorization: 'high',
      authorizationDisposition: 'not_explicitly_denied',
      attemptCount: 2,
      requestIdHash: `sha256:${'a'.repeat(64)}`,
      decisionDigest: `sha256:${'b'.repeat(64)}`,
      reasonCode: HBS_COMMAND_REVIEWER_APPROVAL_REASON_CODE,
      safeSummary: HBS_COMMAND_REVIEWER_APPROVAL_SAFE_SUMMARY,
    }
    const approved = buildRuntimeCapabilityModelVisibleResult({
      messageId: 'message-approved',
      chainItemId: 'chain-approved',
      capabilityId: 'runtime.command.execute',
      capabilityName: 'run_command',
      status: 'completed',
      ok: true,
      recordedAt: 3,
      output: {
        toolName: 'run_command',
        data: {
          status: 'completed',
          outputTailPreview: '(no output)',
          approvalEvidence,
          reviewerRationale: 'Raw rationale with https://example.invalid and token.',
        },
      },
    })
    const replay = parseRuntimeCapabilityModelVisibleResult(JSON.parse(JSON.stringify(approved)))
    const synthetic = projectRuntimeCapabilityResultToSyntheticToolCall(replay)
    expect(replay?.approvalEvidence).toEqual(approvalEvidence)
    expect(JSON.parse(synthetic.result ?? '{}')).toMatchObject({ approvalEvidence })
    expect(synthetic.result).not.toContain('example.invalid')
    expect(synthetic.result).not.toContain('Raw rationale')
  })

  it('recovers clipped grep pages and retains scan coverage across replay', () => {
    const page = { cursor: 'grep:11111111-1111-4111-8111-111111111111', page_size: 1, column_limit: 20 }
    const row = { path: 'a.txt', kind: 'match', line: 4, startColumn: 21, endColumn: 40, lineComplete: false, text: '🧪'.repeat(20) }
    const savedLine = buildRuntimeCapabilityModelVisibleResult({
      ...commandResult,
      capabilityId: 'builtin:search_files',
      capabilityName: 'grep',
      output: {
        data: {
          outputMode: 'content',
          rows: [{ ...row, secret: 'private metadata' }],
          matchCount: 0,
          page,
          nextGrep: { ...page, cursor: 'grep:22222222-2222-4222-8222-222222222222' },
          scanComplete: true,
          skippedCount: 0,
          truncated: true,
        },
      },
    })
    expect(JSON.parse(savedLine.content!)).toEqual([row])
    expect(parseRuntimeCapabilityModelVisibleResult(savedLine, { contentCap: 10 })).toMatchObject({
      outputMode: 'content',
      page,
      matchCount: 0,
      scanComplete: true,
      nextGrep: { ...page, column_limit: 10 },
    })

    const filePage = { cursor: 'grep:11111111-1111-4111-8111-111111111111', page_size: 50 }
    const nextGrep = { cursor: 'grep:22222222-2222-4222-8222-222222222222', page_size: 50 }
    const savedFiles = buildRuntimeCapabilityModelVisibleResult({
      ...commandResult,
      capabilityId: 'builtin:search_files',
      capabilityName: 'search_files',
      output: {
        ok: true,
        data: {
          path: '.',
          pattern: 'x',
          page: filePage,
          nextGrep,
          outputMode: 'files_with_matches',
          matches: ['aaa.txt', 'bbb.txt'],
          fileCount: 2,
          binaryMatchCount: 0,
          scanComplete: false,
          skippedCount: 0,
          truncated: true,
          truncationReason: 'result-limit',
        },
      },
    })
    expect(parseRuntimeCapabilityModelVisibleResult(savedFiles)).toMatchObject({ page: filePage, nextGrep, fileCount: 2, scanComplete: false, scanTruncationReason: 'result-limit' })
    expect(parseRuntimeCapabilityModelVisibleResult(savedFiles, { contentCap: 5 })).toMatchObject({ nextGrep: { ...filePage, page_size: 1 }, truncated: true, scanTruncationReason: 'result-limit' })
    const external = buildRuntimeCapabilityModelVisibleResult({
      ...commandResult,
      capabilityId: 'builtin:search_files',
      capabilityName: 'search_files',
      output: { data: { outputMode: 'count', countUnit: 'lines', counts: [{ path: 'F:/outside.txt', count: 3 }], page: filePage, nextGrep: null, scanComplete: true } },
    })
    expect(external.content).not.toContain('F:/outside.txt')
    expect(external).toMatchObject({ nextGrep: { ...filePage, page_size: 1 }, truncated: true, scanComplete: true })
    const names = buildRuntimeCapabilityModelVisibleResult({
      ...commandResult,
      capabilityId: 'builtin:search_files',
      capabilityName: 'grep',
      output: { data: { outputMode: 'files_with_matches', matches: ['F:/outside.txt', 'kept.txt'], page: filePage, nextGrep: null, scanComplete: true } },
    })
    expect(names).toMatchObject({ content: 'kept.txt', nextGrep: { ...filePage, page_size: 1 }, fileCount: 2, truncated: true })
    expect(parseRuntimeCapabilityModelVisibleResult({ ...savedFiles, nextGrep: { ...nextGrep, cursor: 'glob:invalid' } })).not.toHaveProperty('nextGrep')
  })

  it('replays read windows, counts, directory previews, MCP outputs, and tool errors', () => {
    const version = 'sha256:' + 'a'.repeat(64)
    const replay = (name: string, data: Record<string, unknown>) => {
      const saved = buildRuntimeCapabilityModelVisibleResult({
        ...commandResult,
        capabilityId: 'builtin:' + name,
        capabilityName: name,
        output: { ok: true, data },
      })
      const result = projectRuntimeCapabilityResultToSyntheticToolCall(saved).result
      if (!result) throw new Error('Expected a retained tool result')
      return JSON.parse(result)
    }
    const read = replay('file_read', {
      path: 'x.txt',
      windowed: true,
      sourceVersion: version,
      ranges: [
        { offset: 3, limit: 1, startLine: 3, endLine: 3, content: '3: c', nextRead: { path: 'x.txt', offset: 4, limit: 1, source_version: version } },
        { offset: 1, limit: 1, content: '1: a' },
      ],
    })
    expect(read).toMatchObject({ resultState: 'content', sourceVersion: version })
    expect(JSON.parse(read.content)).toMatchObject([{ content: '3: c', nextRead: { offset: 4, source_version: version } }, { content: '1: a' }])

    const grep = replay('search_files', { outputMode: 'count', countUnit: 'matches', fileCount: 2, counts: [{ path: 'x.txt', count: 3 }, { path: 'data.bin', binary: true }] })
    expect(grep).toMatchObject({ fileCount: 2, countUnit: 'matches' })
    expect(grep).not.toHaveProperty('matchCount')
    expect(JSON.parse(grep.content)).toEqual([{ path: 'x.txt', count: 3 }, { path: 'data.bin', binary: true }])

    expect(replay('glob_files', { preview: 'by_directory', shownTopLevelCount: 1, observedTopLevelCount: 2, matches: [{ path: 'x.txt', basename: 'x.txt', kind: 'file' }], truncated: true }))
      .toMatchObject({ preview: 'by_directory', shownTopLevelCount: 1, observedTopLevelCount: 2, truncated: true })
    expect(replay('glob_files', { preview: 'by_directory', matchCount: 1, truncated: true, matches: [] }).content).toBe('No paths retained in this preview')

    const literalPath = ' x.txt\u00a0'
    expect(JSON.parse(replay('search_files', { outputMode: 'count', countUnit: 'lines', counts: [{ path: literalPath, count: 2 }] }).content)).toEqual([{ path: literalPath, count: 2 }])
    expect(replay('glob_files', { preview: 'by_directory', matches: [{ path: literalPath, basename: literalPath, kind: 'file' }] }).matches).toMatchObject([{ path: literalPath, basename: literalPath }])

    const overLimit = Array.from({ length: 1_005 }, (_, index) => ({ path: 'scope/dir-' + index + '/x.txt', basename: 'x.txt', kind: 'file' }))
    const cappedArchive = replay('glob_files', { path: 'scope', preview: 'by_directory', matches: overLimit, observedTopLevelCount: 1_005, shownTopLevelCount: 1_005 })
    expect(cappedArchive.matches).toHaveLength(1_000)
    expect(cappedArchive).toMatchObject({ truncated: true, observedTopLevelCount: 1_005, shownTopLevelCount: 1_000 })

    const start = { cursor: 'glob:11111111-1111-4111-8111-111111111111', max_results: 80 }
    const next = { cursor: 'glob:22222222-2222-4222-8222-222222222222', max_results: 80 }
    const croppedPage = replay('glob_files', { matches: overLimit, fullList: start, page: start, historyNextGlob: next, nextGlob: null, scanComplete: false, skippedCount: 1, scanLimited: false })
    expect(croppedPage).toMatchObject({ truncated: true, fullList: start, nextGlob: next, scanComplete: false, skippedCount: 1 })
    expect(croppedPage).not.toHaveProperty('historyNextGlob')
    expect(replay('glob_files', { matches: [], fullList: { cursor: '/some/host/path', max_results: 1 }, nextGlob: null })).not.toHaveProperty('fullList')

    const mcpBuilt = buildRuntimeCapabilityModelVisibleResult({
      messageId: 'msg-mcp-1',
      executionId: 'exec-mcp-1',
      capabilityId: 'mcp.demo.lookup',
      capabilityName: 'mcp__demo__lookup',
      status: 'completed',
      ok: true,
      recordedAt: 1,
      output: { content: 'Found 3 matching records for target entity.', items: [{ id: 1 }, { id: 2 }, { id: 3 }] },
    })
    expect(mcpBuilt).toMatchObject({ resultState: 'content', contentKind: 'structured_result' })
    expect(mcpBuilt.content).toContain('Found 3 matching records')

    const errBuilt = buildRuntimeCapabilityModelVisibleResult({
      messageId: 'message-path-error',
      executionId: 'execution-path-error',
      capabilityId: 'runtime.workspace.file_read',
      capabilityName: 'file_read',
      status: 'failed',
      ok: false,
      recordedAt: 1,
      output: { ok: false, error: { code: 'path_not_found', message: 'File not found: books/story.txt' } },
    })
    expect(errBuilt).toMatchObject({
      resultState: 'content',
      contentKind: 'tool_error',
      content: 'File not found: books/story.txt',
      reasonCode: 'path_not_found',
      truncated: false,
    })
    expect(projectRuntimeCapabilityResultToSyntheticToolCall(errBuilt).result).toContain('File not found: books/story.txt')
  })
})

describe('provider stream idle timeout policy and iterator wrapper', () => {
  function manualTimers() {
    let nextId = 0
    const pending = new Map<number, () => void>()
    const timers: ProviderStreamIdleTimers = {
      setTimeout(callback) {
        const id = nextId++
        pending.set(id, callback)
        return id
      },
      clearTimeout(id) { pending.delete(id as number) },
    }
    return {
      timers,
      pending,
      expire() { for (const callback of pending.values()) callback(); pending.clear() },
    }
  }

  it('resolves explicit idle timeout, relaxes flex tier, and ignores invalid values', () => {
    expect(resolveProviderStreamIdleTimeoutMs({})).toBeUndefined()
    expect(resolveProviderStreamIdleTimeoutMs({}, { speedTier: 'flex' })).toBeUndefined()
    expect(resolveProviderStreamIdleTimeoutMs({ streamIdleTimeoutMs: 30_000 })).toBe(30_000)
    expect(resolveProviderStreamIdleTimeoutMs({ streamIdleTimeoutMs: 30_000 }, { speedTier: 'standard' })).toBe(30_000)
    expect(resolveProviderStreamIdleTimeoutMs({ streamIdleTimeoutMs: 30_000 }, { speedTier: 'fast' })).toBe(30_000)
    expect(resolveProviderStreamIdleTimeoutMs({ streamIdleTimeoutMs: 30_000 }, { speedTier: 'ultrafast' })).toBe(30_000)
    expect(resolveProviderStreamIdleTimeoutMs({ streamIdleTimeoutMs: 30_000 }, { speedTier: 'flex' })).toBe(FLEX_STREAM_IDLE_TIMEOUT_MIN_MS)
    expect(resolveProviderStreamIdleTimeoutMs({ streamIdleTimeoutMs: 1_200_000 }, { speedTier: 'flex' })).toBe(1_200_000)
    expect(resolveProviderStreamIdleTimeoutMs({ streamIdleTimeoutMs: 900_001 })).toBe(900_001)
    for (const invalid of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648]) {
      expect(resolveProviderStreamIdleTimeoutMs({ streamIdleTimeoutMs: invalid })).toBeUndefined()
    }
  })

  it('keeps waiting without a timer when unbudgeted, and arms timers only during outstanding upstream reads', async () => {
    const unbudgetedClock = manualTimers()
    let respond!: (result: IteratorResult<string>) => void
    const unbudgeted = { [Symbol.asyncIterator]: () => ({ next: () => new Promise<IteratorResult<string>>(resolve => { respond = resolve }) }) }
    const unbudgetedStream = withProviderStreamIdleTimeout(unbudgeted, { onTimeout: vi.fn(), timers: unbudgetedClock.timers })
    const firstWait = unbudgetedStream.next()
    expect(unbudgetedClock.pending.size).toBe(0)
    respond({ done: false, value: 'later' })
    await expect(firstWait).resolves.toEqual({ done: false, value: 'later' })
    await unbudgetedStream.return(undefined)

    const clock = manualTimers()
    const onTimeout = vi.fn()
    const upstream = {
      async *[Symbol.asyncIterator]() {
        yield 'first'
        await new Promise<never>(() => undefined)
      },
    }
    const stream = withProviderStreamIdleTimeout(upstream, { timeoutMs: 10, onTimeout, timers: clock.timers })
    expect(await stream.next()).toEqual({ done: false, value: 'first' })
    expect(clock.pending.size).toBe(0)
    clock.expire()
    await Promise.resolve()
    expect(onTimeout).not.toHaveBeenCalled()

    const waiting = stream.next()
    const rejection = expect(waiting).rejects.toBeInstanceOf(ProviderStreamIdleTimeoutError)
    expect(clock.pending.size).toBe(1)
    clock.expire()
    await rejection
    expect(onTimeout).toHaveBeenCalledOnce()
    expect(clock.pending.size).toBe(0)
  })

  it('times out a stalled first upstream read and closes its iterator', async () => {
    const clock = manualTimers()
    const onTimeout = vi.fn()
    const close = vi.fn(() => Promise.resolve({ done: true as const, value: undefined }))
    const upstream = { [Symbol.asyncIterator]: () => ({ next: () => new Promise<IteratorResult<string>>(() => undefined), return: close }) }
    const stream = withProviderStreamIdleTimeout(upstream, { timeoutMs: 10, onTimeout, timers: clock.timers })
    const rejection = expect(stream.next()).rejects.toBeInstanceOf(ProviderStreamIdleTimeoutError)
    clock.expire()
    await rejection
    expect(onTimeout).toHaveBeenCalledOnce()
    expect(close).toHaveBeenCalledOnce()
  })

  it.each(['done', 'failure', 'consumer break'])('cleans up on %s without a timeout callback', async mode => {
    const clock = manualTimers()
    const onTimeout = vi.fn()
    const failure = new Error('upstream disconnected')
    const close = vi.fn(() => Promise.resolve({ done: true as const, value: undefined }))
    const upstream = {
      [Symbol.asyncIterator]: () => ({
        next: () => mode === 'failure' ? Promise.reject(failure) : Promise.resolve({ done: mode === 'done', value: 'value' }),
        return: close,
      }),
    }
    const stream = withProviderStreamIdleTimeout(upstream, { timeoutMs: 10, onTimeout, timers: clock.timers })
    if (mode === 'failure') await expect(stream.next()).rejects.toBe(failure)
    else if (mode === 'done') expect((await stream.next()).done).toBe(true)
    else { await stream.next(); await stream.return(undefined) }
    expect(clock.pending.size).toBe(0)
    clock.expire()
    expect(onTimeout).not.toHaveBeenCalled()
    expect(close).toHaveBeenCalledOnce()
  })
})

describe('provider activity projection and continuation JSON compatibility', () => {
  it('keeps remote identity and source evidence while excluding opaque fields and unsolicited icons', () => {
    const source = {
      id: 'sampling:search',
      tool: 'web_search',
      provider: 'xai',
      protocol: 'openai-responses',
      status: 'incomplete',
      declared: false,
      query: 'same query',
      sources: [{ url: 'https://example.com/?token=private', favicon: 'https://tracker.example/favicon.ico' }],
      encrypted_content: 'opaque',
      details: {
        outputIndex: 1,
        evidence: 'observed_without_request_declaration',
        error: { code: 'unavailable', message: 'Unavailable', opaque: 'private' },
        raw: { encrypted_content: 'opaque' },
      },
    }
    const projected = normalizeProviderActivity(source)
    expect(projected).toMatchObject({
      schemaVersion: 1,
      id: source.id,
      declared: false,
      sources: [{ url: 'https://example.com/?[redacted]', openable: false }],
    })
    expect(JSON.stringify(projected)).not.toMatch(/opaque|private|tracker/u)
    expect(normalizeProviderActivity({ ...source, schemaVersion: 2 })).toBeUndefined()
    expect(source.encrypted_content).toBe('opaque')
    expect(normalizeProviderActivities([source, { ...source, status: 'completed' }])).toEqual([
      { ...projected, status: 'completed' },
    ])

    expect(normalizeProviderReportedUsage({ scope: 'request', snapshot: 'final', toolUnits: { web_search: 2 } })).toEqual({
      scope: 'request',
      snapshot: 'final',
      toolUnits: { web_search: 2 },
    })
    const metadata = normalizeProviderMessageMetadata({
      providerHostedActivityCounts: { observed: 3, completed: 1, failed: 1, unfinished: 1 },
      providerReportedUsage: { scope: 'request', snapshot: 'final', cost: { field: 'cost_in_usd_ticks', value: 100, unit: 'usd_ticks', usdPerUnit: 1e-10 } },
      turnOutcome: { status: 'incomplete', reason: 'provider_hosted_activity_incomplete', retryable: true },
      retryCheckpointId: 'sampling-1',
    })
    expect(metadata).toMatchObject({
      providerHostedActivityCounts: { observed: 3 },
      providerReportedUsage: { cost: { value: 100, unit: 'usd_ticks' } },
      retryCheckpointId: 'sampling-1',
    })
    expect(metadata?.providerReportedUsage).not.toHaveProperty('toolUnits')
  })

  it('matches Harness Core JSON cloning and admission rules for shared subtrees, cycles, accessors, and prototypes', () => {
    const child = { signature: 'opaque', values: [null, true, -0] }
    const value: JsonObject = { first: child, second: child, ...JSON.parse('{"__proto__":{"retained":true}}') }
    const frozen = cloneFrozenJsonValue(value)
    expect(frozen).toEqual(coreClone(value))
    expect(isJsonObject(value)).toBe(coreIsObject(value))
    expect(frozen.first).toBe(frozen.second)
    expect(frozen.first).not.toBe(child)
    expect(Object.isFrozen(frozen.first)).toBe(true)
    expect(Object.isFrozen((frozen.first as JsonObject).values)).toBe(true)
    expect(Object.is(((frozen.first as JsonObject).values as number[])[2], -0)).toBe(true)
    expect(Object.hasOwn(frozen, '__proto__')).toBe(true)
    child.signature = 'mutated'
    expect((frozen.first as JsonObject).signature).toBe('opaque')

    const cyclic: Record<string, unknown> = {}
    cyclic.self = cyclic
    const getter = Object.defineProperty({}, 'field', { enumerable: true, get() { throw new Error('must not invoke getter') } })
    const hiddenGetter = Object.defineProperty({ retained: true }, 'field', { enumerable: false, get() { throw new Error('must not invoke getter') } })
    const samples: unknown[] = [
      {},
      Object.create(null),
      { repeated: [{ ok: true }, { ok: true }] },
      hiddenGetter,
      cyclic,
      getter,
      { array: [, 1] },
      { value: Number.NaN },
      { value: Number.POSITIVE_INFINITY },
      { value: undefined },
      { value: 1n },
      { value: () => undefined },
      { value: new Date() },
      Object.create({ inherited: true }),
    ]
    for (const sample of samples) {
      const accepted = coreIsObject(sample)
      expect(isJsonObject(sample)).toBe(accepted)
      if (isJsonObject(sample)) expect(cloneFrozenJsonValue(sample)).toEqual(coreClone(sample))
      else expect(() => cloneFrozenJsonValue(sample as JsonObject)).toThrow(TypeError)
    }
  })
})
