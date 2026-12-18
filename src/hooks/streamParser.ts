// SPDX-License-Identifier: MPL-2.0
/**
 * 流式消息解析 — 纯函数模块
 *
 * 从 workbench bridge hook 中提取，便于独立测试。
 * 负责将工作台桥接层使用的 emoji 前缀流式内容路由到对应的数据结构。
 */

import type { ContentSegment } from '@shared/chat/workbenchMessageProtocol';
import { normalizeProviderContextAccountingMetadata } from '@shared/providers/messageMetadata';
import { mergeProviderMessageMetadata } from '@shared/providers/messageMetadataMerge';
import { providerVisibleContextIdentityCompatible } from '@shared/runtime/context/providerVisibleContextAnchor';

// ---------------------------------------------------------------------------
// 类型定义
// ---------------------------------------------------------------------------

/** 流式 chunk 路由结果 */
export interface ChunkRouteResult {
  visible: string;
  thinking: string;
}

export function normalizeInitialThinkingChunk(
  existingThinking: string | undefined,
  incomingThinking: string,
): string {
  if (!incomingThinking) return incomingThinking;
  if (existingThinking && existingThinking.length > 0) return incomingThinking;
  return incomingThinking.replace(/^[\uFEFF\u200B-\u200D\u2060\s\u3000]*[，,、；;：:。]*[\uFEFF\u200B-\u200D\u2060\s\u3000]*/, '');
}

export function buildInitialMessageSegments(
  visible: string,
  thinking: string,
): ContentSegment[] {
  let segments: ContentSegment[] = [];
  if (visible) {
    segments = appendTextSegment(segments, visible);
  }
  if (thinking) {
    segments = appendThinkingSegment(segments, thinking);
  }
  return segments;
}

export function hasRoutedContent(result: ChunkRouteResult): boolean {
  return Boolean(
    result.visible ||
    result.thinking,
  );
}

function usageSequence(value: unknown): number | undefined {
  return value && typeof value === 'object' && 'requestSequence' in value && typeof value.requestSequence === 'number'
    ? value.requestSequence : undefined;
}

export function mergeMessageMeta(
  currentMeta: Record<string, unknown> | undefined,
  nextMeta: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  const merged = mergeProviderMessageMetadata(currentMeta, nextMeta);
  if (!merged || !nextMeta?.contextAccounting || !currentMeta) return merged;
  const incoming = normalizeProviderContextAccountingMetadata(nextMeta.contextAccounting);
  if (incoming?.stage === 'usage') {
    // The usage merger rejects older snapshots. Discard their paired reading too.
    const sequence = usageSequence(nextMeta.providerUsage);
    const accepted = usageSequence(merged.providerUsage);
    if (sequence !== undefined && accepted !== undefined && sequence < accepted) {
      if (currentMeta.contextAccounting) merged.contextAccounting = currentMeta.contextAccounting;
      else delete merged.contextAccounting;
    }
    return merged;
  }
  if (incoming?.stage !== 'request' || incoming.compacted || incoming.contextRetryUsed) return merged;
  // A tool loop sends many manifests for a single assistant turn. Keep the wire
  // estimate in providerDispatchRecord, but prefer the latest receipt for display.
  const previous = normalizeProviderContextAccountingMetadata(currentMeta.contextAccounting);
  if (previous?.stage === 'usage' && previous.anchorTokens !== undefined
    && previous.requestId && previous.requestId === incoming.requestId
    && previous.model === incoming.model && previous.backendType === incoming.backendType
    && providerVisibleContextIdentityCompatible(previous.contextWindowIdentity, incoming.contextWindowIdentity)) {
    merged.contextAccounting = currentMeta.contextAccounting;
  }
  return merged;
}

// ---------------------------------------------------------------------------
// 核心解析函数
// ---------------------------------------------------------------------------

/**
 * 流式 chunk 内容路由
 *
 * Provider stats / compaction metadata must arrive through typed message_metadata
 * protocol messages, not hidden JSON in assistant text.
 *
 * 工具调用/结果必须通过 typed tool_call/tool_result 协议消息进入 UI，
 * 不再从 assistant text/emoji marker 派生工具事实或 host 事件。
 */
export function routeStreamChunk(content: string): ChunkRouteResult {
  if (!content) return { visible: '', thinking: '' };

  return {
    visible: content,
    thinking: '',
  };
}

// ---------------------------------------------------------------------------
// Segment 操作函数
// ---------------------------------------------------------------------------

/**
 * 追加文本到 segments 数组
 * 如果最后一个 segment 是 text 类型，则合并到其中；否则创建新的 text segment。
 * 这样连续的文本 chunk 会合并为一个 segment，而工具调用之间的文本会各自独立。
 */
export function appendTextSegment(
  segments: ContentSegment[] | undefined,
  text: string,
): ContentSegment[] {
  const segs = [...(segments ?? [])];
  const last = segs[segs.length - 1];
  if (last && last.type === 'text') {
    // 合并到最后一个 text segment
    segs[segs.length - 1] = { type: 'text', content: last.content + text };
  } else {
    // 新建 text segment（前一个是 tool 或数组为空）
    segs.push({ type: 'text', content: text });
  }
  return segs;
}

/**
 * 追加 thinking segment — 与 appendTextSegment 对称
 * 连续的 thinking chunk 合并为一个 segment。
 */
export function appendThinkingSegment(
  segments: ContentSegment[] | undefined,
  text: string,
): ContentSegment[] {
  const segs = [...(segments ?? [])];
  const last = segs[segs.length - 1];
  if (last && last.type === 'thinking') {
    segs[segs.length - 1] = { type: 'thinking', content: last.content + text };
  } else {
    segs.push({ type: 'thinking', content: text });
  }
  return segs;
}
