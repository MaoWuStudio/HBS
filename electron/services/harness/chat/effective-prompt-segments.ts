// SPDX-License-Identifier: MPL-2.0
import { isJsonObject, type HarnessExternalContext } from '@hongbaoshu/harness-core'
import type { ModelTuningOverlay } from '@shared/prompts/modelTuning'
import { hashText } from '@shared/prompts/prompt-envelope/hash'
import { derivePromptSegmentCacheAffinity } from '@shared/prompts/prompt-envelope/placement'
import type { PromptSegmentPlacement } from '@shared/prompts/prompt-envelope/types'
import { estimateModelTextTokens, type TextTokenFamily } from '@shared/runtime/context/providerTextTokenEstimate'
import type { PromptSegmentContent, EffectivePromptSegment } from '@shared/runtime/runtimeContextLedgerContract'
import type { ChatDispatchSystemPromptBlockId } from './chat-dispatch-system-prompt-inventory'
import { AGENT_PRESET_SYSTEM_PROMPT_HEADER } from './runtime-instruction-guidance'

export const systemPromptBlockTitles: Record<ChatDispatchSystemPromptBlockId, string> = {
  'narration-guidance': '协作与进度沟通', 'project-memory-guidance': '项目记忆使用规则',
  'runtime-permissions': '本轮权限', 'context-scope': '上下文状态规则', 'skills-catalog': '技能目录',
  'tool-action-surface': '工具与能力', 'agent-preset': '角色预设', 'model-tuning': '模型调优',
  continuation: '续写指引', 'gen-ui-turn-context': '交互视图状态',
  'explicit-skill': '本轮指定技能', 'workspace-reference-update': '工作区资料更新',
}

export function projectPromptSegment(part: PromptSegmentContent, placement: EffectivePromptSegment['placement'], family: TextTokenFamily): EffectivePromptSegment {
  return { ...part, placement, cacheAffinity: placement === 'model-step' ? 'tail' : derivePromptSegmentCacheAffinity(placement), enabled: true,
    contentHash: hashText(part.content), estimatedTokens: estimateModelTextTokens(part.content, family),
    excerpt: part.content.split('\n', 1)[0] ?? '' }
}

export function projectSystemPromptBlock(
  block: { id: ChatDispatchSystemPromptBlockId; source: string; placement: PromptSegmentPlacement; text: string },
  family: TextTokenFamily, sections?: PromptSegmentContent[], tuning?: ModelTuningOverlay,
): EffectivePromptSegment[] {
  const { id, placement, source, text: content } = block
  if (id === 'agent-preset' && sections?.length) {
    if (sections.map(section => section.content).join('\n\n') === content) return sections.map(section => projectPromptSegment(section, placement, family))
    const parts: PromptSegmentContent[] = [{ id: 'agent-preset-header', title: '人格装配说明', source,
      category: 'host-policy', content: AGENT_PRESET_SYSTEM_PROMPT_HEADER }, ...sections]
    if (parts.map(part => part.content).join('\n\n') === content) return parts.map(part => projectPromptSegment(part, placement, family))
  }
  const category = id === 'model-tuning' ? 'model-tuning' : id === 'agent-preset' ? 'persona-preset'
    : placement === 'capability-contract' ? 'capability-surface' : 'host-policy'
  const item = projectPromptSegment({ id, title: systemPromptBlockTitles[id], category, source, content }, placement, family)
  return [id === 'model-tuning' && tuning && tuning.content === content
    ? { ...item, family: tuning.family, builtinFamilyEnabled: tuning.builtinFamilyEnabled, matchedRules: tuning.matchedRules, traits: tuning.traits } : item]
}

export function projectExternalPromptSegments(context: readonly HarnessExternalContext[], family: TextTokenFamily): EffectivePromptSegment[] {
  return context.flatMap(entry => {
    if (entry.id === 'local-discovery' && typeof entry.metadata?.discoveryKey === 'string') {
      const content = entry.content.flatMap(part => part.type === 'text' ? [part.text] : []).join('\n')
      const reason = entry.metadata.discoveryReason === 'attachment' ? '附件类型与当前请求'
        : entry.metadata.discoveryReason === 'name' ? '名称' : '别名'
      return [projectPromptSegment({ id: entry.id, title: '本轮能力匹配 · ' + reason, source: 'local-discovery', category: 'capability-surface', content }, 'user-turn-tail', family)]
    }
    if (entry.id === 'plugin-response-schema' && entry.metadata?.extensionResponseSchema === true) {
      const content = entry.content.flatMap(part => part.type === 'text' ? [part.text] : []).join('\n')
      return [projectPromptSegment({ id: entry.id, title: 'JSON 输出约束', source: 'agentRuntimeV1.responseJsonSchema', category: 'host-policy', content }, 'user-turn-tail', family)]
    }
    const block = entry.metadata?.pluginContext
    if (isJsonObject(block) && typeof block.id === 'string' && typeof block.title === 'string') {
      const scene = block.scene
      if (!isJsonObject(scene) || typeof scene.packageId !== 'string'
        || typeof scene.extensionId !== 'string' || typeof scene.extensionName !== 'string') return []
      const content = entry.content.flatMap(part => part.type === 'text' ? [part.text] : []).join('\n')
      return [projectPromptSegment({ id: block.id, title: block.title, source: 'agentRuntimeV1.contextBlocks', category: 'plugin-context', content,
        scene: { packageId: scene.packageId, extensionId: scene.extensionId, extensionName: scene.extensionName,
          ...(typeof scene.sessionProfileId === 'string' && { sessionProfileId: scene.sessionProfileId }) } },
      entry.metadata?.placement === 'runtime-context' ? 'runtime-context' : 'user-turn-tail', family)]
    }
    const hook = entry.metadata?.promptHook
    if (!hook || typeof hook !== 'object' || !('id' in hook) || typeof hook.id !== 'string'
        || typeof hook.title !== 'string' || typeof hook.source !== 'string') return []
    const content = entry.content.flatMap(part => part.type === 'text' ? [part.text] : []).join('\n')
    const placement = entry.metadata?.placement === 'model_step' ? 'model-step' : 'user-turn-tail'
    return content ? [projectPromptSegment({ id: hook.id, title: hook.title, source: hook.source, category: 'plugin-hook', content }, placement, family)] : []
  })
}
