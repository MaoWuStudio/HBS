// SPDX-License-Identifier: MPL-2.0
import type { HarnessModelEvent, HarnessModelRequest } from '@hongbaoshu/harness-core'
import type { ContextWindowCapabilityIdentity } from '@shared/providers/modelCapabilities'
import { BoundedLruMap } from '@shared/runtime/boundedLruMap'
import { predictionSettingsForScope } from '@shared/agents/predictionPolicy'
import { credentialScope, sampledCredentialScope } from '../ai/provider-manager-credential-routing'
import type { ProviderConfig } from '../ai/types'
import { getMainSessionRuntimeAuthorityGeneration, registerMainSessionRuntimeAuthorityRevoker } from '../persistence/session-runtime-authority-lifecycle'
import { loadConfig } from '../config/config-store'
import { getSessionMetadata, hasInitializedDatabase } from '../persistence/database/app-database'
import { projectSessionIndexNavigationFields } from '@shared/chat/sessionIndexProjection'
import { createHash } from 'node:crypto'
import { resolveMainModelVersion } from '../providers/capabilities/main-context-capability-registry'
import { routeStamp } from '../providers/auxiliary-models'
import type { ProviderRequestManifest } from '../providers/protocol/provider-request-manifest'
import { cacheDiagnosticWireOptionName } from '@shared/providers/messageMetadata'
import { previewChatDispatchProviderWirePayloadSignature } from '../chat/dispatch/chat-dispatch-provider-payload-signature'

type Snapshot = {
  identity: ContextWindowCapabilityIdentity
  credential: string
  route: string
  authority: number
  binding: string
  checkpointId?: string
  answer: string
  manifest: ProviderRequestManifest
  prefix: Pick<HarnessModelRequest, 'tools' | 'context' | 'systemPrompt' | 'systemPromptCachePrefixLength' |
    'messages' | 'cacheHint' | 'turnStartMessageIndex' | 'reasoning'>
}

// Same retention as main wire attribution. No tools, stream owners or live continuations
// are invoked. Keep immutable Core values only for sessions that opted into reuse.
const snapshots = new BoundedLruMap<string, Snapshot>(8)
registerMainSessionRuntimeAuthorityRevoker(({ sessionId }) => { snapshots.delete(sessionId) })
// Do not bind to volatile session timestamps. A committed assistant answer updates
// them between the last provider event and the next prediction.
function bindingStamp(sessionId: string) {
  const metadata = hasInitializedDatabase() ? getSessionMetadata(sessionId) : null
  const { workspacePath, workspaceCollectionId, extensionAssistantApp } = projectSessionIndexNavigationFields(metadata)
  const permissions = Object.entries(metadata ?? {}).filter(([key]) => /permission|approval/iu.test(key))
  return createHash('sha256').update(JSON.stringify([workspacePath, workspaceCollectionId, extensionAssistantApp,
    metadata?.workspaceSlot, metadata?.workspaceContext, metadata?.agentConfig, metadata?.sessionProfile, permissions])).digest('hex')
}

let policyGeneration = 0
export function forgetPredictionPrefixes() {
  policyGeneration++
  snapshots.clear()
}

export function preparePredictionPrefix(request: HarnessModelRequest, identity?: ContextWindowCapabilityIdentity, workspacePath?: string, checkpointId?: string) {
  const { sessionId, modelId, systemPrompt, systemPromptCachePrefixLength, tools, messages, cacheHint, context, turnStartMessageIndex, reasoning } = request
  snapshots.delete(sessionId)
  if (!identity || request.hostedTools?.length || request.trailingUserInstruction || request.finalOutput) return
  try {
    const { instructionPrediction } = loadConfig(['instructionPrediction'])
    if (!instructionPrediction?.enabled) return
    const settings = predictionSettingsForScope(instructionPrediction, workspacePath, sessionId)
    if (!settings.chatEnabled || settings.contextMode === 'compact'
      || request.messages.some(item => item.providerContinuation?.data.stopReason === 'pause_turn')) return
    const config = loadConfig(['providers'])
    const binding = bindingStamp(sessionId)
    const generation = policyGeneration
    const route = routeStamp(config, identity.provider, modelId ?? identity.model)
    const authority = getMainSessionRuntimeAuthorityGeneration(sessionId)
    let manifest: ProviderRequestManifest | undefined
    let answer = ''
    let eligible = true
    return {
      manifest(value: ProviderRequestManifest) { manifest = value },
      observe(event: HarnessModelEvent) {
        if (event.type === 'text_delta') answer += event.delta
        if (event.type === 'tool_call' || event.type === 'tool_call_delta' || event.type === 'error' || event.type === 'steering') eligible = false
        if (event.type !== 'done' || event.finishReason === 'cancelled' || event.outcome || event.discardUnfinishedToolDrafts
          || (event.nextAction && event.nextAction !== 'complete') || request.signal.aborted
          || !eligible || !answer.trim() || !manifest || manifest.declaredHostedToolCount || manifest.hostedItemCount || manifest.continuationHistory) return
        const credential = sampledCredentialScope(cacheHint)
        if (!credential || generation !== policyGeneration || authority !== getMainSessionRuntimeAuthorityGeneration(sessionId)) return
        snapshots.set(sessionId, { identity, authority, credential, route, manifest, answer, binding, checkpointId,
          prefix: { systemPrompt, systemPromptCachePrefixLength, tools, messages, cacheHint, context, turnStartMessageIndex, reasoning } })
      },
    }
  } catch { return } // Optional prediction must never affect the main answer.
}

export function inspectPredictionPrefix(sessionId: string, config: ProviderConfig, stamp: string, answer: string, checkpointId?: string) {
  const saved = snapshots.peek(sessionId)
  if (!saved) return { reason: '没有已验证的完整请求快照' }
  if (saved.answer.trim() !== answer.trim() || saved.authority !== getMainSessionRuntimeAuthorityGeneration(sessionId)
    || saved.binding !== bindingStamp(sessionId)) {
    return { reason: '会话内容或权限已变化' }
  }
  if (saved.checkpointId !== checkpointId) return { reason: '会话压缩点已变化' }
  const version = resolveMainModelVersion({ provider: config.provider, model: config.model, endpoint: config.baseUrl })
  if (version && version !== saved.identity.modelVersion) return { reason: '模型版本已变化' }
  if (saved.identity.model !== config.model || saved.identity.provider !== config.provider
    || saved.route !== stamp || saved.credential !== credentialScope(config) || config.protocolAdapterId) {
    return { reason: '模型、账号、端点或协议与原请求不一致' }
  }
  const compare = (manifest: ProviderRequestManifest) => previewChatDispatchProviderWirePayloadSignature({
    sessionId, routeIdentity: saved.identity, manifest,
  })
  const baseline = compare(saved.manifest)
  const evidence = baseline.compareUsage()
  if (!evidence.previousWireRequestObserved || evidence.wireOptionsChanged || evidence.promptCacheKeyChanged
    || baseline.firstDiff && baseline.firstDiff.firstDifferentSection !== 'provider_options') {
    return { reason: '原请求基准已变化或缺失' }
  }
  return {
    reason: '已核对本机前缀和渠道身份，缓存命中以回执为准',
    snapshot: {
      current: () => snapshots.peek(sessionId) === saved && saved.authority === getMainSessionRuntimeAuthorityGeneration(sessionId)
        && saved.binding === bindingStamp(sessionId),
      // The completed answer was output, never part of the previous input. Keep
      // its role and append the prediction instructions only after this message.
      prefix: { ...saved.prefix, cacheHint: { ...saved.prefix.cacheHint },
        messages: [...saved.prefix.messages, { role: 'assistant' as const,
          content: [{ type: 'text' as const, text: saved.answer }] }] },
      credential: saved.credential,
      compare(manifest: ProviderRequestManifest) {
        if (manifest.protocol !== saved.manifest.protocol) return '协议已变化，无法核对原前缀'
        if (manifest.toolsHash !== saved.manifest.toolsHash) return '序列化差异 · tools · 工具定义或顺序已变'
        if (manifest.systemHash !== saved.manifest.systemHash) return '序列化差异 · system · 指令已变'
        const sample = compare(manifest)
        const diff = sample.firstDiff
        const evidence = sample.compareUsage()
        if (!evidence.previousWireRequestObserved) return '原请求观测缺失'
        if (diff && diff.messagePrefixStatus !== 'append_only') return '序列化差异 · ' + diff.firstDifferentSection
        const changes = new Set<string>()
        if (evidence.promptCacheKeyChanged) changes.add('缓存键')
        if (evidence.wireOptionsChanged) {
          const before = saved.manifest.wireOptionHashes ?? {}
          const after = manifest.wireOptionHashes ?? {}
          for (const name of new Set([...Object.keys(before), ...Object.keys(after)])) {
            if (before[name] !== after[name]) changes.add(cacheDiagnosticWireOptionName(name))
          }
          if (!changes.size) changes.add('请求选项')
        }
        if (changes.size) return manifest.protocol + ' · 前缀追加，变化项 ' + [...changes].join('、')
        return '序列化前缀一致，命中以回执为准'
      },
    },
  }
}
