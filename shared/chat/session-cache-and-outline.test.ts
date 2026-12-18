// SPDX-License-Identifier: MPL-2.0
import { describe, expect, it } from 'vitest'

import type { ProviderUsageMetadata } from '../providers/messageMetadata'
import {
  mergeSessionCacheUsageSummaries,
  parseSessionCacheUsageRequest,
  parseSessionCacheUsageResponse,
  SESSION_CACHE_USAGE_READ_CHANNEL,
  summarizeSessionCacheUsage,
} from './sessionCacheUsage'
import { compactRendererSessionIndexEntry } from './sessionIndexProjection'
import {
  buildCapsuleNavigationItems,
  extractCompactionHeadline,
  mergeSessionNavigationTurns,
  summarizePromptText,
  summarizeReplyText,
  type SessionNavigationTurnOutline,
} from './sessionNavigationOutline'

describe('sessionCacheUsage', () => {
  const baseUsage: ProviderUsageMetadata = {
    scope: 'request',
    source: 'api',
    provider: 'openai',
    rawInputTokenSemantics: 'includes_cache_read_and_creation',
    rawOutputTokenSemantics: 'includes_reasoning',
    totalTokenSemantics: 'input_plus_output',
  }

  it('keeps partial continuation denominators through session reload and IPC', () => {
    const result = summarizeSessionCacheUsage([{
      id: 'assistant',
      role: 'assistant',
      meta: {
        providerUsage: {
          ...baseUsage,
          requests: [
            { requestSequence: 1, inputTokens: 100, cacheReadInputTokens: 0 },
            { requestSequence: 2, inputTokens: 400 },
            { requestSequence: 3, inputTokens: 200, cacheMeasuredInputTokens: 120, cacheReadInputTokens: 60 },
          ],
        },
      },
    }])
    expect(result).toMatchObject({
      cachedInputTokens: 60,
      cacheMeasuredInputTokens: 220,
      latest: { inputTokens: 200, cacheMeasuredInputTokens: 120, cacheReadInputTokens: 60 },
    })
    expect(parseSessionCacheUsageResponse({ sessionId: 's', historyRevision: 1, ...result })).toMatchObject(result)
  })

  it('validates IPC request and response boundaries strictly', () => {
    expect(SESSION_CACHE_USAGE_READ_CHANNEL).toBe('session:messages:cache-usage')
    expect(parseSessionCacheUsageRequest({ sessionId: '  s1  ' })).toEqual({ sessionId: 's1' })
    expect(parseSessionCacheUsageRequest({ sessionId: 's1', beforeMessageId: ' m-10 ' })).toEqual({
      sessionId: 's1',
      beforeMessageId: 'm-10',
    })
    expect(parseSessionCacheUsageRequest({ sessionId: '   ' })).toBeNull()
    expect(parseSessionCacheUsageRequest({ sessionId: 's1', beforeMessageId: '' })).toBeNull()
    expect(parseSessionCacheUsageRequest({ sessionId: 's1', beforeMessageId: 42 })).toBeNull()
    expect(parseSessionCacheUsageRequest(null)).toBeNull()

    expect(parseSessionCacheUsageResponse({
      sessionId: 's1',
      historyRevision: 3,
      cachedInputTokens: 18_480,
      cacheMeasuredInputTokens: 120_000,
      hasAssistantMessage: true,
      latest: { inputTokens: 20_000, cacheReadInputTokens: 18_480, contextInput: 19_500 },
    })).toEqual({
      sessionId: 's1',
      historyRevision: 3,
      cachedInputTokens: 18_480,
      cacheMeasuredInputTokens: 120_000,
      hasAssistantMessage: true,
      latest: { inputTokens: 20_000, cacheReadInputTokens: 18_480, contextInput: 19_500 },
    })

    expect(parseSessionCacheUsageResponse({
      sessionId: '',
      historyRevision: 0,
      cachedInputTokens: null,
      cacheMeasuredInputTokens: null,
      hasAssistantMessage: false,
    })).toEqual({
      sessionId: '',
      historyRevision: 0,
      cachedInputTokens: null,
      cacheMeasuredInputTokens: null,
      hasAssistantMessage: false,
    })

    expect(parseSessionCacheUsageResponse({
      sessionId: 's1',
      historyRevision: 1,
      cachedInputTokens: 100,
      cacheMeasuredInputTokens: null,
      hasAssistantMessage: true,
    })).toBeNull()
    expect(parseSessionCacheUsageResponse({
      sessionId: 's1',
      historyRevision: 1,
      cachedInputTokens: 101,
      cacheMeasuredInputTokens: 100,
      hasAssistantMessage: true,
    })).toBeNull()
    expect(parseSessionCacheUsageResponse({
      sessionId: 's1',
      historyRevision: -1,
      cachedInputTokens: null,
      cacheMeasuredInputTokens: null,
      hasAssistantMessage: false,
    })).toBeNull()
    expect(parseSessionCacheUsageResponse({
      sessionId: 's1',
      historyRevision: 1,
      cachedInputTokens: null,
      cacheMeasuredInputTokens: null,
      hasAssistantMessage: true,
      latest: { inputTokens: -5 },
    })).toBeNull()
  })

  it('computes token-weighted cumulative average and latest request across multi-request turns', () => {
    const summary = summarizeSessionCacheUsage([
      { id: 'u1', role: 'user' },
      {
        id: 'a1',
        role: 'assistant',
        meta: {
          requestId: 'turn-1',
          providerUsage: {
            ...baseUsage,
            scope: 'turn',
            requestSequence: 2,
            requests: [
              { requestSequence: 2, inputTokens: 20_000, cacheReadInputTokens: 18_480 },
              { requestSequence: 1, inputTokens: 100_000, cacheReadInputTokens: 0 },
            ],
          },
        },
      },
      { id: 'u2', role: 'user' },
    ])

    expect(summary).toEqual({
      cachedInputTokens: 18_480,
      cacheMeasuredInputTokens: 120_000,
      hasAssistantMessage: true,
      latest: {
        inputTokens: 20_000,
        cacheReadInputTokens: 18_480,
      },
    })
  })

  it('accumulates across multiple turns and deduplicates step and terminal snapshots', () => {
    const summary = summarizeSessionCacheUsage([
      {
        id: 'a1-step1',
        role: 'assistant',
        meta: {
          requestId: 'turn-1',
          providerUsage: {
            ...baseUsage,
            scope: 'request',
            requestSequence: 1,
            providerRequestId: 'pr-1',
            inputTokens: 10_000,
            cacheReadInputTokens: 0,
          },
        },
      },
      {
        id: 'a1-terminal',
        role: 'assistant',
        meta: {
          requestId: 'turn-1',
          providerUsage: {
            ...baseUsage,
            scope: 'turn',
            requestSequence: 2,
            requests: [
              { requestSequence: 1, providerRequestId: 'pr-1', inputTokens: 10_000, cacheReadInputTokens: 0 },
              { requestSequence: 2, providerRequestId: 'pr-2', inputTokens: 12_000, cacheReadInputTokens: 9_000 },
            ],
          },
        },
      },
      {
        id: 'a2-step1',
        role: 'assistant',
        meta: {
          requestId: 'turn-2',
          providerUsage: {
            ...baseUsage,
            scope: 'turn',
            requestSequence: 1,
            requests: [
              { requestSequence: 1, inputTokens: 15_000, cacheReadInputTokens: 12_000 },
            ],
          },
        },
      },
      {
        id: 'a2-terminal',
        role: 'assistant',
        meta: {
          requestId: 'turn-2',
          providerUsage: {
            ...baseUsage,
            scope: 'turn',
            requestSequence: 2,
            requests: [
              { requestSequence: 1, inputTokens: 15_000, cacheReadInputTokens: 12_000 },
              { requestSequence: 2, inputTokens: 18_000, cacheReadInputTokens: 16_200 },
            ],
          },
        },
      },
    ])

    expect(summary).toEqual({
      cachedInputTokens: 37_200,
      cacheMeasuredInputTokens: 55_000,
      hasAssistantMessage: true,
      latest: {
        inputTokens: 18_000,
        cacheReadInputTokens: 16_200,
      },
    })
  })

  it('excludes unmeasured requests from cumulative hit rate while preserving latest request fields', () => {
    const summary = summarizeSessionCacheUsage([
      {
        id: 'a1',
        role: 'assistant',
        meta: {
          providerUsage: {
            ...baseUsage,
            scope: 'turn',
            requestSequence: 2,
            requests: [
              { requestSequence: 1, inputTokens: 1_000, cacheReadInputTokens: 900 },
              { requestSequence: 2, inputTokens: 20_000 },
            ],
          },
        },
      },
    ])

    expect(summary).toEqual({
      cachedInputTokens: 900,
      cacheMeasuredInputTokens: 1_000,
      hasAssistantMessage: true,
      latest: {
        inputTokens: 20_000,
      },
    })
  })

  it('preserves cumulative stats without borrowing latest when a trailing assistant reply has no usage yet', () => {
    const summary = summarizeSessionCacheUsage([
      {
        id: 'a1',
        role: 'assistant',
        meta: {
          providerUsage: {
            ...baseUsage,
            inputTokens: 1_000,
            cacheReadInputTokens: 924,
          },
        },
      },
      { id: 'a2-streaming', role: 'assistant' },
    ])

    expect(summary).toEqual({
      cachedInputTokens: 924,
      cacheMeasuredInputTokens: 1_000,
      hasAssistantMessage: true,
    })
    expect(summary.latest).toBeUndefined()
  })

  it('ignores operation cumulative billing totals and counts operation.last with live context input', () => {
    const billingOnly = summarizeSessionCacheUsage([
      {
        id: 'a1',
        role: 'assistant',
        meta: {
          providerUsage: {
            ...baseUsage,
            scope: 'operation',
            cumulative: { inputTokens: 100_000, cacheReadInputTokens: 90_000 },
          },
        },
      },
    ])
    expect(billingOnly).toEqual({
      cachedInputTokens: null,
      cacheMeasuredInputTokens: null,
      hasAssistantMessage: true,
    })

    const withLast = summarizeSessionCacheUsage([
      {
        id: 'a1',
        role: 'assistant',
        meta: {
          providerUsage: {
            ...baseUsage,
            scope: 'operation',
            liveContextTokens: 18_500,
            liveContextSemantics: 'current_request_input',
            cumulative: { inputTokens: 100_000, cacheReadInputTokens: 90_000 },
            last: { inputTokens: 20_000, cacheReadInputTokens: 16_000 },
          },
        },
      },
    ])
    expect(withLast).toEqual({
      cachedInputTokens: 16_000,
      cacheMeasuredInputTokens: 20_000,
      hasAssistantMessage: true,
      latest: {
        inputTokens: 20_000,
        cacheReadInputTokens: 16_000,
        contextInput: 18_500,
      },
    })
  })

  it('honors boundary exclusions and merges prefix and suffix summaries cleanly', () => {
    const prefix = summarizeSessionCacheUsage(
      [
        {
          id: 'a1',
          role: 'assistant',
          meta: {
            requestId: 'turn-1',
            providerUsage: { ...baseUsage, inputTokens: 10_000, cacheReadInputTokens: 5_000 },
          },
        },
        {
          id: 'a2-step1',
          role: 'assistant',
          meta: {
            requestId: 'turn-2',
            providerUsage: {
              ...baseUsage,
              providerRequestId: 'pr-split',
              inputTokens: 12_000,
              cacheReadInputTokens: 10_000,
            },
          },
        },
      ],
      {
        excludeTurnRequestIds: new Set(['turn-2']),
        excludeProviderRequestIds: new Set(['pr-split']),
      },
    )

    const suffix = summarizeSessionCacheUsage([
      {
        id: 'a2-terminal',
        role: 'assistant',
        meta: {
          requestId: 'turn-2',
          providerUsage: {
            ...baseUsage,
            scope: 'turn',
            requestSequence: 2,
            requests: [
              { requestSequence: 1, providerRequestId: 'pr-split', inputTokens: 12_000, cacheReadInputTokens: 10_000 },
              { requestSequence: 2, inputTokens: 15_000, cacheReadInputTokens: 14_000 },
            ],
          },
        },
      },
    ])

    expect(mergeSessionCacheUsageSummaries(prefix, suffix)).toEqual({
      cachedInputTokens: 29_000,
      cacheMeasuredInputTokens: 37_000,
      hasAssistantMessage: true,
      latest: {
        inputTokens: 15_000,
        cacheReadInputTokens: 14_000,
      },
    })

    expect(mergeSessionCacheUsageSummaries(prefix, {
      cachedInputTokens: null,
      cacheMeasuredInputTokens: null,
      hasAssistantMessage: true,
    })).toEqual({
      cachedInputTokens: 5_000,
      cacheMeasuredInputTokens: 10_000,
      hasAssistantMessage: true,
    })

    expect(mergeSessionCacheUsageSummaries(prefix, {
      cachedInputTokens: null,
      cacheMeasuredInputTokens: null,
      hasAssistantMessage: false,
    })).toEqual({
      cachedInputTokens: 5_000,
      cacheMeasuredInputTokens: 10_000,
      hasAssistantMessage: true,
      latest: {
        inputTokens: 10_000,
        cacheReadInputTokens: 5_000,
      },
    })
  })
})

describe('compact Renderer session index projection', () => {
  it('keeps navigation fields while dropping selected-session-only payloads', () => {
    const compact = compactRendererSessionIndexEntry({
      id: 'session-a',
      title: 'Session A',
      createdAt: 1,
      updatedAt: 2,
      messageCount: 3,
      summary: 'Searchable summary',
      workspacePath: 'D:/workspace/a',
      sessionKind: 'conversation',
      agentConfig: { id: 'agent-a', systemPrompt: 'large prompt' },
      metadata: { runtimePayload: 'large metadata', pinned: true, preferredWorkspaceCollectionId: 'collection-a' },
    })

    expect(compact).toMatchObject({
      id: 'session-a',
      summary: 'Searchable summary',
      workspacePath: 'D:/workspace/a',
      sessionKind: 'conversation',
      pinned: true,
      workspaceCollectionId: 'collection-a',
    })
    expect(compact).not.toHaveProperty('metadata')
    expect(compact).not.toHaveProperty('agentConfig')
  })
})

describe('sessionNavigationOutline', () => {
  function makeTurn(
    index: number,
    timestampMs: number,
    extra: Partial<SessionNavigationTurnOutline> = {},
  ): SessionNavigationTurnOutline {
    return {
      id: `u-${index}`,
      replyMessageId: `a-${index}`,
      timestamp: timestampMs,
      endTimestamp: timestampMs + 15_000,
      promptExcerpt: `用户第 ${index + 1} 轮提问`,
      replyExcerpt: `助手第 ${index + 1} 轮回复摘要`,
      ...extra,
    }
  }

  it('cleans markdown noise from prompt and reply excerpts and extracts compaction headlines', () => {
    expect(summarizePromptText('  第一行提问 \n\n 第二行补充  ', '默认')).toBe('第一行提问 第二行补充')
    expect(
      summarizeReplyText('```ts\nconst hidden = 1\n```\n# 核心结论\n> **重点**：先读取全量回合大纲。'),
    ).toBe('核心结论 重点：先读取全量回合大纲。')
    expect(
      extractCompactionHeadline(
        '[HongBaoShu Context Compaction Summary]\n## 上下文摘要\n- **整理工具权限与人格提示词模块**\n- 已完成三项验证',
      ),
    ).toBe('整理工具权限与人格提示词模块')
  })

  it('splices full-session persisted turns with paginated live windows without duplicating mid-turn page cuts', () => {
    const baseTime = Date.UTC(2026, 10, 20, 6, 0, 0)
    const persisted = Array.from({ length: 80 }, (_, index) =>
      makeTurn(index, baseTime + index * 60_000, index === 24
        ? { compactionBoundaryAfter: true, compactionHeadline: '第一阶段设定梳理' }
        : {}),
    )
    const liveWindow: SessionNavigationTurnOutline[] = [
      {
        id: 'a-59',
        replyMessageId: 'a-59',
        timestamp: baseTime + 59 * 60_000 + 10_000,
        endTimestamp: baseTime + 59 * 60_000 + 25_000,
        promptExcerpt: '正在流式补完的第 60 轮回复',
        replyExcerpt: '正在流式补完的第 60 轮回复',
        orphanReply: true,
      },
      ...Array.from({ length: 20 }, (_, offset) => makeTurn(60 + offset, baseTime + (60 + offset) * 60_000)),
      makeTurn(80, baseTime + 80 * 60_000, { replyMessageId: undefined, replyExcerpt: '' }),
    ]

    const merged = mergeSessionNavigationTurns({
      persistedTurns: persisted,
      liveTurns: liveWindow,
      hasMoreHistory: true,
    })

    expect(merged).toHaveLength(81)
    expect(merged[0]?.id).toBe('u-0')
    expect(merged[24]?.compactionHeadline).toBe('第一阶段设定梳理')
    expect(merged[59]?.id).toBe('u-59')
    expect(merged[59]?.replyExcerpt).toBe('正在流式补完的第 60 轮回复')
    expect(merged[80]?.id).toBe('u-80')

    const afterOlderPage = mergeSessionNavigationTurns({
      persistedTurns: persisted,
      liveTurns: [
        ...Array.from({ length: 50 }, (_, offset) => makeTurn(30 + offset, baseTime + (30 + offset) * 60_000)),
        makeTurn(80, baseTime + 80 * 60_000, { replyMessageId: undefined, replyExcerpt: '' }),
      ],
      hasMoreHistory: true,
    })
    expect(afterOlderPage).toHaveLength(81)
    expect(afterOlderPage.map(item => item.id)).toEqual(merged.map(item => item.id))
  })

  it('keeps short sessions as dots and compresses long sessions into one-screen capsules split by compaction and idle gaps', () => {
    const baseTime = Date.UTC(2026, 10, 17, 12, 5, 0)
    const shortLayout = buildCapsuleNavigationItems({
      turns: Array.from({ length: 8 }, (_, index) => makeTurn(index, baseTime + index * 60_000)),
      activeIndex: 7,
      maxRailHeight: 420,
    })
    expect(shortLayout.items.every(item => item.kind === 'dot')).toBe(true)

    const longTurns: SessionNavigationTurnOutline[] = []
    let clock = baseTime
    for (let index = 0; index < 70; index += 1) {
      if (index === 22) clock += 45 * 60_000
      if (index === 48) clock += 90 * 60_000
      longTurns.push(
        makeTurn(index, clock, index === 21
          ? {
              promptExcerpt: '/compact',
              compactionBoundaryAfter: true,
              compactionHeadline: '清理工具与提示词预设',
            }
          : {}),
      )
      clock += 2 * 60_000
    }

    const longLayout = buildCapsuleNavigationItems({
      turns: longTurns,
      activeIndex: 69,
      maxRailHeight: 380,
    })

    expect(longLayout.height).toBeLessThanOrEqual(380)
    const capsules = longLayout.items.filter(item => item.kind === 'capsule')
    const dots = longLayout.items.filter(item => item.kind === 'dot')
    expect(capsules.length).toBeGreaterThanOrEqual(2)
    expect(capsules[0]?.title).toBe('清理工具与提示词预设')
    expect(dots.some(dot => dot.turnIndex === 0)).toBe(true)
    expect(dots.some(dot => dot.turnIndex === 69 && dot.current)).toBe(true)
  })
})
