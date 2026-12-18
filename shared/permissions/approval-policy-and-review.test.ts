// SPDX-License-Identifier: MPL-2.0
import { describe, expect, it, vi } from 'vitest'

import {
  classifyHbsCommandApprovalFailure,
  projectHbsCommandApprovalReviewerFailure,
} from '../commands/commandApprovalFailure'
import { projectToolCallDisplayJson, readToolCallApprovalReview, readToolCallSourceIcons } from '../runtime/readback/toolCallDisplay'
import { projectHbsApprovalReview } from './approvalReview'
import { projectApprovalModelUsage, summarizeApprovalUsage, type ApprovalModelUsage } from './approvalReviewUsage'
import {
  HBS_COMMAND_APPROVAL_EVIDENCE_SCHEMA_VERSION,
  HBS_COMMAND_REVIEWER_APPROVAL_REASON_CODE,
  HBS_COMMAND_REVIEWER_APPROVAL_SAFE_SUMMARY,
  HBS_COMMAND_USER_APPROVAL_REASON_CODE,
  HBS_COMMAND_USER_APPROVAL_SAFE_SUMMARY,
  projectHbsCommandApprovalEvidence,
  sameHbsCommandApprovalEvidence,
} from './commandApprovalEvidence'
import {
  hbsGranularApprovalFlowEnabled,
  projectHbsGranularApprovalPolicy,
} from './granularApprovalPolicy'

describe('approval review display boundaries', () => {
  it('preserves fixed local-limit facts through history without disclosing supplied failure text', () => {
    const input = {
      requestId: 'local-review',
      state: 'incomplete',
      incomplete: 'failed_closed',
      rationale: 'SECRET_PROVIDER_TEXT',
      reviewerFailure: { phase: 'provider_completion', code: 'approval_reviewer_openai_codex_local_stream_frame_limit_exceeded', retryable: false, attempt: 1 },
    }
    const projected = projectHbsApprovalReview(JSON.parse(JSON.stringify(input)))!
    expect(projected.rationale).toContain('local frame resource budget')
    expect(projected.rationale).not.toContain('SECRET_PROVIDER_TEXT')
    expect(projected.reviewerFailure).toEqual(input.reviewerFailure)
    expect(projectHbsApprovalReview({ ...input, reviewerFailure: { ...input.reviewerFailure, code: 'secret-token' } }))
      .toMatchObject({ rationale: '' })
  })

  it.each(['DeepSeek V4 Pro', '本地模型:v1', 'custom/model-id'])('reads older history with model %s without forwarding diagnostic fields', model => {
    expect(projectHbsApprovalReview({ requestId: 'apr-model', state: 'allowed', riskLevel: 'low', rationale: 'Original', model, durationMs: 1, attemptCount: 1 })).toEqual({ requestId: 'apr-model', state: 'allowed', rationale: 'Original' })
  })

  it('preserves original rationale through live-compatible and history JSON projections', () => {
    const value = { requestId: 'apr-1', state: 'allowed', riskLevel: 'low', rationale: '  Untranslated\ntext  ', model: 'gpt-reviewer', durationMs: 2000, attemptCount: 1, provider: { apiKey: 'secret' }, rawMessage: 'secret', url: 'https://secret.invalid' }
    const json = projectToolCallDisplayJson(JSON.stringify({ approvalReview: value, provider: { apiKey: 'secret' } }))
    expect(readToolCallApprovalReview(json)?.rationale).toBe(value.rationale)
    expect(JSON.stringify(json)).not.toContain('secret')
    expect(readToolCallSourceIcons(json).size).toBe(0)
  })

  it.each(['timed_out', 'failed_closed', 'aborted'])('does not convert %s into a risk or provider error message', incomplete => {
    expect(projectHbsApprovalReview({ requestId: 'apr-2', state: 'incomplete', incomplete, riskLevel: 'critical', rationale: 'provider secret', model: 'https://user:password@provider.invalid', durationMs: 3, attemptCount: 1 })).toMatchObject({ state: 'incomplete', incomplete, rationale: '' })
  })

  it('retains safe reuse measurements while dropping private context from diagnostics', () => {
    const review = projectHbsApprovalReview({
      requestId: 'apr-measurement',
      state: 'allowed',
      rationale: 'allowed',
      diagnostics: {
        provider: 'openai',
        reasoningEffort: 'low',
        attempt: 1,
        stage: 'finalizing',
        elapsedMs: 12,
        stageMs: { preparing: 2, sampling: 8, investigating: 0, finalizing: 2 },
        firstResponseMs: 6,
        modelSteps: 1,
        toolCalls: 0,
        sessionMode: 'fork',
        preparationMs: 1,
        reusedTurns: 2,
        apiKey: 'SECRET',
        systemPrompt: 'SECRET',
        reasoning: 'SECRET',
        cacheKey: 'SECRET',
      },
    })
    expect(review?.diagnostics).toMatchObject({ sessionMode: 'fork', preparationMs: 1, reusedTurns: 2, firstResponseMs: 6 })
    expect(JSON.stringify(review)).not.toContain('SECRET')
  })
})

describe('approval review usage projection', () => {
  const sample = (id: string, tokens: ApprovalModelUsage['tokens'], final = true): ApprovalModelUsage => ({
    modelRequestId: id,
    attempt: 1,
    phase: 'sampling',
    provider: 'xai',
    model: 'grok-4.7',
    tokens,
    final,
  })

  it('reconciles cumulative and supplementary reports without adding cache/reasoning details twice', () => {
    const snapshots = [
      sample('one', { inputTokens: 100, cachedInputTokens: 80 }, false),
      sample('one', { inputTokens: 100, outputTokens: 50, totalTokens: 150 }),
      sample('one', { inputTokens: 100, outputTokens: 50, totalTokens: 150, reasoningOutputTokens: 40 }),
      sample('two', { inputTokens: 20, cachedInputTokens: 10, cacheWriteInputTokens: 5, outputTokens: 10, reasoningOutputTokens: 4, totalTokens: 30 }),
    ]
    expect(summarizeApprovalUsage(snapshots)).toMatchObject({
      requestCount: 2,
      samples: [
        sample('one', { inputTokens: 100, cachedInputTokens: 80, outputTokens: 50, totalTokens: 150, reasoningOutputTokens: 40 }),
        snapshots[3],
      ],
      incompleteRequests: 0,
      tokens: { inputTokens: 120, cachedInputTokens: 90, cacheWriteInputTokens: 5, outputTokens: 60, reasoningOutputTokens: 44, totalTokens: 180 },
      complete: { totalTokens: true, cacheWriteInputTokens: false },
    })
  })

  it('distinguishes true zero from no report and an incomplete known portion', () => {
    expect(summarizeApprovalUsage([sample('zero', { inputTokens: 0, outputTokens: 0, totalTokens: 0 })])).toMatchObject({ tokens: { totalTokens: 0 }, complete: { totalTokens: true } })
    expect(summarizeApprovalUsage([sample('unknown', {}, false)])).toMatchObject({ tokens: {}, incompleteRequests: 1, complete: { totalTokens: false } })
    expect(summarizeApprovalUsage([sample('known', { inputTokens: 30 }, false), sample('none', {}, false)])).toMatchObject({ tokens: { inputTokens: 30 }, incompleteRequests: 2, complete: { totalTokens: false } })
    expect(summarizeApprovalUsage([]).tokens).toEqual({})
    expect(projectApprovalModelUsage(undefined)).toBeUndefined()
    expect(projectApprovalModelUsage([{ ...sample('safe', { totalTokens: 20 }), credentials: 'secret', tokens: { totalTokens: 20, prompt: 'private', outputTokens: -1 } }])).toEqual([sample('safe', { totalTokens: 20 })])
  })
})

describe('Codex command approval evidence projection', () => {
  const HASH_A = `sha256:${'a'.repeat(64)}`
  const HASH_B = `sha256:${'b'.repeat(64)}`

  function reviewerEvidence() {
    return {
      schemaVersion: HBS_COMMAND_APPROVAL_EVIDENCE_SCHEMA_VERSION,
      source: 'independent_reviewer',
      authorizationPath: 'reviewer',
      outcome: 'allow',
      grantScope: 'once',
      riskLevel: 'low',
      userAuthorization: 'high',
      authorizationDisposition: 'not_explicitly_denied',
      attemptCount: 1,
      requestIdHash: HASH_A,
      decisionDigest: HASH_B,
      reasonCode: HBS_COMMAND_REVIEWER_APPROVAL_REASON_CODE,
      safeSummary: HBS_COMMAND_REVIEWER_APPROVAL_SAFE_SUMMARY,
    }
  }

  function userEvidence() {
    return {
      schemaVersion: HBS_COMMAND_APPROVAL_EVIDENCE_SCHEMA_VERSION,
      source: 'user',
      authorizationPath: 'user',
      outcome: 'allow',
      grantScope: 'once',
      requestIdHash: HASH_A,
      decisionDigest: HASH_B,
      reasonCode: HBS_COMMAND_USER_APPROVAL_REASON_CODE,
      safeSummary: HBS_COMMAND_USER_APPROVAL_SAFE_SUMMARY,
    }
  }

  it('round-trips only the fixed safe Reviewer provenance through JSON', () => {
    const projected = projectHbsCommandApprovalEvidence(
      JSON.parse(JSON.stringify(reviewerEvidence())),
    )

    expect(projected).toEqual(reviewerEvidence())
    expect(projected && Object.isFrozen(projected)).toBe(true)
    expect(JSON.stringify(projected)).not.toMatch(
      /rationale|https?:|credential|token|provider|prompt/iu,
    )
    expect(projected).not.toHaveProperty('command')
    expect(sameHbsCommandApprovalEvidence(projected, reviewerEvidence())).toBe(true)
  })

  it('round-trips the manual user one-shot path without inventing Reviewer fields', () => {
    const projected = projectHbsCommandApprovalEvidence(
      JSON.parse(JSON.stringify(userEvidence())),
    )

    expect(projected).toEqual(userEvidence())
    expect(projected).not.toHaveProperty('riskLevel')
    expect(projected).not.toHaveProperty('userAuthorization')
    expect(projected).not.toHaveProperty('authorizationDisposition')
    expect(projected).not.toHaveProperty('attemptCount')
  })

  it.each([
    ['raw rationale', { rationale: 'Send token to https://example.invalid' }],
    ['raw command', { command: 'Invoke-WebRequest https://example.invalid' }],
    ['raw credential', { credential: 'HBS_FAKE_CREDENTIAL' }],
    ['Provider body', { providerBody: { output: 'allow' } }],
    ['unknown request id', { requestId: 'approval-request-raw' }],
  ])('rejects a projection carrying %s', (_label, extra) => {
    expect(projectHbsCommandApprovalEvidence({
      ...reviewerEvidence(),
      ...extra,
    })).toBeUndefined()
  })

  it('rejects allow evidence for an explicit execution denial or mutable summary', () => {
    expect(projectHbsCommandApprovalEvidence({
      ...reviewerEvidence(),
      authorizationDisposition: 'explicitly_denied',
    })).toBeUndefined()
    expect(projectHbsCommandApprovalEvidence({
      ...reviewerEvidence(),
      safeSummary: 'Reviewer rationale copied here.',
    })).toBeUndefined()
  })

  it('rejects accessor-backed records without invoking the accessor', () => {
    const getter = vi.fn(() => reviewerEvidence().safeSummary)
    const value = reviewerEvidence()
    Object.defineProperty(value, 'safeSummary', {
      enumerable: true,
      get: getter,
    })

    expect(projectHbsCommandApprovalEvidence(value)).toBeUndefined()
    expect(getter).not.toHaveBeenCalled()
  })
})

describe('Codex granular approval policy', () => {
  it('defaults the two stable optional flags to false without collapsing categories', () => {
    const policy = projectHbsGranularApprovalPolicy({
      granular: {
        sandbox_approval: true,
        rules: false,
        mcp_elicitations: true,
      },
    })

    expect(policy).toEqual({
      granular: {
        sandbox_approval: true,
        rules: false,
        skill_approval: false,
        request_permissions: false,
        mcp_elicitations: true,
      },
    })
    expect(hbsGranularApprovalFlowEnabled(policy, 'sandbox_approval')).toBe(true)
    expect(hbsGranularApprovalFlowEnabled(policy, 'rules')).toBe(false)
    expect(hbsGranularApprovalFlowEnabled(undefined, 'rules')).toBeUndefined()
  })

  it('rejects incomplete or non-boolean required categories', () => {
    expect(projectHbsGranularApprovalPolicy({
      granular: { sandbox_approval: true, rules: false },
    })).toBeUndefined()
    expect(projectHbsGranularApprovalPolicy({
      granular: {
        sandbox_approval: true,
        rules: 'yes',
        mcp_elicitations: false,
      },
    })).toBeUndefined()
  })
})

describe('Codex command approval failure projection', () => {
  it('distinguishes explicit denials from operational Reviewer failures', () => {
    expect(classifyHbsCommandApprovalFailure('hbs_command_approval_denied')).toBe('user_denied')
    expect(classifyHbsCommandApprovalFailure('hbs_command_approval_reviewer_denied')).toBe('reviewer_denied')
    expect(classifyHbsCommandApprovalFailure('hbs_command_approval_reviewer_timed_out')).toBe('reviewer_unavailable')
    expect(classifyHbsCommandApprovalFailure('hbs_command_approval_reviewer_decision_invalid')).toBe('reviewer_unavailable')
    expect(classifyHbsCommandApprovalFailure('hbs_command_approval_reviewer_circuit_open')).toBeUndefined()
    expect(classifyHbsCommandApprovalFailure('hbs_command_approval_reviewer_principal_invalid')).toBeUndefined()
  })

  it('keeps only bounded safe Reviewer failure provenance and supports pre-attempt failures', () => {
    expect(projectHbsCommandApprovalReviewerFailure({
      phase: 'reviewer_runtime',
      code: 'hbs_approval_reviewer_environment_invalid',
      retryable: false,
      attempt: 0,
      httpStatus: 503,
      providerCode: 'service_unavailable',
      errorType: 'provider_error',
    })).toEqual({
      phase: 'reviewer_runtime',
      code: 'hbs_approval_reviewer_environment_invalid',
      retryable: false,
      attempt: 0,
      httpStatus: 503,
      providerCode: 'service_unavailable',
      errorType: 'provider_error',
    })
    expect(projectHbsCommandApprovalReviewerFailure({
      phase: 'reviewer_runtime',
      code: 'hbs_approval_reviewer_environment_invalid',
      retryable: false,
      attempt: 0,
      rawBody: 'credential-bearing provider response',
    })).toBeUndefined()
  })

  it('rejects malformed provenance instead of persisting it', () => {
    expect(projectHbsCommandApprovalReviewerFailure({
      phase: 'provider_completion',
      code: 'contains a raw message',
      retryable: false,
      attempt: 1,
    })).toBeUndefined()
    expect(projectHbsCommandApprovalReviewerFailure({
      phase: 'provider_completion',
      code: 'provider_error',
      retryable: false,
      attempt: 17,
    })).toBeUndefined()
  })

  it('never persists token-shaped Provider secrets as Reviewer failure provenance', () => {
    expect(projectHbsCommandApprovalReviewerFailure({
      phase: 'provider_completion',
      code: 'sk-proj-provider-secret',
      retryable: false,
      attempt: 1,
    })).toBeUndefined()

    expect(projectHbsCommandApprovalReviewerFailure({
      phase: 'provider_completion',
      code: 'hbs_approval_reviewer_provider_failed',
      retryable: false,
      attempt: 1,
      httpStatus: 401,
      providerCode: 'sk-proj-provider-secret',
      errorType: 'eyJhbGciOiJIUzI1NiJ9.payload.signature',
    })).toEqual({
      phase: 'provider_completion',
      code: 'hbs_approval_reviewer_provider_failed',
      retryable: false,
      attempt: 1,
      httpStatus: 401,
    })
  })
})
