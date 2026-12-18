// SPDX-License-Identifier: MPL-2.0
import { useEffect, useState } from 'react'
import { resolveBuiltinToolLogicalName } from '@shared/tools/builtinToolWireNames'
import { estimateUtf8Tokens } from '@shared/runtime/tokenEstimate'
import type { RuntimeLedgerToolsSnapshot } from '@shared/runtime/runtimeContextLedger'
import { readFullRuntimeContextOriginal } from '@/features/chat/context/readRuntimeContextOriginal'
import { useWorkbenchStore } from '@/store'
import { selectSessionById } from '@/store/sessionIndexSelectors'
import { AgentContextPreviewBody, type AgentContextPreviewEntry } from './AgentContextPreviewDialog'
import type { PrototypeAgentResources } from './prototypeAgentResources'
import { useAgentConfigurationRevision } from './useAgentConfigurationRevision'
import { useAgentContextPreview } from './useAgentContextPreview'
import { useAgentToolsText } from './useAgentToolsText'

type Snapshot = NonNullable<RuntimeLedgerToolsSnapshot['requestSnapshot']>
type Sample = { snapshot?: Snapshot | null; content?: string; estimatedTokens?: number; error?: string }

/** The currently accepted Core schema and the provider's declaration summary have different owners. */
function useToolSample(name: string, sessionId?: string, updatedAt?: number) {
  const [result, setResult] = useState<{ sessionId: string; updatedAt?: number; data: Sample }>()
  useEffect(() => {
    if (!sessionId || !window.workbench.getRuntimeContextLedger) return
    let active = true
    const publish = (data: Sample) => {
      if (active) setResult({ sessionId, updatedAt, data })
    }
    void (async () => {
      let snapshot: Sample['snapshot']
      try {
        const ledger = await window.workbench.getRuntimeContextLedger({ sessionId, detailLevel: 'tools' })
        if (!active || ledger.session.id !== sessionId) return
        snapshot = ledger.tools.requestSnapshot
        const tool = snapshot?.tools.find(item => resolveBuiltinToolLogicalName(item.name) === name)
        if (!tool) return publish({ snapshot })
        const original = await readFullRuntimeContextOriginal({
          kind: 'tool-definition', sessionId, name: tool.name, expectedRevision: tool.revision,
        })
        const content = original.content
        // Match the Host's estimate for compact JSON, while preserving the exact original for copying.
        let compact = content
        if (original.format === 'json') {
          try { compact = JSON.stringify(JSON.parse(content)) } catch { /* Keep malformed but readable originals intact. */ }
        }
        publish({ snapshot, content, estimatedTokens: estimateUtf8Tokens(compact) })
      } catch (failure) {
        publish({ snapshot, error: failure instanceof Error ? failure.message : String(failure) })
      }
    })()
    return () => { active = false }
  }, [name, sessionId, updatedAt])
  return result && result.sessionId === sessionId && result.updatedAt === updatedAt ? result.data : undefined
}

export function ToolDefinitionPanel({ owner, name }: { owner: PrototypeAgentResources; name: string }) {
  const text = useAgentToolsText()
  const session = useWorkbenchStore(state => selectSessionById(state, state.currentSessionId))
  const sample = useToolSample(name, session?.id, session?.updatedAt)
  const sampling = Boolean(session && typeof window.workbench.getRuntimeContextLedger === 'function' && !sample)
  const revision = useAgentConfigurationRevision()
  const { preview, error, loading } = useAgentContextPreview(owner, true, revision)
  const matches = (tool: { name: string }) => resolveBuiltinToolLogicalName(tool.name) === name
  const direct = preview?.tools.find(matches)
  const configured = direct ?? preview?.deferredTools?.find(matches)
  const declaration = sample?.snapshot?.providerDeclaration
  const finalItems = declaration?.tools.filter(item => item.logicalName === name || matches(item)) ?? []
  const entries: AgentContextPreviewEntry[] = [
    {
      id: 'configuration',
      title: text('配置预览'),
      summary: error || (loading ? text('正在加载…') : text('当前配置未提供此工具定义。')),
      ...(configured && !error ? {
        content: configured.content,
        estimatedTokens: configured.estimatedTokens,
        title: direct ? text('配置预览') : text('配置预览 · 按需'),
      } : {}),
    },
    {
      id: 'sample',
      title: text('会话采样'),
      summary: sample?.error || (sampling ? text('正在加载…') : sample?.snapshot ? text('本次采样未直接声明此工具。') : text('尚无保留的模型请求')),
      ...(sample?.content ? { content: sample.content, estimatedTokens: sample.estimatedTokens } : {}),
    },
    {
      id: 'provider',
      title: text('渠道最终声明'),
      ...(finalItems.length && declaration
        ? { content: JSON.stringify({ protocol: declaration.protocol, tools: finalItems }, null, 2), attributedBadge: text('摘要') }
        : { summary: sampling ? text('正在加载…') : declaration ? text('本次渠道请求中没有此工具的声明。') : text('未记录渠道最终声明。') }),
    },
  ]
  return <div className="hbs-tool-definitions">
    <p className="hbs-tool-note">
      {text('预估 Token 仅对应定义原文。按需工具不计入初始声明。')}
      {session && ' ' + text('会话采样与渠道摘要来自「{{title}}」最近一次保留的请求。', { title: session.title })}
    </p>
    <AgentContextPreviewBody key={session?.id} title={text('工具定义')} entries={entries} />
  </div>
}
