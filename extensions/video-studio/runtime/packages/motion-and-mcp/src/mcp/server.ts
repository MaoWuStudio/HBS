// SPDX-License-Identifier: MPL-2.0
import { Server, type Tool } from '@modelcontextprotocol/server'
import { serveStdio } from '@modelcontextprotocol/server/stdio'
import { z } from 'zod'
import { Engine } from './engine.ts'
import type { Params, ToolContext } from './engine.ts'
import { requestGrants } from './leaseAndSlotResolver.ts'
import { workspace, workspaceActions } from './tools/videoWorkspaceTool.ts'
import { mediaFacts, mediaActions } from './tools/videoMediaFactsTool.ts'
import { timeline, timelineActions } from './tools/videoTimelineTool.ts'
import { deliver, deliverActions } from './tools/videoDeliverTool.ts'

const strings = [
  'projectId',
  'title',
  'description',
  'turnId',
  'summary',
  'status',
  'assetId',
  'leaseId',
  'fileName',
  'role',
  'jobId',
  'cardId',
  'subjectId',
  'templateId',
  'html',
  'editId',
  'capsuleId',
  'subtitleMode',
  'platform',
]
const fields: Record<string, Record<string, unknown>> = Object.fromEntries(strings.map((k) => [k, { type: 'string' }]))
for (const k of ['edit', 'capsule', 'intent', 'asrResult', 'options', 'roi', 'params', 'tokenOverrides', 'paramsPatch'])
  fields[k] = { type: 'object' }
fields.subjectIds = { type: 'array', items: { type: 'string' } }
fields.tags = { type: 'array', items: { type: 'string' } }
fields.ttsSentences = { type: 'array', items: { type: 'object' } }
fields.smartRender = { type: 'boolean' }
fields.autoBootstrap = { type: 'boolean' }
fields.ptsUs = { type: 'integer', minimum: 0 }
fields.coalesceWindowMs = { type: 'integer', minimum: 0 }
fields.projectId!.description = '工作区项目使用 video.studio 槽位的项目 ID；独立项目可在创建时由服务分配。'
fields.leaseId!.description = '宿主签发的只读文件租约 ID。服务从调用元数据解析源文件。'
fields.intent!.description = '以 get_intent 返回的完整剪辑意图为起点，保留其 revision 再提交。'
fields.edit!.description =
  '直改记录，包含 pathKey、targetLabel、timecodeLabel、fromValue、toValue、fromLabel、toLabel。'
fields.paramsPatch!.description = '按模板字段键修改，支持 rows[0].v 形式的表格单元格。'
fields.options!.description = '编译参数，可设 width、height、sampleRate 和有理数 fpsRate（num、den）。'
fields.subtitleMode = { type: 'string', enum: ['burn', 'track'], description: '烧入画面或封装可切换字幕轨。' }
fields.capsule!.description = '批注包含 source（monitor/transcript/timeline）、timeUs、comment 和可选定位信息。'
const argumentsByAction: Record<string, string> = {
  create_project: 'projectId title',
  get_project: 'projectId',
  list_projects: '',
  list_subjects: 'projectId',
  bind_subjects: 'projectId subjectIds',
  push_direct_edit: 'projectId edit coalesceWindowMs',
  undo_direct_edit: 'projectId editId',
  undo_all_direct_edits: 'projectId',
  list_capsules: 'projectId status',
  upsert_capsule: 'projectId capsuleId capsule',
  delete_capsule: 'projectId capsuleId',
  get_job: 'projectId jobId',
  list_jobs: 'projectId',
  cancel_job: 'projectId jobId',
  ingest_leased_file: 'projectId leaseId assetId role asrResult autoBootstrap',
  ingest_plugin_media: 'projectId fileName assetId role ttsSentences',
  get_facts: 'projectId assetId',
  probe_asset: 'projectId assetId',
  start_proxy_job: 'projectId assetId',
  build_waveform: 'projectId assetId',
  analyze_signals: 'projectId assetId roi',
  split_broll_shots: 'projectId assetId',
  detect_burned_subtitles: 'projectId assetId',
  build_dual_transcript: 'projectId assetId asrResult ttsSentences',
  extract_boundary_frame: 'projectId assetId ptsUs',
  get_intent: 'projectId',
  commit_intent: 'projectId intent turnId summary',
  rollback_turn: 'projectId turnId',
  compile_timeline: 'projectId options',
  register_motion_card: 'projectId cardId templateId html subjectId params tokenOverrides',
  patch_motion_card_params: 'projectId cardId paramsPatch',
  validate_motion_html: 'html',
  build_seam_audition_plan: 'projectId options title',
  start_mp4_export_job: 'projectId options subtitleMode smartRender title',
  export_jianying_draft: 'projectId options title',
  build_creator_draft_proposal: 'projectId jobId platform title description tags',
}
function description(name: string, help: string, actions: readonly string[]): Tool {
  const keys = new Set(actions.flatMap((a) => argumentsByAction[a]!.split(' ').filter(Boolean)))
  return {
    name,
    description: help,
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: [...actions] },
        ...Object.fromEntries([...keys].map((k) => [k, fields[k]])),
      },
      required: ['action'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, openWorldHint: false },
  }
}
const specs = [
  description('video_workspace', '管理项目、主体、直改和批注，用 get_job 读取后台任务结果。', workspaceActions),
  description(
    'video_media_facts',
    '通过宿主文件租约导入素材，分析媒体或生成审片代理。长任务返回 jobId。',
    mediaActions,
  ),
  description('video_timeline_compile', '提交与回滚剪辑回合、编译时间线、编辑和验证 HTML 动效卡。', timelineActions),
  description('video_deliver', '排队导出 MP4、剪映草稿或接缝试听，或生成待确认的创作者草稿提案。', deliverActions),
]
const handlers: Record<string, (context: ToolContext, input: Params) => Promise<unknown>> = {
  video_workspace: workspace,
  video_media_facts: mediaFacts,
  video_timeline_compile: timeline,
  video_deliver: deliver,
}
const object = (v: unknown): v is Params => !!v && typeof v === 'object' && !Array.isArray(v)
export function makeServer(engine: Engine) {
  const server = new Server({ name: 'video-engine', version: '0.1.0' }, { capabilities: { tools: {} } })
  server.setRequestHandler('tools/list', async () => ({ tools: specs, ttlMs: 0, cacheScope: 'private' }))
  server.setRequestHandler('tools/call', async (req) => {
    try {
      const tool = specs.find((t) => t.name === req.params.name)
      if (!tool) throw Error('未知视频工具')
      const args = z.record(z.string(), z.unknown()).parse(req.params.arguments ?? {})
      const action = z.string().parse(args.action)
      const allowed = (tool.inputSchema.properties?.action as { enum: string[] }).enum
      if (!allowed.includes(action)) throw Error('该工具不支持此动作')
      const keys = new Set(['action', ...argumentsByAction[action]!.split(' ')])
      if (Object.keys(args).some((k) => !keys.has(k))) throw Error('工具参数包含未声明的字段')
      const grants = requestGrants(req.params._meta)
      const value = await handlers[tool.name]!({ engine, grants }, args)
      const projectId = action === 'create_project' && object(value) ? value.projectId : args.projectId
      const result = object(value) && object(value.result) ? value.result : undefined
      const artifact =
        result?.type === 'hbs.artifact_delivery'
          ? { type: result.type, schemaVersion: result.schemaVersion, artifact: result.artifact }
          : {}
      const events =
        typeof projectId === 'string' && action !== 'validate_motion_html' && action !== 'list_projects'
          ? engine.events(projectId)
          : []
      const structuredContent = { ok: true, value, ...artifact, _hbsEvents: events }
      return {
        content: [{ type: 'text', text: JSON.stringify(result?.type === 'hbs.artifact_delivery' ? artifact : value) }],
        structuredContent,
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : '视频工具调用失败'
      return {
        isError: true,
        content: [{ type: 'text', text: message }],
        structuredContent: { ok: false, error: { code: 'VIDEO_TOOL_ERROR', message } },
      }
    }
  })
  return server
}
export function startVideoEngine(dataRoot: string) {
  const engine = new Engine(dataRoot)
  const handle = serveStdio(() => makeServer(engine), { legacy: 'serve', onerror: (e) => console.error(e.message) })
  process.stdin.once('end', () => {
    void handle.close().finally(() => engine.close())
  })
  return handle
}
