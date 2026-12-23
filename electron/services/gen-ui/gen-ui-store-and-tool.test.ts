// SPDX-License-Identifier: MPL-2.0
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import type { WebContents } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHarnessCore, type HarnessModelRequest, type JsonObject } from '@hongbaoshu/harness-core'
import type { McpServerAsset } from '@shared/assets/assetContracts'
import {
  builtinGenerativeUiMockupsReference,
  builtinGenerativeUiSkillBody,
} from '@shared/assets/builtinGenerativeUiSkill'
import {
  collectChatDeliveredUiArtifacts,
  PUBLISH_UI_TOOL_NAME,
  readChatUiArtifactDeliveryResult,
} from '@shared/chat/chatUiArtifactDelivery'
import {
  MCP_APPS_EXTENSION_ID,
  MCP_APPS_RESOURCE_MIME_TYPE,
  normalizeMcpAppCspOrigin,
} from '@shared/extensions/mcpApps'
import { runtimeChannels, type RuntimeEnvelope } from '@shared/gen-ui/runtimePreview'
import { buildToolCallDisplayJson, projectToolCallDisplayJson } from '@shared/runtime/readback/toolCallDisplay'
import type { RuntimeCapabilityEntry } from '@shared/runtime/runtimeCapability'
import { createHbsHarnessGenUiToolResolver } from '../harness/chat/hbs-harness-gen-ui-tools'
import type { HostMcpServerToolBinding } from '../harness/mcp/mcp-host-asset-registry'
import { getMainSessionRuntimeAuthorityGeneration } from '../persistence/session-runtime-authority-lifecycle'
import { HostMcpClient } from '../tools/mcp/mcp-client'
import {
  clearGenUiDraftDirectoryLeasesForTests,
  matchLeasedGenUiDraftDirectory,
} from '../tools/permissions/gen-ui-draft-lease'
import { hasGenUiBundle, readGenUiBundleFile, sealGenUiBundle, sealMcpAppHtmlBundle } from './gen-ui-bundle-store'
import {
  clearGenUiTokenGrantsForTests,
  handleGenUiProtocolRequest,
  isAllowedGenUiSubframeNavigation,
  openGenUiDocument,
} from './gen-ui-protocol'
import {
  allocateGenUiArtifactIdentity,
  buildGenUiPolicyGuidance,
  buildGenUiTurnTailContext,
  cleanupDeletedSessionsGenUiData,
  readGenUiState,
  writeGenUiState,
} from './gen-ui-state-store'
import {
  callMcpAppServerTool,
  deliverMcpAppUiArtifact,
  listMcpAppServerResources,
  openMcpAppExternalLink,
  readMcpAppInitialFeed,
  readMcpAppServerResource,
  setMcpAppBridgePortsForTests,
} from './mcp-app-bridge'
import { acceptRuntimeReply, setRuntimeRenderer } from './runtime-requests'

const storage = vi.hoisted(() => ({ dir: '' }))

vi.mock('../persistence/app-storage-paths', () => ({
  resolveAppStorageBaseDir: () => storage.dir,
}))

vi.mock('../persistence/database/app-database', () => ({
  getDb: () => null,
}))

describe('Gen UI CAS bundle store, lineage copy-on-write state, and publish_ui tool', () => {
  beforeEach(() => {
    storage.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hbs-gen-ui-test-'))
    clearGenUiDraftDirectoryLeasesForTests()
  })

  afterEach(() => {
    clearGenUiDraftDirectoryLeasesForTests()
    if (storage.dir && fs.existsSync(storage.dir)) {
      fs.rmSync(storage.dir, { recursive: true, force: true })
    }
    vi.restoreAllMocks()
  })

  it('keeps SKILL.md and references/mockups.md synchronized with builtinGenerativeUiSkill and seals the reference simulator template', async () => {
    const rawSkill = fs.readFileSync(path.resolve('plugins/generative-ui/skills/hbs-generative-ui/SKILL.md'), 'utf8').replace(/\r\n/gu, '\n')
    expect(rawSkill.replace(/^---\n[\s\S]*?\n---\n/u, '')).toBe(builtinGenerativeUiSkillBody)

    const rawMockups = fs.readFileSync(path.resolve('plugins/generative-ui/skills/hbs-generative-ui/references/mockups.md'), 'utf8').replace(/\r\n/gu, '\n')
    expect(rawMockups).toBe(builtinGenerativeUiMockupsReference)

    const simulatorHtml = fs.readFileSync(path.resolve('plugins/generative-ui/templates/simulator/index.html'), 'utf8')
    const sealed = await sealGenUiBundle({ sessionId: 'sess-template-check', entry: 'index.html', files: { 'index.html': simulatorHtml } })
    expect(hasGenUiBundle(sealed.bundleDigest)).toBe(true)
  })

  it('bundles multi-file React .tsx + .css + lucide-react offline and surfaces line/column diagnostics and sandbox import blocks', async () => {
    const mockupFiles = {
      'data.ts': 'export const INITIAL_VERSIONS = [{ id: "v1", label: "2026/11/24 快照" }, { id: "v2", label: "当前草稿" }] as const;',
      'mockup.css': '.proto-root { padding: 12px; border: 1px solid var(--border-subtle); color: var(--text-primary); }',
      'preview.tsx': [
        'import { useState } from "react";',
        'import { History, RotateCcw } from "lucide-react";',
        'import { INITIAL_VERSIONS } from "./data";',
        'import "./mockup.css";',
        'export default function HistoryPrototype() {',
        '  const [selected, setSelected] = useState<string>(INITIAL_VERSIONS[0].id);',
        '  return (',
        '    <div className="proto-root">',
        '      <History size={14} aria-hidden="true" />',
        '      {INITIAL_VERSIONS.map((item) => (',
        '        <button key={item.id} type="button" onClick={() => setSelected(item.id)}>',
        '          <RotateCcw size={12} aria-hidden="true" /> {item.label} ({selected})',
        '        </button>',
        '      ))}',
        '    </div>',
        '  );',
        '}',
      ].join('\n'),
    }

    const sealedA = await sealGenUiBundle({ sessionId: 'sess-tsx-a', title: '历史版本对比原型', files: mockupFiles })
    const sealedB = await sealGenUiBundle({ sessionId: 'sess-tsx-b', entry: 'preview.tsx', title: '历史版本对比原型', files: mockupFiles })
    expect(sealedA.entry).toBe('index.html')
    expect(sealedA.bundleDigest).toBe(sealedB.bundleDigest)

    const generatedHtml = readGenUiBundleFile(sealedA.bundleDigest, 'index.html')?.toString('utf8') ?? ''
    const bundledJs = readGenUiBundleFile(sealedA.bundleDigest, 'bundle.gen.js')?.toString('utf8') ?? ''
    const bundledCss = readGenUiBundleFile(sealedA.bundleDigest, 'bundle.gen.css')?.toString('utf8') ?? ''
    expect(generatedHtml).toContain('<div id="root"></div>')
    expect(generatedHtml).toContain('./bundle.gen.js')
    expect(generatedHtml).toContain('./bundle.gen.css')
    expect(bundledJs.length).toBeGreaterThan(1000)
    expect(bundledJs).toContain('2026/11/24 快照')
    expect(bundledCss).toContain('.proto-root')

    await expect(sealGenUiBundle({
      sessionId: 'sess-forbidden-pkg', entry: 'preview.tsx',
      files: { 'preview.tsx': 'import fs from "node:fs"; export default function Bad() { return <div>{String(Boolean(fs))}</div>; }' },
    })).rejects.toThrow(/gen_ui_compile_failed[\s\S]*?(?:gen_ui_external_network_resource_forbidden|gen_ui_package_not_allowed)/u)

    await expect(sealGenUiBundle({
      sessionId: 'sess-forbidden-electron', entry: 'preview.tsx',
      files: { 'preview.tsx': 'import { shell } from "electron"; export default function Bad() { return <div>{String(Boolean(shell))}</div>; }' },
    })).rejects.toThrow(/gen_ui_package_not_allowed/u)

    await expect(sealGenUiBundle({
      sessionId: 'sess-escape-rel', entry: 'preview.tsx',
      files: { 'preview.tsx': 'import x from "../../secret"; export default function Bad() { return <div>{String(x)}</div>; }' },
    })).rejects.toThrow(/gen_ui_import_outside_draft_forbidden/u)

    await expect(sealGenUiBundle({
      sessionId: 'sess-syntax-err', entry: 'preview.tsx',
      files: {
        'preview.tsx': [
          'export default function Broken() {',
          '  const value = 1;',
          '  return <div>{value;</div>;',
          '}',
        ].join('\n'),
      },
    })).rejects.toThrow(/gen_ui_compile_failed[\s\S]*?preview\.tsx:3:/u)
  }, 45_000)

  it('rejects external CDN scripts/stylesheets and path traversal while sealing deterministic CAS digests', async () => {
    await expect(sealGenUiBundle({
      sessionId: 'sess-cdn',
      files: { 'index.html': '<!doctype html><script src="https://cdn.jsdelivr.net/npm/chart.js"></script>' },
    })).rejects.toThrow(/gen_ui_external_network_resource_forbidden/u)

    await expect(sealGenUiBundle({
      sessionId: 'sess-traversal',
      files: { '../escape.html': '<h1>nope</h1>' },
    })).rejects.toThrow(/gen_ui_invalid_relative_path/u)

    const first = await sealGenUiBundle({ sessionId: 'sess-a', files: { 'index.html': '<!doctype html><body>Hello</body>' } })
    const second = await sealGenUiBundle({ sessionId: 'sess-b', files: { 'index.html': '<!doctype html><body>Hello</body>' } })
    expect(first.bundleDigest).toBe(second.bundleDigest)

    // Pre-build specifier guards reject UNC and out-of-draft relative imports before esbuild runs,
    // and tsconfigRaw '{}' ignores any draft tsconfig.json extends traversal.
    await expect(sealGenUiBundle({
      sessionId: 'sess-unc',
      entry: 'index.tsx',
      files: { 'index.tsx': 'import x from "\\\\\\\\127.0.0.1\\\\share\\\\mod.js"; export default () => null' },
    })).rejects.toThrow(/gen_ui_external_network_resource_forbidden/u)

    await expect(sealGenUiBundle({
      sessionId: 'sess-escape',
      entry: 'index.tsx',
      files: { 'index.tsx': 'import x from "../outside.tsx"; export default () => null' },
    })).rejects.toThrow(/gen_ui_import_outside_draft_forbidden/u)

    const outsideSecretFile = path.join(storage.dir, 'outside-secret.txt')
    fs.writeFileSync(outsideSecretFile, 'TOP_SECRET_HOST_LINE_999', 'utf8')
    const withTsconfig = await sealGenUiBundle({
      sessionId: 'sess-tsconfig-ignored',
      entry: 'index.tsx',
      files: {
        'index.tsx': 'export default function App() { return <div>Safe</div> }',
        'tsconfig.json': JSON.stringify({ extends: outsideSecretFile }),
      },
    })
    expect(hasGenUiBundle(withTsconfig.bundleDigest)).toBe(true)
  })

  it('keeps identical simultaneous publications readable and propagates permanent rename failures', async () => {
    const publish = (sessionId: string, label: string) => sealGenUiBundle({
      sessionId, entry: 'index.html', files: { 'index.html': '<html><body>' + label + '</body></html>' },
    })
    const [left, right] = await Promise.all([publish('one', 'equal'), publish('two', 'equal')])
    expect(left.bundleDigest).toBe(right.bundleDigest)
    expect(hasGenUiBundle(left.bundleDigest)).toBe(true)
    const rename = vi.spyOn(fs.promises, 'rename')
    try {
      if (process.platform === 'win32') {
        rename.mockRejectedValueOnce(Object.assign(new Error('temporary'), { code: 'EPERM' }))
        const recovered = await publish('one', 'retry')
        expect(hasGenUiBundle(recovered.bundleDigest)).toBe(true)
      }
      rename.mockRejectedValue(Object.assign(new Error('read only'), { code: 'EROFS' }))
      await expect(publish('one', 'failed')).rejects.toThrow('read only')
    } finally { rename.mockRestore() }
  })

  it('invokes separate runtime tools with a bound session and never dispatches writes through inspect', async () => {
    const sessionId = 'preview-control'
    const calls: RuntimeEnvelope[] = []
    const sender = Object.assign(new EventEmitter(), {
      isDestroyed: () => false,
      send(channel: string, query: RuntimeEnvelope) {
        if (channel !== runtimeChannels.request) throw new Error('wrong channel')
        calls.push(query)
        const frame = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
        acceptRuntimeReply(sender, { id: query.id, value: query.command?.action === 'frame'
          ? { image: frame, state: { width: 1280, height: 720 } } : query.command ? { step: 12 } : [{ target: 'view' }] })
      },
    }) as unknown as WebContents
    setRuntimeRenderer(sender, true)
    const requests: HarnessModelRequest[] = []
    const steps: [string, JsonObject][] = [
      ['inspect_runtime', {}],
      ['control_runtime', { target: 'view', action: 'step', args: { frames: 12 } }],
      ['inspect_runtime', { target: 'view', action: 'step' }],
      ['control_runtime', { target: 'view', action: 'input', args: { inputJson: '{"key":"a"}' } }],
      ['inspect_runtime', { target: 'view', action: 'frame' }],
    ]
    const core = createHarnessCore({
      compactor: null,
      resolveTools: createHbsHarnessGenUiToolResolver({
        sessionId, turnId: 'test-runtime',
        runtimeAuthorityGeneration: getMainSessionRuntimeAuthorityGeneration(sessionId),
        previewTools: ['inspect_runtime', 'control_runtime'],
      }),
      model: {
        async *stream(request) {
          const item = steps[requests.length]
          requests.push(request)
          if (item) yield { type: 'tool_call', call: { id: 'step-' + requests.length, name: item[0], arguments: item[1], argumentsJson: JSON.stringify(item[1]) } }
          yield { type: 'done' }
        },
      },
    })
    try {
      for await (const _event of core.runTurn({ sessionId, turnId: 'test-runtime', message: [{ type: 'text', text: 'Test' }] })) { /* consume */ }
      expect(calls.map(value => [value.sessionId, value.command?.action])).toEqual([
        [sessionId, undefined], [sessionId, 'step'], [sessionId, 'input'], [sessionId, 'frame'],
      ])
      expect(calls[2]?.command?.args).toEqual({ key: 'a' })
      expect(JSON.stringify(requests[2].messages)).toContain('step')
      expect(requests.at(-1)?.messages.at(-1)?.content[1]).toMatchObject({ type: 'image', width: 1, height: 1 })
    } finally { setRuntimeRenderer(sender, false) }
  })

  it('publishes revisions via publish_ui, grants draft directory leases, and carries forward compatible uiState', async () => {
    const sessionId = 'sess-publish-loop'
    const generation = getMainSessionRuntimeAuthorityGeneration(sessionId)
    const invokePublishUi = async (args: JsonObject, callIndex: number) => {
      const requests: HarnessModelRequest[] = []
      const core = createHarnessCore({
        compactor: null,
        resolveTools: createHbsHarnessGenUiToolResolver({ sessionId, turnId: `turn-${callIndex}`, runtimeAuthorityGeneration: generation }),
        model: {
          async *stream(request) {
            requests.push(request)
            if (requests.length === 1) {
              yield {
                type: 'tool_call',
                call: { id: `call-${callIndex}`, name: PUBLISH_UI_TOOL_NAME, arguments: args, argumentsJson: JSON.stringify(args) },
              }
            }
            yield { type: 'done' }
          },
        },
      })
      for await (const _event of core.runTurn({ sessionId, turnId: `turn-${callIndex}`, message: [{ type: 'text', text: 'publish ui' }] })) { /* consume */ }
      const toolMsg = requests[1].messages.find((item) => item.toolResult?.callId === `call-${callIndex}`)
      const text = toolMsg?.content.filter((part) => part.type === 'text').map((part) => part.text).join('') ?? '{}'
      return JSON.parse(text) as unknown
    }

    const firstRaw = await invokePublishUi({
      title: '贷款模拟器', summaryText: '基准利率 3.6%',
      files: [{ path: 'index.html', content: '<!doctype html><body>v1</body>' }],
    }, 1)
    const firstReceipt = readChatUiArtifactDeliveryResult(firstRaw)!
    expect(firstReceipt.revision).toBe(1)
    expect(matchLeasedGenUiDraftDirectory({ sessionId, canonicalPath: path.join(firstReceipt.draftPath!, 'index.html') })).toBe(firstReceipt.draftPath)

    writeGenUiState({
      sessionId, artifactId: firstReceipt.artifactId, revision: 1,
      uiState: { rate: 4.2, years: 25 }, modelSummary: '利率 4.2%，25 年',
    })

    const secondRaw = await invokePublishUi({
      title: '贷款模拟器（含提前还款）', summaryText: '新增提前还款对比', baseArtifactId: firstReceipt.artifactId,
      files: [{ path: 'index.html', content: '<!doctype html><body>v2</body>' }],
    }, 2)
    const secondReceipt = readChatUiArtifactDeliveryResult(secondRaw)!
    expect(secondReceipt.artifactId).toBe(firstReceipt.artifactId)
    expect(secondReceipt.revision).toBe(2)
    expect(readGenUiState({ sessionId, artifactId: secondReceipt.artifactId, revision: 2 }).uiState).toEqual({ rate: 4.2, years: 25 })
  })

  it('isolates copy-on-write uiState across session rewinds and forks, injects userTurnTail, and GCs unreferenced bundles', async () => {
    const db = new Database(':memory:')
    db.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY);
      CREATE TABLE messages (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, role TEXT NOT NULL, history_sequence INTEGER NOT NULL, tool_calls TEXT);
      CREATE TABLE session_history_rollouts (rollout_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, history_base_rollout_id TEXT);
      CREATE TABLE session_history_heads (session_id TEXT PRIMARY KEY, current_rollout_id TEXT NOT NULL);
      CREATE TABLE session_history_entries (rollout_id TEXT NOT NULL, entry_ordinal INTEGER NOT NULL, payload_json TEXT NOT NULL);
    `)
    db.prepare('INSERT INTO sessions (id) VALUES (?), (?)').run('sess-main', 'sess-fork')
    db.prepare('INSERT INTO session_history_rollouts (rollout_id, session_id, history_base_rollout_id) VALUES (?, ?, ?)').run('rollout-r1', 'sess-main', null)
    db.prepare('INSERT INTO session_history_heads (session_id, current_rollout_id) VALUES (?, ?)').run('sess-main', 'rollout-r1')

    const keptBundle = await sealGenUiBundle({ sessionId: 'sess-main', files: { 'index.html': '<!doctype html><body>Kept</body>' } })
    const orphanBundle = await sealGenUiBundle({ sessionId: 'sess-deleted', files: { 'index.html': '<!doctype html><body>Orphan</body>' } })

    const identity = allocateGenUiArtifactIdentity({ sessionId: 'sess-main', title: '曲线推演' }, db)
    const deliveryJson = JSON.stringify({
      type: 'hbs.ui_artifact_delivery', schemaVersion: 1, artifactId: identity.artifactId, revision: 1,
      bundleDigest: keptBundle.bundleDigest, entry: 'index.html', title: '曲线推演', summaryText: '初始摘要', preferredLayout: 'inline',
    })
    db.prepare('INSERT INTO messages (id, session_id, role, history_sequence, tool_calls) VALUES (?, ?, ?, ?, ?)').run(
      'msg-a1', 'sess-main', 'assistant', 1,
      JSON.stringify([{ id: 'tc-1', name: PUBLISH_UI_TOOL_NAME, status: 'completed', result: deliveryJson }]),
    )

    writeGenUiState({ sessionId: 'sess-main', artifactId: identity.artifactId, revision: 1, uiState: { slider: 10 }, modelSummary: '滑块=10' }, db)

    db.prepare('INSERT INTO session_history_rollouts (rollout_id, session_id, history_base_rollout_id) VALUES (?, ?, ?)').run('rollout-fork-1', 'sess-fork', 'rollout-r1')
    db.prepare('INSERT INTO session_history_heads (session_id, current_rollout_id) VALUES (?, ?)').run('sess-fork', 'rollout-fork-1')

    expect(readGenUiState({ sessionId: 'sess-fork', artifactId: identity.artifactId, revision: 1 }, db).uiState).toEqual({ slider: 10 })

    writeGenUiState({ sessionId: 'sess-fork', artifactId: identity.artifactId, revision: 1, uiState: { slider: 99 }, modelSummary: '滑块=99' }, db)
    expect(readGenUiState({ sessionId: 'sess-fork', artifactId: identity.artifactId, revision: 1 }, db).uiState).toEqual({ slider: 99 })
    expect(readGenUiState({ sessionId: 'sess-main', artifactId: identity.artifactId, revision: 1 }, db).uiState).toEqual({ slider: 10 })

    const tail = buildGenUiTurnTailContext('sess-main', db)
    expect(tail).toContain('<hbs_gen_ui_state untrusted="true">')
    expect(tail).toContain('滑块=10')
    expect(tail).not.toContain('Generative UI policy:')
    const policy = { generativeUiPolicy: 'auto', hasProjectWorkspace: false, publishUiAdmitted: true } as const
    expect(buildGenUiPolicyGuidance(policy)).toContain('Generative UI policy: adaptive.')
    expect(buildGenUiPolicyGuidance({ ...policy, hasProjectWorkspace: true })).toContain('Generative UI policy: conservative.')
    expect(buildGenUiPolicyGuidance({ ...policy, publishUiAdmitted: false })).toBeUndefined()
    expect(buildGenUiPolicyGuidance({ ...policy, generativeUiPolicy: 'off' })).toBeUndefined()

    const orphanDir = path.join(storage.dir, 'ui-bundles', orphanBundle.bundleDigest)
    const oldTime = new Date(Date.now() - 120_000)
    fs.utimesSync(orphanDir, oldTime, oldTime)
    cleanupDeletedSessionsGenUiData(['sess-deleted'], db)
    expect(hasGenUiBundle(keptBundle.bundleDigest)).toBe(true)
    expect(hasGenUiBundle(orphanBundle.bundleDigest)).toBe(false)
    db.close()
  })
})

describe('MCP Apps Main-process bridge, handshake & CAS sandbox protocol', () => {
  beforeEach(() => {
    fs.mkdirSync('.tmp/test-artifacts', { recursive: true })
    storage.dir = fs.mkdtempSync(path.resolve('.tmp/test-artifacts/mcp-apps-bridge-'))
    clearGenUiTokenGrantsForTests()
    setMcpAppBridgePortsForTests(null)
  })

  afterEach(() => {
    clearGenUiTokenGrantsForTests()
    setMcpAppBridgePortsForTests(null)
    if (storage.dir && path.dirname(storage.dir) === path.resolve('.tmp/test-artifacts')) {
      fs.rmSync(storage.dir, { recursive: true, force: true })
    }
    vi.restoreAllMocks()
  })

  it('advertises io.modelcontextprotocol/ui during legacy initialize handshake', async () => {
    let capturedInitParams: Record<string, unknown> | undefined
    const transport = {
      onmessage: undefined as ((msg: unknown) => void) | undefined,
      onerror: undefined as ((err: Error) => void) | undefined,
      onclose: undefined as (() => void) | undefined,
      start: async () => {},
      close: async () => {},
      send: async (message: Record<string, unknown>) => {
        if (message.method === 'server/discover') {
          queueMicrotask(() => {
            transport.onmessage?.({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not found' } })
          })
          return
        }
        if (message.method === 'initialize') {
          capturedInitParams = message.params as Record<string, unknown>
          queueMicrotask(() => {
            transport.onmessage?.({
              jsonrpc: '2.0', id: message.id,
              result: { protocolVersion: '2025-11-25', capabilities: { tools: {}, resources: {} }, serverInfo: { name: 'mcp-ui-peer', version: '1.0.0' } },
            })
          })
        }
      },
    }

    const client = new HostMcpClient(transport as never, 'HongBaoShu Runtime')
    await client.connect(5_000)
    expect(capturedInitParams?.capabilities).toEqual({
      extensions: { [MCP_APPS_EXTENSION_ID]: { mimeTypes: [MCP_APPS_RESOURCE_MIME_TYPE] } },
    })
    await client.close()
  })

  it('seals ui:// HTML without injecting HBS UI Kit, applies merged CSP, and enforces app visibility + user approval on tools/call', async () => {
    const serverAsset: McpServerAsset = {
      schemaVersion: 1, version: '1.0.0', id: 'excalidraw-server', name: 'Excalidraw',
      kind: 'mcp-server', transport: 'stdio', command: 'node', args: ['server.js'],
      enabled: true, source: 'local', scope: 'global',
    }
    const fakeBinding = {
      asset: serverAsset, scope: 'user', manifestPath: path.join(os.tmpdir(), 'mcp.json'),
      contentHash: 'hash-1', workspacePath: null,
    } as unknown as HostMcpServerToolBinding

    const rawAppHtml = '<!doctype html><html><head><title>Board</title></head><body><div id="board">Canvas</div></body></html>'
    const callToolSpy = vi.fn(async (_asset, methodOrTool: string, args?: Record<string, unknown>) => {
      if (methodOrTool === 'resources/read') {
        return {
          ok: true, status: 'ok' as const, serverId: serverAsset.id, toolName: 'resources/read',
          startedAt: new Date().toISOString(), durationMs: 4, content: [], errors: [],
          result: {
            _meta: {
              resourceProtocolResult: {
                contents: [{
                  uri: args?.uri ?? 'ui://excalidraw/board', mimeType: MCP_APPS_RESOURCE_MIME_TYPE, text: rawAppHtml,
                  _meta: {
                    ui: {
                      csp: { connectDomains: ['https://api.example.com'], resourceDomains: ['https://cdn.example.com'] },
                      permissions: { clipboardWrite: {} }, prefersBorder: false, heightHint: 460,
                    },
                  },
                }],
              },
            },
          },
        }
      }
      if (methodOrTool === 'resources/list') {
        return {
          ok: true, status: 'ok' as const, serverId: serverAsset.id, toolName: 'resources/list',
          startedAt: new Date().toISOString(), durationMs: 2, content: [], errors: [],
          result: { _meta: { resourceProtocolResult: { resources: [{ uri: 'ui://excalidraw/board', name: 'Board' }] } } },
        }
      }
      return {
        ok: true, status: 'ok' as const, serverId: serverAsset.id, toolName: methodOrTool,
        startedAt: new Date().toISOString(), durationMs: 5,
        content: [{ type: 'text', text: `ran:${methodOrTool}` }], errors: [],
        result: { content: [{ type: 'text', text: `ran:${methodOrTool}` }], structuredContent: { ok: true, echoed: args ?? {} } },
      }
    })

    const approvalPrompts: string[] = []
    let nextApprovalDecision: 'allow_once' | 'allow_session' | 'deny' = 'deny'
    let nextResourceDecision: 'allow_once' | 'allow_session' | 'deny' = 'allow_once'
    let nextOpenLinkDecision = true
    const openedUrls: string[] = []

    setMcpAppBridgePortsForTests({
      callTool: callToolSpy as never,
      resolveBinding: () => fakeBinding,
      inspectTools: async () => [
        { name: 'read_viewport', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true }, _meta: { ui: { visibility: ['app'] } } },
        { name: 'export_scene', inputSchema: { type: 'object', properties: {} }, annotations: { destructiveHint: true }, _meta: { ui: { visibility: ['app'] } } },
        { name: 'model_only_tool', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true }, _meta: { ui: { visibility: ['model'] } } },
      ],
      confirmToolApproval: async ({ toolName }) => { approvalPrompts.push(toolName); return nextApprovalDecision },
      confirmResourceApproval: async () => nextResourceDecision,
      confirmOpenLink: async () => nextOpenLinkDecision,
      openExternalUrl: async (url) => { openedUrls.push(url) },
    })

    const capability = {
      id: 'mcp:user:excalidraw-server:draw_diagram', kind: 'mcp.tool', name: 'draw_diagram',
      sourceRef: { kind: 'mcp-server', id: serverAsset.id, name: serverAsset.name },
      enabled: true, mounted: true, risk: 'low', trust: 'local', workspaceScoped: false, labels: ['mcp', 'mcp-app'],
      audit: { inspectable: true, executable: true, state: 'ready', reason: '', warnings: [] },
    } as RuntimeCapabilityEntry

    const artifact = await deliverMcpAppUiArtifact({
      sessionId: 'sess-mcp-1', binding: fakeBinding, capability,
      mcpUi: {
        resourceUri: 'ui://excalidraw/board', visibility: ['model', 'app'], preferredDisplayMode: 'fullscreen',
        csp: { connectDomains: ['https://fallback-ignored.example.com'] },
      },
      toolArguments: { nodes: ['A', 'B'] },
      toolCallResult: {
        ok: true, status: 'ok', serverId: serverAsset.id, toolName: 'draw_diagram',
        startedAt: new Date().toISOString(), durationMs: 10,
        content: [{ type: 'text', text: 'Rendered 2 nodes' }], errors: [],
        result: { content: [{ type: 'text', text: 'Rendered 2 nodes' }], structuredContent: { count: 2 } },
      },
      sessionIdentity: 'sess-id-hash', isSessionCurrent: () => true,
    })

    expect(artifact).not.toBeNull()
    expect(artifact).toMatchObject({
      bridgeProtocol: 'mcp-apps', preferredLayout: 'wide', title: 'Excalidraw · draw_diagram', summaryText: 'Rendered 2 nodes',
      mcpApp: {
        serverId: 'excalidraw-server', serverName: 'Excalidraw', toolName: 'draw_diagram',
        resourceUri: 'ui://excalidraw/board', prefersBorder: false, heightHint: 460, permissions: ['clipboardWrite'],
      },
    })

    const projectedDisplayJson = projectToolCallDisplayJson(buildToolCallDisplayJson({
      ok: true, toolName: 'draw_diagram', data: { mcpUiArtifact: artifact },
    }))
    expect(projectedDisplayJson).toBeDefined()
    expect(collectChatDeliveredUiArtifacts([{
      name: 'mcp_1234567890abcdef1234567890abcdef', status: 'completed', result: '{"ok":true}', displayJson: projectedDisplayJson,
    }])).toEqual([artifact])

    const opened = openGenUiDocument({ bundleDigest: artifact!.bundleDigest, entry: 'index.html' })
    expect(opened.bundleAvailable).toBe(true)
    const response = handleGenUiProtocolRequest(new Request(opened.url!))
    expect(await response.text()).toBe(rawAppHtml)
    const cspHeader = response.headers.get('content-security-policy') ?? ''
    expect(cspHeader).toContain('connect-src hbs-gen-ui: https://api.example.com')
    expect(cspHeader).toContain("script-src hbs-gen-ui: 'unsafe-inline' https://cdn.example.com")
    expect(cspHeader).not.toContain('fallback-ignored.example.com')

    const sessionRef = { sessionId: 'sess-mcp-1', artifactId: artifact!.artifactId, revision: artifact!.revision }
    expect(readMcpAppInitialFeed(sessionRef)).toEqual({
      toolName: 'draw_diagram', arguments: { nodes: ['A', 'B'] },
      result: { content: [{ type: 'text', text: 'Rendered 2 nodes' }], structuredContent: { count: 2 } },
    })

    expect(await callMcpAppServerTool({ ...sessionRef, name: 'read_viewport' }, () => null)).toMatchObject({ structuredContent: { ok: true } })
    expect(approvalPrompts).toEqual([])
    await expect(callMcpAppServerTool({ ...sessionRef, name: 'model_only_tool' }, () => null)).rejects.toThrow('mcp_app_tool_visibility_denied')

    nextApprovalDecision = 'deny'
    await expect(callMcpAppServerTool({ ...sessionRef, name: 'export_scene', arguments: { format: 'svg' } }, () => null)).rejects.toThrow('mcp_app_tool_call_denied_by_user')
    expect(approvalPrompts).toEqual(['export_scene'])

    nextApprovalDecision = 'allow_session'
    await expect(callMcpAppServerTool({ ...sessionRef, name: 'export_scene', arguments: { format: 'svg' } }, () => null)).resolves.toMatchObject({ structuredContent: { ok: true, echoed: { format: 'svg' } } })
    await expect(callMcpAppServerTool({ ...sessionRef, name: 'export_scene', arguments: { format: 'png' } }, () => null)).resolves.toMatchObject({ structuredContent: { ok: true, echoed: { format: 'png' } } })
    expect(approvalPrompts).toEqual(['export_scene', 'export_scene'])

    await expect(readMcpAppServerResource({ ...sessionRef, uri: 'ui://excalidraw/board' })).resolves.toMatchObject({
      contents: [expect.objectContaining({ uri: 'ui://excalidraw/board' })],
    })
    nextResourceDecision = 'deny'
    await expect(readMcpAppServerResource({ ...sessionRef, uri: 'file:///secret.txt' })).rejects.toThrow('mcp_app_resource_access_denied_by_user')
    await expect(listMcpAppServerResources(sessionRef)).rejects.toThrow('mcp_app_resource_access_denied_by_user')
    nextResourceDecision = 'allow_once'
    await expect(listMcpAppServerResources(sessionRef)).resolves.toEqual({ resources: [{ uri: 'ui://excalidraw/board', name: 'Board' }] })
    nextOpenLinkDecision = false
    await expect(openMcpAppExternalLink({ url: 'https://modelcontextprotocol.io/docs' })).rejects.toThrow('mcp_app_open_link_denied_by_user')
    nextOpenLinkDecision = true
    await expect(openMcpAppExternalLink({ url: 'https://modelcontextprotocol.io/docs' })).resolves.toEqual({})
    expect(openedUrls).toEqual(['https://modelcontextprotocol.io/docs'])
    await expect(openMcpAppExternalLink({ url: 'http://127.0.0.1:8080/admin' })).rejects.toThrow('mcp_app_open_link_destination_forbidden')
    await expect(openMcpAppExternalLink({ url: 'file:///C:/Windows/System32/cmd.exe' })).rejects.toThrow('mcp_app_open_link_protocol_forbidden')

    expect(callToolSpy).toHaveBeenCalledWith(
      serverAsset, 'resources/read', { uri: 'ui://excalidraw/board' },
      expect.objectContaining({ hostAssetProvenance: expect.objectContaining({ manifestPath: fakeBinding.manifestPath }) }),
    )
    const openedUrl = new URL(opened.url!)
    expect(response.headers.get('access-control-allow-origin')).toBe(`${openedUrl.protocol}//${openedUrl.host}`)
    expect(normalizeMcpAppCspOrigin('https://*')).toBeNull()
    expect(normalizeMcpAppCspOrigin("https://a.example;script-src 'unsafe-inline'")).toBeNull()
    expect(normalizeMcpAppCspOrigin('https://a.example,https://b.example')).toBeNull()
    expect(normalizeMcpAppCspOrigin('https://api.example.com')).toBe('https://api.example.com')
    expect(normalizeMcpAppCspOrigin('http://127.0.0.1:3845')).toBe('http://127.0.0.1:3845')

    writeGenUiState({ ...sessionRef, bundleDigest: artifact!.bundleDigest, title: artifact!.title, modelSummary: 'Selected nodes: A -> B' })
    expect(buildGenUiTurnTailContext('sess-mcp-1')).toContain('Selected nodes: A -> B')
  })

  it('allows declared csp.frameDomains in subframe navigation and preserves bounded truncated feed over 128 KB', async () => {
    const sealed = await sealMcpAppHtmlBundle({
      html: '<html><body>Frame host</body></html>',
      csp: { frameDomains: ['https://embed.example.com'] },
    })
    const opened = openGenUiDocument({ bundleDigest: sealed.bundleDigest, entry: 'index.html' })
    expect(opened.bundleAvailable).toBe(true)
    expect(isAllowedGenUiSubframeNavigation(opened.url!, 'https://embed.example.com/widget')).toBe(true)
    expect(isAllowedGenUiSubframeNavigation(opened.url!, 'https://evil.example.com/widget')).toBe(false)

    const hugeText = 'A'.repeat(160 * 1024)
    const serverAsset: McpServerAsset = {
      schemaVersion: 1, version: '1.0.0', id: 'big-app', name: 'BigApp',
      kind: 'mcp-server', transport: 'http', url: 'https://big.example.com/mcp',
      enabled: true, source: 'local', scope: 'global',
    }
    const fakeBinding: HostMcpServerToolBinding = {
      asset: serverAsset, scope: 'profile', manifestPath: path.join(storage.dir, 'big-mcp.json'),
      contentHash: 'hash-big', workspacePath: null, processDefinitionDigest: 'digest-big',
    }
    setMcpAppBridgePortsForTests({
      resolveBinding: () => fakeBinding,
      callTool: async () => ({
        serverId: 'big-app', toolName: 'resources/read', ok: true, status: 'ok',
        startedAt: new Date().toISOString(), durationMs: 2,
        result: {
          content: [{ type: 'text', text: '<html><body>Big</body></html>' }],
          _meta: {
            resourceProtocolResult: {
              contents: [{ uri: 'ui://big/view', mimeType: MCP_APPS_RESOURCE_MIME_TYPE, text: '<html><body>Big</body></html>' }],
            },
          },
        },
        errors: [],
      }),
    })
    const capability: RuntimeCapabilityEntry = {
      id: 'mcp:big-app:dump', kind: 'mcp.tool', name: 'dump',
      sourceRef: { kind: 'mcp-server', id: 'big-app', name: 'BigApp', scope: 'profile' },
      enabled: true, mounted: true, risk: 'low', trust: 'local', workspaceScoped: false,
      labels: ['mcp', 'mcp-app'], mcpUi: { resourceUri: 'ui://big/view', visibility: ['model', 'app'] },
      audit: { inspectable: true, executable: true, state: 'ready', reason: 'ok', warnings: [] },
    }
    const delivered = await deliverMcpAppUiArtifact({
      sessionId: 'sess-big', sessionIdentity: 'id-big', isSessionCurrent: () => true,
      turnId: 'turn-big', callId: 'call-big', capability, mcpUi: capability.mcpUi!,
      toolArguments: { query: 'keep-me' },
      toolCallResult: {
        serverId: 'big-app', toolName: 'dump', ok: true, status: 'ok',
        startedAt: new Date().toISOString(), durationMs: 5,
        content: [{ type: 'text', text: hugeText }], result: { content: [{ type: 'text', text: hugeText }] }, errors: [],
      },
      binding: fakeBinding,
    })
    expect(delivered).not.toBeNull()
    const feed = readMcpAppInitialFeed({ sessionId: 'sess-big', artifactId: delivered!.artifactId, revision: delivered!.revision })
    expect(feed?.arguments).toEqual({ query: 'keep-me' })
    expect(feed?.result._meta).toMatchObject({ 'hbs/truncated': true })
    expect(Array.isArray(feed?.result.content) && feed.result.content.length).toBe(1)
    expect(String((feed?.result.content[0] as { text?: string })?.text ?? '')).toMatch(/^A+…$/u)
  })
})
