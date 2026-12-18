// SPDX-License-Identifier: MPL-2.0
import { useCallback } from 'react'
import { translateDeferredSourceText } from '@shared/i18n/sourceText'
import { useI18n } from '@/i18n/I18nProvider'
import { usePrototypeText, type PrototypeText } from '@/i18n/usePrototypeText'

export const auxiliaryTaskNames = { default: '默认辅助模型', dream: 'Dream 记忆整理', research: '主动研究评估', discovery: '需求识别', compaction: '上下文压缩', prediction: '输入预测' }
export const capabilityNames = {
  'text.generate': '文字生成', 'text.extract': '结构化提取', 'media.understand': '媒体理解',
  'image.generate': '图像生成', 'image.edit': '图像编辑', 'video.generate': '视频生成', 'model3d.generate': '3D 生成',
  'speech.synthesize': '语音合成', 'speech.transcribe': '语音转写', 'document.ocr': '文字识别',
}

const english: Record<string, string> = {
  '生成参数': 'Generation parameters', '质量': 'Quality', '文件格式': 'File format', '背景模式': 'Background',
  '透明': 'Transparent', '不透明': 'Opaque', '画幅': 'Aspect ratio', '时长（秒）': 'Duration (seconds)',
  '生成音频': 'Generate audio', '开启': 'On', '按模型决定': 'Model default', '本地模型固定': 'Locked by local model',
  '自适应': 'Adaptive', '恢复继承': 'Restore inheritance',
  '全局默认': 'Global default',
  '创建时保留': 'At creation',
  '采用 Agent 当前值': 'Use current agent setting',
  '恢复创建时选择': 'Restore initial setting',
  '会话创建时的选择': 'Initial conversation setting',
  '创建时的选择保留在本会话。更改 Agent 默认值只影响新会话。': 'The initial selection stays with this conversation. Changes to agent defaults apply to new conversations.',
  'Agent 现在使用': 'Current agent setting',
  '生图设置': 'Image settings',
  '视频设置': 'Video settings',
  '3D 设置': '3D settings',
  '朗读设置': 'Read-aloud settings',
  '识别设置': 'Transcription settings',
  '插件通用设置': 'Plugin defaults',
  '通用 · {{purpose}}': 'Default · {{purpose}}',
  '仅允许手动选择': 'Manual selection only',
  '未加入模型名单': 'Not in the model list',
  '未匹配到默认模型': 'No default model matched',
  '查看{{source}}': 'View {{source}}',
  '恢复跟随 Agent 默认': 'Use agent default again',
  '旧会话选择': 'Saved with conversation',
  '同一模型按请求处理生图或编辑。新会话保留创建时的选择。': 'The same model generates or edits images according to the request. Conversations retain their initial choice.',
  '新会话保留创建时的选择，可单独修改。': 'New conversations retain their initial choice and can be changed separately.',
  '模型不适用于此渠道': 'Model does not match this channel',
  '跟随全局默认': 'Use global default',
  '插件': 'Plugins', '插件设置': 'Plugin settings', '插件能力路由': 'Plugin routing',
  '任务分配': 'Task assignment', '模型档位': 'Model tiers', '共享能力与适配': 'Shared capabilities and adapters',
  '跟随默认辅助模型': 'Use default auxiliary model', '跟随会话模型': 'Use conversation model',
  '跟随{{source}}': 'Use {{source}}', '沿用秘书设置': 'Use Secretary settings', '会话任务': 'Conversation tasks',
  '会话与发送': 'Conversation and sending', '全局预测与压缩': 'Global prediction and compaction',
  '查看{{source}}设置': 'View {{source}} settings', '恢复跟随{{source}}': 'Use {{source}} again',
  '取消指定': 'Clear selection', '会话模型': 'Conversation model', '能力路由': 'Capability routing',
  '暂无可用的插件任务': 'No plugin tasks available', '已限定本机': 'Local only',
  '只选择模型，不更改执行授权。': 'Selecting a model does not grant permission to run.',
  '仅在插件请求该档位时使用，推理强度单独设置。': 'Used when a plugin requests this tier. Reasoning is configured separately.',
  '能力路由中的模型按用途分配，插件未单独指定时跟随这里。': 'Model assignments by capability apply unless overridden by a plugin.',
  '已关闭此能力': 'Capability disabled', '仅本机处理受上级限制': 'Local-only processing is required by a parent setting',
  '添加用途': 'Add capability', '未指定档位模型': 'No model assigned to this tier',
  '默认 3D 模型': 'Default 3D model', '3D 生成': '3D generation',
  '3D 渠道不可用，请检查渠道或重新选择': '3D channel unavailable. Check the channel or select another.',
  '3D 模型不可用，请重新选择': '3D model unavailable. Select another.',
  '插件模型档位': 'Plugin model tiers',
  '快速': 'Fast',
  '均衡': 'Balanced',
  '深入': 'Deep',
  '未指定': 'Unassigned',
  '待重选': 'Reselect',
  '渠道已停用': 'Channel disabled',
  '凭据支持范围不同': 'Different credential support',

  '插件任务路由': 'Plugin task routes', '能力类型': 'Capability', '选择范围': 'Scope',
  '全局能力': 'Global capability', '插件默认': 'Plugin default', '任务设置': 'Task override', '沿用上级': 'Inherit',
  '文字生成': 'Text generation', '结构化提取': 'Structured extraction', '媒体理解': 'Media understanding',
  '图像生成': 'Image generation', '图像编辑': 'Image editing', '视频生成': 'Video generation',
  '语音合成': 'Speech synthesis', '语音转写': 'Transcription', '文字识别': 'OCR',
  '未获执行授权': 'Execution not authorized', '插件已停用': 'Plugin disabled', '已关闭': 'Disabled',
  '上级已关闭此能力': 'Disabled by parent setting', '当前渠道不支持此输入': 'Unsupported input for this channel',
  '无法读取插件任务': 'Could not load plugin tasks', '管理插件': 'Manage plugins', '本机识别工具不可用': 'Local OCR engine unavailable',
  '本机识别工具': 'Local OCR engine', '根据实际资料检查': 'Checked for the submitted media',
  '渠道检查仅验证本机端点，无法保证第三方服务不联网。': 'A local endpoint does not guarantee that a third-party service stays offline.',
  '辅助模型': 'Auxiliary models', '全局设置': 'Global settings', '默认辅助模型': 'Default auxiliary model',
  '管理路由': 'Manage routing',
  '当前使用 {{model}}。上方选择保留，取消跟随后生效。': 'Using {{model}}. The selection above applies again when you stop using the global default.',
  'Dream 记忆整理': 'Dream memory consolidation', '主动研究评估': 'Research evaluation',
  '需求识别': 'Needs discovery', '未选择辅助模型时不分析消息': 'No messages are analyzed until an auxiliary model is selected.',
  '后台预算已达限制': 'Background budget reached',
  '上下文压缩': 'Context compaction', '输入预测': 'Input prediction',
  '未配置': 'Not configured', '保留原选择': 'Keep original', '跟随全局': 'Use global default',
  '沿用任务原模型': 'Uses the original task model', '保留原推理，仅用首选': 'Primary only, original reasoning',
  '全局未配置，沿用原模型': 'No global default, using original model',
  '选择模型不会开启后台任务，也不会更改主聊天。': 'Selecting a model does not enable background tasks or affect the main chat.',
  '仅本机处理': 'Local only', '全局已限定本机': 'Local only by global setting', '仅限本机，已排除远端模型': 'Remote model excluded by local-only policy',
  '推理强度': 'Reasoning', '沿用候选设置': 'Use candidate setting', '模型默认': 'Model default',
  '关闭推理': 'Off', '低': 'Low', '中': 'Medium', '高': 'High', '极高': 'Extra high', '最大': 'Maximum',
  '不支持此推理强度': 'Unsupported reasoning level', '无可调档位': 'Reasoning not adjustable',
  '配置失效': 'Invalid selection', '组合已移除，请重新选择': 'Group removed. Choose another route.',
  '尚未选择本机模型': 'No local model selected', '渠道或模型已不可用': 'Channel or model unavailable',
  '未配置可用端点': 'No usable endpoint', '没有可用凭据': 'No usable credentials',
  '本机': 'Local', '首选': 'Primary', '备用 {{n}}': 'Fallback {{n}}', '另有 {{n}} 项备用': 'Fallbacks · {{n}}',
  '直连模型': 'Direct models', '模型组合': 'Model groups', '新建组合': 'New group', '组合名称': 'Group name',
  '添加候选模型': 'Add a model', '组合 {{n}}': 'Group {{n}}', '未被引用': 'Not in use', '用于 {{tasks}}': 'Used by {{tasks}}',
  '尚无组合，单个模型可直接在上方选择。': 'No groups yet. You can select individual models above.',
  'Dream、主动研究和需求识别按顺序尝试指定模型。': 'Dream, research and needs discovery try these models in order.',
  '请填写名称并添加模型': 'Enter a name and add a model', '请区分同名组合': 'Choose a distinct group name',
  '上移': 'Move up', '下移': 'Move down', '移除': 'Remove', '删除组合': 'Delete group',
  '删除“{{name}}”后，引用它的任务将无法使用此组合。保存后生效。': 'Deleting “{{name}}” will leave references to this group unavailable. Takes effect on save.',
  '编辑': 'Edit', '收起': 'Collapse', '取消更改': 'Discard changes', '保存更改': 'Save changes', '已保存': 'Saved',
  '未保存': 'Unsaved', '保存中…': 'Saving…', '正在读取…': 'Loading…', '重新读取': 'Reload',
  '设置已在别处更新。取消更改后查看最新设置。': 'Settings changed elsewhere. Discard your edits to reload.',
  '保存失败，请检查配置后重试': 'Failed to save. Review your settings and retry.',
  '无法读取辅助模型配置': 'Could not load auxiliary model settings',
  '模型与渠道': 'Models & channels', '管理渠道': 'Manage channel', '暂无直连模型': 'No direct models',
  '配置检查通过': 'Configuration valid', '测试推理': 'Test inference', '测试中…': 'Testing…',
  '将向所选模型发送一条合成请求，可能消耗额度。': 'Sends a synthetic request to this model. Usage may be charged.',
  '推理成功': 'Inference succeeded', '推理失败': 'Inference failed',
  '额度尚未恢复': 'Waiting for quota', '身份验证失败': 'Authentication failed',
  '账务受限': 'Billing restricted', '请求受限': 'Rate limited', '本机服务不可用': 'Local service unavailable',
  '服务暂时异常': 'Temporary service error', '设备离线': 'Offline', '请求被拒绝': 'Request denied',
  '已取消': 'Cancelled', '结果格式无效': 'Invalid result format', '暂不可用': 'Unavailable',
  '执行路径': 'Execution path', '模型采样 {{n}} 次': '{{n}} model samples', '未采样': 'Not sampled',
  '恢复时间': 'Retry at', '已采用': 'Used', '超出上下文容量': 'Context window exceeded',
  '仅检查配置。可在渠道设置检查连接，或发送合成请求测试推理。': 'Configuration only. Check connectivity in channel settings or test inference with a synthetic request.',
}

const reasons = new Map(Object.entries({
  disabled: '已关闭', missing_group: '组合已移除，请重新选择', missing_channel: '未匹配到默认模型',
  manual_only: '仅允许手动选择', model_not_allowed: '未加入模型名单',
  unsupported_input: '当前渠道不支持此输入', missing_ocr: '本机识别工具不可用',
  missing_model: '渠道或模型已不可用', local_only: '仅限本机，已排除远端模型', unsupported_tier: '不支持此推理强度',
  channel_disabled: '渠道已停用', credential_scope_mismatch: '凭据支持范围不同',
  no_credentials: '没有可用凭据', no_endpoint: '未配置可用端点', credentials_unavailable: '没有可用凭据',
  quota_wait: '额度尚未恢复', authentication: '身份验证失败', billing: '账务受限', rate_limit: '请求受限',
  local_unavailable: '本机服务不可用', transient: '服务暂时异常', offline: '设备离线', denied: '请求被拒绝',
  cancelled: '已取消', invalid_output: '结果格式无效', context_overflow: '超出上下文容量', usage_budget: '后台预算已达限制',
}))

export function auxiliaryIssueLabel(code?: string) {
  return code ? reasons.get(code) ?? '暂不可用' : ''
}

export function useAuxiliaryText(): PrototypeText {
  const { locale, runtimeLocale, t } = useI18n()
  const fallback = usePrototypeText()
  return useCallback((source, params) => Object.hasOwn(english, source)
    ? translateDeferredSourceText(runtimeLocale ?? locale, source, english[source], t, params)
    : fallback(source, params), [fallback, locale, runtimeLocale, t])
}
