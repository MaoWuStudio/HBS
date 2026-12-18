// SPDX-License-Identifier: MPL-2.0
import { Server, type Tool } from '@modelcontextprotocol/server'
import { serveStdio } from '@modelcontextprotocol/server/stdio'
import { dispatch } from './dispatch.js'
import { LibraryStore } from './storage/library-store.js'
import { EngineError, sanitizeToolOutputForModel, string } from './types.js'

const store = new LibraryStore(string(process.env.PLUGIN_DATA, 'PLUGIN_DATA'))
const text = { type: 'string' }, texts = { type: 'array', items: text }, numeric = { type: 'number' }, flag = { type: 'boolean' }, data = { type: 'object', additionalProperties: true }
const fields: NonNullable<Tool['inputSchema']['properties']> = {
  worldId: text, token: { type: 'string', description: '本回合观察包中的角色凭据。' }, action: text, templateId: text, title: text, slot: text, cartridge: data, target: text, transferId: text, byteLength: numeric, base64: text,
  text: text, kind: { type: 'string' }, object: text, effect: text, destination: text, milliseconds: numeric, enabled: flag, messageId: text, patch: data, triggers: data, views: data, truth: text, id: text,
  deviceId: text, wallpaper: text, osSkin: text, network: text, powerOn: flag, charging: flag, battery: numeric, channelId: text, members: texts, name: text, seq: numeric, beforeSeq: numeric, entryId: text, query: text,
  limit: numeric, offset: numeric, muted: flag, recipient: text, mode: text, untilAt: numeric, feed: text, topicTag: text, postId: text, parentId: text, media: texts, mediaId: text,
  visibility: { type: 'string', enum: ['public', 'friends', 'selected', 'private'] }, visibleTo: texts, asAccountId: text, nickname: text, handle: text, error: text, claimId: text,
  persona: text, height: numeric, node: text, parent: { type: ['string', 'null'] } as unknown as NonNullable<Tool['inputSchema']['properties']>[string], level: numeric, x: numeric, y: numeric, outdoors: flag, objects: texts,
}
const im = ['listThreads', 'openDm', 'createGroup', 'invite', 'members', 'read', 'send', 'sendMedia', 'sendCard', 'sendLocation', 'recall', 'mute']
const social = ['listPosts', 'getPostThread', 'trends', 'post', 'repost', 'comment', 'like', 'bookmark', 'view', 'setVisibility', 'follow', 'listAccounts', 'createAlt']
const device = ['listDevices', 'pickUpDevice', 'placeDeviceAtCurrentNode', 'configureDevice', 'map.open', 'map.route', 'screen', 'profile.get', 'profile.update', 'profile.shareLocation', 'profile.endShare', 'life.notifications']
function tool(name: string, description: string, actions: string[], keys: string[], required: string[], readOnly = false): Tool {
  const admin = name.startsWith('airp_')
  const properties = Object.fromEntries([...new Set([...keys, ...required])].map(k => [k, fields[k]]))
  if (actions.length) properties.action = { type: 'string', enum: actions }
  return {
    name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false },
    annotations: { readOnlyHint: readOnly, openWorldHint: false }, _meta: { ui: { visibility: [admin ? 'app' : 'model'] } }
  }
}
const deviceFields = ['deviceId', 'network', 'powerOn', 'charging', 'battery', 'wallpaper', 'osSkin', 'destination', 'patch', 'target', 'recipient', 'mode', 'untilAt', 'limit', 'offset']
const imFields = ['channelId', 'target', 'members', 'name', 'seq', 'beforeSeq', 'muted', 'text', 'mediaId', 'deviceId', 'limit', 'offset']
const socialFields = ['deviceId', 'postId', 'parentId', 'text', 'feed', 'topicTag', 'media', 'visibility', 'visibleTo', 'asAccountId', 'nickname', 'handle', 'target', 'limit', 'offset']
const credentials = ['worldId', 'token']
const tools: Tool[] = [
  tool('airp_library', '仓库、独立世界和多槽存档。大卡带按偏移分段传输 UTF-8 JSON。', ['list', 'create', 'clone', 'rename', 'delete', 'select', 'export', 'import', 'createSaveCheckpoint', 'restoreSaveCheckpoint', 'listCheckpoints', 'beginExport', 'readExport', 'closeTransfer', 'beginImport', 'appendImport', 'finishImport'],
    ['worldId', 'templateId', 'title', 'slot', 'cartridge', 'transferId', 'byteLength', 'base64', 'offset', 'limit'], ['action']),
  tool('airp_stage', '读取舞台、提交现场行动、管理角色调度与创作权限。', ['snapshot', 'map', 'nextTick', 'move', 'advanceClock', 'pickUpDevice', 'placeDeviceAtCurrentNode', 'act', 'declareIntent', 'settle', 'edit', 'swipe', 'rewind', 'profile', 'editProfile', 'setDeveloperMode', 'setLocationPolicy', 'grantLocationShare', 'inspectActor', 'inspectScreen', 'forceMove', 'traces', 'putKnowledge', 'deleteKnowledge', 'knowledge', 'studioSummary', 'upsertActor', 'upsertNode', 'requestTurn', 'claimTurn', 'finishTurn', 'flushChanges', 'outstandingTurns', 'releaseInterruptedTurn'],
    ['destination', 'milliseconds', 'deviceId', 'text', 'object', 'kind', 'messageId', 'target', 'patch', 'enabled', 'id', 'truth', 'views', 'triggers', 'token', 'error', 'claimId', 'effect', 'recipient', 'mode', 'untilAt', 'nickname', 'handle', 'persona', 'height', 'node', 'name', 'parent', 'level', 'x', 'y', 'outdoors', 'objects'], ['action', 'worldId']),
  tool('airp_device', '当前玩家的设备与应用。', [...device, ...im.map(k => 'im.' + k), ...social.map(k => 'social.' + k)], [...deviceFields, ...imFields, ...socialFields], ['action', 'worldId']),
  tool('npc_observe_context', '读取自己的人设、在场观察、可达设备和通知。传入 entryId 与 offset 可续读可见的世界书条目。', [], ['entryId', 'query', 'offset'], credentials, true),
  tool('npc_face_to_face_act', '在现场发言或行动。declareIntent 声明占用物件的意图，settle 结算当前现场意图。', ['act', 'declareIntent', 'settle'], ['text', 'kind', 'object', 'effect'], credentials),
  tool('npc_move_to', '沿地图中实际连通的道路步行到 destination。', [], [], [...credentials, 'destination']),
  tool('npc_manage_device', '拿起、放下、配置自己的设备，查看地图或更新自己的公开资料。', device, deviceFields, [...credentials, 'action']),
  tool('npc_im_action', '使用可达设备联系好友或同群熟人。target 或 members 可使用 @handle。', im, imFields, [...credentials, 'action']),
  tool('npc_social_action', '查询动态、话题榜与评论，使用自己的账号发表或互动。', social, socialFields, [...credentials, 'action']),
  tool('npc_inspect_media', '选择自己见过的图片，在下一轮读取缩放后的图像。', [], [], [...credentials, 'mediaId']),
]
function makeServer() {
  const server = new Server({ name: 'airp-studio-engine', version: '0.1.0' }, { capabilities: { tools: {} } })
  server.setRequestHandler('tools/list', async () => ({ tools, ttlMs: 300_000, cacheScope: 'private' }))
  server.setRequestHandler('tools/call', async request => {
    const { name, arguments: args, _meta } = request.params
    try {
      const result = dispatch(store, name, args ?? {}, _meta)
      // The page consumes structuredContent; the model receives compact reference-only JSON.
      return { content: name.startsWith('npc_') ? [{ type: 'text', text: JSON.stringify(result.value) }] : [], structuredContent: result }
    } catch (error) {
      const code = error instanceof EngineError ? error.code : 'ENGINE_ERROR'
      const detail = error instanceof Error ? error.message : '引擎请求失败。'
      const message = name.startsWith('npc_') ? String(sanitizeToolOutputForModel(detail)) : detail
      return { isError: !name.startsWith('airp_'), content: [{ type: 'text', text: code + ' ' + message }], structuredContent: { ok: false, error: { code, message } } }
    }
  })
  return server
}
const handle = serveStdio(makeServer, { legacy: 'serve', onerror: error => console.error(error.message) })
process.stdin.once('end', () => { void handle.close().finally(() => store.close()) })
