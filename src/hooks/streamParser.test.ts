// SPDX-License-Identifier: MPL-2.0
import { describe, expect, it } from 'vitest';
import type { ProviderUsageMetadata } from '@shared/providers/messageMetadata';
import { mergeMessageMeta } from './streamParser';

function requestUsage(
  overrides: Partial<ProviderUsageMetadata> = {},
): ProviderUsageMetadata {
  return {
    source: 'openai_compatible',
    scope: 'request',
    provider: 'openai',
    model: 'gpt-5.6',
    rawInputTokenSemantics: 'includes_cache_read_and_creation',
    rawOutputTokenSemantics: 'includes_reasoning',
    totalTokenSemantics: 'input_plus_output',
    liveContextSemantics: 'current_request_input',
    ...overrides,
  };
}

function providerUsage(meta: Record<string, unknown> | undefined): ProviderUsageMetadata {
  return meta?.providerUsage as ProviderUsageMetadata;
}

describe('mergeMessageMeta provider usage', () => {
  it('keeps the first request-scoped usage unchanged', () => {
    const usage = requestUsage({
      inputTokens: 100,
      outputTokens: 10,
      totalTokens: 110,
      liveContextTokens: 100,
    });

    expect(providerUsage(mergeMessageMeta(undefined, { providerUsage: usage }))).toEqual(usage);
  });

  it('accumulates multiple request-scoped usage events into one turn ledger', () => {
    const first = requestUsage({
      inputTokens: 100,
      outputTokens: 10,
      cacheReadInputTokens: 20,
      cacheCreationInputTokens: 5,
      cacheWriteInputTokens: 3,
      reasoningTokens: 4,
      totalTokens: 110,
      liveContextTokens: 100,
    });
    const second = requestUsage({
      inputTokens: 200,
      outputTokens: 20,
      cacheReadInputTokens: 50,
      cacheCreationInputTokens: 7,
      cacheWriteInputTokens: 11,
      reasoningTokens: 8,
      totalTokens: 220,
      liveContextTokens: 200,
    });
    const third = requestUsage({
      inputTokens: 300,
      outputTokens: 30,
      cacheReadInputTokens: 90,
      cacheCreationInputTokens: 13,
      cacheWriteInputTokens: 17,
      reasoningTokens: 12,
      totalTokens: 330,
      liveContextTokens: 300,
    });

    const afterFirst = mergeMessageMeta(undefined, { providerUsage: first });
    const afterSecond = mergeMessageMeta(afterFirst, { providerUsage: second });
    const afterThird = mergeMessageMeta(afterSecond, { providerUsage: third });

    expect(providerUsage(afterThird)).toMatchObject({
      source: 'openai_compatible',
      scope: 'turn',
      inputTokens: 600,
      outputTokens: 60,
      cacheReadInputTokens: 160,
      cacheCreationInputTokens: 25,
      cacheWriteInputTokens: 31,
      reasoningTokens: 24,
      totalTokens: 660,
      liveContextTokens: 300,
      last: {
        inputTokens: 300,
        outputTokens: 30,
        cacheReadInputTokens: 90,
        cacheCreationInputTokens: 13,
        cacheWriteInputTokens: 17,
        reasoningTokens: 12,
        totalTokens: 330,
      },
      cumulative: {
        inputTokens: 600,
        outputTokens: 60,
        cacheReadInputTokens: 160,
        cacheCreationInputTokens: 25,
        cacheWriteInputTokens: 31,
        reasoningTokens: 24,
        totalTokens: 660,
      },
    });
    expect(providerUsage(afterThird).cumulative).not.toHaveProperty('liveContextTokens');
  });

  it('does not double count a repeated final snapshot for the same request identity', () => {
    const finalSnapshot = requestUsage({
      requestSequence: 1,
      providerRequestId: 'provider-request-1',
      usageEventSemantics: 'final_snapshot',
      inputTokens: 100,
      outputTokens: 10,
      totalTokens: 110,
    });

    const afterFirst = mergeMessageMeta(undefined, { providerUsage: finalSnapshot });
    const afterDuplicate = mergeMessageMeta(afterFirst, { providerUsage: finalSnapshot });

    expect(providerUsage(afterDuplicate)).toMatchObject({
      scope: 'turn',
      requestSequence: 1,
      providerRequestId: 'provider-request-1',
      usageEventSemantics: 'final_snapshot',
      inputTokens: 100,
      outputTokens: 10,
      totalTokens: 110,
      last: { inputTokens: 100, outputTokens: 10, totalTokens: 110 },
      cumulative: { inputTokens: 100, outputTokens: 10, totalTokens: 110 },
    });
  });

  it('replaces a cumulative snapshot contribution while retaining earlier requests', () => {
    const firstRequest = requestUsage({
      requestSequence: 1,
      providerRequestId: 'provider-request-1',
      usageEventSemantics: 'final_snapshot',
      inputTokens: 100,
      outputTokens: 10,
      totalTokens: 110,
    });
    const earlySecondSnapshot = requestUsage({
      requestSequence: 2,
      providerRequestId: 'provider-request-2',
      usageEventSemantics: 'cumulative_snapshot',
      inputTokens: 40,
      outputTokens: 4,
      totalTokens: 44,
    });
    const finalSecondSnapshot = requestUsage({
      requestSequence: 2,
      providerRequestId: 'provider-request-2',
      usageEventSemantics: 'final_snapshot',
      inputTokens: 70,
      outputTokens: 7,
      totalTokens: 77,
    });

    const afterFirst = mergeMessageMeta(undefined, { providerUsage: firstRequest });
    const afterEarlySecond = mergeMessageMeta(afterFirst, { providerUsage: earlySecondSnapshot });
    const afterFinalSecond = mergeMessageMeta(afterEarlySecond, { providerUsage: finalSecondSnapshot });

    expect(providerUsage(afterFinalSecond)).toMatchObject({
      inputTokens: 170,
      outputTokens: 17,
      totalTokens: 187,
      last: { inputTokens: 70, outputTokens: 7, totalTokens: 77 },
      cumulative: { inputTokens: 170, outputTokens: 17, totalTokens: 187 },
    });
  });

  it('keeps explicit delta events additive for one request identity', () => {
    const firstDelta = requestUsage({
      requestSequence: 1,
      providerRequestId: 'provider-request-1',
      usageEventSemantics: 'delta',
      inputTokens: 10,
      outputTokens: 1,
      totalTokens: 11,
    });
    const secondDelta = requestUsage({
      requestSequence: 1,
      providerRequestId: 'provider-request-1',
      usageEventSemantics: 'delta',
      inputTokens: 4,
      outputTokens: 2,
      totalTokens: 6,
    });

    const afterFirst = mergeMessageMeta(undefined, { providerUsage: firstDelta });
    const afterSecond = mergeMessageMeta(afterFirst, { providerUsage: secondDelta });

    expect(providerUsage(afterSecond)).toMatchObject({
      inputTokens: 14,
      outputTokens: 3,
      totalTokens: 17,
      last: { inputTokens: 14, outputTokens: 3, totalTokens: 17 },
      cumulative: { inputTokens: 14, outputTokens: 3, totalTokens: 17 },
    });
  });

  it('keeps legacy additive behavior when identity is present without event semantics', () => {
    const legacySample = requestUsage({
      requestSequence: 1,
      providerRequestId: 'provider-request-1',
      inputTokens: 100,
      outputTokens: 10,
      totalTokens: 110,
    });

    const afterFirst = mergeMessageMeta(undefined, { providerUsage: legacySample });
    const afterSecond = mergeMessageMeta(afterFirst, { providerUsage: legacySample });

    expect(providerUsage(afterSecond)).toMatchObject({
      inputTokens: 200,
      outputTokens: 20,
      totalTokens: 220,
      last: { inputTokens: 100, outputTokens: 10, totalTokens: 110 },
      cumulative: { inputTokens: 200, outputTokens: 20, totalTokens: 220 },
    });
  });

  it('ignores a stale snapshot replay when request sequences advance', () => {
    const first = requestUsage({
      requestSequence: 1,
      providerRequestId: 'provider-request-1',
      usageEventSemantics: 'final_snapshot',
      inputTokens: 100,
      totalTokens: 110,
    });
    const second = requestUsage({
      requestSequence: 2,
      providerRequestId: 'provider-request-2',
      usageEventSemantics: 'final_snapshot',
      inputTokens: 200,
      totalTokens: 220,
    });

    const stage = { source: 'chat_handler', stage: 'usage', tokenCountSource: 'provider_usage' };
    const earlier = { providerUsage: { ...first, liveContextTokens: 100 }, contextAccounting: { ...stage, anchorTokens: 100 } };
    const latest = { providerUsage: { ...second, liveContextTokens: 200 }, contextAccounting: { ...stage, anchorTokens: 200 } };
    const afterFirst = mergeMessageMeta(undefined, earlier);
    const afterSecond = mergeMessageMeta(afterFirst, latest);
    const afterStaleReplay = mergeMessageMeta(afterSecond, earlier);

    expect(providerUsage(afterStaleReplay)).toEqual(providerUsage(afterSecond));
    expect(afterStaleReplay?.contextAccounting).toEqual(latest.contextAccounting);
  });

  it('retains a receipt only for estimates from the same turn and model route', () => {
    const contextWindowIdentity = {
      provider: 'openai', backendType: 'native_agent', productRoute: 'openai',
      model: 'gpt-5.6', modelVersion: 'gpt-5.6', endpointFingerprint: 'ep_0000000000000001',
    };
    const identity = { source: 'chat_handler', requestId: 'turn', backendType: 'native_agent', model: 'gpt-5.6', contextWindowIdentity };
    const receipt = { ...identity, stage: 'usage', tokenCountSource: 'provider_usage', anchorTokens: 987 };
    const estimate = { ...identity, stage: 'request', estimatedPromptTokens: 1200 };
    const current = { contextAccounting: receipt };
    const wire = { stage: 'request', estimatedPromptTokens: 1200 };
    expect(mergeMessageMeta(current, { contextAccounting: estimate, providerDispatchRecord: wire }))
      .toEqual({ contextAccounting: receipt, providerDispatchRecord: wire });
    for (const boundary of [
      { requestId: 'another-turn' }, { model: 'other' }, { compacted: true }, { contextRetryUsed: true },
      { contextWindowIdentity: { ...contextWindowIdentity, endpointFingerprint: 'ep_0000000000000002' } },
    ]) {
      const request = { ...estimate, ...boundary };
      expect(mergeMessageMeta(current, { contextAccounting: request })?.contextAccounting).toEqual(request);
    }
  });

  it('uses a later non-request scope conservatively instead of accumulating it', () => {
    const current = mergeMessageMeta(undefined, {
      providerUsage: requestUsage({ inputTokens: 100, totalTokens: 110 }),
    });
    const operation = requestUsage({
      scope: 'operation',
      inputTokens: 900,
      outputTokens: 90,
      totalTokens: 990,
      cumulative: { inputTokens: 900, outputTokens: 90, totalTokens: 990 },
    });

    expect(providerUsage(mergeMessageMeta(current, { providerUsage: operation }))).toEqual(operation);
  });

  it('uses the later request when the usage source changes', () => {
    const current = mergeMessageMeta(undefined, {
      providerUsage: requestUsage({ inputTokens: 100, totalTokens: 110 }),
    });
    const next = requestUsage({
      source: 'anthropic_messages',
      provider: 'anthropic',
      model: 'claude-sonnet-4-5',
      inputTokens: 200,
      outputTokens: 20,
      totalTokens: 220,
    });

    expect(providerUsage(mergeMessageMeta(current, { providerUsage: next }))).toEqual(next);
  });
});

describe('mergeMessageMeta context compaction records', () => {
  it('retains distinct compaction checkpoints on the same assistant message', () => {
    const first = {
      id: 'context-compaction:first',
      segmentId: 'first',
      trigger: 'manual',
      savedTokens: 1_000,
    };
    const second = {
      id: 'context-compaction:second',
      segmentId: 'second',
      trigger: 'manual',
      savedTokens: 2_000,
    };

    expect(mergeMessageMeta(
      { contextCompactionFold: first },
      { contextCompactionFold: second },
    )).toMatchObject({
      contextCompactionFolds: [first, second],
    });
  });

  it('replaces a repeated checkpoint snapshot instead of duplicating it', () => {
    const merged = mergeMessageMeta(
      { contextCompactionFold: { segmentId: 'same', savedTokens: 100 } },
      { contextCompactionFold: { segmentId: 'same', savedTokens: 200 } },
    );

    expect(merged?.contextCompactionFolds).toEqual([
      expect.objectContaining({ segmentId: 'same', savedTokens: 200 }),
    ]);
  });
});
