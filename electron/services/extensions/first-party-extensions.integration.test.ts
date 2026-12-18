// SPDX-License-Identifier: MPL-2.0
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'
import { build } from 'esbuild'
import { JSDOM } from 'jsdom'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { LibraryStore } from '../../../extensions/airp-studio/runtime/src/storage/library-store'
import { dispatch } from '../../../extensions/airp-studio/runtime/src/dispatch'
import { DesignStore } from '../../../extensions/design/runtime/src/store'
import { campusDailyPackage, perceptionLabPackage } from './test-support/airp-test-cartridges'
import { getExtensionManager } from './extension-manager-instance'
import { installInitialWorkbenchPackages } from './bundled-workbench-packages'
import { pluginMcpId } from './extension-mcp'
import { closeAllSessionMcpConnections } from '../tools/mcp/mcp-session-connections'
import { callManagedMcpTool } from '../tools/mcp/mcp-server-lifecycle'
import { configureDefaultHostMcpTrustedRuntimeAuthority } from '../tools/mcp/mcp-trusted-runtime-authority'
import { installRuntimeLocaleGuardHostPorts } from '../harness/runtime-control/runtime-locale-guard'
import { createHostMcpAssetProvenance, resolveHostMcpServerToolBinding } from '../harness/mcp/mcp-host-asset-registry'

const state = vi.hoisted(() => ({ root: '' }))
vi.mock('electron', async () => (
  await import('../../test-support/electron-mock')
).createElectronMock({
  app: { isPackaged: false, getAppPath: () => process.cwd() },
}).electronMock)
vi.mock('../persistence/app-storage-paths', () => ({ resolveAppStorageBaseDir: () => state.root }))
vi.mock('../tools/runtime-command/runtime-command-broker-client', async (importOriginal) => {
  const original = await importOriginal<typeof import('../tools/runtime-command/runtime-command-broker-client')>()
  return {
    ...original,
    createRuntimeCommandBrokerClient: () =>
      original.createRuntimeCommandBrokerClient({
        paths: original.createProductionRuntimeCommandBrokerPathResolver({
          isPackaged: false,
          moduleDir: path.resolve('electron/services'),
          localAppData: state.root,
        }),
      }),
  }
})

const executable = promisify(execFile)
const artifacts = path.resolve('.tmp/test-artifacts')

function record(v: unknown): Record<string, unknown> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('Expected object: ' + JSON.stringify(v))
  return v as Record<string, unknown>
}
function rows(v: unknown) {
  if (!Array.isArray(v)) throw new Error('Expected list')
  return v.map(record)
}
function receipt(raw: unknown) {
  const r = record(record(raw).structuredContent)
  if (r.ok !== true) throw new Error(JSON.stringify(r.error))
  return r.value
}

describe('AIRP Studio first-party extension integration', () => {
  const source = path.resolve('build/extensions/airp-studio')

  beforeAll(async () => {
    try { await fs.access(path.join(source, 'runtime/server.cjs')) }
    catch { await executable(process.execPath, [path.resolve('scripts/build/build-airp-studio.mjs')], { windowsHide: true }) }
  })

  beforeEach(async () => {
    await fs.mkdir(artifacts, { recursive: true })
    state.root = await fs.mkdtemp(path.join(artifacts, 'airp-'))
    configureDefaultHostMcpTrustedRuntimeAuthority({ isPackaged: false, appVersion: 'test' })
    installRuntimeLocaleGuardHostPorts()
  })

  afterEach(async () => {
    await closeAllSessionMcpConnections()
    if (path.dirname(state.root) === artifacts) await fs.rm(state.root, { recursive: true, force: true, maxRetries: 5 })
  })

  async function install() {
    const manager = getExtensionManager(), owner = await manager.installDirectory(source)
    expect(owner.diagnostics).toEqual([])
    const doc = await manager.readAppDocument(owner.id, 'hub')
    const request = (r: unknown) => manager.advancedRequest(owner.id, 'hub', doc.url, r)
    const call = async (tool: string, action: string, args: Record<string, unknown> = {}) =>
      receipt(await request({ type: 'plugin-service:call', server: 'engine', tool, args: { action, ...args } }))
    const create = async (templateId: string) => String(record(await call('airp_library', 'create', { templateId })).worldId)
    const createFixture = async (cartridge: Record<string, unknown>) => create(String(record(await call('airp_library', 'import', { cartridge })).templateId))
    function world(worldId: string) {
      const stage = (action: string, p: Record<string, unknown> = {}) => call('airp_stage', action, { worldId, ...p })
      const device = (action: string, p: Record<string, unknown> = {}) => call('airp_device', action, { worldId, ...p })
      const library = (action: string, p: Record<string, unknown> = {}) => call('airp_library', action, { worldId, ...p })
      const npc = async (target: string) => {
        await stage('requestTurn', { target })
        const job = record(await stage('claimTurn'))
        expect(job.actor).toBe(target)
        expect(record(job.request)).toMatchObject({ sessionProfileId: 'stage-actor', tags: ['actor:' + target] })
        expect(Array.isArray(record(job.request).allowedMcpTools)).toBe(true)
        expect(Array.isArray(record(job.request).contextBlocks)).toBe(true)
        const creds = { worldId, token: job.token }, sessionId = 'test-agent:' + worldId + ':' + target
        const binding = resolveHostMcpServerToolBinding({ serverId: pluginMcpId(owner.id, 'engine'), sessionId })
        return {
          job,
          finish: () => stage('finishTurn', { token: job.token }),
          run: async (tool: string, args: Record<string, unknown> = {}) => {
            const r = await callManagedMcpTool(binding.asset, tool, { ...args, ...creds }, {
              session: { sessionId, identity: sessionId, isCurrent: () => true },
              hostAssetProvenance: createHostMcpAssetProvenance(binding),
            })
            if (!r.ok) throw new Error(JSON.stringify(r.result ?? r.errors))
            return receipt(r.result)
          },
        }
      }
      return { stage, device, library, npc }
    }
    return { manager, owner, doc, request, call, create, createFixture, world }
  }

  function localWorld(sourcePack: 'blank-world' | Record<string, unknown>) {
    const store = new LibraryStore(state.root)
    const templateId = typeof sourcePack === 'string' ? sourcePack : store.import(sourcePack).templateId
    const { worldId } = store.create(templateId)
    const invoke = (tool: string, args: Record<string, unknown>, sessionId = 'extension-service:test') =>
      dispatch(store, tool, { worldId, ...args }, { 'com.hongbaoshu/session': { sessionId } }).value
    return { store, worldId, stage: (action: string, args: Record<string, unknown> = {}) => invoke('airp_stage', { action, ...args }), device: (action: string, args: Record<string, unknown> = {}) => invoke('airp_device', { action, ...args }), invoke }
  }

  it('captures two distinct real bootstrap perspectives as private PNGs without a service or external network', async () => {
    const entry = path.join(state.root, 'capture.cjs')
    await build({
      entryPoints: ['electron/services/extensions/test-support/airp-viewport.fixture.ts'], outfile: entry, bundle: true, platform: 'node', format: 'cjs',
      external: ['electron', 'better-sqlite3', 'playwright-core', 'xlsx', 'mammoth', 'fflate', 'fast-xml-parser'], loader: { '.py': 'text' }, tsconfig: 'tsconfig.json',
      plugins: [{
        name: 'fixture-raw',
        setup(builder) {
          builder.onResolve({ filter: /\?raw$/ }, (args) => ({ path: path.resolve(args.resolveDir, args.path.slice(0, -4)), namespace: 'raw' }))
          builder.onLoad({ filter: /.*/, namespace: 'raw' }, async (args) => ({ contents: await fs.readFile(args.path, 'utf8'), loader: 'text' }))
        },
      }],
    })
    const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE
    await executable(process.execPath, [entry, state.root, source], { env, windowsHide: true, timeout: 45_000 })
  }, 60_000)

  it('installs the portable package, resolves skins and apps, never reconciles as bundled, and round-trips checkpoints/exports', async () => {
    const h = await install()
    expect(h.owner).toMatchObject({ packageId: 'hbs.airp-studio', name: '游戏', enabled: true })
    expect(h.owner.contributes.apps[0]).toMatchObject({ scope: 'workbench', chrome: 'frameless', title: '游戏' })
    expect(h.owner.contributes.widgets?.[0]).toMatchObject({ id: 'airp-hub', label: '游戏', placement: 'activity-bar', iconMode: 'mask' })
    expect(h.owner.contributes.promptModules?.map((m) => m.id)).toEqual(['airp-world-authoring', 'airp-stage-actor-conduct', 'airp-stage-director-conduct', 'airp-world-compaction', 'airp-actor-memory-compaction'])
    expect(h.owner.contributes.sessionProfiles?.map((p) => p.id)).toEqual(['world-authoring', 'stage-director', 'stage-actor'])
    expect(h.owner.contributes.sessionProfiles?.[2]).toMatchObject({ id: 'stage-actor', promptModules: ['airp-stage-actor-conduct'], mcpServers: ['engine'], compaction: { mode: 'host_summary', promptModule: 'airp-actor-memory-compaction' } })
    expect(h.owner.contributes.workspaceSlots?.[0]).toMatchObject({ id: 'airp-studio.authoring', name: '游戏 · 工坊', sessionProfile: 'world-authoring' })
    expect(h.owner.contributes.widgets?.[0]?.stateBinding).toBeUndefined()
    expect(h.owner.contributes.widgets?.[0]?.quickActions).toBeUndefined()

    const skipped = new Set<string>(), choices = vi.spyOn(h.manager, 'observeUninstallChoices')
    vi.spyOn(skipped, 'has').mockReturnValue(true); choices.mockResolvedValue({ packageIds: skipped, complete: true })
    try { await installInitialWorkbenchPackages(h.manager, state.root); expect(skipped.has).not.toHaveBeenCalledWith('hbs.airp-studio') } finally { choices.mockRestore() }

    const slots = rows(await h.request({ type: 'surface-slots:list' }))
    expect(slots.map((s) => s.id).sort()).toEqual(['android', 'builtin.im', 'builtin.life', 'builtin.map', 'builtin.social', 'ios', 'macos', 'windows'])
    for (const s of slots) {
      const view = record(await h.request({ type: 'surface-slots:resolve', viewRef: s.viewRef }))
      if (s.kind === 'style-pack') expect(view.css).toContain('--device-background')
      else expect((await h.manager.readResource(new Request(String(view.documentUrl)))).ok).toBe(true)
    }

    const events = vi.fn(), unsubscribe = h.manager.onAdvancedChanged(events)
    try {
      const lib = record(await h.call('airp_library', 'list'))
      expect(rows(lib.templates).map((t) => t.id)).toEqual(['blank-world'])
      expect(JSON.stringify(lib.templates)).not.toMatch(/江湖行旅|沈砚|王守义|江城大学|云梦泽|十二时辰|山海食肆|星穹拾荒/u)
      const blankId = await h.create('blank-world')
      expect(events).toHaveBeenCalledWith(expect.objectContaining({ value: expect.objectContaining({ topic: 'world.changed', payload: { worldId: blankId, domains: ['library'] } }) }))
      expect(JSON.stringify(record(await h.call('airp_library', 'list')).quickActions)).toContain(blankId)
      const root = path.join(state.root, 'extensions/data', h.owner.id, 'mcp')
      for (const file of ['library.db', 'worlds/' + blankId + '/world.db']) expect((await fs.readFile(path.join(root, file))).subarray(0, 15).toString()).toBe('SQLite format 3')
    } finally { unsubscribe() }

    // Cartridge round-trip, checkpoints & clones
    const id = await h.createFixture(campusDailyPackage()), w = h.world(id)
    await w.library('createSaveCheckpoint', { slot: 'entry' })
    const line = record(await w.stage('act', { text: '在桌上写下今天的计划。' }))
    await w.stage('edit', { messageId: line.head, text: '把明信片夹进书里。' })
    await w.library('createSaveCheckpoint', { slot: 'afternoon' })
    const other = h.world(String(record(await w.library('clone', { title: '周末' })).worldId))
    await w.library('restoreSaveCheckpoint', { slot: 'entry' }); expect(record(await w.stage('snapshot')).lines).toEqual([])
    expect(JSON.stringify(record(await other.stage('snapshot')).lines)).toContain('明信片')
    await w.library('restoreSaveCheckpoint', { slot: 'afternoon' }); expect(record(await w.stage('snapshot')).lines).toHaveLength(1)
    await expect(w.library('export')).rejects.toThrow('DEVELOPER_REQUIRED')
    await w.stage('setDeveloperMode', { enabled: true })
    const pack = record(await w.library('export')), imported = record(await h.call('airp_library', 'import', { cartridge: pack }))
    const next = h.world(await h.create(String(imported.templateId)))
    expect(record(await next.stage('snapshot'))).toMatchObject({ developerMode: false, lines: [{ text: '把明信片夹进书里。' }] })
    await expect(next.stage('traces')).rejects.toThrow('DEVELOPER_REQUIRED')
    await expect(h.call('airp_library', 'import', { cartridge: { ...pack, world: { schemaVersion: 2 } } })).rejects.toThrow('UNSUPPORTED_VERSION')
    expect(rows(await w.library('listCheckpoints')).map((r) => r.slot).sort()).toEqual(['afternoon', 'entry'])
  }, 120_000)

  it('interpolates real walks, enforces device reachability, indexes social trends/privacy, and isolates physical perspectives', async () => {
    const h = await install(), w = h.world(await h.createFixture(campusDailyPackage()))
    const lin = await w.npc('lin')
    const dm = record(await lin.run('npc_im_action', { action: 'openDm', target: '@self' }))
    await w.stage('placeDeviceAtCurrentNode', { deviceId: 'self-phone' })
    expect(rows(await w.device('listDevices')).map((d) => d.access)).toEqual(['nearby', 'nearby'])
    const trip = record(await w.stage('move', { destination: 'field' })), half = (Number(trip.endAt) - Number(trip.startAt)) / 2
    expect(trip.metersPerSecond).toBeCloseTo(Math.sqrt((1.68 * 0.47 * 9.81) / 4))
    const mid = record(record(await w.stage('advanceClock', { milliseconds: half })).position)
    expect(mid.inTransit).toBe(true); expect(Number(mid.progress)).toBeGreaterThan(0.4); expect(Number(mid.progress)).toBeLessThan(0.7)
    const end = record(await w.stage('advanceClock', { milliseconds: half + 1000 }))
    expect(end.position).toMatchObject({ inTransit: false, node: 'field' })
    expect(rows(end.devices).map((d) => d.access)).toEqual(['unreachable', 'unreachable'])
    for (const [action, args] of [['im.send', { channelId: dm.id, text: '测试' }], ['social.listPosts', {}], ['map.open', {}], ['screen', {}]] as const) {
      await expect(w.device(action, args)).rejects.toThrow(/DEVICE_UNREACHABLE.*书桌/u)
    }
    const events = vi.fn(), unsubscribe = h.manager.onAdvancedChanged(events)
    try {
      await lin.run('npc_im_action', { action: 'send', channelId: dm.id, text: '@self 回来后联系我。' })
      await w.stage('flushChanges')
      expect(events).toHaveBeenCalledWith(expect.objectContaining({ value: expect.objectContaining({ topic: 'world.changed', payload: expect.objectContaining({ domains: ['im'] }) }) }))
      events.mockClear(); await w.stage('flushChanges'); expect(events).not.toHaveBeenCalled()
    } finally { unsubscribe() }
    await lin.finish()
    await w.stage('move', { destination: 'desk' }); await w.stage('advanceClock', { milliseconds: half * 2 + 2000 })
    expect(rows(await w.device('listDevices')).every((d) => d.access === 'nearby')).toBe(true)
    expect(rows(await w.device('im.listThreads')).find((c) => c.id === dm.id)?.unread).toBe(1)
    expect(rows(await w.device('im.read', { channelId: dm.id }))[0]?.body).toContain('回来')
    await w.stage('pickUpDevice', { deviceId: 'self-phone' })
    expect(rows(await w.device('listDevices')).find((d) => d.id === 'self-phone')?.access).toBe('carried')

    // Social tags, trends, pagination & privacy
    const lin2 = await w.npc('lin'), qiao = await w.npc('qiao')
    const group = record(await lin2.run('npc_im_action', { action: 'createGroup', name: '书友会', members: ['@qiao'] }))
    expect(record(await qiao.run('npc_im_action', { action: 'members', channelId: group.id })).items).toHaveLength(2)
    const body = '读书笔记。'.repeat(55) + ' #晚读# #晚读'
    const postId = record(await w.device('social.post', { text: body })).id
    let parentId: unknown
    for (let i = 0; i < 5; i++) parentId = record(await w.device('social.comment', { postId, text: '第' + i + '层', ...(i ? { parentId } : {}) })).id
    await qiao.run('npc_social_action', { action: 'like', postId })
    const list = rows(await w.device('social.listPosts', { feed: 'topic', topicTag: '#晚读#' }))
    expect(list).toHaveLength(1); expect(list[0]).toMatchObject({ text: body, isLongText: true, commentTotalCount: 5 }); expect(list[0].previewComments).toHaveLength(3)
    const thread = record(await w.device('social.getPostThread', { postId, offset: 3, limit: 2 }))
    expect(rows(thread.comments)).toHaveLength(2); expect(rows(thread.comments)[1].replyToAuthorName).toBe('小禾')
    expect(rows(await w.device('social.trends'))[0]).toMatchObject({ tag: '晚读', rank: 1, postCount: 1, interactionCount: 6 })
    const secret = record(await lin2.run('npc_social_action', { action: 'post', text: '#只对好友', visibility: 'friends' }))
    expect(await qiao.run('npc_social_action', { action: 'listPosts', feed: 'topic', topicTag: '只对好友' })).toEqual([])
    expect(JSON.stringify(await qiao.run('npc_social_action', { action: 'trends' }))).not.toContain('只对好友')
    await expect(qiao.run('npc_social_action', { action: 'like', postId: secret.id })).rejects.toThrow('FORBIDDEN')
    const alt = record(await lin2.run('npc_social_action', { action: 'createAlt', nickname: '微雨', handle: 'quiet' }))
    await lin2.run('npc_social_action', { action: 'repost', postId, text: '#重读', asAccountId: alt.id })
    expect(rows(await w.device('social.listPosts', { feed: 'topic', topicTag: '重读' }))[0]).toMatchObject({ account: { id: alt.id, nickname: '微雨', handle: 'quiet', avatar: '' }, quote: { id: postId } })
    await expect(qiao.run('npc_social_action', { action: 'post', text: '冒名', asAccountId: alt.id })).rejects.toThrow('FORBIDDEN')
    await w.stage('advanceClock', { milliseconds: 3 * 3600000 })
    expect(JSON.stringify(await w.device('social.trends'))).toContain('校园晚霞')
    await lin2.finish(); await qiao.finish()

    // Zero-device perception lab & competing intentions
    const cleanBlank = h.world(await h.create('blank-world'))
    expect(record(await cleanBlank.stage('snapshot'))).toMatchObject({ devices: [], lines: [], observations: [] })
    const labId = await h.createFixture(perceptionLabPackage()), lab = h.world(labId)
    expect(record(await lab.stage('snapshot'))).toMatchObject({ observations: ['访客乙始终留意着口袋里的便签。'], devices: [] })
    await expect(lab.device('social.listPosts')).rejects.toThrow('DEVICE_UNREACHABLE')
    const companion = await lab.npc('companion'), visitor = await lab.npc('visitor')
    expect(JSON.stringify(await companion.run('npc_observe_context'))).not.toMatch(/便签|碰面/u)
    expect(JSON.stringify(await visitor.run('npc_observe_context'))).toContain('口袋里的便签')
    await expect(h.call('npc_observe_context', 'observe', { worldId: labId, token: visitor.job.token })).rejects.toThrow()
    for (const action of ['traces', 'inspectScreen', 'inspectActor', 'forceMove', 'knowledge', 'editProfile', 'studioSummary', 'upsertActor', 'upsertNode', 'deleteKnowledge']) {
      await expect(lab.stage(action, { target: 'companion', destination: 'room-side', patch: { persona: '更改' }, id: 'x', nickname: 'x', name: 'x', node: 'room-main', kind: 'fact' })).rejects.toThrow('DEVELOPER_REQUIRED')
    }
    const profile = record(await lab.stage('profile', { target: 'companion' }))
    for (const field of ['persona', 'memory', 'devices', 'location']) expect(profile).not.toHaveProperty(field)
    await lab.stage('declareIntent', { text: '伸手提起水壶。', kind: 'act', object: '水壶', effect: 'hold' })
    await companion.run('npc_face_to_face_act', { action: 'declareIntent', kind: 'act', object: '水壶', text: '拿水壶给访客倒水。' })
    const settled = record(await lab.stage('settle'))
    expect(settled.settlement).toHaveLength(2); expect(record(await lab.stage('snapshot')).objectStates).toMatchObject({ 水壶: { holder: 'self' } })
    await lab.stage('setDeveloperMode', { enabled: true })
    await lab.stage('upsertActor', { id: 'editor-added', nickname: '新角色', handle: 'editor-added', persona: '工作台新增', height: 174, node: 'room-main' })
    await lab.stage('upsertNode', { id: 'room-extra', name: '扩展房间', parent: 'zone-root', level: 2, x: 55, y: 20, outdoors: false, objects: ['白板'] })
    const updated = record(await lab.stage('studioSummary'))
    expect(rows(updated.actors).some((a) => a.id === 'editor-added')).toBe(true)
    expect(rows(updated.nodes).some((n) => n.id === 'room-extra')).toBe(true)
    const trace = rows(await lab.stage('traces')).find((t) => t.id === settled.traceId)
    expect(rows(trace?.lanes).map((l) => l.status)).toEqual(['committed', 'deferred'])
    await companion.finish(); await expect(companion.run('npc_observe_context')).rejects.toThrow('FORBIDDEN')
  }, 180_000)

  it('enforces local media references, location grants, outdoor encounter cooldowns, paged transfers and offline lore queuing', async () => {
    // Media references & portable export validation
    const w1 = localWorld(campusDailyPackage())
    try {
      const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/jV8AAAAASUVORK5CYII=', 'base64')
      const file = createHash('sha256').update(bytes).digest('hex') + '.png'
      await fs.writeFile(path.join(w1.store.media, file), bytes)
      w1.device('im.sendMedia', { channelId: 'class', mediaId: file })
      w1.stage('setDeveloperMode', { enabled: true })
      w1.stage('editProfile', { target: 'lin', patch: { memory: '照片 data:image/png;base64,' + 'A'.repeat(2400) } })
      const job = record(w1.stage('claimTurn')), run = (name: string, args: Record<string, unknown> = {}) => w1.invoke(name, { token: job.token, ...args }, 'lin-session')
      expect(job.actor).toBe('lin')
      expect(() => run('npc_inspect_media', { mediaId: file })).toThrow('角色无法使用')
      expect(JSON.stringify(run('npc_observe_context'))).not.toContain('base64')
      expect(run('npc_im_action', { action: 'read', channelId: 'class' })).toMatchObject([{ payload: { mediaId: file } }])
      expect(run('npc_inspect_media', { mediaId: file })).toEqual({ mediaId: file, delivery: 'next_turn' })
      const pack = w1.store.export(w1.worldId)
      expect(() => w1.store.import({ ...pack, media: { [file]: 'YWJj' } })).toThrow('不匹配')
      const imported = new LibraryStore(path.join(state.root, 'another-installation'))
      try { imported.create(imported.import(pack).templateId); expect(await fs.readFile(imported.mediaFile(file))).toEqual(bytes) } finally { imported.close() }
      w1.stage('finishTurn', { token: job.token })
      const media: { actor: unknown; mediaId: unknown }[] = []
      for (let i = 0; i < 3; i++) { const n = record(w1.stage('claimTurn')); media.push({ actor: n.actor, mediaId: n.mediaId }); w1.stage('finishTurn', { token: n.token }) }
      expect(media.filter((item) => item.actor === 'lin')).toEqual([{ actor: 'lin', mediaId: file }])
      expect(w1.stage('claimTurn')).toBeNull()
    } finally { w1.store.close() }

    // Location grants & profile history
    const w2 = localWorld(campusDailyPackage())
    try {
      w2.stage('requestTurn', { target: 'lin' })
      const job = record(w2.stage('claimTurn')), args = { token: job.token }, run = (action: string, extra: Record<string, unknown> = {}) => w2.invoke('npc_manage_device', { ...args, action, ...extra }, 'lin-session')
      expect(run('profile.get', { target: 'self' })).not.toHaveProperty('location')
      expect(() => w2.invoke('airp_stage', { action: 'setDeveloperMode', enabled: true }, 'lin-session')).toThrow('当前入口')
      w2.device('profile.shareLocation', { mode: 'send_location', recipient: 'lin' })
      w2.stage('move', { destination: 'field' }); w2.stage('advanceClock', { milliseconds: 600000 })
      expect(run('profile.get', { target: 'self' })).toMatchObject({ location: { node: 'desk' } })
      const untilAt = Number(record(record(w2.stage('snapshot')).clock).at) + 60000
      w2.device('profile.shareLocation', { mode: 'live_session', recipient: 'lin', untilAt })
      expect(run('profile.get', { target: 'self' })).toMatchObject({ location: { node: 'field' } })
      w2.stage('advanceClock', { milliseconds: 61000 }); expect(run('profile.get', { target: 'self' })).toMatchObject({ location: { node: 'desk' } })
      w2.device('profile.shareLocation', { mode: 'voluntary_persistent', recipient: 'lin' })
      expect(run('profile.get', { target: 'self' })).toMatchObject({ location: { node: 'field' } })
      w2.device('profile.endShare', { mode: 'voluntary_persistent', recipient: 'lin' }); w2.device('profile.endShare', { mode: 'send_location', recipient: 'lin' })
      w2.stage('setDeveloperMode', { enabled: true })
      expect(() => w2.stage('grantLocationShare', { target: 'self', recipient: 'lin', mode: 'covert_monitor' })).toThrow('尚未启用')
      w2.stage('setLocationPolicy', { enabled: true }); w2.stage('grantLocationShare', { target: 'self', recipient: 'lin', mode: 'covert_monitor' }); w2.stage('setDeveloperMode', { enabled: false })
      expect(run('profile.get', { target: 'self' })).toMatchObject({ location: { node: 'field' } })
      w2.device('profile.update', { patch: { nickname: '禾禾', signature: '今天去跑步' } })
      expect(rows(record(run('profile.get', { target: 'self' })).history)).toContainEqual(expect.objectContaining({ field: 'nickname', oldValue: '小禾', newValue: '禾禾' }))
      expect(() => w2.invoke('npc_observe_context', args, 'other-session')).toThrow('角色会话不匹配')
    } finally { w2.store.close() }

    // Outdoor crossing encounters & 30-minute cooldown
    const w3 = localWorld(campusDailyPackage())
    try {
      w3.stage('setDeveloperMode', { enabled: true })
      for (const [target, destination] of [['self', 'field'], ['lin', 'metro']]) w3.stage('forceMove', { target, destination })
      w3.stage('requestTurn', { target: 'lin' }); const job = record(w3.stage('claimTurn'))
      const step = (aDest: string, bDest: string) => { w3.stage('move', { destination: aDest }); w3.invoke('npc_move_to', { token: job.token, destination: bDest }, 'lin-session'); w3.stage('advanceClock', { milliseconds: 600000 }) }
      const encounters = () => rows(w3.stage('traces')).filter((t) => JSON.stringify(t.settlement).includes('打了个照面'))
      step('metro', 'field'); expect(encounters()).toHaveLength(1)
      step('field', 'metro'); expect(encounters()).toHaveLength(1)
      w3.stage('advanceClock', { milliseconds: 1800000 }); step('metro', 'field'); expect(encounters()).toHaveLength(2)
    } finally { w3.store.close() }

    // Paged cartridge transfer & permission recheck
    const w4 = localWorld('blank-world'), lib = (action: string, args: Record<string, unknown> = {}) => w4.invoke('airp_library', { action, ...args })
    try {
      w4.stage('setDeveloperMode', { enabled: true })
      const outgoing = record(lib('beginExport')), incoming = record(lib('beginImport', { byteLength: outgoing.byteLength }))
      let offset = 0
      do {
        const part = record(lib('readExport', { transferId: outgoing.transferId, offset, limit: 113 }))
        const next = record(lib('appendImport', { transferId: incoming.transferId, base64: part.base64, offset }))
        expect(next.nextOffset).toBe(part.nextOffset); offset = Number(next.nextOffset)
      } while (offset < Number(outgoing.byteLength))
      expect(record(lib('create', { templateId: record(lib('finishImport', { transferId: incoming.transferId })).templateId })).worldId).not.toBe(w4.worldId)
      w4.stage('setDeveloperMode', { enabled: false })
      expect(() => lib('readExport', { transferId: outgoing.transferId })).toThrow('开发者模式')
      lib('closeTransfer', { transferId: outgoing.transferId })
    } finally { w4.store.close() }

    // Offline queued device events & locally triggered lore
    const w5 = localWorld(campusDailyPackage())
    try {
      w5.stage('setDeveloperMode', { enabled: true })
      w5.stage('putKnowledge', { kind: 'lore', id: 'track-manual', text: '训练记录。'.repeat(3000), triggers: { pattern: '运动场', nodes: ['field'], audience: ['lin'], present: ['lin'] } })
      w5.stage('setDeveloperMode', { enabled: false })
      expect(() => w5.device('screen', { target: 'lin' })).toThrow('开发者')
      w5.stage('requestTurn', { target: 'lin' })
      const job = record(w5.stage('claimTurn')), run = (tool: string, p: Record<string, unknown>) => w5.invoke(tool, { ...p, token: job.token }, 'lin-session')
      run('npc_manage_device', { action: 'placeDeviceAtCurrentNode', deviceId: 'lin-phone' })
      run('npc_move_to', { destination: 'field' }); w5.stage('advanceClock', { milliseconds: 600000 }); w5.stage('finishTurn', { token: job.token })
      const dm = record(w5.device('im.openDm', { target: 'lin' }))
      w5.device('im.send', { channelId: dm.id, text: '@lin 回来再看。' })
      expect(w5.stage('claimTurn')).toBeNull()
      w5.stage('requestTurn', { target: 'lin' })
      const physical = record(w5.stage('claimTurn')), token = physical.token
      const observation = record(w5.invoke('npc_observe_context', { token }, 'lin-session'))
      expect(observation).not.toHaveProperty('notices')
      expect(record(record(observation.stage).lore).deferred).toEqual(['track-manual'])
      expect(w5.invoke('npc_observe_context', { token, entryId: 'track-manual' }, 'lin-session')).toMatchObject({ nextOffset: 1800 })
      expect(() => w5.invoke('npc_im_action', { token, action: 'read', channelId: dm.id }, 'lin-session')).toThrow(expect.objectContaining({ code: 'DEVICE_UNREACHABLE', message: expect.stringContaining('东三公寓·床位1书桌') }))
      w5.invoke('npc_move_to', { token, destination: 'desk' }, 'lin-session'); w5.stage('finishTurn', { token }); w5.stage('advanceClock', { milliseconds: 600000 })
      const online = record(w5.stage('claimTurn'))
      expect(w5.invoke('npc_im_action', { token: online.token, action: 'read', channelId: dm.id }, 'lin-session')).toMatchObject([{ body: '@lin 回来再看。' }])
      expect(() => w5.invoke('npc_observe_context', { token: online.token, entryId: 'track-manual' }, 'lin-session')).toThrow('当前观察')
    } finally { w5.store.close() }
  })

  it('pumps a ready actor through the public iframe bridge, keeps fixed navigation capsule, and uses workspaceSlotsV1 for creation hub', async () => {
    const w = localWorld(campusDailyPackage())
    const html = await fs.readFile(path.join(source, 'ui/index.html'), 'utf8')
    const script = await fs.readFile(path.join(source, 'ui/bootstrap.mjs'), 'utf8')
    const dom = new JSDOM(html, { runScripts: 'outside-only' }), win = dom.window
    const deliver = (data: object) => win.dispatchEvent(new win.MessageEvent('message', { source: win.document.defaultView, data }))
    const requests: Record<string, unknown>[] = [], slotActions: Array<Record<string, unknown>> = []
    const mockSlotProjects: Array<{ id: string; name: string; rootCount: number; primaryPathLabel: string; pathSummary: string; available: boolean; pinned: boolean }> = []
    let activeSlotProjectId: string | null = null, slotPanelOpen = false
    const buildSlotSnapshot = () => ({ slotId: 'airp-studio.authoring', activeProjectId: activeSlotProjectId, panelOpen: activeSlotProjectId ? slotPanelOpen : false, items: [...mockSlotProjects] })
    try {
      w.stage('requestTurn', { target: 'lin' })
      vi.spyOn(win, 'postMessage').mockImplementation((raw: unknown) => {
        const r = record(raw); requests.push(r); let value: unknown = null
        if (r.type === 'plugin-service:call') value = { structuredContent: { ok: true, value: w.invoke(String(r.tool), record(r.args)) } }
        else if (r.type === 'surface-slots:list') value = []
        else if (r.type === 'workspace-slots:request') {
          const action = record(r.action); slotActions.push(action)
          if (action.type === 'list' || action.type === 'open-attach-picker') value = buildSlotSnapshot()
          else if (action.type === 'create') {
            mockSlotProjects.unshift({ id: 'col-alpha', name: 'alpha-project', rootCount: 2, primaryPathLabel: 'E:\\Projects\\alpha-project', pathSummary: 'E:\\Projects\\alpha-project · E:\\Projects\\alpha-assets', available: true, pinned: false })
            activeSlotProjectId = 'col-alpha'; slotPanelOpen = true; value = buildSlotSnapshot()
            queueMicrotask(() => deliver({ channel: 'hbs:workbench-changed', capability: 'workspaceSlotsV1', value: buildSlotSnapshot() }))
          } else if (action.type === 'enter') { activeSlotProjectId = String(action.id); slotPanelOpen = true; value = mockSlotProjects.find((i) => i.id === activeSlotProjectId) ?? null }
          else if (action.type === 'edit') value = mockSlotProjects.find((i) => i.id === String(action.id)) ?? null
          else if (action.type === 'toggle-panel') { slotPanelOpen = !slotPanelOpen; value = buildSlotSnapshot() }
          else if (action.type === 'close') { activeSlotProjectId = null; slotPanelOpen = false; value = null }
        } else if (r.type === 'agent-runtime:run-turn') {
          const turn = record(r.request)
          expect(turn.mcpServers).toEqual(['engine'])
          expect(record(w.invoke('npc_observe_context', record(JSON.parse(String(turn.inputText))), 'voice-free-agent')).identity).toMatchObject({ id: 'lin' })
          value = { sessionKey: turn.sessionKey, turnId: 'turn-test' }
          deliver({ channel: 'hbs:workbench-changed', capability: 'agentRuntimeV1', value: { type: 'turn_completed', sessionKey: turn.sessionKey, turnId: 'turn-test' } })
        }
        deliver({ channel: 'hbs:app-result', requestId: r.requestId, result: { ok: true, value } })
      })
      win.eval(script); deliver({ channel: 'hbs:app-ready' })
      await vi.waitFor(() => expect(requests.some((r) => r.type === 'plugin-service:call' && record(r.args).action === 'flushChanges')).toBe(true))
      expect(requests.filter((r) => r.type === 'agent-runtime:run-turn')).toHaveLength(1)
      expect(requests.some((r) => r.type === 'state:set')).toBe(false)
      expect(w.stage('outstandingTurns')).toEqual([])

      const capsule = win.document.querySelector('.portal-capsule.portal-capsule-fixed')
      expect(capsule).not.toBeNull(); expect(capsule?.closest('.floating-island')).toBeNull()
      const uiText = win.document.querySelector('#content')?.textContent ?? ''
      expect(uiText).toContain('多设备校园测试包'); expect(uiText).toContain('启动'); expect(uiText).not.toContain('新建存档')

      ;(win.document.querySelector('#portal-tab-store') as HTMLButtonElement).click()
      await vi.waitFor(() => expect(win.document.querySelector('#content')?.textContent ?? '').toContain('空白模板'))
      expect(win.document.querySelector('.portal-capsule.portal-capsule-fixed')).toBe(capsule)

      ;(win.document.querySelector('#portal-tab-studio') as HTMLButtonElement).click()
      await vi.waitFor(() => expect(win.document.querySelector('[data-action="create-studio-project"]')).not.toBeNull())
      ;(win.document.querySelector('[data-action="attach-existing-workspace"]') as HTMLButtonElement).click()
      await vi.waitFor(() => expect(slotActions.some((a) => a.type === 'open-attach-picker')).toBe(true))
      ;(win.document.querySelector('[data-action="create-studio-project"]') as HTMLButtonElement).click()
      await vi.waitFor(() => expect(win.document.querySelector('[data-view="project"]')?.getAttribute('hidden')).toBeNull())
      ;(win.document.querySelector('[data-action="edit-active-project-workspace"]') as HTMLButtonElement).click()
      await vi.waitFor(() => expect(slotActions.some((a) => a.type === 'edit' && a.id === 'col-alpha')).toBe(true))
      const panelBtn = win.document.querySelector('[data-action="toggle-project-panel"]') as HTMLButtonElement
      expect(panelBtn.getAttribute('aria-pressed')).toBe('true')
      panelBtn.click()
      await vi.waitFor(() => expect(win.document.querySelector('[data-action="toggle-project-panel"]')?.getAttribute('aria-pressed')).toBe('false'))
      ;(win.document.querySelector('[data-action="close-project"]') as HTMLButtonElement).click()
      await vi.waitFor(() => expect(win.document.querySelector('[data-view="hub"]')?.getAttribute('hidden')).toBeNull())
      expect(win.document.querySelector('#content')?.textContent ?? '').toContain('2 个目录')

      ;(win.document.querySelector('#portal-tab-library') as HTMLButtonElement).click()
      await vi.waitFor(() => expect(win.document.querySelector('[data-action="start-play"]')).not.toBeNull())
      ;(win.document.querySelector('[data-action="start-play"]') as HTMLButtonElement).click()
      await vi.waitFor(() => expect(win.document.querySelector('[data-stage-screen="title"]')).not.toBeNull())
      ;(win.document.querySelector('[data-action="enter-stage-play"]') as HTMLButtonElement).click()
      await vi.waitFor(() => expect(win.document.querySelector('[data-view="stage"]')?.textContent ?? '').toContain('东三公寓·床位1书桌'))
      ;(win.document.querySelector('[data-action="open-device-dock"]') as HTMLButtonElement).click()
      await vi.waitFor(() => expect(win.document.querySelector('[data-role="device-dock-host"]')?.textContent ?? '').toContain('班级群'))
      ;(win.document.querySelector('[data-view="work"] [data-action="exit-work"]') as HTMLButtonElement).click()
      await vi.waitFor(() => expect(win.document.querySelector('[data-view="hub"]')?.getAttribute('hidden')).toBeNull())
      expect(win.document.querySelector('.live-running-pill')).toBeNull()

      const callsBefore = requests.filter((r) => r.type === 'plugin-service:call').length
      deliver({ channel: 'hbs:app-context', context: { active: false, queryParams: {} } })
      deliver({ channel: 'hbs:app-context', context: { active: true, queryParams: {} } })
      await new Promise((r) => setTimeout(r, 25))
      expect(requests.filter((r) => r.type === 'plugin-service:call')).toHaveLength(callsBefore)

      deliver({ channel: 'hbs:app-context', context: { active: false, queryParams: {} } })
      deliver({ channel: 'hbs:workbench-changed', capability: 'pluginServiceV1', value: { topic: 'world.changed', revision: 999, payload: { worldId: w.worldId } } })
      await new Promise((r) => setTimeout(r, 25))
      expect(requests.filter((r) => r.type === 'plugin-service:call')).toHaveLength(callsBefore)
      deliver({ channel: 'hbs:app-context', context: { active: true, queryParams: {} } })
      await vi.waitFor(() => expect(requests.filter((r) => r.type === 'plugin-service:call' && record(r.args).action === 'list').length).toBeGreaterThanOrEqual(2))

      const firstDev = record(dispatch(w.store, 'airp_stage', { action: 'setDeveloperMode', worldId: w.worldId, enabled: true }, { 'com.hongbaoshu/session': { sessionId: 'extension-service:test' } }))
      const secondDev = record(dispatch(w.store, 'airp_stage', { action: 'setDeveloperMode', worldId: w.worldId, enabled: true }, { 'com.hongbaoshu/session': { sessionId: 'extension-service:test' } }))
      expect(secondDev.revision).toBe(firstDev.revision); expect(secondDev._hbsEvents).toBeUndefined()
      deliver({ channel: 'hbs:app-context', context: { active: false } })
    } finally { win.close(); w.store.close() }
  })
})

describe('Design first-party extension integration', () => {
  const source = path.resolve('build/extensions/design')

  beforeAll(async () => {
    try { await fs.access(path.join(source, 'runtime/server.cjs')) }
    catch { await executable(process.execPath, [path.resolve('scripts/build/build-design-extension.mjs')], { windowsHide: true }) }
  })

  beforeEach(async () => {
    await fs.mkdir(artifacts, { recursive: true })
    state.root = await fs.mkdtemp(path.join(artifacts, 'design-'))
    configureDefaultHostMcpTrustedRuntimeAuthority({ isPackaged: false, appVersion: 'test' })
    installRuntimeLocaleGuardHostPorts()
  })

  afterEach(async () => {
    await closeAllSessionMcpConnections()
    if (path.dirname(state.root) === artifacts) await fs.rm(state.root, { recursive: true, force: true, maxRetries: 5 })
  })

  it('installs hbs.design as a standalone non-bundled extension and persists projects/artboards/intents in SQLite', async () => {
    const manager = getExtensionManager()
    const owner = await manager.installDirectory(source)
    expect(owner.diagnostics).toEqual([])
    expect(owner).toMatchObject({ packageId: 'hbs.design', enabled: true })
    expect(owner.contributes.apps[0]).toMatchObject({ scope: 'workbench', chrome: 'frameless' })
    expect(owner.contributes.widgets?.[0]).toMatchObject({ id: 'design-hub', placement: 'activity-bar', iconMode: 'mask' })
    expect(owner.contributes.promptModules?.map((m) => m.id)).toEqual(['design-authoring', 'design-compaction'])
    expect(owner.contributes.sessionProfiles).toMatchObject([{
      id: 'canvas-authoring', name: '设计画布 · 视觉协作', promptModules: ['design-authoring'],
      excludeBuiltinPromptModules: ['project-rules'], mcpServers: ['design'], compaction: { mode: 'host_summary', promptModule: 'design-compaction' },
    }])
    expect(owner.contributes.workspaceSlots?.[0]).toMatchObject({ id: 'design.studio', name: '设计 · 画布', sessionProfile: 'canvas-authoring' })
    expect(owner.contributes.widgets?.[0]?.stateBinding).toBeUndefined()
    expect(owner.contributes.widgets?.[0]?.quickActions).toBeUndefined()

    const skipped = new Set<string>(), choices = vi.spyOn(manager, 'observeUninstallChoices')
    vi.spyOn(skipped, 'has').mockReturnValue(true); choices.mockResolvedValue({ packageIds: skipped, complete: true })
    try { await installInitialWorkbenchPackages(manager, state.root); expect(skipped.has).not.toHaveBeenCalledWith('hbs.design') } finally { choices.mockRestore() }

    const doc = await manager.readAppDocument(owner.id, 'studio')
    const call = async (action: string, args: Record<string, unknown> = {}) =>
      receipt(await manager.advancedRequest(owner.id, 'studio', doc.url, { type: 'plugin-service:call', server: 'design', tool: 'design_workspace', args: { action, ...args } }))
    const initial = record(await call('list'))
    expect(Array.isArray(initial.projects) && initial.projects.length).toBeGreaterThanOrEqual(2)
    expect(Array.isArray(initial.subjects) && initial.subjects.length).toBeGreaterThanOrEqual(4)
    const projectId = String(record(await call('createProject', { name: '新设计系统探索', artifactKind: 'ui', templateId: 'ui-desktop' })).projectId)
    const board = record((record(await call('openProject', { projectId })).artboards as unknown[])[0])
    const elem = record((board.elements as unknown[])[0])
    expect(record(await call('addIntentNote', { projectId, boardId: String(board.id), elementId: String(elem.id), elementLabel: String(elem.label), verb: 'change', note: '精简顶栏边距', sourceHint: String(elem.sourceHint) })).seq).toBe(1)
    expect((await fs.readFile(path.join(state.root, 'extensions/data', owner.id, 'mcp/design.db'))).subarray(0, 15).toString()).toBe('SQLite format 3')
  }, 60_000)

  it('mounts Design home and transitions to Q3 project canvas in JSDOM without publishing badge counts', async () => {
    const store = new DesignStore(state.root)
    const html = await fs.readFile(path.join(source, 'ui/index.html'), 'utf8')
    const script = await fs.readFile(path.join(source, 'ui/bootstrap.mjs'), 'utf8')
    const dom = new JSDOM(html, { runScripts: 'outside-only' }), win = dom.window
    const deliver = (data: object) => win.dispatchEvent(new win.MessageEvent('message', { source: win.document.defaultView, data }))
    const requests: Record<string, unknown>[] = []
    try {
      vi.spyOn(win, 'postMessage').mockImplementation((raw: unknown) => {
        const r = record(raw); requests.push(r); let value: unknown = null
        if (r.type === 'plugin-service:call') {
          const args = record(r.args), action = String(args.action)
          if (action === 'list') value = store.list()
          else if (action === 'openProject') value = store.openProject(String(args.projectId))
          else if (action === 'addIntentNote') value = store.addIntentNote(args)
          else if (action === 'clearIntentNotes') value = store.clearIntentNotes(String(args.projectId))
          value = { structuredContent: { ok: true, value } }
        }
        deliver({ channel: 'hbs:app-result', requestId: r.requestId, result: { ok: true, value } })
      })
      win.eval(script); deliver({ channel: 'hbs:app-ready' })
      await vi.waitFor(() => expect(win.document.querySelector('#content')?.textContent ?? '').toContain('这次做什么？'))
      expect(requests.some((r) => r.type === 'state:set')).toBe(false)
      const text = win.document.querySelector('#content')?.textContent ?? ''
      expect(text).toContain('扩展工作面重设计'); expect(text).toContain('主体库')

      deliver({ channel: 'hbs:app-context', context: { active: true, queryParams: { view: 'project', projectId: 'proj-workbench-redesign' } } })
      await vi.waitFor(() => expect(win.document.querySelector('[data-view="project"]')?.textContent).toContain('一级入口'))
      const callsBeforeSwitch = requests.filter((r) => r.type === 'plugin-service:call').length
      deliver({ channel: 'hbs:app-context', context: { active: false, queryParams: { view: 'project', projectId: 'proj-workbench-redesign' } } })
      deliver({ channel: 'hbs:app-context', context: { active: true, queryParams: { view: 'project', projectId: 'proj-workbench-redesign' } } })
      await new Promise((resolve) => setTimeout(resolve, 25))
      expect(requests.filter((r) => r.type === 'plugin-service:call')).toHaveLength(callsBeforeSwitch)

      deliver({ channel: 'hbs:app-ready', capabilities: { workspaceSlotsV1: 'read-write', conversationDraftsV1: 'attach-references' } })
      ;(win.document.querySelector('.dg-el-node') as HTMLButtonElement).click()
      await vi.waitFor(() => expect(win.document.querySelector('.dg-intent-bar')).not.toBeNull())
      ;[...win.document.querySelectorAll<HTMLButtonElement>('.dg-intent-bar button')].find((btn) => btn.textContent === '改成')!.click()
      await vi.waitFor(() => expect(win.document.querySelector('[data-action="send-intent-to-session"]')).not.toBeNull())
      ;(win.document.querySelector('[data-action="send-intent-to-session"]') as HTMLButtonElement).click()
      await vi.waitFor(() => expect(requests.some((r) => r.type === 'conversation-drafts:insert-text' && r.destination === 'side')).toBe(true))
    } finally { win.close(); store.close() }
  })
})
