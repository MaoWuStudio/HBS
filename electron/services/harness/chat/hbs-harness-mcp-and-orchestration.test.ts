// SPDX-License-Identifier: MPL-2.0
import fs, { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { createHarnessCore, type HarnessModel } from '@hongbaoshu/harness-core'
import { defaultAgentProfiles } from '@shared/agents/agentProfiles'
import type { McpServerAsset } from '@shared/assets/assetContracts'
import { agentManagementToolParameters, parseAgentManagementRequest } from '@shared/contracts/agentManagement'
import { parseProviderManagementRequest, providerManagementToolParameters } from '@shared/contracts/providerManagement'
import type { RuntimeCapabilityEntry } from '@shared/runtime/runtimeCapability'
import { projectEnvironmentMcpRuntimeCapabilities } from '@shared/runtime/runtimeCapabilityRegistry'
import { createDefaultRuntimeContextPolicy, normalizeRuntimeContextPolicy } from '@shared/runtime/runtimeContextPolicy'
import { parseSettingsToolInput } from '@shared/settings/settingsOperations'
import { createSettingsToolParameters } from '@shared/settings/settingsToolDefinition'
import { mcpToolPreferenceKey } from '@shared/tools/toolConfiguration'
import type { WorkspaceGitReviewSnapshot } from '@shared/workspace/workspaceGitReview'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { HostMcpServerToolBinding } from '../mcp/mcp-host-asset-registry'

const host = vi.hoisted(() => ({ root: '' }))
const mcpState = vi.hoisted(() => ({
  mode: 'revalidate-override' as 'real' | 'revalidate-override' | 'composer',
  revalidate: vi.fn<(binding: Readonly<HostMcpServerToolBinding>) => boolean>(() => true),
  registryProfileRoot: null as string | null,
  forbidChildProcess: false,
  childProcessLaunch: vi.fn(() => { throw new Error('A declaration-source lookup must not launch a process.') }),
  composerAssembly: vi.fn(),
  composerConfig: vi.fn(),
  composerResolve: vi.fn(),
  composerRevalidate: vi.fn(),
  composerRemote: vi.fn(),
  composerSession: vi.fn(),
  composerProvenance: vi.fn(),
}))

vi.mock('electron', async () => (
  await import('../../../test-support/electron-mock')
).createElectronMock({
  app: {
    getPath: () => path.join(host.root, 'user-data'),
    getAppPath: () => path.join(host.root, 'app'),
    isPackaged: false,
  },
  net: { fetch: globalThis.fetch },
}).electronMock)

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  const wrap = <T extends (...args: never[]) => unknown>(fn: T): T => (
    ((...args: Parameters<T>) => (
      mcpState.forbidChildProcess ? mcpState.childProcessLaunch() : fn(...args)
    )) as T
  )
  return {
    ...actual,
    spawn: wrap(actual.spawn),
    spawnSync: wrap(actual.spawnSync),
    exec: wrap(actual.exec),
    execSync: wrap(actual.execSync),
    execFile: wrap(actual.execFile),
    execFileSync: wrap(actual.execFileSync),
  }
})

vi.mock('../../config/config-store', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../config/config-store')>()
  return {
    ...actual,
    loadConfig: () => (
      mcpState.registryProfileRoot !== null
        ? { activeMode: 'api' as const, providers: {}, localSpace: { profileAssetRoot: mcpState.registryProfileRoot } }
        : actual.loadConfig()
    ),
  }
})

vi.mock('../../persistence/app-storage-paths', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../persistence/app-storage-paths')>()
  return {
    ...actual,
    resolveAppStorageBaseDir: () => (
      mcpState.registryProfileRoot !== null ? mcpState.registryProfileRoot : actual.resolveAppStorageBaseDir()
    ),
  }
})

vi.mock('../../extensions/extension-manager-instance', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../extensions/extension-manager-instance')>()
  return {
    ...actual,
    getExtensionManager: () => (
      mcpState.registryProfileRoot !== null
        ? ({ resolveMcpAsset: () => null } as unknown as ReturnType<typeof actual.getExtensionManager>)
        : actual.getExtensionManager()
    ),
  }
})

vi.mock('../../tools/runtime-command/runtime-locale-guard-port', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../tools/runtime-command/runtime-locale-guard-port')>()
  return {
    ...actual,
    createRuntimeProcessLocaleGuard: (input: { env: NodeJS.ProcessEnv }) => (
      mcpState.registryProfileRoot !== null
        ? ({ env: input.env } as ReturnType<typeof actual.createRuntimeProcessLocaleGuard>)
        : actual.createRuntimeProcessLocaleGuard(input)
    ),
  }
})

vi.mock('../mcp/mcp-host-asset-registry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../mcp/mcp-host-asset-registry')>()
  return {
    ...actual,
    createHostMcpAssetProvenance: (...args: Parameters<typeof actual.createHostMcpAssetProvenance>) => (
      mcpState.mode === 'composer'
        ? mcpState.composerProvenance(...args)
        : actual.createHostMcpAssetProvenance(...args)
    ),
    resolveHostMcpServerConfiguration: (...args: Parameters<typeof actual.resolveHostMcpServerConfiguration>) => (
      mcpState.mode === 'composer'
        ? mcpState.composerConfig(...args)
        : actual.resolveHostMcpServerConfiguration(...args)
    ),
    resolveHostMcpServerToolBinding: (...args: Parameters<typeof actual.resolveHostMcpServerToolBinding>) => (
      mcpState.mode === 'composer'
        ? mcpState.composerResolve(...args)
        : actual.resolveHostMcpServerToolBinding(...args)
    ),
    revalidateHostMcpServerToolBinding: (binding: Readonly<HostMcpServerToolBinding>) => {
      if (mcpState.mode === 'composer') return mcpState.composerRevalidate(binding)
      if (mcpState.mode === 'revalidate-override') return mcpState.revalidate(binding)
      return actual.revalidateHostMcpServerToolBinding(binding)
    },
    hostMcpToolBindingIdentity: (binding: HostMcpServerToolBinding) => (
      mcpState.mode === 'composer'
        ? binding.contentHash
        : actual.hostMcpToolBindingIdentity(binding)
    ),
  }
})

vi.mock('../agents/agent-runtime-assembly', async (importOriginal) => ({
  ...await importOriginal<typeof import('../agents/agent-runtime-assembly')>(),
  resolveSessionRuntimeAssembly: mcpState.composerAssembly,
}))
vi.mock('../agents/runtime-asset-inventory', async (importOriginal) => ({
  ...await importOriginal<typeof import('../agents/runtime-asset-inventory')>(),
  createRuntimeWorkspaceAssetLease: vi.fn(),
}))
vi.mock('../../persistence/database/app-database', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../persistence/database/app-database')>(),
  getSessionSecurityInstanceId: mcpState.composerSession,
}))
vi.mock('../../tools/mcp/mcp-remote-json-rpc-client', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../tools/mcp/mcp-remote-json-rpc-client')>(),
  createRemoteMcpJsonRpcClient: mcpState.composerRemote,
}))
vi.mock('../../tools/mcp/mcp-tool-timeout-preferences', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../tools/mcp/mcp-tool-timeout-preferences')>(),
  resolveHostMcpToolTimeoutMs: () => 3000,
}))

import { deleteHostAssetManifest, readHostAssetInventory, writeHostAssetManifest } from '../../assets/host-asset-inventory'
import { projectChatMcpCatalog } from '../../chat/context/chat-environment-capability-projection'
import { resolveReachableCoreTurnIds } from '../../chat/dispatch/chat-dispatch-execution'
import { AgentManagementService } from '../../config/agent-management'
import { loadAgentProfiles, loadConfig, saveAgentProfiles, type AppConfig } from '../../config/config-store'
import { applyProviderConfiguration } from '../../config/provider-configuration-store'
import { ProviderManagementService, sanitizeProviderManagementError } from '../../config/provider-management'
import { saveMcpCredential } from '../../persistence/mcp-credential-store'
import { ownerOnlySecretStoreTestHooks } from '../../persistence/owner-only-secret-store'
import { parsePredictionModelOutput } from '../../prediction/instruction-prediction-service'
import { providerAuthStoreTestHooks, saveProviderOAuthCredentials } from '../../providers/auth/provider-auth-store'
import {
  bindHostMcpTrustedRuntimeSourceStorage,
  configureDefaultHostMcpTrustedRuntimeAuthority,
  configureHostMcpTrustedRuntimeAuthority,
} from '../../tools/mcp/mcp-trusted-runtime-authority'
import { runComposerMcp } from '../mcp/composer-mcp'
import {
  resolveHostMcpServerToolBinding,
  resolveHostMcpToolDeclarationSource,
  revalidateHostMcpServerToolBinding,
} from '../mcp/mcp-host-asset-registry'
import { hasRequestedMcp, selectDirectMcp } from './composer-mcp-request'
import {
  admittedMcpDisplayByWireName,
  bindDiscoveredHbsMcpCapability,
  projectDiscoveredHbsMcpCapability,
  projectMcpServiceCatalog,
  sessionAllowsMcpTool,
  snapshotHbsMcpTools,
} from './hbs-harness-mcp-tools'
import { createHbsHarnessToolResolver } from './hbs-harness-tool-resolver'
import { isMcpContentEquivalentToStructuredContent } from './hbs-harness-workspace-runtime-tools'
import { captureWorkspaceAgentsSnapshot, projectWorkspaceAgentsContext } from './workspace-agents-context'
import { generateWorkspaceGitCommitMessage } from './workspace-git-commit-message'

const ARTIFACT_PARENT = path.resolve('.tmp/test-artifacts/chat-orchestration-mcp')

describe('Chat orchestration, MCP compilation, and management contract regressions', () => {
  let root = ''

  beforeEach(() => {
    mcpState.mode = 'revalidate-override'
    mcpState.revalidate.mockReset().mockReturnValue(true)
    mcpState.registryProfileRoot = null
    mcpState.forbidChildProcess = false
    mkdirSync(ARTIFACT_PARENT, { recursive: true })
    root = mkdtempSync(path.join(ARTIFACT_PARENT, 'run-'))
    host.root = root
    mkdirSync(path.join(root, 'app'), { recursive: true })
    mkdirSync(path.join(root, 'user-data/.config'), { recursive: true })
    vi.stubEnv('HBS_LOCAL_SPACE_ROOT', path.join(root, 'space'))
    providerAuthStoreTestHooks.setAuthStorePath(path.join(root, 'user-data/.config/auth.json'))
    providerAuthStoreTestHooks.setWindowsAclHardener(vi.fn())
  })

  afterEach(() => {
    providerAuthStoreTestHooks.setAuthStorePath()
    providerAuthStoreTestHooks.setWindowsAclHardener()
    vi.unstubAllEnvs()
    if (root && path.dirname(root) === ARTIFACT_PARENT) {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  })

  it('fails closed when resolving reachable Core turns on missing snapshot or DB failure (W3)', () => {
    expect(resolveReachableCoreTurnIds('legacy_db', () => null)).toBeNull()

    const emptyTurns = resolveReachableCoreTurnIds('core_v1', () => null)
    expect(emptyTurns).toBeInstanceOf(Set)
    expect(emptyTurns?.size).toBe(0)

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const errorTurns = resolveReachableCoreTurnIds('core_v1', () => {
        throw new Error('SQLITE_BUSY')
      })
      expect(errorTurns).toBeInstanceOf(Set)
      expect(errorTurns?.has('stale-turn-1')).toBe(false)
      expect(warnSpy).toHaveBeenCalledOnce()
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('emits oversized AGENTS.md guidance, preserves exact 1-based line numbers with leading blank lines, and reports >60 heading overflow (W4)', async () => {
    const wsDir = path.join(root, 'ws-agents')
    mkdirSync(wsDir, { recursive: true })

    // 1. Leading blank lines + >65KB body + >60 headings -> exact L<n> and omitted-sections footer
    const lines = ['', '', '# Root Heading']
    for (let i = 1; i <= 64; i += 1) {
      lines.push(`## Section ${i}`)
      lines.push(`${'Detailed guidance text for section indexing. '.repeat(28)}${i}`)
    }
    writeFileSync(path.join(wsDir, 'AGENTS.md'), `\uFEFF${lines.join('\r\n')}\r\n`, 'utf8')
    const outlinedSnap = await captureWorkspaceAgentsSnapshot(wsDir)
    expect(outlinedSnap?.mode).toBe('index')
    const outlinedText = JSON.stringify(projectWorkspaceAgentsContext(outlinedSnap))
    expect(outlinedText).toContain('L3: # Root Heading')
    expect(outlinedText).toContain('L4: ## Section 1')
    expect(outlinedText).toContain('more Markdown headings omitted')

    // 2. Oversized >512KB AGENTS.md returns lightweight chunked-read hint instead of vanishing
    writeFileSync(path.join(wsDir, 'AGENTS.md'), `# Huge Guide\n${'x'.repeat(540_000)}\n`, 'utf8')
    const oversizedSnap = await captureWorkspaceAgentsSnapshot(wsDir)
    expect(oversizedSnap).toBeDefined()
    const oversizedText = JSON.stringify(projectWorkspaceAgentsContext(oversizedSnap))
    expect(oversizedText).toContain('AGENTS.md')
    expect(oversizedText).toContain('offset/limit')
  })

  it('retains valid instruction predictions exceeding 180 characters without silent truncation or drop (W5)', () => {
    const longCandidate = `Please refactor the authentication middleware across all microservices and verify retry idempotency under network partitions (${'detail '.repeat(20).trim()})`
    expect(longCandidate.length).toBeGreaterThan(180)
    const parsed = parsePredictionModelOutput(
      JSON.stringify({ candidates: [longCandidate] }),
      'next_turn',
      '',
    )
    expect(parsed).toEqual([longCandidate])
  })

  it('threads external AbortSignal through generateWorkspaceGitCommitMessage and releases model binding on abort (W6)', async () => {
    const controller = new AbortController()
    const release = vi.fn()
    const model: HarnessModel = {
      async *stream(request) {
        expect(request.signal.aborted).toBe(false)
        controller.abort()
        expect(request.signal.aborted).toBe(true)
        request.signal.throwIfAborted()
        yield { type: 'done' }
      },
    }
    const snapshot: WorkspaceGitReviewSnapshot = {
      revision: 'b'.repeat(64),
      workspacePath: '/ws',
      repositoryPath: '/ws',
      head: 'HEAD',
      branch: 'feature/sample-branch',
      outsideWorkspaceStagedFiles: 0,
      files: [{
        path: 'index.ts',
        status: 'modified',
        indexStatus: 'M',
        worktreeStatus: ' ',
        worktreeFingerprint: null,
        unstaged: null,
        staged: { diffText: '@@ -1 +1 @@\n-a\n+b', additions: 1, deletions: 1, hunks: [] },
      }],
    }
    const config: AppConfig = {
      activeMode: 'api',
      providers: {},
      agentProfiles: [{ ...defaultAgentProfiles[0]!, backendType: 'native_agent', apiProvider: 'openai', model: 'gpt-5.4' }],
      runtimeContextPolicy: normalizeRuntimeContextPolicy({}),
    }
    await expect(generateWorkspaceGitCommitMessage(
      { snapshot, signal: controller.signal },
      {
        loadConfig: () => config,
        getSessionMetadata: () => null,
        createModel: () => ({ model, release }),
      },
    )).rejects.toThrow()
    expect(release).toHaveBeenCalledOnce()
  })

  it('compiles non-standard MCP schemas (draft-04, OpenAPI 3.1, missing type, format: uri), sorts ready tools deterministically, and exposes needs-auth diagnostics', async () => {
    const binding: HostMcpServerToolBinding = {
      asset: {
        id: 'ext-api',
        kind: 'mcp-server',
        schemaVersion: 1,
        version: '1',
        name: 'External API',
        source: 'local',
        scope: 'workspace',
        enabled: true,
        transport: 'http',
        url: 'https://mcp.example/api',
      },
      scope: 'workspace',
      manifestPath: path.join(root, 'ext-api.json'),
      contentHash: 'h1',
      workspacePath: root,
      processDefinitionDigest: 'p1',
    }

    // OpenAPI 3.1 dialect + missing top-level `type: 'object'` + `format: 'uri'` + draft-04 boolean exclusiveMinimum
    const rawZ = bindDiscoveredHbsMcpCapability({
      id: 'mcp:workspace:ext-api:z_fetch',
      kind: 'mcp.tool',
      name: 'z_fetch',
      sourceRef: { kind: 'mcp-server', id: 'ext-api', name: 'External API', scope: 'workspace' },
      enabled: true,
      mounted: true,
      risk: 'low',
      trust: 'local',
      workspaceScoped: true,
      labels: ['mcp'],
      inputSchema: {
        $schema: 'https://spec.openapis.org/oas/3.1/dialect/base',
        $id: 'https://example.com/CollideId',
        properties: {
          endpoint: { type: 'string', format: 'uri' },
          limit: { type: 'number', minimum: 0, exclusiveMinimum: true },
        },
        required: ['endpoint'],
      },
      audit: { inspectable: true, executable: true, state: 'ready', reason: 'ready', warnings: [] },
    }, binding)

    const rawA = bindDiscoveredHbsMcpCapability({
      id: 'mcp:workspace:ext-api:a_ping',
      kind: 'mcp.tool',
      name: 'a_ping',
      sourceRef: { kind: 'mcp-server', id: 'ext-api', name: 'External API', scope: 'workspace' },
      enabled: true,
      mounted: true,
      risk: 'low',
      trust: 'local',
      workspaceScoped: true,
      labels: ['mcp'],
      inputSchema: {
        $schema: 'http://json-schema.org/draft-04/schema#',
        properties: { tag: { type: 'string' } },
      },
      audit: { inspectable: true, executable: true, state: 'ready', reason: 'ready', warnings: [] },
    }, binding)

    expect(rawZ.mounted).toBe(true)
    expect(rawA.mounted).toBe(true)

    const projectedCatalog = projectChatMcpCatalog(
      [
        { id: 'ext-api', name: 'External API', ready: [rawZ, rawA], discovery: Promise.resolve([rawZ, rawA]) },
        {
          id: 'corp-sso',
          name: 'Corp SSO',
          ready: [],
          failure: { status: 'needs-auth', summary: 'MCP service "Corp SSO" requires authentication (401 Unauthorized).' },
          discovery: Promise.resolve([]),
        },
      ],
      (entries) => entries.map(projectDiscoveredHbsMcpCapability),
    )

    // Deterministic ascending order by capability.id regardless of discovery order!
    expect(projectedCatalog.ready.map((e) => e.id)).toEqual([
      'mcp:workspace:ext-api:a_ping',
      'mcp:workspace:ext-api:z_fetch',
    ])

    // Unauthenticated server stays visible in pending.servers with needs-auth diagnostic!
    expect(projectedCatalog.pending?.servers).toContainEqual({
      id: 'corp-sso',
      name: 'Corp SSO',
      status: 'needs-auth',
      statusSummary: 'MCP service "Corp SSO" requires authentication (401 Unauthorized).',
    })
    await expect(projectedCatalog.pending?.diagnose?.('corp-sso')).resolves.toMatchObject({
      status: 'needs-auth',
    })

    // Format annotation `format: "uri"` does NOT reject non-RFC3986 strings, while draft-04 exclusiveMinimum works!
    const snapshots = snapshotHbsMcpTools(projectedCatalog.ready)
    const zValidator = snapshots[1]!.registration.validate!
    expect(await zValidator({ endpoint: 'not-a-strict-uri-but-valid-string', limit: 1 })).toMatchObject({ valid: true })
    expect(await zValidator({ endpoint: 'ok', limit: 0 })).toMatchObject({ valid: false })

    // Duplicate `content` matching `structuredContent` is detected to prevent 2x JSON serialization bloat
    const largeStructured = { rows: Array.from({ length: 20 }, (_, idx) => ({ id: idx, status: 'ready' })) }
    expect(isMcpContentEquivalentToStructuredContent(
      [{ type: 'text', text: JSON.stringify(largeStructured, null, 2) }],
      largeStructured,
    )).toBe(true)
    expect(isMcpContentEquivalentToStructuredContent(
      [{ type: 'text', text: 'Distinct human summary alongside structuredContent' }],
      largeStructured,
    )).toBe(false)
  })

  it('decouples OAuth login from turn signal, skips approval on read/cancel actions, redacts secrets, isolates profile/module checks, and accepts null unused optional fields', async () => {
    // 1. Secret redaction preserves readable error details while scrubbing credentials
    const sanitized = sanitizeProviderManagementError(
      new Error('HTTP 401 from https://user:pass@api.example.com/v1?api_key=AIzaSySecretKey1234567890: Bearer sk-secretToken987654321 invalid'),
    )
    expect(sanitized).toContain('HTTP 401')
    expect(sanitized).not.toContain('AIzaSySecretKey')
    expect(sanitized).not.toContain('sk-secretToken')
    expect(sanitized).not.toContain('user:pass')

    // 2. Null unused optional fields accepted across provider, agent, and settings schemas + parsers
    expect(parseProviderManagementRequest({ action: 'list', provider: null, model: null, scope: null })).toEqual({ action: 'list' })
    expect(parseAgentManagementRequest({
      target: 'profile',
      action: 'list',
      id: null,
      scope: null,
      profile: null,
      context: null,
    })).toEqual({ target: 'profile', action: 'list' })
    expect(parseSettingsToolInput({ read: ['appearance.themePreset'], changes: null })).toEqual({
      read: ['appearance.themePreset'],
      changes: [],
    })

    // Verify HarnessCore accepts `null` optional properties against all 3 tool parameter schemas!
    const schemaProbeCore = createHarnessCore({
      compactor: null,
      tools: [
        { name: 'configure_provider', description: 'p', inputSchema: providerManagementToolParameters(), execute: async () => ({ status: 'completed', content: [{ type: 'text', text: 'ok' }] }) },
        { name: 'configure_agent', description: 'a', inputSchema: agentManagementToolParameters(), execute: async () => ({ status: 'completed', content: [{ type: 'text', text: 'ok' }] }) },
        { name: 'update_settings', description: 's', inputSchema: createSettingsToolParameters(), execute: async () => ({ status: 'completed', content: [{ type: 'text', text: 'ok' }] }) },
      ],
      model: {
        async *stream(req) {
          if (req.messages.filter((m) => m.role === 'tool').length === 0) {
            yield { type: 'tool_call', call: { id: 'p1', name: 'configure_provider', arguments: { action: 'list', provider: null }, argumentsJson: '{"action":"list","provider":null}' } }
            yield { type: 'tool_call', call: { id: 'a1', name: 'configure_agent', arguments: { target: 'profile', action: 'list', id: null }, argumentsJson: '{"target":"profile","action":"list","id":null}' } }
            yield { type: 'tool_call', call: { id: 's1', name: 'update_settings', arguments: { read: ['appearance.themePreset'], changes: null }, argumentsJson: '{"read":["appearance.themePreset"],"changes":null}' } }
            yield { type: 'done', finishReason: 'tool_calls' }
            return
          }
          for (const msg of req.messages.filter((m) => m.role === 'tool')) {
            expect(msg.toolResult?.status).toBe('completed')
          }
          yield { type: 'text_delta', delta: 'All 3 nullable schemas passed.' }
          yield { type: 'done', finishReason: 'stop' }
        },
      } as HarnessModel,
    })
    for await (const _ev of schemaProbeCore.runTurn({
      sessionId: 'schema-null-probe',
      message: [{ type: 'text', text: 'Probe nullable optional fields' }],
      signal: new AbortController().signal,
    })) { /* consume */ }

    // 3. ProviderManagementService: browser OAuth survives turn signal abort & concurrent displayName change; cancel_auth/credential_fields skip approve
    let completeLogin!: () => void
    const loginGate = new Promise<void>((resolve) => { completeLogin = resolve })
    const approve = vi.fn(async () => ({ approved: true as const }))
    const providerService = new ProviderManagementService({
      changed: vi.fn(),
      selectModel: vi.fn(),
      readSelection: () => undefined,
      login: async (_provider, options) => {
        await loginGate
        options?.beforeCommit?.()
        const creds = {
          provider: 'xai' as const,
          credentialId: 'xai-oauth-1',
          access: 'acc',
          refresh: 'ref',
          expires: Date.now() + 60_000,
        }
        saveProviderOAuthCredentials(creds)
        return creds
      },
    })

    const turnController = new AbortController()
    const authStarted = await providerService.execute(
      { action: 'authenticate', provider: 'xai' },
      { sessionId: 's', invocationId: 'i1', signal: turnController.signal, assertCurrent: () => { turnController.signal.throwIfAborted() }, approve },
    )
    expect(authStarted.status).toBe('needs_input')
    expect(approve).toHaveBeenCalledTimes(1)

    // Turn ends (signal aborts) AND user renames displayName in GUI while browser OAuth is still in progress!
    turnController.abort()
    applyProviderConfiguration({ provider: 'xai', displayName: 'Custom Grok Label' })
    completeLogin()

    await vi.waitFor(async () => {
      const listed = await providerService.execute({ action: 'list' }, { sessionId: 's', invocationId: 'i2', assertCurrent: () => {}, approve })
      expect(listed.logins?.[0]?.state).toBe('completed')
    })
    expect(loadConfig().providers.xai?.displayName).toBe('Custom Grok Label')

    // credential_fields does NOT call approve
    approve.mockClear()
    await providerService.execute(
      { action: 'credential_fields', provider: 'xai', target: { engine: 'embedded', tabId: 't1' } },
      {
        sessionId: 's',
        invocationId: 'i3',
        assertCurrent: () => {},
        approve,
        inspectCredentialFields: async (target) => ({ target, url: 'https://console.x.ai', documentRevision: 1, fields: [] }),
      },
    )
    expect(approve).not.toHaveBeenCalled()
    providerService.dispose()

    // 4. AgentManagementService: `list` projects capability routing enums; unrelated profile edits don't block profile/module saves
    saveAgentProfiles(loadAgentProfiles().map((p) => (
      p.id === 'master' ? { ...p, webSearchExecution: 'provider', imageGenerationExecution: 'google' } : p
    )))
    const agentApprove = vi.fn(async () => ({ approved: true as const }))
    const agentService = new AgentManagementService({
      inventory: readHostAssetInventory,
      writeModule: (input, guard) => writeHostAssetManifest(input, () => null, guard),
      deleteModule: async (input, guard) => deleteHostAssetManifest(input, guard),
      readSession: () => ({}),
      patchSession: (sessionId, set, remove) => ({ sessionId, before: {}, set, remove, updatedAt: Date.now() }),
      changed: vi.fn(),
    })

    const listedProfiles = await agentService.execute(
      { target: 'profile', action: 'list' },
      { sessionId: 's', invocationId: 'a-list', assertCurrent: () => {}, approve: agentApprove },
    )
    const masterListed = (listedProfiles.data as Array<Record<string, unknown>>).find((p) => p.id === 'master')
    expect(masterListed).toMatchObject({
      webSearchExecution: 'provider',
      imageGenerationExecution: 'google',
    })

    // Mutate `reviewer` during approval of `master` -> `master` save still succeeds AND `reviewer` edit is preserved!
    agentApprove.mockImplementationOnce(async () => {
      saveAgentProfiles(loadAgentProfiles().map((p) => (p.id === 'reviewer' ? { ...p, summary: 'Concurrent reviewer edit' } : p)))
      return { approved: true }
    })
    const savedMaster = await agentService.execute(
      { target: 'profile', action: 'save', id: 'master', profile: { summary: 'Updated master summary' } },
      { sessionId: 's', invocationId: 'a-save-master', assertCurrent: () => {}, approve: agentApprove },
    )
    expect(savedMaster.status).toBe('completed')
    expect(loadAgentProfiles().find((p) => p.id === 'reviewer')?.summary).toBe('Concurrent reviewer edit')
    expect(loadAgentProfiles().find((p) => p.id === 'master')?.summary).toBe('Updated master summary')

    // Mutate `master` profile during approval of a prompt module save -> module save still succeeds!
    const createdMod = await agentService.execute(
      { target: 'module', action: 'save', module: { name: 'Isolated Mod', content: 'v1' } },
      { sessionId: 's', invocationId: 'm-create', assertCurrent: () => {}, approve: agentApprove },
    )
    agentApprove.mockImplementationOnce(async () => {
      saveAgentProfiles(loadAgentProfiles().map((p) => (p.id === 'master' ? { ...p, summary: 'Profile changed while module reviewed' } : p)))
      return { approved: true }
    })
    const updatedMod = await agentService.execute(
      { target: 'module', action: 'save', id: createdMod.id, module: { content: 'v2' } },
      { sessionId: 's', invocationId: 'm-update', assertCurrent: () => {}, approve: agentApprove },
    )
    expect(updatedMod.status).toBe('completed')
  })
})

describe('HBS harness MCP tool admission and schema projection', () => {
  beforeEach(() => {
    mcpState.mode = 'revalidate-override'
    mcpState.revalidate.mockReset().mockReturnValue(true)
    mcpState.registryProfileRoot = null
    mcpState.forbidChildProcess = false
  })

  function server(id: string): HostMcpServerToolBinding {
    return {
      asset: { id, kind: 'mcp-server', schemaVersion: 1, version: '1', name: id, source: 'local', scope: 'workspace', enabled: true, transport: 'http', url: `https://${id}.example/mcp` },
      scope: 'workspace', manifestPath: `${id}.json`, contentHash: id, workspacePath: null, processDefinitionDigest: id,
    }
  }

  function discovered(binding: HostMcpServerToolBinding, index: number, inputSchema: Record<string, unknown> = {
    type: 'object', properties: { tabId: { type: 'string' } }, required: ['tabId'], additionalProperties: false,
  }): RuntimeCapabilityEntry {
    const capability: RuntimeCapabilityEntry = {
      id: `mcp:${binding.asset.id}:observe-${index}`, kind: 'mcp.tool', name: `observe_${index}`,
      sourceRef: { kind: 'mcp-server', id: binding.asset.id, name: binding.asset.name, scope: 'workspace' },
      enabled: true, mounted: true, risk: 'low', trust: 'local', workspaceScoped: true, labels: ['mcp'],
      inputSchema,
      audit: { inspectable: true, executable: true, state: 'ready', reason: 'ready', warnings: [] },
    }
    return projectDiscoveredHbsMcpCapability(bindDiscoveredHbsMcpCapability(capability, binding))
  }

  it('keeps the top-level MCP bridge identical across connection and login state changes', () => {
    const mounted = { id: 'docs', name: 'Docs' }
    const ready = projectMcpServiceCatalog([mounted])
    for (const status of ['unavailable', 'needs-auth'] as const) {
      expect(projectMcpServiceCatalog([{ ...mounted, status, statusSummary: 'temporary server diagnostic' }])).toEqual(ready)
    }
  })

  it('intersects raw and mapped tool grants for the same service before disclosure and invocation', async () => {
    const binding = server('operators'), read = discovered(binding, 1), other = discovered(binding, 2)
    const restriction = { serverIds: ['operators'], allowedNames: [['observe_1', 'observe_2'], [read.name]] }
    const entries = [read, other].filter((entry) => sessionAllowsMcpTool(entry, restriction))
    expect(entries).toEqual([read])
    expect(sessionAllowsMcpTool(read, { ...restriction, allowedNames: [[]] })).toBe(false)
    const execute = vi.fn(() => ({ status: 'completed' as const, content: [{ type: 'text' as const, text: 'result' }] }))
    const sessionId = 'private', turnId = 'first'
    let sampled = false
    const core = createHarnessCore({
      compactor: null,
      resolveTools: createHbsHarnessToolResolver({ sessionId, turnId, registrations: snapshotHbsMcpTools(entries).map((item) => item.registration), executionPort: { execute } }),
      model: {
        async *stream(request) {
          expect(request.tools.map((tool) => tool.name)).toEqual([read.name])
          if (!sampled) {
            sampled = true
            yield { type: 'tool_call', call: { id: 'denied', name: other.name, arguments: {}, argumentsJson: '{}' } }
            yield { type: 'done', finishReason: 'tool_calls' }
          } else {
            expect(request.messages.find((message) => message.toolResult?.callId === 'denied')?.toolResult?.status).toBe('failed')
            yield { type: 'text_delta', delta: 'Complete.' }
            yield { type: 'done', finishReason: 'stop' }
          }
        },
      },
    })
    const events = []
    for await (const event of core.runTurn({ sessionId, turnId, message: [{ type: 'text', text: 'Start' }] })) events.push(event)
    expect(events.at(-1)?.type).toBe('turn_completed')
    expect(execute).not.toHaveBeenCalled()
  })

  it('preserves full MCP schemas through a Core turn and lets the model correct invalid arguments', async () => {
    const inputSchema = {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      properties: { tabId: { $ref: '#/$defs/tabId' }, legacyTabId: { type: 'integer' } },
      oneOf: [{ required: ['tabId'] }, { required: ['legacyTabId'] }],
      additionalProperties: false,
      $defs: { tabId: { type: 'string', pattern: '^tab-[0-9]+$' } },
    }
    const entry = discovered(server('browser'), 1, inputSchema)
    const { registration } = snapshotHbsMcpTools([entry])[0]!
    const expectedIdentity = { serverId: 'browser', serverName: 'browser', toolName: 'observe_1' }
    const display = admittedMcpDisplayByWireName([entry, discovered(server('excluded'), 2)], [entry.name])
    expect([...display.keys()]).toEqual([entry.name])
    expect(JSON.parse(display.get(entry.name)!)).toEqual({ mcp: expectedIdentity })
    expect(registration.definition.inputSchema).toEqual(inputSchema)
    expect(registration.definition.inputSchema).not.toBe(inputSchema)
    const execute = vi.fn(() => ({ status: 'completed' as const, content: [{ type: 'text' as const, text: 'Observed tab-1.' }] }))
    let requests = 0
    const sessionId = 'mcp-schema-session', turnId = 'mcp-schema-turn'
    const core = createHarnessCore({
      compactor: null,
      resolveTools: createHbsHarnessToolResolver({ sessionId, turnId, registrations: [registration], executionPort: { execute } }),
      model: {
        async *stream(request) {
          requests += 1
          expect(request.tools.find((tool) => tool.name === entry.name)?.inputSchema).toEqual(inputSchema)
          if (requests === 1) {
            yield { type: 'tool_call', call: { id: 'invalid', name: entry.name, arguments: { tabId: 'invalid' }, argumentsJson: '{"tabId":"invalid"}' } }
            yield { type: 'done', finishReason: 'tool_calls' }
          } else if (requests === 2) {
            const failure = request.messages.find((message) => message.toolResult?.callId === 'invalid')!
            expect(failure.toolResult?.status).toBe('failed')
            expect(JSON.stringify(failure.content)).toContain('pattern')
            expect(execute).not.toHaveBeenCalled()
            yield { type: 'tool_call', call: { id: 'valid', name: entry.name, arguments: { tabId: 'tab-1' }, argumentsJson: '{"tabId":"tab-1"}' } }
            yield { type: 'done', finishReason: 'tool_calls' }
          } else {
            expect(request.messages.find((message) => message.toolResult?.callId === 'valid')?.toolResult?.status).toBe('completed')
            yield { type: 'text_delta', delta: 'Tab observed.' }
            yield { type: 'done', finishReason: 'stop' }
          }
        },
      },
    })
    const events = []
    for await (const event of core.runTurn({ sessionId, turnId, message: [{ type: 'text', text: 'Observe tab-1.' }] })) events.push(event)
    expect(events.at(-1)?.type).toBe('turn_completed')
    const failed = (await core.getSession(sessionId))?.messages.find((message) => message.toolResult?.callId === 'invalid')
    expect(JSON.parse(String(failed?.metadata?.hbsToolCallDisplay))).toEqual({ mcp: expectedIdentity })
    expect(requests).toBe(3)
    expect(execute).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ arguments: { tabId: 'tab-1' } }))
  })

  it('keeps malformed external schemas unavailable before tool admission', () => {
    const entry = discovered(server('invalid'), 1, {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object', properties: { tabId: { type: 'invalid' } },
    })
    expect(entry.mounted).toBe(false)
    expect(entry.audit).toMatchObject({ executable: false, state: 'unresolved' })
    expect(() => snapshotHbsMcpTools([entry])).toThrow('discovery_authority_invalid')
  })

  it('admits an entire discovered catalog with one fresh validation per exact server binding', async () => {
    const binding = server('browser'), entries = Array.from({ length: 25 }, (_, index) => discovered(binding, index))
    const snapshots = snapshotHbsMcpTools(entries)
    expect(snapshots).toHaveLength(25)
    expect(mcpState.revalidate).toHaveBeenCalledExactlyOnceWith(binding)
    expect((await snapshots[0]!.registration.validate!({})).valid).toBe(false)
    expect((await snapshots[0]!.registration.validate!({ tabId: 'one' })).valid).toBe(true)
    mcpState.revalidate.mockReturnValue(false)
    expect(() => snapshotHbsMcpTools(entries)).toThrow('discovery_authority_invalid')
    expect(mcpState.revalidate).toHaveBeenCalledTimes(2)
  })

  it('keeps separate server authorities and rejects copied or mutated discovery entries', () => {
    const first = server('first'), second = server('second')
    const entries = [discovered(first, 1), discovered(second, 2)]
    expect(snapshotHbsMcpTools(entries)).toHaveLength(2)
    expect(mcpState.revalidate.mock.calls.map(([binding]) => binding)).toEqual([first, second])
    expect(() => snapshotHbsMcpTools([{ ...entries[0]! }])).toThrow('discovery_authority_invalid')
    entries[0]!.description = 'changed after discovery'
    expect(() => snapshotHbsMcpTools(entries)).toThrow('discovery_authority_invalid')
  })
})

describe('MCP command ownership and admission', () => {
  const asset = {
    id: 'docs', name: 'Docs', kind: 'mcp-server', schemaVersion: 1, version: '1', source: 'local',
    scope: 'global', transport: 'http', enabled: true, url: 'https://docs.example/mcp',
    metadata: { backgroundOperations: ['reserved'] },
  } as const
  const binding = {
    scope: 'profile', asset, manifestPath: 'C:/docs.json', contentHash: '1'.repeat(64),
    workspacePath: null, processDefinitionDigest: 'digest',
  } as unknown as HostMcpServerToolBinding
  const runtime = {
    runtimeContextPolicy: createDefaultRuntimeContextPolicy(),
    agentID: 'assistant',
    mcpServerAssets: [asset],
    toolPreferences: { [mcpToolPreferenceKey('docs', 'private')]: false },
  }
  const query = { sessionId: 'main', workspacePath: null }
  const signal = new AbortController().signal
  const tool = (name: string) => ({ name, inputSchema: { type: 'object' } })
  const readCatalog = async () => {
    const initial = await runComposerMcp({ ...query, type: 'servers' }, signal)
    if (initial.type !== 'servers') throw new Error('servers')
    return { ...query, serverId: 'docs', revision: initial.servers[0]!.revision, operationId: 'one', type: 'catalog' as const }
  }

  beforeEach(() => {
    vi.resetAllMocks()
    mcpState.mode = 'composer'
    mcpState.registryProfileRoot = null
    mcpState.forbidChildProcess = false
    mcpState.composerSession.mockReturnValue('instance')
    mcpState.composerConfig.mockReturnValue(binding)
    mcpState.composerResolve.mockReturnValue(binding)
    mcpState.composerRevalidate.mockReturnValue(true)
    mcpState.composerAssembly.mockReturnValue(runtime)
  })

  it('performs only local reads until the original service is picked, rejects scope and incarnation changes', async () => {
    const op = await readCatalog()
    expect(mcpState.composerRemote).not.toHaveBeenCalled()
    expect(mcpState.composerResolve).not.toHaveBeenCalled()
    mcpState.composerSession.mockReturnValue('replacement')
    await expect(runComposerMcp(op, signal)).rejects.toThrow('变更')
    mcpState.composerSession.mockReturnValue('instance')
    mcpState.composerAssembly.mockReturnValue({ ...runtime, capabilityPolicy: { tools: {}, skills: {}, mcpDisabled: ['docs'] } })
    expect(await runComposerMcp({ ...query, type: 'servers' }, signal)).toEqual({ type: 'servers', servers: [] })
    await expect(runComposerMcp(op, signal)).rejects.toThrow('变更')
    expect(mcpState.composerResolve).not.toHaveBeenCalled()
    mcpState.composerAssembly.mockReturnValue({ ...runtime, mcpServerAssets: [] })
    await expect(runComposerMcp(op, signal)).rejects.toThrow('变更')
    mcpState.composerAssembly.mockReturnValue({ ...runtime, secretarySession: true })
    expect(await runComposerMcp({ ...query, type: 'servers' }, signal)).toEqual({ type: 'servers', servers: [] })
    expect(mcpState.composerRemote).not.toHaveBeenCalled()
  })

  it('excludes background, app-only and deselected tools and revalidates exact admitted schemas', async () => {
    const op = await readCatalog()
    const tools = [tool('lookup'), tool('dup'), tool('dup'), tool('reserved'), tool('private'), { ...tool('view'), _meta: { ui: { visibility: ['app'] } } }]
    const close = vi.fn()
    const request = vi.fn().mockResolvedValue({ tools })
    mcpState.composerRemote.mockReturnValue({ connect: async () => ({ capabilities: { tools: {} } }), request, close })
    const response = await runComposerMcp(op, signal)
    expect(close).toHaveBeenCalledOnce()
    expect(request).toHaveBeenCalledOnce()
    if (response.type !== 'catalog') throw new Error('catalog')
    expect(response.catalog.tools.map((item) => item.name)).toEqual(['lookup'])
    const selected = response.catalog.tools[0]!.request
    const admitted = selectDirectMcp(
      projectEnvironmentMcpRuntimeCapabilities({
        asset: binding.asset, manifestPath: binding.manifestPath, scope: binding.scope,
        inspection: {
          ok: true, checkedAt: 'now', durationMs: 1, status: 'ok',
          discoveredTools: tools, discoveredPrompts: [], discoveredResources: [], errors: [],
        },
      }).map((item) => bindDiscoveredHbsMcpCapability(item, binding)),
      runtime,
    )
    const allowed = admitted.map((item) => item.name)
    const disabled = selectDirectMcp(admitted, { ...runtime, capabilityPolicy: { tools: {}, skills: {}, mcpDisabled: ['docs'] } })
    expect(disabled).toEqual([])
    expect(hasRequestedMcp(selected, disabled, allowed)).toBe(false)
    expect(hasRequestedMcp(selected, admitted, allowed)).toBe(true)
    expect(hasRequestedMcp(response.catalog.server, admitted, allowed)).toBe(true)
    expect(hasRequestedMcp(selected, admitted, [])).toBe(false)
    expect(hasRequestedMcp({ ...selected, bindingDigest: '2'.repeat(64) }, admitted, allowed)).toBe(false)
    expect(hasRequestedMcp({ ...selected, toolDigest: '3'.repeat(64) }, admitted, allowed)).toBe(false)
    mcpState.composerRevalidate.mockReturnValue(false)
    expect(hasRequestedMcp(selected, admitted, allowed)).toBe(false)
  })

  it('does not deliver after list_changed, cancellation, or revoked tool scope', async () => {
    const op = await readCatalog()
    const close = vi.fn()
    mcpState.composerRemote.mockImplementation((_asset, { onListChanged }) => ({
      connect: async () => ({ capabilities: { prompts: {} } }),
      request: async () => { onListChanged('prompts'); return { prompts: [] } },
      close,
    }))
    await expect(runComposerMcp(op, signal)).rejects.toThrow('变更')
    expect(close).toHaveBeenCalledOnce()
    const stop = new AbortController()
    stop.abort()
    await expect(runComposerMcp(op, stop.signal)).rejects.toThrow()
    mcpState.composerAssembly.mockReturnValue({ ...runtime, mcpToolRestriction: { serverIds: ['docs'], allowedNames: [['lookup']] } })
    const restricted = await readCatalog()
    await expect(
      runComposerMcp({ ...restricted, type: 'prompt', promptRevision: 'x', name: 'review', args: {} }, signal),
    ).rejects.toThrow('指定工具')
    expect(mcpState.composerRemote).toHaveBeenCalledOnce()
  })
})

describe('stable MCP tool declaration source', () => {
  const artifactRoot = path.resolve('.tmp/test-artifacts/mcp-tool-declaration-source')
  const runtimeId = 'runtime.fixture.declaration-node'
  const input = { serverId: 'declaration-fixture', sessionId: 'fixture-session' }
  let root = ''
  let manifestPath = ''
  let entryPath = ''
  let executablePath = ''
  let asset: McpServerAsset

  function configureRuntime(startupEnv?: Readonly<Record<string, string>>) {
    configureHostMcpTrustedRuntimeAuthority([{
      runtimeId, kind: 'node-runtime', displayName: 'Declaration fixture runtime', executablePath,
      version: 'fixture-1', source: 'main-config',
      ...(startupEnv === undefined ? {} : { startupEnv }),
      sourceBinding: bindHostMcpTrustedRuntimeSourceStorage({ kind: 'main-config', storagePath: path.join(root, 'runtime-config.json') }),
    }])
  }

  beforeEach(() => {
    mcpState.mode = 'real'
    mcpState.forbidChildProcess = true
    fs.mkdirSync(artifactRoot, { recursive: true })
    root = fs.mkdtempSync(path.join(artifactRoot, 'source-'))
    mcpState.registryProfileRoot = path.join(root, 'assets')
    ownerOnlySecretStoreTestHooks.setSecretStorePath(path.join(root, 'auth.json'))
    ownerOnlySecretStoreTestHooks.setWindowsAclHardener(() => {})
    fs.mkdirSync(path.join(mcpState.registryProfileRoot, 'mcp'), { recursive: true })
    executablePath = path.join(root, 'fixture-node.exe')
    entryPath = path.join(root, 'server.mjs')
    manifestPath = path.join(mcpState.registryProfileRoot, 'mcp', `${input.serverId}.json`)
    fs.writeFileSync(executablePath, 'Host-provisioned fixture bytes; this file is never executed.')
    fs.writeFileSync(entryPath, 'export const declaration = "first"\n')
    fs.writeFileSync(path.join(root, 'runtime-config.json'), '{"schemaVersion":1}\n')
    asset = {
      id: input.serverId, kind: 'mcp-server', schemaVersion: 1, version: '1.0.0', name: 'Declaration fixture',
      source: 'local', scope: 'global', enabled: true, transport: 'stdio', command: executablePath, cwd: root,
      args: ['server.mjs'], launch: { kind: 'node-script', runtimeId, scriptArgIndex: 0 }, plainEnv: { MODE: 'fixture' },
    }
    fs.writeFileSync(manifestPath, JSON.stringify(asset))
    configureRuntime()
    mcpState.childProcessLaunch.mockClear()
  })

  afterEach(() => {
    expect(mcpState.childProcessLaunch).not.toHaveBeenCalled()
    mcpState.forbidChildProcess = false
    mcpState.registryProfileRoot = null
    ownerOnlySecretStoreTestHooks.setSecretStorePath()
    ownerOnlySecretStoreTestHooks.setWindowsAclHardener()
    configureDefaultHostMcpTrustedRuntimeAuthority({ isPackaged: false, appVersion: 'test-dev' })
    const target = path.resolve(root)
    if (!target.startsWith(`${artifactRoot}${path.sep}`)) throw new Error('Refusing to clean outside test artifacts.')
    fs.rmSync(target, { recursive: true, force: true })
  })

  it('pins complete large runtime and entry files without host hash budgets', () => {
    fs.truncateSync(executablePath, 257 * 1024 * 1024)
    fs.truncateSync(entryPath, 129 * 1024 * 1024)
    configureRuntime()
    const before = resolveHostMcpServerToolBinding(input)
    if (!('entryArtifactIdentities' in before)) throw new Error('Expected stdio binding')
    expect(before.executableIdentity.sizeBytes).toBe(String(257 * 1024 * 1024))
    expect(before.entryArtifactIdentities[0].sizeBytes).toBe(String(129 * 1024 * 1024))
    const descriptor = fs.openSync(executablePath, 'r+')
    try { fs.writeSync(descriptor, Buffer.from('z'), 0, 1, 257 * 1024 * 1024 - 1) } finally { fs.closeSync(descriptor) }
    expect(revalidateHostMcpServerToolBinding(before)).toBe(false)
    configureRuntime()
    const after = resolveHostMcpServerToolBinding(input)
    if (!('executableIdentity' in after)) throw new Error('Expected stdio binding')
    expect(after.executableIdentity.sha256).not.toBe(before.executableIdentity.sha256)
  }, 30000)

  it('survives a new Host authority nonce while the old execution binding remains invalid', () => {
    const firstBinding = resolveHostMcpServerToolBinding(input)
    const firstSource = resolveHostMcpToolDeclarationSource(input)
    expect(revalidateHostMcpServerToolBinding(firstBinding)).toBe(true)
    configureRuntime()
    const nextBinding = resolveHostMcpServerToolBinding(input)
    const nextSource = resolveHostMcpToolDeclarationSource(input)
    expect(nextBinding.processDefinitionDigest).not.toBe(firstBinding.processDefinitionDigest)
    expect(revalidateHostMcpServerToolBinding(firstBinding)).toBe(false)
    expect(revalidateHostMcpServerToolBinding(nextBinding)).toBe(true)
    expect(nextSource).toEqual(firstSource)
    expect(nextSource.configurationDigest).toMatch(/^sha256:[a-f0-9]{64}$/u)
    expect(nextSource).not.toHaveProperty('processDefinitionDigest')
  })

  it('changes when the manifest or typed entry-script bytes change', () => {
    const original = resolveHostMcpToolDeclarationSource(input)
    fs.writeFileSync(manifestPath, JSON.stringify({ ...asset, args: ['server.mjs', '--mode=changed'] }))
    const changedManifest = resolveHostMcpToolDeclarationSource(input)
    expect(changedManifest.contentHash).not.toBe(original.contentHash)
    expect(changedManifest.configurationDigest).not.toBe(original.configurationDigest)
    fs.writeFileSync(manifestPath, JSON.stringify(asset))
    fs.writeFileSync(entryPath, 'export const declaration = "second"\n')
    const changedEntry = resolveHostMcpToolDeclarationSource(input)
    expect(changedEntry.contentHash).toBe(original.contentHash)
    expect(changedEntry.configurationDigest).not.toBe(original.configurationDigest)
  })

  it('invalidates changed explicitly configured server environment', () => {
    fs.writeFileSync(manifestPath, JSON.stringify({ ...asset, plainEnv: { MODE: 'first-declaration' } }))
    const binding = resolveHostMcpServerToolBinding(input)
    const original = resolveHostMcpToolDeclarationSource(input)
    fs.writeFileSync(manifestPath, JSON.stringify({ ...asset, plainEnv: { MODE: 'second-declaration' } }))
    const next = resolveHostMcpToolDeclarationSource(input)
    expect(next.contentHash).not.toBe(original.contentHash)
    expect(next.configurationDigest).not.toBe(original.configurationDigest)
    expect(revalidateHostMcpServerToolBinding(binding)).toBe(false)
  })

  it('ignores ambient environment changes while execution bindings still detect them', () => {
    const previousCi = process.env.CI
    try {
      process.env.CI = 'fixture-ambient-first'
      const binding = resolveHostMcpServerToolBinding(input)
      const original = resolveHostMcpToolDeclarationSource(input)
      process.env.CI = 'fixture-ambient-second'
      expect(resolveHostMcpToolDeclarationSource(input)).toEqual(original)
      expect(revalidateHostMcpServerToolBinding(binding)).toBe(false)
    } finally {
      if (previousCi === undefined) delete process.env.CI
      else process.env.CI = previousCi
    }
  })

  it('invalidates a changed credential value under the same reference without exposing it or changing the manifest', () => {
    const credential = saveMcpCredential({ name: 'Fixture access token', value: 'first-private-credential' })
    fs.writeFileSync(manifestPath, JSON.stringify({ ...asset, envCredentialRefs: { ACCESS_TOKEN: credential.id } }))
    const manifestBefore = fs.readFileSync(manifestPath, 'utf8')
    const binding = resolveHostMcpServerToolBinding(input)
    const original = resolveHostMcpToolDeclarationSource(input)
    const updated = saveMcpCredential({ id: credential.id, name: credential.name, value: 'replacement-private-credential' })
    const next = resolveHostMcpToolDeclarationSource(input)
    expect(updated.id).toBe(credential.id)
    expect(fs.readFileSync(manifestPath, 'utf8')).toBe(manifestBefore)
    expect(next.contentHash).toBe(original.contentHash)
    expect(next.configurationDigest).not.toBe(original.configurationDigest)
    expect(revalidateHostMcpServerToolBinding(binding)).toBe(false)
    expect(JSON.stringify([original, next])).not.toContain('private-credential')
  })

  it('invalidates a configured runtime startup environment change but not a fresh nonce for the same settings', () => {
    configureRuntime({ RUNTIME_MODE: 'first-runtime-setting' })
    const original = resolveHostMcpToolDeclarationSource(input)
    configureRuntime({ RUNTIME_MODE: 'second-runtime-setting' })
    const next = resolveHostMcpToolDeclarationSource(input)
    expect(next.contentHash).toBe(original.contentHash)
    expect(next.configurationDigest).not.toBe(original.configurationDigest)
    expect(JSON.stringify(next)).not.toContain('second-runtime-setting')
    configureRuntime({ RUNTIME_MODE: 'second-runtime-setting' })
    expect(resolveHostMcpToolDeclarationSource(input)).toEqual(next)
  })

  it('tracks HTTP source configuration without requiring process identities', () => {
    const remote: McpServerAsset = {
      id: input.serverId, kind: 'mcp-server', schemaVersion: 1, version: '1.0.0',
      name: 'Remote fixture', source: 'local', scope: 'global', enabled: true, transport: 'http',
      url: 'https://mcp.example.test/first', httpHeaders: { 'X-Fixture-Key': 'fixture-secret' },
    }
    fs.writeFileSync(manifestPath, JSON.stringify(remote))
    const original = resolveHostMcpToolDeclarationSource(input)
    configureRuntime()
    expect(resolveHostMcpToolDeclarationSource(input)).toEqual(original)
    expect(JSON.stringify(original)).not.toContain('fixture-secret')
    fs.writeFileSync(manifestPath, JSON.stringify({ ...remote, url: 'https://mcp.example.test/second' }))
    expect(resolveHostMcpToolDeclarationSource(input).configurationDigest).not.toBe(original.configurationDigest)
  })
})
