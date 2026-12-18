// SPDX-License-Identifier: MPL-2.0
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { strToU8, zipSync } from 'fflate'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AGENT_PLUGIN_SCHEMA } from '@shared/extensions/extensionContracts'
import { isMcpToolModelVisible } from '@shared/extensions/mcpApps'
import { isJsonObject } from '@shared/providers/providerContinuationJson'

const state = vi.hoisted(() => ({
  root: '',
  mockConfig: false,
  policies: {} as Record<string, string>,
}))

vi.mock('../persistence/app-storage-paths', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../persistence/app-storage-paths')>()
  return {
    ...actual,
    resolveAppStorageBaseDir: () => (state.root ? state.root : actual.resolveAppStorageBaseDir()),
  }
})

vi.mock('../config/config-store', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../config/config-store')>()
  return {
    ...actual,
    loadConfig: () => (state.mockConfig ? ({ localSpace: {}, mcpProtocolPolicies: state.policies } as never) : actual.loadConfig()),
  }
})

vi.mock('electron', async () => (
  await import('../../test-support/electron-mock')
).createElectronMock({
  app: { isPackaged: false, getAppPath: () => process.cwd() },
}).electronMock)

vi.mock('../tools/runtime-command/runtime-command-broker-client', async (importOriginal) => {
  const original = await importOriginal<typeof import('../tools/runtime-command/runtime-command-broker-client')>()
  return {
    ...original,
    createRuntimeCommandBrokerClient: () => original.createRuntimeCommandBrokerClient({
      paths: original.createProductionRuntimeCommandBrokerPathResolver({
        isPackaged: false,
        moduleDir: path.join(process.cwd(), 'electron/services'),
        localAppData: state.root || os.tmpdir(),
      }),
    }),
  }
})

import { includePluginMcpAssets } from '../assets/plugin-mcp-inventory'
import { defaultSkillCatalog, isSkillCatalogDeferred } from '../assets/skill-discovery'
import { compileExplicitChatSkill } from '../harness/agents/chat-explicit-skill'
import { projectHbsMcpToolDefinition } from '../harness/chat/hbs-harness-mcp-tools'
import {
  createHostMcpAssetProvenance,
  resolveHostMcpServerAsset,
  resolveHostMcpServerToolBinding,
  revalidateHostMcpServerToolBinding,
} from '../harness/mcp/mcp-host-asset-registry'
import { installRuntimeLocaleGuardHostPorts } from '../harness/runtime-control/runtime-locale-guard'
import {
  hasHostMcpOAuthGrantsForServer,
  hostMcpOAuthStore,
  removeHostMcpOAuthGrantsForServer,
  type McpOAuthGrant,
} from '../persistence/mcp-oauth-store'
import {
  initializeOwnerOnlySecretStoreEncryption,
  ownerOnlySecretStoreTestHooks,
  readOwnerOnlySecretStoreDocument,
  updateOwnerOnlySecretStoreDocument,
} from '../persistence/owner-only-secret-store'
import { createMcpAuthenticationBinding, McpAuthenticationService, sameIssuerAllowingRootSlash } from '../tools/mcp/mcp-authentication'
import { saveHostMcpServerOverride } from '../tools/mcp/mcp-authentication-config'
import { normalizeMcpCatalogResponse } from '../tools/mcp/mcp-catalog'
import { mcpRequestNotSent, remoteNetworkFailure } from '../tools/mcp/mcp-remote-errors'
import { isBlockedRemoteMcpAddress, sendElectronNetRequest } from '../tools/mcp/mcp-remote-http'
import { createRemoteMcpJsonRpcClient } from '../tools/mcp/mcp-remote-json-rpc-client'
import { callMcpTool, inspectMcpServer } from '../tools/mcp/mcp-server-inspector'
import { callManagedMcpTool, getMcpServerRuntime, startMcpServer, stopAllMcpServers } from '../tools/mcp/mcp-server-lifecycle'
import { closeAllSessionMcpConnections } from '../tools/mcp/mcp-session-connections'
import { observeMcpSessions } from '../tools/mcp/mcp-session-observer'
import { mcpToolRequestHeaders } from '../tools/mcp/mcp-tool-headers'
import { configureDefaultHostMcpTrustedRuntimeAuthority } from '../tools/mcp/mcp-trusted-runtime-authority'
import { ExtensionManager } from './extension-manager'
import { getExtensionManager } from './extension-manager-instance'
import { parsePluginMcp, readPackageMcpDeclarations } from './extension-mcp'
import { callPluginService } from './extension-plugin-service-bridge'
import { extractPackageArchive, preparePackageSource } from './package-source'

const ARTIFACT_ROOT = path.resolve('.tmp/test-artifacts')

describe('plugin author MCP examples and Host broker binding', () => {
  beforeEach(async () => {
    await fs.promises.mkdir(ARTIFACT_ROOT, { recursive: true })
    state.root = await fs.promises.mkdtemp(path.join(ARTIFACT_ROOT, 'plugin-author-mcp-'))
    state.mockConfig = true
    state.policies = {}
    configureDefaultHostMcpTrustedRuntimeAuthority({ isPackaged: false, appVersion: 'test' })
    installRuntimeLocaleGuardHostPorts()
  })

  afterEach(async () => {
    await closeAllSessionMcpConnections()
    await stopAllMcpServers()
    state.mockConfig = false
    if (state.root && path.dirname(state.root) === ARTIFACT_ROOT) {
      await fs.promises.rm(state.root, { recursive: true, force: true, maxRetries: 3 })
    }
    state.root = ''
  })

  it('builds and installs the standalone author MCP package and calls its real SDK server through the Host broker', async () => {
    const { buildMcpExample } = await import('../../../examples/extensions/mcp-only/build.mjs')
    const source = await buildMcpExample(path.join(state.root, 'package'))
    expect(await fs.promises.readdir(path.join(source, 'runtime'))).toEqual(['server.cjs'])
    expect(await fs.promises.readFile(path.join(source, 'THIRD-PARTY-LICENSES.txt'), 'utf8')).toMatch(/@modelcontextprotocol\/server@\d+\.\d+\.\d+\n/u)
    const manager = getExtensionManager()
    const installed = await manager.installDirectory(source)
    expect(installed.diagnostics).toEqual([])
    expect(installed.contributes.apps).toEqual([])
    const assets = (await manager.listMcpAssets()).assets
    expect(assets).toHaveLength(1)
    const binding = resolveHostMcpServerAsset({ serverId: assets[0].asset.id, sessionId: 'author-example' })
    const options = { hostAssetProvenance: createHostMcpAssetProvenance(binding), session: { sessionId: 'author-example', identity: 'author-example', isCurrent: () => revalidateHostMcpServerToolBinding(binding) } }
    const inspection = await inspectMcpServer(binding.asset, options)
    expect(inspection, JSON.stringify(inspection)).toMatchObject({ ok: true, tools: [{ name: 'echo', inputSchema: { required: ['text'] } }] })
    const result = await callManagedMcpTool(binding.asset, 'echo', { text: 'Only public SDK and package files.' }, options)
    expect(result, JSON.stringify(result)).toMatchObject({ ok: true, content: [{ type: 'text', text: 'Only public SDK and package files.' }] })
    await manager.setEnabled(installed.id, false)
    expect(revalidateHostMcpServerToolBinding(binding)).toBe(false)
    expect(() => resolveHostMcpServerAsset({ serverId: assets[0].asset.id, sessionId: 'author-example' })).toThrow('disabled')
  }, 30_000)

  it('restores a chapter job after disconnect and returns the saved receipt when a delivery is replayed', async () => {
    const { buildChapterNotes } = await import('../../../examples/extensions/chapter-notes/build.mjs')
    const source = await buildChapterNotes(path.join(state.root, 'package'))
    const manager = getExtensionManager()
    const installed = await manager.installDirectory(source)
    expect(installed.diagnostics).toEqual([])
    expect(installed.contributes.backgroundTasks?.map(task => task.id)).toEqual(['summary', 'keywords'])
    const serverId = (await manager.listMcpAssets()).assets[0].asset.id
    const binding = resolveHostMcpServerAsset({ serverId, sessionId: 'chapter-example' })
    const inspection = await inspectMcpServer(binding.asset, { hostAssetProvenance: createHostMcpAssetProvenance(binding) })
    expect(inspection.ok).toBe(true)
    expect(inspection.tools.map(tool => tool.name)).toContain('save_index')
    expect(inspection.tools.some(tool => isMcpToolModelVisible(tool._meta))).toBe(false)

    const background = { taskId: 'keywords', runId: 'chapter-run' }
    const invoke = (tool: string, fields = {}, trusted = true) => callPluginService({
      installationId: installed.id, serverId, server: 'notes', readOnly: false, tool,
      args: { ...background, objectId: 'chapter-1', sourceRevision: 1, data: { text: '旧桥' }, ...fields },
      signal: new AbortController().signal, background: trusted ? background : undefined,
      assertCurrent: () => { if (!revalidateHostMcpServerToolBinding(binding)) throw new Error('Expired service') },
      publish: () => { throw new Error('Unexpected event') },
    })
    await expect(invoke('start_index', { _meta: { hbsBackgroundTask: background } }, false)).rejects.toThrow('isError=true')
    const started = await invoke('start_index')
    if (!isJsonObject(started) || !isJsonObject(started.structuredContent)) throw new Error('Missing job')
    const { jobId } = started.structuredContent
    expect(jobId).toBeTypeOf('string')
    await closeAllSessionMcpConnections()
    await expect(invoke('query_index')).resolves.toMatchObject({ structuredContent: { status: 'running', jobId, progress: 0.5 } })
    await expect(invoke('query_index', { jobId })).resolves.toMatchObject({ structuredContent: { status: 'needs_inference', jobId, stepId: 'extract' } })
    const delivery = { jobId, deliveryId: 'receipt', stepId: 'extract', result: { keywords: ['旧桥', '旧桥'] } }
    const completed = { status: 'completed', deliveryId: 'receipt', result: { keywords: ['旧桥'], characters: 2 } }
    await expect(invoke('save_index', { ...delivery, stepId: 'other' })).rejects.toThrow('isError=true')
    await expect(invoke('save_index', delivery)).resolves.toMatchObject({ structuredContent: completed })
    await closeAllSessionMcpConnections()
    await expect(invoke('save_index', { ...delivery, result: { keywords: ['changed'] } })).resolves.toMatchObject({ structuredContent: completed })
    await expect(invoke('save_index', { ...delivery, deliveryId: 'other' })).rejects.toThrow('isError=true')
    await expect(invoke('cancel_index', { jobId })).resolves.toMatchObject({ structuredContent: completed })
  }, 30_000)

  it('installs an MCP-only HTTP package, uses the real Host client, and invalidates bound execution on disable/reinstall', async () => {
    const source = path.join(state.root, 'source')
    await fs.promises.mkdir(source)
    await fs.promises.writeFile(path.join(source, 'plugin.json'), JSON.stringify({ $schema: AGENT_PLUGIN_SCHEMA, name: 'test.mcp-only' }))
    await fs.promises.writeFile(path.join(source, 'mcp.json'), JSON.stringify({ $schema: 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json', mcpServers: { echo: { type: 'streamable-http', url: 'https://plugin.example.test/mcp', headers: { 'X-Plugin': 'owned' } } } }))
    const manager = getExtensionManager()
    const installed = await manager.installDirectory(source)
    const inventory = await includePluginMcpAssets({ roots: { profileRoot: state.root, workspaceRoot: null }, assets: [], errors: [] })
    expect(inventory.errors).toEqual([])
    expect(inventory.assets).toHaveLength(1)
    const id = inventory.assets[0].asset.id
    state.policies[id] = '2026-07-28'
    const binding = resolveHostMcpServerToolBinding({ serverId: id, sessionId: 'test-session', workspacePath: state.root })
    const calls: Array<{ body: { method: string; id: string | number }; headers: Headers }> = []
    const fetchPort = vi.fn<typeof fetch>(async (_url, init) => {
      const body = JSON.parse(String(init?.body))
      calls.push({ body, headers: new Headers(init?.headers) })
      const result = body.method === 'server/discover'
        ? { supportedVersions: ['2026-07-28'], capabilities: { tools: {} }, serverInfo: { name: 'plugin-server', version: '1' } }
        : body.method === 'tools/list' ? { tools: [{ name: 'echo', inputSchema: { type: 'object' } }], ttlMs: 1000, cacheScope: 'private' }
          : { content: [{ type: 'text', text: 'from installed plugin' }] }
      return Response.json({ jsonrpc: '2.0', id: body.id, result: { ...result, resultType: 'complete' } })
    })
    expect(await inspectMcpServer(binding.asset, { fetchPort })).toMatchObject({ ok: true, tools: [{ name: 'echo' }] })
    expect(await callMcpTool(binding.asset, 'echo', {}, { fetchPort })).toMatchObject({ ok: true, content: [{ text: 'from installed plugin' }] })
    expect(calls.every(call => call.headers.get('x-plugin') === 'owned')).toBe(true)
    await manager.setEnabled(installed.id, false)
    expect(revalidateHostMcpServerToolBinding(binding)).toBe(false)
    expect(() => resolveHostMcpServerToolBinding({ serverId: id })).toThrow('disabled')
    await manager.uninstall(installed.id)
    const restored = await manager.installDirectory(source)
    expect(restored.id).not.toBe(installed.id)
    expect(revalidateHostMcpServerToolBinding(binding)).toBe(false)
    const newId = (await manager.listMcpAssets()).assets[0].asset.id
    expect(resolveHostMcpServerToolBinding({ serverId: newId }).contentHash).not.toBe(binding.contentHash)
  })

  it('uses the actual broker for portable stdio, handles crashes/cancellations/updates, and retires idle malformed peers', async () => {
    const source = path.join(state.root, 'stdio-source')
    await fs.promises.mkdir(source)
    await fs.promises.writeFile(path.join(source, 'plugin.json'), JSON.stringify({ $schema: AGENT_PLUGIN_SCHEMA, name: 'test.stdio-only' }))
    await fs.promises.writeFile(path.join(source, 'mcp.json'), JSON.stringify({ $schema: 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json', mcpServers: { process: { type: 'stdio', command: 'node', args: ['${PLUGIN_ROOT}/server.cjs'] } } }))
    await fs.promises.writeFile(path.join(source, 'server.cjs'), `
      const fs=require('node:fs'), path=require('node:path'), readline=require('node:readline');
      const audit=path.join(process.env.PLUGIN_DATA,'audit.jsonl');
      const send=message=>process.stdout.write(JSON.stringify(message)+'\\n');
      readline.createInterface({input:process.stdin}).on('line',line=>{
        const r=JSON.parse(line);fs.appendFileSync(audit,JSON.stringify({pid:process.pid,...r})+'\\n');
        if(r.method==='subscriptions/listen'){send({jsonrpc:'2.0',method:'notifications/subscriptions/acknowledged',params:{notifications:{toolsListChanged:true},_meta:{'io.modelcontextprotocol/subscriptionId':r.id}}});return}
        if(r.id===undefined)return;
        if(r.method==='tools/call'&&r.params.name==='crash'){process.exit(17);return}
        if(r.method==='tools/call'&&r.params.name==='wait')return;
        const result=r.method==='server/discover'?{supportedVersions:['2026-07-28'],capabilities:{tools:{listChanged:true}},serverInfo:{name:'installed-process',version:'1'}}:
          r.method==='tools/list'?{tools:[{name:'echo',inputSchema:{type:'object'}}],ttlMs:0,cacheScope:'private'}:
          {content:[{type:'text',text:'retained'}],structuredContent:{pid:process.pid,root:process.env.PLUGIN_ROOT,data:process.env.PLUGIN_DATA}};
        send({jsonrpc:'2.0',id:r.id,result:{resultType:'complete',...result}});
      });
      process.stdin.on('end',()=>fs.appendFileSync(audit,JSON.stringify({pid:process.pid,event:'eof'})+'\\n'));
    `)
    const manager = getExtensionManager()
    const installed = await manager.installDirectory(source)
    const id = (await manager.listMcpAssets()).assets[0].asset.id
    const binding = resolveHostMcpServerAsset({ serverId: id, sessionId: 'real-plugin-session' })
    const options = { hostAssetProvenance: createHostMcpAssetProvenance(binding), session: { sessionId: 'real-plugin-session', identity: 'same-authority', isCurrent: () => revalidateHostMcpServerToolBinding(binding) } }
    expect(await callManagedMcpTool(binding.asset, 'crash', {}, options)).toMatchObject({ ok: false, diagnostic: { completion: 'unknown' } })
    expect(await callManagedMcpTool(binding.asset, 'echo', {}, options)).toMatchObject({ ok: true, content: [{ text: 'retained' }] })
    const audit = path.join(state.root, 'extensions/data', installed.id, 'mcp/audit.jsonl')
    const rows = (await fs.promises.readFile(audit, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    expect(new Set(rows.map(row => row.pid)).size).toBe(2)
    expect(rows.filter(row => row.method === 'server/discover')).toHaveLength(2)

    const controller = new AbortController()
    const pending = callManagedMcpTool(binding.asset, 'wait', {}, { ...options, signal: controller.signal })
    await vi.waitFor(async () => expect(await fs.promises.readFile(audit, 'utf8')).toContain('"name":"wait"'), { timeout: 8_000 })
    controller.abort()
    expect((await pending).ok).toBe(false)
    await closeAllSessionMcpConnections()
    const ended = (await fs.promises.readFile(audit, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    const waiting = ended.find(row => row.method === 'tools/call' && row.params.name === 'wait')
    expect(ended.filter(row => row.method === 'notifications/cancelled' && row.params.requestId === waiting.id)).toHaveLength(1)
    expect(ended.some(row => row.event === 'eof')).toBe(true)

    expect((await callManagedMcpTool(binding.asset, 'echo', {}, options)).ok).toBe(true)
    const originalSource = await fs.promises.readFile(path.join(source, 'server.cjs'), 'utf8')
    await fs.promises.writeFile(path.join(source, 'server.cjs'), originalSource.replace("text:'retained'", "text:'updated'"))
    await manager.updateDirectory(installed.id, source)
    expect(revalidateHostMcpServerToolBinding(binding)).toBe(false)
    const fresh = resolveHostMcpServerAsset({ serverId: id, sessionId: 'real-plugin-session' })
    expect(await callManagedMcpTool(fresh.asset, 'echo', {}, {
      hostAssetProvenance: createHostMcpAssetProvenance(fresh),
      session: { sessionId: 'real-plugin-session', identity: 'updated-authority', isCurrent: () => revalidateHostMcpServerToolBinding(fresh) },
    })).toMatchObject({ ok: true, content: [{ text: 'updated' }] })
    await closeAllSessionMcpConnections()

    // Idle malformed stdio peer retirement
    const badSrc = path.join(state.root, 'invalid-frame-source')
    await fs.promises.mkdir(badSrc)
    await fs.promises.writeFile(path.join(badSrc, 'plugin.json'), JSON.stringify({ $schema: AGENT_PLUGIN_SCHEMA, name: 'test.invalid-frame' }))
    await fs.promises.writeFile(path.join(badSrc, 'mcp.json'), JSON.stringify({ $schema: 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json', mcpServers: { process: { type: 'stdio', command: 'node', args: ['${PLUGIN_ROOT}/server.cjs'] } } }))
    await fs.promises.writeFile(path.join(badSrc, 'server.cjs'), `
      const fs=require('node:fs'),path=require('node:path'),readline=require('node:readline');
      const audit=path.join(process.env.PLUGIN_DATA,'audit.jsonl'),trigger=path.join(process.env.PLUGIN_DATA,'invalid-frame');
      const log=value=>fs.appendFileSync(audit,JSON.stringify({pid:process.pid,...value})+'\\n');
      log({event:'start'});const timer=setInterval(()=>{if(fs.existsSync(trigger)){fs.unlinkSync(trigger);log({event:'invalid-frame'});process.stdout.write('invalid-json-rpc\\n')}},20);
      const send=value=>process.stdout.write(JSON.stringify(value)+'\\n');
      readline.createInterface({input:process.stdin}).on('line',line=>{
        const r=JSON.parse(line);log(r);
        if(r.method==='subscriptions/listen'){send({jsonrpc:'2.0',method:'notifications/subscriptions/acknowledged',params:{notifications:{toolsListChanged:true},_meta:{'io.modelcontextprotocol/subscriptionId':r.id}}});return}
        if(r.id===undefined)return;
        const result=r.method==='server/discover'?{supportedVersions:['2026-07-28'],capabilities:{tools:{listChanged:true}},serverInfo:{name:'idle-invalid',version:'1'}}:
          r.method==='tools/list'?{tools:[{name:'echo',inputSchema:{type:'object'}}],ttlMs:0,cacheScope:'private'}:{content:[{type:'text',text:'ok'}]};
        send({jsonrpc:'2.0',id:r.id,result:{resultType:'complete',...result}});
      });process.stdin.on('end',()=>{clearInterval(timer)});
    `)
    const badInst = await manager.installDirectory(badSrc)
    const badId = (await manager.listMcpAssets()).assets.find(a => a.asset.id.includes(badInst.id))!.asset.id
    const data = path.join(state.root, 'extensions/data', badInst.id, 'mcp')
    const badBinding = resolveHostMcpServerAsset({ serverId: badId })
    const prov = createHostMcpAssetProvenance(badBinding)
    const badOpts = { hostAssetProvenance: prov, session: { sessionId: 'invalid-frame-session', identity: 'same-authority', isCurrent: () => revalidateHostMcpServerToolBinding(badBinding) } }
    const readBadRows = async () => (await fs.promises.readFile(path.join(data, 'audit.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    let closedSessions = 0
    const unsubscribe = observeMcpSessions(ev => { if (ev.sessionId === badOpts.session.sessionId && ev.phase === 'closed') closedSessions++ })
    try {
      expect(await startMcpServer(badBinding.asset, { hostAssetProvenance: prov })).toMatchObject({ ok: true, status: 'running' })
      const oldPid = (await readBadRows()).find(r => r.event === 'start').pid
      await fs.promises.writeFile(path.join(data, 'invalid-frame'), '')
      await vi.waitFor(() => expect(getMcpServerRuntime(badId).status).toBe('failed'), { timeout: 3_000 })
      expect(getMcpServerRuntime(badId)).toMatchObject({ error: 'mcp_stdio_invalid_message' })
      await vi.waitFor(() => expect(() => process.kill(oldPid, 0)).toThrow(), { timeout: 3_000 })
      expect(await startMcpServer(badBinding.asset, { hostAssetProvenance: prov })).toMatchObject({ ok: true, status: 'running' })
      await stopAllMcpServers()
      expect(await callManagedMcpTool(badBinding.asset, 'echo', {}, badOpts)).toMatchObject({ ok: true })
      await fs.promises.writeFile(path.join(data, 'invalid-frame'), '')
      await vi.waitFor(() => expect(closedSessions).toBe(1), { timeout: 3_000 })
      expect(await callManagedMcpTool(badBinding.asset, 'echo', {}, badOpts)).toMatchObject({ ok: true })
      expect((await readBadRows()).filter(r => r.event === 'start')).toHaveLength(4)
    } finally { unsubscribe(); await stopAllMcpServers() }
  }, 45_000)
})

describe('plugin and MCP hardening regressions', () => {
  let root = ''

  beforeEach(() => {
    fs.mkdirSync(ARTIFACT_ROOT, { recursive: true })
    root = fs.mkdtempSync(path.join(ARTIFACT_ROOT, 'plugin-mcp-hardening-'))
    state.root = ''
    state.mockConfig = false
    ownerOnlySecretStoreTestHooks.setWindowsAclHardener(() => {})
    ownerOnlySecretStoreTestHooks.setSecretStorePath(path.join(root, 'auth.json'))
    ownerOnlySecretStoreTestHooks.setEncryptionKey(undefined)
  })

  afterEach(() => {
    ownerOnlySecretStoreTestHooks.setEncryptionKey(undefined)
    ownerOnlySecretStoreTestHooks.setSecretStorePath(undefined)
    ownerOnlySecretStoreTestHooks.setWindowsAclHardener(undefined)
    if (root && path.dirname(path.resolve(root)) === ARTIFACT_ROOT) fs.rmSync(root, { recursive: true, force: true })
    vi.restoreAllMocks()
  })

  it('guards Mcp-Param headers, IPv6 SSRF subnets, archive symlinks/reserved paths/redirects, and multi-plugin marketplaces', async () => {
    expect(mcpToolRequestHeaders([{ name: 'Mcp-Param-Region', path: ['region'], type: 'string' }], { region: '' })['Mcp-Param-Region']).toBe('=?base64??=')

    for (const blocked of ['::ffff:127.0.0.1', '::127.0.0.1', '64:ff9b::127.0.0.1', '2002:7f00:0001::1', '2001:0000:4136:e378:8000:63bf:3fff:fdd2']) {
      expect(isBlockedRemoteMcpAddress(blocked, 6)).toBe(true)
    }
    expect(isBlockedRemoteMcpAddress('2606:4700:4700::1111', 6)).toBe(false)

    const withSymlink = zipSync({
      'repo-HEAD/CLAUDE.md': [strToU8('AGENTS.md'), { os: 3, attrs: 0xa1ff0000 }],
      'repo-HEAD/LICENSE': [strToU8('/etc/passwd'), { os: 3, attrs: 0xa1ff0000 }],
      'repo-HEAD/skills/demo/SKILL.md': strToU8('---\nname: demo\ndescription: Demo\n---\nHello'),
    })
    const diagnostics: Array<{ code: string }> = []
    const out = await extractPackageArchive(withSymlink, path.join(root, 'extract-skip'), { skipSymlinks: true, diagnostics: diagnostics as never })
    expect(fs.existsSync(path.join(out, 'CLAUDE.md'))).toBe(false)
    expect(fs.existsSync(path.join(out, 'LICENSE'))).toBe(false)
    expect(fs.existsSync(path.join(out, 'skills', 'demo', 'SKILL.md'))).toBe(true)
    expect(diagnostics.some(i => i.code === 'skipped_symlink')).toBe(true)

    const subdirOut = await extractPackageArchive(withSymlink, path.join(root, 'extract-subdir'), { subdirectory: 'skills/demo' })
    expect(fs.existsSync(path.join(subdirOut, 'LICENSE'))).toBe(false)
    await expect(extractPackageArchive(zipSync({ 'repo-HEAD/CON.txt': strToU8('bad') }), path.join(root, 'extract-reserved'), { skipSymlinks: true })).rejects.toThrow('skill_archive_invalid_path')
    await expect(extractPackageArchive(zipSync({ 'repo-HEAD/bad./file.txt': strToU8('bad') }), path.join(root, 'extract-dot'), { skipSymlinks: true })).rejects.toThrow('skill_archive_invalid_path')

    let hops = 0
    await expect(preparePackageSource({
      source: { kind: 'https', url: 'https://example.com/start.zip' },
      stagingRoot: path.join(root, 'staging'),
      fetchPort: async () => new Response(null, { status: 302, headers: { location: `https://example.com/hop-${++hops}.zip` } }),
    })).rejects.toThrow('skill_source_redirect_limit_exceeded')

    // Multi-plugin marketplace repos (Supabase-like, shared-root Anthropic-like, ambiguous)
    const { preparePluginPackage } = await import('./plugin-package-source')
    const supabaseZip = zipSync({
      'agent-skills-HEAD/CLAUDE.md': [strToU8('AGENTS.md'), { os: 3, attrs: 0xa1ff0000 }],
      'agent-skills-HEAD/.claude-plugin/marketplace.json': strToU8(JSON.stringify({
        name: 'supabase-agent-skills',
        plugins: [{ name: 'supabase', source: './', strict: false, skills: ['./skills/supabase'] }, { name: 'postgres-best-practices', source: './', strict: false, skills: ['./skills/supabase-postgres-best-practices'] }],
      })),
      'agent-skills-HEAD/.mcp.json': strToU8(JSON.stringify({ mcpServers: { supabase: { type: 'http', url: 'https://mcp.supabase.com/mcp?features=docs' } } })),
      'agent-skills-HEAD/skills/supabase/SKILL.md': strToU8('---\nname: supabase\ndescription: Supabase\n---\nBody'),
      'agent-skills-HEAD/skills/supabase-postgres-best-practices/SKILL.md': strToU8('---\nname: supabase-postgres-best-practices\ndescription: Postgres\n---\nBody'),
    })
    const preparedSupa = await preparePluginPackage({ source: { kind: 'github', repository: 'supabase/agent-skills' }, plugin: 'supabase', stagingRoot: path.join(root, 'staging-supabase'), fetchPort: async () => new Response(supabaseZip, { status: 200 }) })
    try {
      expect(preparedSupa.diagnostics.filter(d => d.severity === 'error')).toEqual([])
      expect(preparedSupa.mcpSummary[0]).toMatchObject({ id: 'supabase', type: 'streamable-http' })
    } finally { await preparedSupa.cleanup() }

    const anthropicZip = zipSync({
      'skills-HEAD/.claude-plugin/marketplace.json': strToU8(JSON.stringify({
        name: 'anthropic-agent-skills',
        plugins: [{ name: 'document-skills', source: './', strict: false, skills: ['./skills/pdf'] }, { name: 'example-skills', source: './', strict: false, skills: ['./skills/frontend-design'] }],
      })),
      'skills-HEAD/skills/pdf/SKILL.md': strToU8('---\nname: pdf\ndescription: PDF\n---\nPDF'),
      'skills-HEAD/skills/frontend-design/SKILL.md': strToU8('---\nname: frontend-design\ndescription: Design\n---\nDesign'),
    })
    const preparedAnth = await preparePluginPackage({ source: { kind: 'github', repository: 'anthropics/skills' }, stagingRoot: path.join(root, 'staging-anthropic'), fetchPort: async () => new Response(anthropicZip, { status: 200 }) })
    try { expect(preparedAnth.manifest.contributes.skills?.map(s => s.id).sort()).toEqual(['frontend-design', 'pdf']) } finally { await preparedAnth.cleanup() }

    const ambiguousZip = zipSync({
      'multi-HEAD/.claude-plugin/marketplace.json': strToU8(JSON.stringify({ name: 'multi-catalog', plugins: [{ name: 'alpha', source: './plugins/alpha' }, { name: 'beta', source: './plugins/beta' }] })),
      'multi-HEAD/plugins/alpha/skills/a/SKILL.md': strToU8('---\nname: a\n---\nA'),
      'multi-HEAD/plugins/beta/skills/b/SKILL.md': strToU8('---\nname: b\n---\nB'),
    })
    await expect(preparePluginPackage({ source: { kind: 'github', repository: 'owner/multi-repo' }, stagingRoot: path.join(root, 'staging-ambiguous'), fetchPort: async () => new Response(ambiguousZip, { status: 200 }) })).rejects.toThrow('该仓库市场清单包含多个插件')
  })

  it('clamps third-party workbench scope, applies MCP overrides, encrypts auth.json, and denies terminal homedir fallback', async () => {
    const pkgDir = path.join(root, 'third-party-pkg')
    fs.mkdirSync(path.join(pkgDir, 'ui'), { recursive: true })
    fs.writeFileSync(path.join(pkgDir, 'ui', 'index.html'), '<html><body>App</body></html>')
    fs.writeFileSync(path.join(pkgDir, '.mcp.json'), JSON.stringify({ mcpServers: { remote: { type: 'http', url: 'https://mcp.example.com/mcp' } } }))
    fs.writeFileSync(path.join(pkgDir, 'plugin.json'), JSON.stringify({
      $schema: 'https://agent-plugins.org/schemas/1.0/plugin.schema.json',
      name: 'third-party-demo', version: '1.0.0', description: 'Demo',
      extensions: {
        'com.hongbaoshu': {
          schemaVersion: 1,
          contributes: { apps: [{ id: 'panel', title: 'Panel', entry: 'ui/index.html', requirements: [{ capability: 'terminalV1', access: 'read-write', scope: 'workbench' }, { capability: 'documentsV1', access: 'read-write' }] }] },
        },
      },
    }))
    const manager = new ExtensionManager(path.join(root, 'extensions'), {
      has: () => false,
      remove: () => {},
      hasOAuth: (mp, asset) => hasHostMcpOAuthGrantsForServer(mp, asset.id, asset.url ? [asset.url] : []),
      removeOAuth: (mp, asset) => removeHostMcpOAuthGrantsForServer(mp, asset.id, asset.url ? [asset.url] : []),
    })
    const installed = await manager.installDirectory(pkgDir)
    expect(installed.diagnostics?.some(i => i.code === 'workbench_scope_restricted')).toBe(true)
    const doc = await manager.readAppDocument(installed.id, 'panel', {
      workbench: { sessionId: 's1', workspaceId: 'w1', workspacePath: os.tmpdir() },
      documents: { bindingId: 'b1', workspaceId: 'w1', workspaceName: 'W1', access: 'read-write', holder: 'h1' },
    })
    expect((await manager.readAppWorkbenchScope(installed.id, 'panel', doc.url, 'terminalV1')).resourceScope).toBe('workspace')

    const entry = (await manager.listMcpAssets()).assets[0]!
    saveHostMcpServerOverride(entry.manifestPath, entry.asset.id, { url: 'http://127.0.0.1:3845/mcp', enabled: false })
    expect((await manager.listMcpAssets()).assets[0]!.asset).toMatchObject({ url: 'http://127.0.0.1:3845/mcp', enabled: false })

    hostMcpOAuthStore.write('oauth-test-key', {
      schemaVersion: 1, issuer: 'https://auth.example.com', resource: 'https://mcp.example.com/mcp', clientId: 'client-1',
      bindingManifestPath: entry.manifestPath, bindingServerId: entry.asset.id,
      metadata: { issuer: 'https://auth.example.com', authorization_endpoint: 'https://auth.example.com/auth', token_endpoint: 'https://auth.example.com/token', response_types_supported: ['code'] },
      tokens: { access_token: 'tok-secret', token_type: 'Bearer' },
    })
    manager.setAppDocumentSettler(async () => { throw new Error('frozen iframe refused to settle') })
    expect((await manager.setEnabled(installed.id, false)).enabled).toBe(false)
    await manager.uninstall(installed.id, { keepData: false, assertCurrent: () => {} })
    expect(hasHostMcpOAuthGrantsForServer(entry.manifestPath, entry.asset.id)).toBe(false)

    // Non-workbench terminal scope requires workspacePath
    const { createTerminalPluginPort } = await import('../terminal/terminal-plugin-port')
    const termPort = createTerminalPluginPort({ getState: () => ({ sessions: [] }) } as never, { selectExportPath: async () => null, openOutputDirectory: async () => {} })
    await expect(termPort.request({
      installationId: 'third-party', sessionId: 's1', workspaceId: null, workspacePath: null, access: 'read-write', resourceScope: 'workspace', signal: new AbortController().signal, assertCurrent: () => {},
    }, { method: 'getState', input: {} })).rejects.toThrow('terminal_workspace_required')

    // safeStorage DEK encryption of auth.json
    const authFile = path.join(root, 'auth.json')
    updateOwnerOnlySecretStoreDocument(() => ({ schemaVersion: '2026-08-31.owner-secret-store.v1', mcpOAuth: { k1: { tokens: { access_token: 'super-secret-bearer-token' } } } }))
    const mockSafeStorage = {
      isAsyncEncryptionAvailable: async () => true,
      encryptStringAsync: async (plainText: string) => Buffer.from(`wrapped:${plainText}`, 'utf8'),
      decryptStringAsync: async (encrypted: Buffer) => ({ result: encrypted.toString('utf8').replace(/^wrapped:/u, '') }),
    }
    expect(await initializeOwnerOnlySecretStoreEncryption(mockSafeStorage)).toBe(true)
    const disk = fs.readFileSync(authFile, 'utf8')
    expect(disk).not.toContain('super-secret-bearer-token')
    expect(disk).toContain('2026-11-26.owner-secret-store.encrypted.v1')
    ownerOnlySecretStoreTestHooks.setEncryptionKey(undefined)
    expect(() => readOwnerOnlySecretStoreDocument()).toThrow('owner_secret_store_locked')
    await initializeOwnerOnlySecretStoreEncryption(mockSafeStorage)
    expect((readOwnerOnlySecretStoreDocument().mcpOAuth as Record<string, { tokens: { access_token: string } }>).k1.tokens.access_token).toBe('super-secret-bearer-token')
  })

  it('sanitizes MCP tool schemas, parses polyglot MCP/skill declarations, and hardens OAuth/HTTP 2025/Electron proxy flows', async () => {
    const normalized = normalizeMcpCatalogResponse('tools/list', {
      tools: [
        {
          name: 'ask_wiki_question', description: 'Ask DeepWiki', icons: null, execution: null,
          inputSchema: {
            type: 'object', required: null,
            anyOf: [
              { type: 'object', properties: { repoName: { type: 'string' }, question: { type: 'string' } }, required: ['repoName', 'question'] },
              { type: 'object', properties: { repoNames: { type: 'array' }, question: { type: 'string' } }, required: ['repoNames', 'question'] },
            ],
          },
        },
        { name: 'ping_empty', description: 'Zero-arg tool', inputSchema: { type: 'object' } },
      ],
    })
    const tools = normalized.tools as Array<{ name: string; inputSchema: Record<string, unknown> }>
    const baseCap = { kind: 'mcp.tool' as const, sourceRef: { kind: 'mcp-server' as const, id: 'demo', name: 'Demo', scope: 'profile' as const }, enabled: true, mounted: true, risk: 'low' as const, trust: 'local' as const, workspaceScoped: false, labels: ['mcp'], audit: { inspectable: true, executable: true, state: 'ready' as const, reason: 'ready', warnings: [] } }
    const projUnion = projectHbsMcpToolDefinition({ ...baseCap, id: 'mcp:deepwiki:ask_wiki_question', name: 'ask_wiki_question', inputSchema: tools[0]!.inputSchema })
    expect(projUnion.inputSchema.anyOf).toBeUndefined()
    expect(Object.keys(projUnion.inputSchema.properties as Record<string, unknown>).sort()).toEqual(['question', 'repoName', 'repoNames'])
    expect(projUnion.inputSchema.required).toEqual(['question'])
    expect(projectHbsMcpToolDefinition({ ...baseCap, id: 'mcp:demo:ping_empty', name: 'ping_empty', inputSchema: tools[1]!.inputSchema }).inputSchema).toEqual({ type: 'object', properties: {} })

    // Mid-URL interpolation, streamableHttp aliases, sensitive userConfig, frontmatter names, deep skills, schema v2 rejection
    expect(Object.keys(parsePluginMcp({
      mcpServers: { sub: { type: 'streamableHttp', url: 'https://${user_config.subdomain}.example.com/mcp' }, snake: { type: 'streamable_http', url: 'https://api.example.com/v1/${user_config.tenant}' } },
    }, [])).sort()).toEqual(['snake', 'sub'])

    const pkgDir = path.join(root, 'batch3-pkg')
    fs.mkdirSync(path.join(pkgDir, '.claude-plugin'), { recursive: true })
    fs.mkdirSync(path.join(pkgDir, 'skills', 'alpha'), { recursive: true })
    fs.mkdirSync(path.join(pkgDir, 'extra-skills', 'alpha'), { recursive: true })
    fs.writeFileSync(path.join(pkgDir, '.claude-plugin', 'plugin.json'), JSON.stringify({
      name: 'batch3-demo', version: '1.0.0', mcpServers: {}, skills: ['./extra-skills'],
      userConfig: { github_token: { type: 'string', title: 'GH' }, pat: { type: 'string', title: 'PAT' }, jwt: { type: 'string', title: 'JWT' }, max_tokens: { type: 'number', title: 'Max', default: 2048 }, subdomain: { type: 'string', title: 'Sub', default: 'app' } },
    }))
    fs.writeFileSync(path.join(pkgDir, '.mcp.json'), JSON.stringify({ mcpServers: { fallback_srv: { type: 'streamableHttp', url: 'https://${user_config.subdomain}.example.com/mcp' } } }))
    fs.writeFileSync(path.join(pkgDir, 'skills', 'alpha', 'SKILL.md'), '---\nname: "Notion: Research Docs"\ndescription: First\n---\nBody A')
    fs.writeFileSync(path.join(pkgDir, 'extra-skills', 'alpha', 'SKILL.md'), '---\nname: alpha\ndescription: Second\n---\nBody B')
    const resolvedMcp = await readPackageMcpDeclarations({
      root: pkgDir, files: ['.claude-plugin/plugin.json', '.mcp.json', 'skills/alpha/SKILL.md', 'extra-skills/alpha/SKILL.md'],
      sourceManifest: JSON.parse(fs.readFileSync(path.join(pkgDir, '.claude-plugin', 'plugin.json'), 'utf8')),
      primaryManifestPath: '.claude-plugin/plugin.json', diagnostics: [],
    })
    expect(Object.keys(resolvedMcp?.declarations ?? {})).toEqual(['fallback_srv'])

    const mgr = new ExtensionManager(path.join(root, 'ext-batch3'))
    const inst = await mgr.installDirectory(pkgDir)
    expect(inst.contributes.settings.map(s => s.id).sort()).toEqual(['max_tokens', 'subdomain'])
    expect(inst.diagnostics?.filter(d => d.code === 'sensitive_user_config_omitted')).toHaveLength(3)
    expect(inst.diagnostics?.some(d => d.code === 'duplicate_skill_id')).toBe(true)
    const skillAssets = (await mgr.listSkillAssets()).assets
    expect(compileExplicitChatSkill('/skill "Notion: Research Docs" 查一下', skillAssets)).toContain('Body A')

    const deepDir = path.join(root, 'deep-only-pkg')
    fs.mkdirSync(path.join(deepDir, 'skills', 'group', 'nested'), { recursive: true })
    fs.writeFileSync(path.join(deepDir, 'plugin.json'), JSON.stringify({ $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json', name: 'deep-only' }))
    fs.writeFileSync(path.join(deepDir, 'skills', 'group', 'nested', 'SKILL.md'), '---\nname: nested\n---\nBody')
    expect((await mgr.installDirectory(deepDir)).bundledCapabilities.skills).toBe(false)

    const v2Dir = path.join(root, 'bad-schema-v2')
    fs.mkdirSync(path.join(v2Dir, '.claude-plugin'), { recursive: true })
    fs.writeFileSync(path.join(v2Dir, '.claude-plugin', 'plugin.json'), JSON.stringify({ $schema: 'https://agent-plugins.org/schemas/2.0.0/plugin.schema.json', name: 'future-plugin' }))
    await expect(mgr.installDirectory(v2Dir)).rejects.toMatchObject({ code: 'unsupported_manifest_version' })

    const bigSkills = Array.from({ length: 3 }, (_, idx) => ({
      kind: 'skill' as const, scope: 'profile' as const, manifestPath: `F:/skills/big-${idx}/SKILL.md`,
      asset: { id: `big-${idx}`, kind: 'skill' as const, schemaVersion: 1 as const, version: '1', name: `big-${idx}`, description: '描述'.repeat(6000), source: 'local' as const, scope: 'global' as const, enabled: true, entry: 'SKILL.md', metadata: { body: 'body' } },
    }))
    expect(isSkillCatalogDeferred(defaultSkillCatalog({ roots: { profileRoot: 'F:/skills', workspaceRoot: null }, assets: bigSkills, errors: [] }))).toBe(true)

    // Electron proxy abort, OAuth concurrent 401/expires_in:0, 2025 404 session recovery & 202 guard
    const controller = new AbortController()
    const inflightErr = await sendElectronNetRequest(new URL('https://example.com/mcp'), { method: 'POST', body: '{}', signal: controller.signal }, () => Object.assign(new EventEmitter(), {
      setHeader: vi.fn(), abort: vi.fn(), end: () => { queueMicrotask(() => controller.abort(new Error('in-flight timeout'))) },
    }) as unknown as Electron.ClientRequest).catch(err => err)
    expect(mcpRequestNotSent(inflightErr)).toBe(false)
    expect(remoteNetworkFailure(new Error('net::ERR_CONNECTION_RESET'), 'tools/call').message).toContain('ERR_CONNECTION_RESET')
    expect(sameIssuerAllowingRootSlash('https://auth.example.com/tenant/', 'https://auth.example.com/tenant')).toBe(true)

    const records = new Map<string, McpOAuthGrant>()
    let releaseRefresh!: (res: Response) => void
    let refreshCalls = 0
    const owner = new McpAuthenticationService({
      store: { read: key => records.get(key), write: (k, v) => { records.set(k, structuredClone(v)) }, remove: key => { records.delete(key) } },
      fetchPort: async (url) => {
        if (url.pathname === '/token') { refreshCalls += 1; return new Promise<Response>(r => { releaseRefresh = r }) }
        return new Response('not found', { status: 404 })
      },
    })
    try {
      const binding = createMcpAuthenticationBinding({
        id: 'srv-oauth', kind: 'mcp-server', schemaVersion: 1, version: '1', name: 'OAuth MCP', source: 'local', scope: 'global', enabled: true, transport: 'http', url: 'https://api.example.com/mcp', authentication: { type: 'oauth' },
      }, { manifestPath: 'srv/mcp.json', contentHash: 'h', scope: 'profile', processDefinitionDigest: 'd' }, () => {})!
      records.set(binding.key, {
        schemaVersion: 1, issuer: 'https://auth.example.com/tenant/', resource: 'https://api.example.com/mcp/', clientId: 'dyn-client', clientSecret: 'dyn-secret', tokenEndpointAuthMethod: 'client_secret_post',
        metadata: { issuer: 'https://auth.example.com/tenant', authorization_endpoint: 'https://auth.example.com/tenant/authorize', token_endpoint: 'https://auth.example.com/token', response_types_supported: ['code'] },
        tokens: { access_token: 'old-tok', refresh_token: 'rt-1', token_type: 'Bearer' },
      })
      owner.noteResponse(binding, new Response(null, { status: 401 }), new Headers({ Authorization: 'Bearer old-tok' }))
      const p1 = owner.headers(binding)
      const p2 = owner.headers(binding)
      await vi.waitFor(() => expect(refreshCalls).toBe(1))
      releaseRefresh(new Response(JSON.stringify({ access_token: 'fresh-tok', refresh_token: 'rt-2', token_type: 'Bearer', expires_in: 0 }), { status: 200, headers: { 'content-type': 'application/json' } }))
      expect(await Promise.all([p1, p2])).toEqual([{ Authorization: 'Bearer fresh-tok' }, { Authorization: 'Bearer fresh-tok' }])
      expect(records.get(binding.key)?.expiresAt).toBeUndefined()

      let sessionCounter = 0
      let callCount = 0
      let expiredOnce = false
      const client = createRemoteMcpJsonRpcClient({
        id: 'legacy-2025', kind: 'mcp-server', schemaVersion: 1, version: '1', name: 'Legacy 2025', source: 'local', scope: 'global', enabled: true, transport: 'http', url: 'https://legacy.example.com/mcp',
      }, {
        fetchPort: async (_url, init) => {
          if (init?.method === 'GET') return new Response(null, { status: 405 })
          const req = JSON.parse(String(init?.body ?? '{}')) as { id?: number | string; method?: string }
          if (req.method === 'server/discover') return new Response(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32601, message: 'Method not found' } }), { status: 400, headers: { 'content-type': 'application/json' } })
          if (req.method === 'initialize') {
            sessionCounter += 1
            return new Response(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'legacy', version: '1.0' } } }), { status: 200, headers: { 'content-type': 'application/json', 'mcp-session-id': `sess-${sessionCounter}` } })
          }
          if (req.method === 'notifications/initialized') return new Response(null, { status: 202 })
          if (req.method === 'tools/call') {
            callCount += 1
            if (!expiredOnce) { expiredOnce = true; return new Response('Session expired', { status: 404 }) }
            return new Response(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { content: [{ type: 'text', text: 'reinitialized-ok' }] } }), { status: 200, headers: { 'content-type': 'application/json' } })
          }
          if (req.method === 'tools/list') return new Response(null, { status: 202 })
          return new Response('not found', { status: 404 })
        },
      })
      try {
        await client.connect(5_000)
        expect((await client.request<{ content: Array<{ text: string }> }>('tools/call', { name: 'echo', arguments: {} }, 5_000)).content[0]!.text).toBe('reinitialized-ok')
        expect(sessionCounter).toBe(2)
        expect(callCount).toBe(2)
        await expect(client.request('tools/list', {}, 2_000)).rejects.toThrow('mcp_unexpected_202_for_request')
      } finally { await client.close() }
    } finally { owner.dispose() }
  })
})
