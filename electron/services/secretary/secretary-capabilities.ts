// SPDX-License-Identifier: MPL-2.0
import type { HbsAssistantHubSnapshot } from '@hongbaoshu/frontend-api/plugin'
import { isComputerUseToolName } from '@shared/computer-use/computerUseTools'
import { TOOL_USER_PRESENTATION } from '@shared/tools/toolUserPresentation'
import { createSessionExecutionRoute } from '@shared/runtime/sessionExecutionRoute'
import { previewDirectModelRoute } from '@shared/providers/directModelProtocol'
import { bindMediaReader } from '../workspace/media/media-review'
import { resolveMediaReadRoute } from '@shared/tools/mediaRead'
import { SECRETARY_SURFACE } from '@shared/workspace/capabilityPolicy'
import { formatChatSkillCommand } from '@shared/assets/chatSkillCommand'
import { availableChatSkills } from '../assets/skill-discovery'
import { hasRequiredControlPlugin } from '../host/control-tool-availability'
import { ensureBrowserControlPlugin } from '../browser/browser-control-plugin'
import { ensureComputerUsePlugin } from '../computer-use/computer-use-plugin'
import { ensureSessionRuntimeAssetInventory } from '../harness/agents/runtime-asset-inventory'
import { resolveSessionToolSurfacePolicy } from '../harness/agents/agent-runtime-context-policy'
import { getSessionMetadata } from '../persistence/database/app-database'
import { loadConfig } from '../config/config-store'
import { resolveSessionCapabilityPolicy } from '../harness/agents/workspace-session-profile'
import { hasInspectableRuntime } from '../gen-ui/runtime-requests'

import { secretaryGovernanceTools } from './secretary-tool-disclosure'

const secretaryLabels: Record<string, [string, string]> = {
  secretary_profile: ['助手偏好自配置','查看或按用户指令调整秘书人设、语音、活跃窗口、审批策略、记忆提炼准则与常驻设备开关。'],
  secretary_history: ['聊天记录', '搜索当前联系人历史，回读原文及相邻消息。'],
  secretary_memory: ['个人记忆', '查阅或更新长期事实。'],
  secretary_matter: ['持续事项', '按需查询、创建、修改和结束跨话题委托。'],
  secretary_routines: ['监控例程', '管理定时提醒与监控。'],
  secretary_specialists: ['专职分身', '配置分身与委派任务。'],
  secretary_work_accounts: ['工作账号策略', '查看专属邮箱与 GitHub 状态，或按用户指令调整自主决策方式。'],
  secretary_github: ['专属 GitHub 审查', '通过专属账号读取仓库 PR 变更与 CI，生成提案或按授权合并、关闭与留评。'],
  secretary_calendar: ['日历', '查看日程与可用时间。'],
  secretary_drive: ['云盘', '查找文档并读取文本。'],
  secretary_email: ['专属邮箱收发', '通过专属邮箱读取来信，生成草稿提案或按授权回复、归档与标已读。'],
  secretary_handoff_coding: ['跨会话协同', '查询工作区会话、读取进展或委派和续聊任务。'],
  secretary_call_user: ['通话控制', '发起来电、挂断或设置忙线。'],
  send_voice_message: ['发送语音', '合成并发送可播放的语音条。'],
  send_sticker: ['发送表情', '从收藏中选用表情。'],
  secretary_stickers: ['管理表情', '生成、收藏和发送角色表情。'],
  secretary_avatar: ['角色头像', '生成头像或选用内置头像。'],
  secretary_presence: ['状态与签名', '更改自己的状态和个性签名。'],
  secretary_reaction: ['消息表态', '给用户消息贴一个表态。'],
}

const groups = [
  ['日常助理核心', '管理记忆、例程、联系人及工作账号，处理日常沟通。', ['secretary_history','secretary_memory','secretary_matter','secretary_routines','secretary_specialists','secretary_work_accounts','secretary_github','secretary_email','secretary_calendar','secretary_drive','secretary_call_user','secretary_presence','secretary_reaction','ask_user_question','get_goal','create_goal','update_goal']],
  ['联网检索与受控浏览器', '检索公开信息，使用已启用的浏览器查看和展示网页。', ['web_search','web_fetch','browser','present_browser']],
  ['表情、语音与多模态创作', '查看图片、读取音视频、管理头像与表情，生成或转写媒体。', ['view_image','media_read','extract_keyframes','secretary_avatar','secretary_stickers','send_sticker','send_voice_message','generate_video', 'generate_audio', 'generate_3d', 'generate_image','transcribe_media']],
  ['本机命令与桌面控制', '运行本机命令，观察和操作已授权的桌面窗口。', ['run_command','task_output','live_watch','window_manage','observe','inspect_visual','act']],
  ['文件交付与跨会话协同', '查阅文件、交付成果，并与其他工作区会话协作。', ['deliver_artifact','publish_ui','inspect_runtime','secretary_handoff_coding','file_read','glob_files','search_files']],
  ['技能、插件与系统配置','创建与管理技能、插件、MCP 服务、模型渠道、本地模型及应用与助手偏好设置。',secretaryGovernanceTools],
] as const

export function secretaryToolAvailable(id: string) {
  if (id === 'control_runtime') return false
  if (id.startsWith('secretary_') && !Object.hasOwn(secretaryLabels,id)) return false
  return hasRequiredControlPlugin(id)
}

const manuals = {
  browser: 'extension:hbs.browser-control:browser-control',
  desktop: 'extension:hbs.computer-use:computer-use',
  publish_ui: 'hbs-generative-ui',
  generate_image: 'hbs-image-generation',
  generate_video: 'hbs-video-generation',
  generate_audio: 'hbs-audio-generation',
  generate_3d: 'hbs-3d-generation',
  manage_plugins: 'hbs-plugin-author',
  manage_model_library: 'hbs-local-model-author',
  manage_skills: 'hbs-plugin-author',
}
const hiddenSkills = new Set([...Object.values(manuals),'extension:hbs.secretary:secretary'])
export function secretaryRoleSkills(configured: readonly string[], admitted: readonly string[]) {
  const automatic = Object.entries(manuals).filter(([tool]) => tool === 'desktop'
    ? admitted.some(isComputerUseToolName) : admitted.includes(tool)).map(([,id]) => id)
  return [...new Set([...configured.filter(id => !hiddenSkills.has(id)), ...automatic])]
}
function observationHints(sessionId?: string): Record<string, string> {
  const metadata = sessionId && getSessionMetadata(sessionId)
  if (!sessionId || !metadata) return {
    media_read: '仅在当前模型和渠道允许时可用。预览文件不会让模型自动读取。',
    inspect_runtime: '仅在本会话有已打开且声明了读取能力的视图时可用。',
  }
  const config = loadConfig()
  const policy = resolveSessionToolSurfacePolicy(config, metadata)
  const route = createSessionExecutionRoute({ selectionId: metadata.preferredModelId })
  const preview = route?.apiProvider && previewDirectModelRoute(route.apiProvider, route.model, config.providers[route.apiProvider])
  const implementation = preview ? resolveMediaReadRoute(preview) : undefined
  const reader = bindMediaReader(config, implementation, policy.disabledMediaRoutes)
  return {
    media_read: typeof reader === 'object' ? '可通过已配置的媒体理解渠道复核选定片段。'
      : !implementation ? '当前模型或渠道未确认支持音视频读取。预览文件不会让模型自动读取。'
      : policy.disabledMediaRoutes?.includes(implementation) ? '工具设置已停用此渠道的音视频读取。'
        : '实际读取取决于本轮模型和渠道。预览文件不会让模型自动读取。',
    inspect_runtime: policy.generativeUiPolicy === 'off' ? '交互视图已关闭。' : hasInspectableRuntime(sessionId)
      ? '只能读取视图已声明的内容。' : '本会话暂时没有可读取的运行视图。',
  }
}
function scopeFor(sessionId?: string) {
  return resolveSessionCapabilityPolicy(loadConfig(), sessionId ? getSessionMetadata(sessionId) ?? {} : {}, null, SECRETARY_SURFACE)
}

export function secretaryToolGroups(sessionId?: string, policy = scopeFor(sessionId)): NonNullable<HbsAssistantHubSnapshot['toolGroups']> {
  const hints = observationHints(sessionId)
  return groups.map(([name, description, ids]) => ({ name, description, tools: ids.filter(id =>
    policy?.tools[id] !== 'off' && secretaryToolAvailable(id)).map(id => {
    const [label, description] = secretaryLabels[id] ?? TOOL_USER_PRESENTATION[id as keyof typeof TOOL_USER_PRESENTATION]
    return { id, name: label, description: description + (hints[id] ?? '') }
  }) }))
}

export async function secretarySkillShortcuts(sessionId: string, enabled: readonly string[]) {
  const inventory = await ensureSessionRuntimeAssetInventory(null)
  const policy = scopeFor(sessionId)
  const metadata = getSessionMetadata(sessionId)
  const allowed = new Set(enabled)
  if (metadata?.sessionProfile !== 'secretary-specialist' && !metadata?.secretaryBackground) allowed.add('extension:hbs.secretary:secretary')
  return availableChatSkills(inventory).flatMap(({ asset, scope }) =>
    allowed.has(asset.id) && policy?.skills[asset.id] !== 'off' && asset.slots?.includes('secretary.composer')
      ? [{ name: asset.name, command: formatChatSkillCommand(asset.id, scope) }] : [])
}

export async function secretaryCapabilityChoices(sessionId?: string) {
  await Promise.all([ensureBrowserControlPlugin(), ensureComputerUsePlugin()])
  const inventory = await ensureSessionRuntimeAssetInventory(null)
  const policy = scopeFor(sessionId)
  const toolGroups = secretaryToolGroups(sessionId, policy)
  const skills: NonNullable<HbsAssistantHubSnapshot['skills']> = availableChatSkills(inventory)
    .filter(({asset}) => !hiddenSkills.has(asset.id) && policy?.skills[asset.id] !== 'off').map(({ scope, asset }) => ({
      scope, id: asset.id, name: asset.name, description: asset.description ?? '',
      category: /^extension:hbs\.office:(word|excel|powerpoint|pdf)$/u.test(asset.id) ? 'office'
        : scope === 'system' && ['format','proofread','improve-writing','explain'].includes(asset.id) ? 'writing' : 'custom',
    }))
  return { skills, toolGroups, tools: toolGroups.flatMap(group => group.tools.map(tool => tool.id)),
    mcpServers: inventory.assets.flatMap(({asset}) => asset.kind === 'mcp-server' && !policy?.mcpDisabled.includes(asset.id) ? [{id: asset.id, name: asset.name}] : []) }
}
