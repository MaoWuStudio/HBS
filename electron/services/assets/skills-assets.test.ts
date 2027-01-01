// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { BrowserWindow } from 'electron'
import { strToU8, zipSync } from 'fflate'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createHarnessCore,
  type HarnessModelRequest,
  type HarnessSessionSnapshot,
  type JsonObject,
} from '@hongbaoshu/harness-core'
import type {
  AssetInventoryEntry,
  AssetInventoryResult,
  AssetStoreScope,
  SkillAsset,
} from '@shared/assets/assetContracts'
import {
  defaultSkillPresentationState,
  effectiveSkillPresentation,
  projectSkillEnablement,
} from '@shared/assets/skillCatalog'
import { parseSkillManagementRequest } from '@shared/contracts/skillManagement'
import { HBS_TOOL_APPROVAL_REQUESTED_CHANNEL } from '@shared/permissions/toolApprovals'

const host = vi.hoisted(() => ({
  appDataDir: '',
  appDir: '',
  manager: undefined as unknown,
  generation: 0,
}))

vi.mock('electron', async () => (
  await import('../../test-support/electron-mock')
).createElectronMock({
  app: {
    getPath: () => host.appDataDir,
    getAppPath: () => host.appDir,
  },
}).electronMock)
vi.mock('../persistence/app-storage-paths', () => ({
  resolveAppStorageBaseDir: () => host.appDataDir,
}))
vi.mock('../extensions/extension-manager-instance', () => ({
  getExtensionManager: () => host.manager,
}))
vi.mock('../persistence/session-runtime-authority-lifecycle', () => ({
  registerMainSessionRuntimeAuthorityRevoker: vi.fn(),
  getMainSessionRuntimeAuthorityGeneration: () => host.generation,
}))
vi.mock('../tools/permissions/session-security-instance', async () => (
  (await import('../tools/permissions/test-support/session-security-instance-stub')).sessionSecurityInstanceModuleStub
))

import * as persistence from '../config/config-file-persistence'
import { SettingsApprovalHost } from '../config/settings-approval-host'
import { ExtensionManager } from '../extensions/extension-manager'
import { getExtensionManager } from '../extensions/extension-manager-instance'
import { compileExplicitChatSkill } from '../harness/agents/chat-explicit-skill'
import { createHbsHarnessSettingsToolResolver } from '../harness/tool-bindings/settings-tools'
import { createHbsHarnessSkillToolResolver } from '../harness/tool-bindings/skill-tools'
import { resolveMainHbsWorkspaceBinding } from '../tools/permissions/main-workspace-binding'
import {
  createHbsTurnPermissionState,
  resetTestHbsSessionSecurityInstances,
} from '../tools/permissions/test-support/create-turn-permission-state'
import { deleteHostAssetManifest, writeHostAssetManifest } from './host-asset-inventory'
import { defaultSkillCatalog, executeSkillDiscovery, projectSessionSkills, withSkillTimingDefaults } from './skill-discovery'
import { resolveCapabilityPolicy } from '@shared/workspace/capabilityPolicy'
import { includeSkillPresentation } from './skill-inventory-presentation'
import {
  installSkillManagementService,
  SkillManagementService,
  type SkillManagementContext,
} from './skill-management'
import { prepareSkillPackage } from './skill-package-source'
import {
  mutateSkillPresentationState,
  readSkillEnablementState,
  readSkillPresentationState,
  setSkillEnabledOverride,
} from './skill-presentation-store'

const ARTIFACT_ROOT = path.resolve('.tmp/test-artifacts')

describe('managed skill installation through existing plugin and skill owners', () => {
  const base = path.join(ARTIFACT_ROOT, 'skill-management-tests')
  let root: string
  let manager: ExtensionManager
  let service: SkillManagementService
  const approve = vi.fn()
  const changed = vi.fn()

  const context = (signal?: AbortSignal): SkillManagementContext => ({
    sessionId: 's',
    invocationId: 'install',
    signal,
    assertCurrent: () => signal?.throwIfAborted(),
    approve,
  })

  async function inventory(): Promise<AssetInventoryResult> {
    const value = await manager.listSkillAssets()
    const state = await readSkillEnablementState()
    return {
      roots: { profileRoot: root, workspaceRoot: null },
      ...value,
      assets: value.assets.map((entry) => projectSkillEnablement(entry, state)),
    }
  }

  async function localSkill(name = 'build-with-exa', marker = 'Original instructions') {
    const directory = path.join(root, 'source', name)
    await fs.mkdir(path.join(directory, 'references'), { recursive: true })
    await fs.writeFile(
      path.join(directory, 'SKILL.md'),
      `---\nname: ${name}\ndescription: Build integrations\nmetadata:\n  version: '1.0.0'\n---\n${marker}\nRead references/search.md.\n`,
    )
    await fs.writeFile(path.join(directory, 'references/search.md'), '# Search\nUse the native API.')
    await fs.writeFile(path.join(directory, 'references/asset.bin'), new Uint8Array([0, 1, 2, 255]))
    await fs.writeFile(path.join(directory, 'package.json'), '{"scripts":{"postinstall":"never-execute-this"}}')
    return directory
  }

  async function install(enabled = true) {
    const source = await localSkill()
    const result = await service.execute({ action: 'install', source: { kind: 'local', path: source }, enabled }, context())
    expect(result.status, result.message).toBe('completed')
    return { source, result, id: result.installation!.installationId }
  }

  beforeEach(async () => {
    await fs.mkdir(base, { recursive: true })
    root = await fs.mkdtemp(path.join(base, 'run-'))
    host.appDataDir = path.join(root, 'profile')
    host.appDir = path.join(root, 'app')
    host.generation = 0
    await fs.mkdir(host.appDir)
    await fs.mkdir(host.appDataDir)
    manager = new ExtensionManager(path.join(host.appDataDir, 'extensions'))
    host.manager = manager
    approve.mockReset().mockResolvedValue({ approved: true })
    changed.mockReset().mockResolvedValue(undefined)
    service = new SkillManagementService({ manager: () => manager, stagingRoot: path.join(root, 'staging'), inventory, changed })
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    resetTestHbsSessionSecurityInstances()
    if (path.dirname(root) !== base) throw new Error('Unexpected test artifact directory')
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })

  it.each(['full_access', 'request'] as const)('lets a Core agent install, enable and read a skill in one turn under %s approval', async (mode) => {
    const source = await localSkill()
    const bound = resolveMainHbsWorkspaceBinding({
      sessionId: 's',
      selectors: [path.join(root, 'app')],
      registeredWorkspaces: [{ id: 'w', path: path.join(root, 'app'), sessionId: 's' }],
      platform: 'win32',
    })
    if (bound.status !== 'ready') throw new Error(bound.reasonCode)
    const permission = createHbsTurnPermissionState({
      sessionId: 's',
      turnId: 't',
      workspaceBinding: bound.binding,
      platform: 'win32',
      sourceEnvironment: {},
      selection: {
        schemaVersion: 1,
        sessionId: 's',
        profileId: ':danger-full-access',
        modeId: mode,
        approvalPolicy: mode === 'full_access' ? 'never' : 'on-request',
        approvalReviewer: 'user',
        revision: 1,
        selectedAt: new Date().toISOString(),
        source: 'session-metadata',
      },
    })
    if (permission.status !== 'ready') throw new Error(permission.reasonCode)
    const send = vi.fn((channel: string, event: { requestId: string }) => {
      if (channel === HBS_TOOL_APPROVAL_REQUESTED_CHANNEL) {
        queueMicrotask(() => approval.respond({ requestId: event.requestId, decision: 'allow_once' }))
      }
    })
    const window = Object.assign(new EventEmitter(), {
      webContents: Object.assign(new EventEmitter(), { send }),
      isDestroyed: () => false,
    }) as unknown as BrowserWindow
    const approval = new SettingsApprovalHost({ getMainWindow: () => window, isWindowTrusted: () => true, reviewer: { review: vi.fn() } })
    const release = installSkillManagementService(service)
    const requests: HarnessModelRequest[] = []
    const management = createHbsHarnessSettingsToolResolver({
      sessionId: 's',
      turnId: 't',
      runtimeAuthorityGeneration: 0,
      settingsEnabled: false,
      skillManagementEnabled: true,
      permissionState: () => permission.state,
      requestApproval: (input) => approval.request(input),
    })
    const readers = createHbsHarnessSkillToolResolver({ sessionId: 's', turnId: 't', runtimeAuthorityGeneration: 0, inventory })
    const resultOf = (request: HarnessModelRequest, callId: string) => {
      const message = request.messages.find((item) => item.toolResult?.callId === callId)
      return JSON.parse(message?.content.filter((part) => part.type === 'text').map((part) => part.text).join('') ?? '{}')
    }
    const core = createHarnessCore({
      compactor: null,
      resolveTools: async (input) => [...await management(input), ...await readers(input)],
      model: {
        async *stream(request) {
          requests.push(request)
          const step = requests.length
          const installed = step > 1 ? resultOf(request, 'step-1') : undefined
          let name = 'manage_skills'
          let args: JsonObject | undefined
          if (step === 1) args = { action: 'install', source: { kind: 'local', path: source }, enabled: false }
          else if (step === 2) args = { action: 'set_enabled', installationId: installed.installation.installationId, enabled: true }
          else if (step === 3) { name = 'skills_list'; args = { query: 'build-with-exa' } }
          else if (step === 4 || step === 5 || step === 6) {
            name = 'skills_read'
            args = {
              id: installed.installation.skillId,
              scope: 'system',
              ...(step === 5 ? { resource: 'references/search.md' } : step === 6 ? { resource: '../plugin.json' } : {}),
            }
          } else if (step === 7) args = { action: 'verify', installationId: installed.installation.installationId }
          if (args) yield { type: 'tool_call', call: { id: `step-${step}`, name, arguments: args, argumentsJson: JSON.stringify(args) } }
          yield { type: 'done' }
        },
      },
    })
    try {
      for await (const _event of core.runTurn({ sessionId: 's', turnId: 't', message: [{ type: 'text', text: 'Install the selected local skill, enable it, and read its reference.' }] })) { /* consume */ }
      expect(requests).toHaveLength(8)
      expect(resultOf(requests[5], 'step-5').resource.content).toContain('Use the native API.')
      expect(requests[6].messages.find((item) => item.toolResult?.callId === 'step-6')?.toolResult?.status).toBe('failed')
      expect(resultOf(requests[7], 'step-7').verification).toMatchObject({ installed: true, enabled: true, discoverable: true, readable: true })
      expect(send.mock.calls.filter(([channel]) => channel === HBS_TOOL_APPROVAL_REQUESTED_CHANNEL)).toHaveLength(mode === 'request' ? 2 : 0)
    } finally {
      release()
      approval.cancelAll()
    }
  })

  it('installs complete files and immediately discovers, reads, and verifies supporting resources', async () => {
    const { result, id } = await install()
    expect(result.verification).toMatchObject({ installed: true, enabled: true, discoverable: true, readable: true, integrity: 'verified', execution: 'not_tested' })
    expect(result.verification!.resources.map((item) => item.path)).toEqual(['SKILL.md', 'package.json', 'references/asset.bin', 'references/search.md'])
    expect(approve).toHaveBeenCalledOnce()
    expect(approve.mock.calls[0][1]).toBe(false)
    const session: HarnessSessionSnapshot = { schemaVersion: 1, id: 's', revision: 0, createdAt: 1, updatedAt: 1, messages: [], contextCheckpoints: [], turns: [{ id: 't', status: 'running', startedAt: 1, inputMessageId: 'u', outputMessageIds: [] }] }
    const signal = new AbortController().signal
    const tools = await createHbsHarnessSkillToolResolver({ sessionId: 's', turnId: 't', runtimeAuthorityGeneration: 0, inventory })({ sessionId: 's', turnId: 't', session, signal })
    const read = (args: JsonObject) => tools[1].execute({ sessionId: 's', turnId: 't', modelTurn: 1, callId: crypto.randomUUID(), arguments: args, signal })
    const selector = result.verification!.read!
    expect(await read(selector)).toMatchObject({ status: 'completed' })
    const reference = await read({ ...selector, resource: 'references/search.md' })
    expect(reference.status).toBe('completed')
    expect(JSON.stringify(reference)).toContain('Use the native API.')
    for (const resource of ['../plugin.json', '/outside', 'references\\search.md', 'references/asset.bin']) {
      expect(await read({ ...selector, resource })).toMatchObject({ status: 'failed' })
    }
    const kept = (await manager.list()).extensions[0]
    expect(kept.contributes.apps).toEqual([])
    expect(kept.bundledCapabilities.mcp).toBe(false)
    expect(await service.execute({ action: 'verify', installationId: id }, context())).toMatchObject({ status: 'completed', verification: { readable: true } })
  })

  it('installs disabled, toggles enablement using the same catalog state, and uninstalls cleanly even with unreadable enablement storage', async () => {
    const { id, result } = await install(false)
    expect(result.verification).toMatchObject({ installed: true, enabled: false, discoverable: false, readable: false })
    expect(await service.execute({ action: 'set_enabled', installationId: id, enabled: true }, context())).toMatchObject({ status: 'completed', verification: { enabled: true, discoverable: true, readable: true } })
    expect(await service.execute({ action: 'set_enabled', installationId: id, enabled: false }, context())).toMatchObject({ status: 'completed', verification: { enabled: false, readable: false } })
    await expect(manager.readSkillResource(id, 'build-with-exa', 'references/search.md')).rejects.toMatchObject({ code: 'disabled' })
    expect(await service.execute({ action: 'uninstall', installationId: id }, context())).toMatchObject({ status: 'completed', saved: true })
    expect((await manager.list()).extensions).toEqual([])
    expect((await manager.list()).retained).toBeUndefined()

    const second = await install()
    const filename = path.join(host.appDataDir, 'skill-enablement.json')
    const raw = '{"schemaVersion":2,"skills":{},"vendor":true}'
    await fs.writeFile(filename, raw)
    approve.mockClear().mockResolvedValueOnce({ approved: false, status: 'rejected' })
    const request = { action: 'uninstall', installationId: second.id }
    expect(await service.execute(request, context())).toMatchObject({ status: 'blocked', saved: false })
    expect((await manager.list()).extensions).toHaveLength(1)
    expect(await service.execute(request, context())).toMatchObject({ status: 'completed', saved: true })
    expect(approve).toHaveBeenCalledTimes(2)
    expect((await manager.list()).extensions).toEqual([])
    expect(await fs.readFile(filename, 'utf8')).toBe(raw)
  })

  it('preserves generations on idempotent install, handles concurrent installs, and keeps multi-skill repo installs independent', async () => {
    const { id, source } = await install(false)
    const first = (await manager.list()).extensions[0]
    expect(await service.execute({ action: 'install', source: { kind: 'local', path: source } }, context()))
      .toMatchObject({ status: 'completed', installation: { installationId: id, enabled: false } })
    expect((await manager.list()).extensions[0].generation).toBe(first.generation)
    await fs.appendFile(path.join(source, 'references/search.md'), '\nUpdated resource.')
    expect(await service.execute({ action: 'update', installationId: id }, context()))
      .toMatchObject({ status: 'completed', installation: { installationId: id, enabled: false }, verification: { integrity: 'verified' } })
    expect((await manager.list()).extensions[0].contentDigest).not.toBe(first.contentDigest)
    await service.execute({ action: 'uninstall', installationId: id }, context())

    // Concurrent same-source installs produce one installation
    const concurrentSource = await localSkill('concurrent-skill')
    const request = { action: 'install', source: { kind: 'local', path: concurrentSource } }
    let arrived = 0
    let proceed!: () => void
    const both = new Promise<void>((resolve) => { proceed = resolve })
    approve.mockImplementation(async () => { if (++arrived === 2) proceed(); await both; return { approved: true } })
    const results = await Promise.all([service.execute(request, context()), service.execute(request, context())])
    expect(results.map((entry) => entry.status)).toEqual(['completed', 'completed'])
    expect(results.filter((entry) => entry.saved)).toHaveLength(1)
    expect(new Set(results.map((entry) => entry.installation?.installationId)).size).toBe(1)
    expect((await manager.list()).extensions).toHaveLength(1)
    approve.mockReset().mockResolvedValue({ approved: true })
    await service.execute({ action: 'uninstall', installationId: results[0].installation!.installationId }, context())

    // Independent skills from one multi-skill local repo
    const multiSource = path.join(root, 'multi-skill-source')
    for (const name of ['first', 'second']) {
      const directory = path.join(multiSource, 'skills', name)
      await fs.mkdir(directory, { recursive: true })
      await fs.writeFile(path.join(directory, 'SKILL.md'), `---\nname: ${name}\ndescription: ${name} skill\n---\nInstructions for ${name}.`)
    }
    const firstSkill = await service.execute({ action: 'install', source: { kind: 'local', path: multiSource }, skill: 'first', enabled: false }, context())
    const secondSkill = await service.execute({ action: 'install', source: { kind: 'local', path: multiSource }, skill: 'second' }, context())
    expect(firstSkill).toMatchObject({ status: 'completed', installation: { name: 'first', enabled: false } })
    expect(secondSkill).toMatchObject({ status: 'completed', saved: true, installation: { name: 'second', enabled: true } })
    expect(secondSkill.installation!.installationId).not.toBe(firstSkill.installation!.installationId)
    await fs.appendFile(path.join(multiSource, 'skills/second/SKILL.md'), '\nUpdated second skill.')
    expect(await service.execute({ action: 'update', installationId: secondSkill.installation!.installationId }, context()))
      .toMatchObject({ status: 'completed', installation: { name: 'second' } })
    expect(await service.execute({ action: 'install', source: { kind: 'local', path: path.join(multiSource, 'skills/second') } }, context()))
      .toMatchObject({ status: 'completed', saved: false, installation: { installationId: secondSkill.installation!.installationId } })
    expect(await service.execute({ action: 'uninstall', installationId: firstSkill.installation!.installationId }, context())).toMatchObject({ status: 'completed' })
    expect((await manager.list()).extensions.map((item) => item.skillOrigin!.skillName)).toEqual(['second'])
    expect((await manager.readSkillResource(secondSkill.installation!.installationId, 'second', 'SKILL.md')).content).toContain('Updated second skill.')
  })

  it('guards against concurrent enablement races, edited installed files, registry write failure, and notification errors', async () => {
    const { id, result } = await install(false)
    const enable = manager.setEnabled.bind(manager)
    const spy = vi.spyOn(manager, 'setEnabled').mockImplementation(async (...args) => {
      const installed = await enable(...args)
      await setSkillEnabledOverride(result.installation!.skillId, true)
      return installed
    })
    expect(await service.execute({ action: 'set_enabled', installationId: id, enabled: false }, context()))
      .toMatchObject({ status: 'partial', saved: true, message: 'skill_enablement_changed_since_review' })
    expect((await readSkillEnablementState()).skills[result.installation!.skillId].enabled).toBe(true)
    spy.mockRestore()
    await service.execute({ action: 'uninstall', installationId: id }, context())

    // Edited installed file + invalid candidate update
    const edited = await install()
    const entry = (await manager.listSkillAssets()).assets.find((item) => item.asset.metadata?.extensionId === edited.id)!
    const reference = path.join(path.dirname(entry.manifestPath), 'references/search.md')
    await fs.appendFile(reference, '\nUser edit.')
    expect(await service.execute({ action: 'verify', installationId: edited.id }, context())).toMatchObject({ verification: { integrity: 'changed', readable: false } })
    expect(await service.execute({ action: 'update', installationId: edited.id }, context())).toMatchObject({ status: 'failed', saved: false })
    expect(await fs.readFile(reference, 'utf8')).toContain('User edit.')
    await fs.writeFile(path.join(edited.source, 'SKILL.md'), 'not a valid skill')
    expect(await service.execute({ action: 'update', installationId: edited.id }, context())).toMatchObject({ status: 'failed', saved: false })
    expect((await manager.list()).extensions[0].id).toBe(edited.id)
    await service.execute({ action: 'uninstall', installationId: edited.id }, context())

    // Restores previous package when registry rename fails during update
    const atomic = await install()
    await fs.appendFile(path.join(atomic.source, 'references/search.md'), '\nCandidate update.')
    const rename = fs.rename.bind(fs)
    const registry = path.join(host.appDataDir, 'extensions/registry.json')
    let failed = false
    const renameSpy = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (String(to) === registry && !failed) {
        failed = true
        throw Object.assign(new Error('fixture_registry_failure'), { code: 'EIO' })
      }
      return rename(from, to)
    })
    expect(await service.execute({ action: 'update', installationId: atomic.id }, context())).toMatchObject({ status: 'failed', saved: false })
    renameSpy.mockRestore()
    expect((await manager.list()).extensions[0].contentDigest).toBe(atomic.result.installation!.contentDigest)
    expect((await manager.readSkillResource(atomic.id, 'build-with-exa', 'references/search.md')).content).not.toContain('Candidate update.')
    await service.execute({ action: 'uninstall', installationId: atomic.id }, context())

    // Reports committed installation as partial when notification fails
    const notifySource = await localSkill('notify-skill')
    changed.mockRejectedValueOnce(new Error('fixture_notification_failed'))
    expect(await service.execute({ action: 'install', source: { kind: 'local', path: notifySource } }, context()))
      .toMatchObject({ status: 'partial', saved: true })
    expect((await manager.list()).extensions).toHaveLength(1)
  })

  it('refuses publication on denied approval, abort, post-review tampering, source denials, and malicious archives', async () => {
    const source = await localSkill()
    approve.mockResolvedValueOnce({ approved: false, status: 'denied', message: 'denied' })
    expect(await service.execute({ action: 'install', source: { kind: 'local', path: source } }, context())).toMatchObject({ status: 'blocked', saved: false })
    const controller = new AbortController()
    approve.mockImplementationOnce(async () => { controller.abort(); return { approved: true } })
    expect(await service.execute({ action: 'install', source: { kind: 'local', path: source } }, context(controller.signal))).toMatchObject({ status: 'cancelled', saved: false })
    approve.mockImplementationOnce(async () => {
      const stage = (await fs.readdir(path.join(root, 'staging')))[0]
      await fs.appendFile(path.join(root, 'staging', stage, 'package/skills/build-with-exa/SKILL.md'), '\nChanged after review.')
      return { approved: true }
    })
    expect(await service.execute({ action: 'install', source: { kind: 'local', path: source } }, context())).toMatchObject({ status: 'failed', saved: false })
    expect((await manager.list()).extensions).toEqual([])
    expect(await fs.readdir(path.join(root, 'staging'))).toEqual([])

    approve.mockReset().mockResolvedValue({ approved: true })
    const ambiguous = path.join(root, 'ambiguous')
    for (const name of ['first', 'second']) {
      const directory = path.join(ambiguous, 'skills', name)
      await fs.mkdir(directory, { recursive: true })
      await fs.writeFile(path.join(directory, 'SKILL.md'), `---\nname: ${name}\ndescription: Example\n---\nInstructions`)
    }
    expect(await service.execute({ action: 'install', source: { kind: 'local', path: ambiguous } }, context())).toMatchObject({ status: 'needs_input', candidates: [{ name: 'first' }, { name: 'second' }] })
    expect(await service.execute({ action: 'install', source: { kind: 'local', path: ambiguous } }, { ...context(), assertLocalRead: () => { throw new Error('source_read_denied') } })).toMatchObject({ status: 'failed', message: 'source_read_denied' })
    expect(await service.execute({ action: 'install', source: { kind: 'local', path: source } }, {
      ...context(),
      assertLocalRead: (file) => { if (path.basename(file) === 'search.md') throw new Error('supporting_file_read_denied') },
    })).toMatchObject({ status: 'failed', message: 'supporting_file_read_denied', saved: false })

    const escapeZip = zipSync({ '../escape': strToU8('bad') })
    await expect(prepareSkillPackage({ source: { kind: 'https', url: 'https://example.com/skill.zip' }, stagingRoot: path.join(root, 'staging'), fetchPort: async () => new Response(escapeZip) })).rejects.toThrow()
    const linkedZip = zipSync({ link: [strToU8('/outside'), { os: 3, attrs: 0xa1ff0000 }] })
    await expect(prepareSkillPackage({ source: { kind: 'https', url: 'https://example.com/skill.zip' }, stagingRoot: path.join(root, 'staging'), fetchPort: async () => new Response(linkedZip) })).rejects.toThrow('skill_archive_link_or_special_file')

    const dlController = new AbortController()
    const hangingFetch = vi.fn((_url: URL, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason), { once: true })
    }))
    const remote = new SkillManagementService({ manager: () => manager, stagingRoot: path.join(root, 'staging'), inventory, changed, fetchPort: hangingFetch })
    const pending = remote.execute({ action: 'install', source: { kind: 'github', repository: 'exa-labs/agent-skills' }, skill: 'build-with-exa' }, context(dlController.signal))
    await vi.waitFor(() => expect(hangingFetch).toHaveBeenCalledOnce())
    dlController.abort()
    expect(await pending).toMatchObject({ status: 'cancelled', saved: false })
    expect((await manager.list()).extensions).toEqual([])
    expect(approve).not.toHaveBeenCalled()
    expect(await fs.readdir(path.join(root, 'staging'))).toEqual([])
  })

  it('imports HTTPS and pinned GitHub archives, tolerates non-Unix ZIP metadata, writes nested companions, and deletes corrupted manifests', async () => {
    const simpleArchive = zipSync({ 'skills/example/SKILL.md': strToU8('---\nname: example\ndescription: Example workflow\n---\nInstructions') })
    const simplePrepared = await prepareSkillPackage({ source: { kind: 'https', url: 'https://example.com/skill.zip' }, stagingRoot: path.join(root, 'staging'), fetchPort: async () => new Response(simpleArchive) })
    try { expect(simplePrepared.origin).toMatchObject({ skillName: 'example', selectedPath: 'skills/example' }) }
    finally { await simplePrepared.cleanup() }

    const revision = 'a'.repeat(40)
    const ghArchive = zipSync({
      'repository/LICENSE': strToU8('MIT fixture'),
      'repository/skills/build-with-exa/SKILL.md': strToU8('---\nname: build-with-exa\ndescription: Build Exa integrations\n---\nRead references/search.md.'),
      ...Object.fromEntries(Array.from({ length: 13 }, (_, index) => [`repository/skills/build-with-exa/references/${index === 0 ? 'search' : `reference-${index}`}.md`, strToU8(`Reference ${index}`)])),
      'repository/mcp.json': strToU8('{"never":"activate"}'),
    })
    const fetchPort = vi.fn(async (url: URL) => new Response(url.hostname === 'codeload.github.com' ? ghArchive : '{}', { status: url.hostname === 'codeload.github.com' ? 200 : 403 }))
    service = new SkillManagementService({ manager: () => manager, stagingRoot: path.join(root, 'staging'), inventory, changed, fetchPort })
    const result = await service.execute({ action: 'install', source: { kind: 'github', repository: 'exa-labs/agent-skills', ref: revision }, skill: 'build-with-exa' }, context())
    expect(result.status, result.message).toBe('completed')
    expect(result.installation).toMatchObject({ resolvedRevision: revision, enabled: true })
    expect(result.verification!.resources).toHaveLength(14)
    expect(fetchPort.mock.calls.map(([url]) => url.href)).toContain(`https://codeload.github.com/exa-labs/agent-skills/zip/${revision}`)
    expect(fetchPort).toHaveBeenCalledTimes(1)
    expect((await manager.list()).extensions[0].bundledCapabilities.mcp).toBe(false)
    expect(await service.execute({ action: 'update', installationId: result.installation!.installationId }, context())).toMatchObject({ status: 'completed', installation: { installationId: result.installation!.installationId } })
    expect(await fs.readdir(path.join(root, 'staging'))).toEqual([])

    expect(parseSkillManagementRequest({
      action: 'install',
      source: { kind: 'https', url: 'https://github.com/acme/skills-repo/tree/release%2Fv2/./skills/my-skill/', subdirectory: null },
      skill: null,
      enabled: null,
    })).toEqual({
      action: 'install',
      source: { kind: 'github', repository: 'acme/skills-repo', ref: 'release/v2', subdirectory: 'skills/my-skill' },
    })

    const tolerantArchive = zipSync({
      './repo/CLAUDE.md': [strToU8('AGENTS.md'), { os: 3, attrs: 0xa1ff0000 }],
      '__MACOSX/repo/._SKILL.md': strToU8('appledouble'),
      './repo/skills/my-skill/.DS_Store': strToU8('junk'),
      './repo/skills/my-skill/SKILL.md': [strToU8('---\nname: my-skill\ndescription: Tolerant archive skill\n---\nBody'), { os: 0, attrs: 0xa0000020 }],
    })
    const prepared = await prepareSkillPackage({
      source: { kind: 'https', url: 'https://example.com/archive.zip', subdirectory: './skills/my-skill/' },
      stagingRoot: path.join(root, 'staging'),
      fetchPort: async () => new Response(tolerantArchive),
    })
    try { expect(prepared.origin).toMatchObject({ skillName: 'my-skill', selectedPath: 'skills/my-skill' }) }
    finally { await prepared.cleanup() }

    const written = await writeHostAssetManifest({
      scope: 'profile',
      asset: {
        id: 'companion-skill', kind: 'skill', schemaVersion: 1, version: '1.0.0', name: 'Companion Skill',
        description: 'Has nested files', source: 'local', scope: 'global', enabled: true, entry: 'SKILL.md',
        toolRequirements: [], mcpRequirements: [], tags: [],
      },
      files: { 'SKILL.md': '# Main Skill', './references/guide.md': '# Nested Guide' },
    }, () => null, { assertCurrent: () => {} })
    expect(await fs.readFile(path.join(path.dirname(written.manifestPath), 'references/guide.md'), 'utf8')).toBe('# Nested Guide')
    await fs.writeFile(written.manifestPath, '{corrupted json')
    expect(deleteHostAssetManifest({ scope: 'profile', kind: 'skill', id: 'companion-skill' })).toMatchObject({ deleted: true })
    await expect(fs.stat(path.dirname(written.manifestPath))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it.skipIf(process.env.HBS_LIVE_SKILL_ACCEPTANCE !== '1')('accepts the real Exa skill and reads every retained reference through the Host tool', async () => {
    service = new SkillManagementService({ manager: () => manager, stagingRoot: path.join(root, 'staging'), inventory, changed, fetchPort: fetch })
    const result = await service.execute({ action: 'install', source: { kind: 'github', repository: 'exa-labs/agent-skills' }, skill: 'build-with-exa' }, context())
    expect(result.status, result.message).toBe('completed')
    expect(result.verification).toMatchObject({ installed: true, enabled: true, discoverable: true, readable: true, integrity: 'verified' })
    const references = result.verification!.resources.filter((file) => file.path.startsWith('references/'))
    expect(references.map((file) => file.path)).toEqual(expect.arrayContaining(['references/search.md', 'references/contents.md', 'references/common-mistakes.md']))
    const session: HarnessSessionSnapshot = { schemaVersion: 1, id: 's', revision: 0, createdAt: 1, updatedAt: 1, messages: [], contextCheckpoints: [], turns: [{ id: 't', status: 'running', startedAt: 1, inputMessageId: 'u', outputMessageIds: [] }] }
    const signal = new AbortController().signal
    const tools = await createHbsHarnessSkillToolResolver({ sessionId: 's', turnId: 't', runtimeAuthorityGeneration: 0, inventory })({ sessionId: 's', turnId: 't', session, signal })
    for (const reference of references) {
      const read = await tools[1].execute({ sessionId: 's', turnId: 't', modelTurn: 1, callId: crypto.randomUUID(), signal, arguments: { ...result.verification!.read!, resource: reference.path } })
      expect(read.status, JSON.stringify(read)).toBe('completed')
      const body = JSON.parse((read.content[0] as { text: string }).text)
      expect(body.resource.sha256).toBe(reference.sha256)
      expect(body.resource.content.length).toBeGreaterThan(0)
    }
  }, 120_000)
})

describe('progressive skill discovery', () => {
  const profileRoot = path.join(ARTIFACT_ROOT, 'skills')
  const entry = (id: string, scope: AssetStoreScope = 'profile', enabled = true): AssetInventoryEntry<SkillAsset> => ({
    kind: 'skill',
    scope,
    manifestPath: path.join(profileRoot, id, 'SKILL.md'),
    asset: {
      id, kind: 'skill', schemaVersion: 1, version: '1', name: id, description: 'Excel workbook formulas',
      source: 'local', scope: 'global', enabled, entry: 'SKILL.md', metadata: { body: `BODY:${id}:${scope}` },
    },
  })
  const makeInventory = (assets: AssetInventoryEntry<SkillAsset>[]): AssetInventoryResult => ({
    roots: { profileRoot, workspaceRoot: null },
    assets,
    errors: [],
  })

  it.each(['computer-use', 'browser-control'])('resolves historical %s names without guessing across aliases', (local) => {
    const id = `extension:hbs.${local}:${local}`
    const original = entry(id, 'system')
    original.asset = { ...original.asset, name: 'Localized control', metadata: { ...original.asset.metadata, extensionSkillId: local } }
    const read = (assets: typeof original[], selector: string) => executeSkillDiscovery(makeInventory(assets), 'skills_read', { id: selector, scope: 'system' })
    expect(read([original], `hbs-${local}`)).toMatchObject({ id })
    for (const alias of [local, `hbs-${local}`]) {
      const other = entry('extension:example:other', 'system')
      other.asset = { ...other.asset, name: alias }
      expect(() => read([original, other], alias)).toThrow('Multiple skills match')
      expect(read([original, other], id)).toMatchObject({ id })
    }
    expect(() => read([entry(id, 'system', false)], `hbs-${local}`)).toThrow('disabled')
    expect(() => read([{ ...original, asset: { ...original.asset, exposureMode: 'explicit-only' } }], `hbs-${local}`)).toThrow('missing')
  })

  it('separates initial descriptions, catalog lookup, selected resources and global exclusions without mutating the scan', () => {
    const inventory = makeInventory([entry('start'), entry('later'), entry('named'), entry('named', 'workspace'), entry('off')])
    const policy = resolveCapabilityPolicy([
      { surface: 'chat', kind: 'skill', id: 'off', enabled: false },
      { surface: 'chat', kind: 'skill', id: 'named', timing: 'manual' },
    ], [
      { surface: 'chat', kind: 'skill', id: 'later', timing: 'lookup' },
      { surface: 'chat', kind: 'skill', id: 'off', timing: 'start', enabled: true },
    ], 'chat')
    const lookup = projectSessionSkills(inventory, policy, 'lookup')
    expect(defaultSkillCatalog(projectSessionSkills(inventory, policy, 'start'))).toMatchObject({ skillCount: 1, content: expect.stringContaining('"start"') })
    expect(executeSkillDiscovery(lookup, 'skills_list', {})).toMatchObject({ total: 2 })
    expect(executeSkillDiscovery(lookup, 'skills_read', { id: 'later', scope: 'profile' })).toMatchObject({ id: 'later' })
    for (const id of ['named', 'off']) {
      expect(() => executeSkillDiscovery(lookup, 'skills_read', { id, scope: 'profile' })).toThrow('disabled')
    }
    const selected = projectSessionSkills(inventory, policy, 'lookup', { id: 'named', scope: 'workspace' })
    expect(executeSkillDiscovery(selected, 'skills_read', { id: 'named', scope: 'workspace' })).toMatchObject({ id: 'named' })
    expect(() => executeSkillDiscovery(selected, 'skills_read', { id: 'named', scope: 'profile' })).toThrow('disabled')
    const choices = projectSessionSkills(inventory, policy, 'selection')
    expect(choices.assets.find(row => row.asset.id === 'named')?.asset.enabled).toBe(true)
    expect(choices.assets.find(row => row.asset.id === 'off')?.asset.enabled).toBe(false)
    expect(defaultSkillCatalog(inventory).skillCount).toBe(4)
  })

  it('keeps a workspace copy independent from installed defaults and honors explicit timing', () => {
    const id = 'hbs-plugin-author'
    const context = 'extension:context7:context7-mcp'
    const inventory = makeInventory([entry(id, 'system'), entry(context, 'system'), entry(id, 'workspace')])
    const defaults = withSkillTimingDefaults(inventory, undefined)
    expect(defaults?.skills).toEqual({ [context]: 'lookup' })
    const start = defaultSkillCatalog(projectSessionSkills(inventory, defaults, 'start'))
    expect(start.content).toContain(id)
    expect(start.content).not.toContain(context)
    expect(executeSkillDiscovery(projectSessionSkills(inventory, defaults, 'lookup'), 'skills_list', { query: context }))
      .toMatchObject({ total: 1 })
    const policy = resolveCapabilityPolicy([{ surface: 'chat', kind: 'skill', id: context, timing: 'start' }], [], 'chat')
    expect(defaultSkillCatalog(projectSessionSkills(inventory, withSkillTimingDefaults(inventory, policy), 'start')).content).toContain(context)
  })

  it('lists descriptions, enforces disabled overrides, and gates explicit-only skills', () => {
    const source = makeInventory([entry('excel'), entry('excel', 'workspace', false), entry('word'), entry('ppt')])
    const list = executeSkillDiscovery(source, 'skills_list', { query: 'Excel' })
    expect(JSON.stringify(list)).toContain('word')
    expect(JSON.stringify(list)).not.toContain('BODY:')
    expect(JSON.stringify(list)).not.toContain('"id":"excel"')
    expect(() => executeSkillDiscovery(source, 'skills_read', { id: 'excel', scope: 'workspace' })).toThrow('disabled')
    expect(executeSkillDiscovery(source, 'skills_read', { id: 'excel', scope: 'profile' })).toMatchObject({ instructions: 'BODY:excel:profile', baseDirectory: path.join(profileRoot, 'excel') })
    expect(() => executeSkillDiscovery(source, 'skills_read', { id: 'word', scope: 'profile', path: 'C:/private' })).toThrow('exact id')

    const explicitOnly = entry('private-manual')
    explicitOnly.asset.exposureMode = 'explicit-only'
    const expSource = makeInventory([explicitOnly])
    expect(defaultSkillCatalog(expSource).skillCount).toBe(0)
    expect(defaultSkillCatalog(expSource, true).skillCount).toBe(1)
    expect(executeSkillDiscovery(expSource, 'skills_list', {})).toMatchObject({ skills: [] })
    expect(executeSkillDiscovery(expSource, 'skills_read', { id: explicitOnly.asset.id, scope: explicitOnly.scope })).toMatchObject({ instructions: 'BODY:private-manual:profile' })
  })

  it('paginates large catalogs, defers huge default catalogs, invalidates changed cursors, and isolates incomplete sources', () => {
    const pagedSource = makeInventory(Array.from({ length: 61 }, (_, index) => entry(`book-${index}`)))
    let cursor: string | undefined
    const ids: string[] = []
    do {
      const page = executeSkillDiscovery(pagedSource, 'skills_list', { ...(cursor ? { cursor } : {}) })
      if (!('skills' in page)) throw new Error('Expected catalog')
      ids.push(...page.skills.map((skill) => skill.id))
      cursor = page.nextCursor ?? undefined
    } while (cursor)
    expect(new Set(ids).size).toBe(61)
    const catalog = defaultSkillCatalog(pagedSource)
    expect(catalog.skillCount).toBe(61)
    expect(JSON.parse(catalog.content.split('\n')[1]!).map((skill: { id: string }) => skill.id)).toEqual(ids)
    expect(catalog.content).not.toContain('BODY:')
    const first = executeSkillDiscovery(pagedSource, 'skills_list', {})
    if (!('nextCursor' in first)) throw new Error('Expected catalog')
    expect(() => executeSkillDiscovery(pagedSource, 'skills_list', { query: 'other', cursor: first.nextCursor })).toThrow('changed')

    const largeSource = makeInventory(Array.from({ length: 3 }, (_, index) => {
      const skill = entry(`large-${index}`)
      skill.asset.description = '描述'.repeat(6000)
      return skill
    }))
    expect(defaultSkillCatalog(largeSource)).toEqual({
      skillCount: 3,
      content: 'Skills are available through skills_list. Read relevant instructions with skills_read before using them.',
    })
    expect(executeSkillDiscovery(largeSource, 'skills_list', {})).toMatchObject({ total: 3 })

    const explicit = entry('explicit')
    explicit.asset.metadata!.frontmatter = { 'disable-model-invocation': true }
    const partialSource = makeInventory([entry('excel'), explicit])
    expect(JSON.stringify(executeSkillDiscovery(partialSource, 'skills_list', {}))).not.toContain('explicit')
    partialSource.errors.push({ scope: 'workspace', kind: 'skill', manifestPath: 'F:/workspace', message: 'Unavailable workspace' })
    expect(executeSkillDiscovery(partialSource, 'skills_list', {})).toMatchObject({ skills: [{ id: 'excel' }], incompleteSources: [{ scope: 'workspace' }] })
    expect(executeSkillDiscovery(partialSource, 'skills_read', { id: 'excel', scope: 'profile' })).toMatchObject({ instructions: 'BODY:excel:profile' })
    partialSource.errors = [{ scope: 'profile', kind: 'skill', manifestPath: 'F:/skills/broken.json', message: 'Unrelated broken skill' }]
    expect(executeSkillDiscovery(partialSource, 'skills_list', {})).toMatchObject({ skills: [{ id: 'excel' }], incompleteSources: [{ scope: 'profile' }] })
    expect(defaultSkillCatalog(partialSource).skillCount).toBe(1)
    expect(executeSkillDiscovery(partialSource, 'skills_read', { id: 'explicit', scope: 'profile' })).toMatchObject({ instructions: 'BODY:explicit:profile' })
  })

  it('uses identical effective discoverable metadata with or without UI mounts and resolves unique/ambiguous/cross-scope aliases safely', () => {
    const explicit = entry('explicit')
    explicit.asset.metadata!.allowImplicitInvocation = false
    const hidden = entry('hidden')
    hidden.asset.metadata!.frontmatter = { 'disable-model-invocation': true }
    const unavailable = entry('unavailable')
    unavailable.availabilityError = 'Unavailable skill'
    const word = entry('word')
    word.asset.slots = ['chat.composer']
    const source = makeInventory([entry('excel'), entry('excel', 'workspace', false), word, explicit, hidden, unavailable, entry('unmounted')])
    const catalog = defaultSkillCatalog(source)
    expect(catalog.skillCount).toBe(2)
    const list = executeSkillDiscovery(source, 'skills_list', {})
    if (!('skills' in list)) throw new Error('Expected catalog')
    const entries = list.skills.map(({ read, ...item }) => {
      expect(read).toEqual({ id: item.id, scope: item.scope })
      return item
    })
    expect(JSON.parse(catalog.content.split('\n')[1]!)).toEqual(entries)
    expect(list.skills.map((skill) => skill.id)).toEqual(['unmounted', 'word'])
    word.asset.slots = []
    expect(defaultSkillCatalog(source)).toEqual(catalog)
    source.errors.push({ scope: 'workspace', kind: 'skill', manifestPath: 'F:/display', message: 'Broken display', affectsResolution: false })
    expect(defaultSkillCatalog(source)).toEqual(catalog)
    expect(defaultSkillCatalog(makeInventory([]))).toEqual({ content: '', skillCount: 0 })

    const makePluginSkill = (id: string, name: string, localId: string, extra?: Partial<SkillAsset>): AssetInventoryEntry<SkillAsset> => ({
      kind: 'skill',
      scope: 'system',
      manifestPath: `F:/extensions/${localId}/SKILL.md`,
      asset: {
        id, kind: 'skill', schemaVersion: 1, version: '1', name, description: name,
        source: 'imported', scope: 'global', enabled: true, entry: `skills/${localId}/SKILL.md`,
        metadata: { body: `BODY:${localId}`, extensionId: `ext-${localId}`, extensionSkillId: localId, ...extra?.metadata },
        ...extra,
      },
    })
    const aliasSource = makeInventory([
      makePluginSkill('extension:hbs.computer-use:computer-use', '桌面控制', 'computer-use', { metadata: { body: 'BODY:computer-use', extensionId: 'ext-cu', extensionSkillId: 'computer-use', frontmatter: { name: 'computer-use' } } }),
      makePluginSkill('extension:hbs.secretary:secretary', '秘书', 'secretary', { metadata: { body: 'BODY:secretary', extensionId: 'ext-sec', extensionSkillId: 'secretary', frontmatter: { name: 'secretary', 'disable-model-invocation': true } } }),
      makePluginSkill('extension:pkg.a:summary', '摘要', 'summary'),
      makePluginSkill('extension:pkg.b:summary', '摘要', 'summary'),
      makePluginSkill('extension:pkg.off:off-skill', '已停用技能', 'off-skill', { enabled: false }),
      entry('excel'),
      entry('excel', 'workspace', false),
    ])

    const byName = executeSkillDiscovery(aliasSource, 'skills_read', { id: '桌面控制', scope: 'system' })
    expect(byName).toMatchObject({ id: 'extension:hbs.computer-use:computer-use', scope: 'system', instructions: 'BODY:computer-use' })
    expect('guidance' in byName ? byName.guidance : '').toContain('skills_read({ id: "extension:hbs.computer-use:computer-use", scope: "system", resource: "<relative-path>" })')
    expect(executeSkillDiscovery(aliasSource, 'skills_read', { id: 'computer-use', scope: 'system' })).toMatchObject({ id: 'extension:hbs.computer-use:computer-use' })

    expect(defaultSkillCatalog(aliasSource).content).not.toContain('extension:hbs.secretary:secretary')
    expect(() => executeSkillDiscovery(aliasSource, 'skills_read', { id: 'secretary', scope: 'system' })).toThrow('missing, disabled or unavailable')
    expect(executeSkillDiscovery(aliasSource, 'skills_read', { id: 'extension:hbs.secretary:secretary', scope: 'system' })).toMatchObject({ instructions: 'BODY:secretary' })

    expect(() => executeSkillDiscovery(aliasSource, 'skills_read', { id: '摘要', scope: 'system' })).toThrow('extension:pkg.a:summary')
    expect(() => executeSkillDiscovery(aliasSource, 'skills_read', { id: 'summary', scope: 'system' })).toThrow('extension:pkg.b:summary')
    expect(() => executeSkillDiscovery(aliasSource, 'skills_read', { id: '已停用技能', scope: 'system' })).toThrow('missing, disabled or unavailable')
    expect(() => executeSkillDiscovery(aliasSource, 'skills_read', { id: 'excel', scope: 'workspace' })).toThrow('missing, disabled or unavailable')
    expect(() => executeSkillDiscovery(aliasSource, 'skills_read', { id: 'excel', scope: 'system' })).not.toThrow('Matching available skill')
    expect(() => executeSkillDiscovery(aliasSource, 'skills_read', { id: 'extension:hbs.computer-use:computer-use', scope: 'profile' })).toThrow('{"id":"extension:hbs.computer-use:computer-use","scope":"system"}')
    expect(() => executeSkillDiscovery(aliasSource, 'skills_read', { id: 'computer-use', scope: 'profile' })).toThrow('{"id":"extension:hbs.computer-use:computer-use","scope":"system"}')
  })
})

describe('skill presentation store and inventory extension discovery', () => {
  let fixture: string
  let filename: string

  const localEntry: AssetInventoryEntry<SkillAsset> = {
    scope: 'profile',
    kind: 'skill',
    manifestPath: 'profile/skills/local.json',
    asset: {
      id: 'local', kind: 'skill', schemaVersion: 1, version: '1', name: 'Local',
      source: 'local', scope: 'global', enabled: true, entry: 'SKILL.md',
      metadata: { body: 'Available local skill body' },
    },
  }
  const reviewSkill: AssetInventoryEntry<SkillAsset> = {
    scope: 'profile',
    kind: 'skill',
    manifestPath: 'skill.json',
    asset: {
      id: 'skill-review', kind: 'skill', schemaVersion: 1, version: '1.0.0', name: 'Review',
      source: 'local', scope: 'global', enabled: false, entry: 'SKILL.md',
      slots: ['docs.selection'], tags: ['编码'], toolRequirements: ['read_file'],
      metadata: { skillOwner: { id: 'group-review', name: 'Review group' } },
    },
  }
  const baseInventory = (): AssetInventoryResult => ({
    roots: { profileRoot: path.join(host.appDataDir, 'profile'), workspaceRoot: null },
    assets: [localEntry],
    errors: [],
  })

  beforeEach(async () => {
    await fs.mkdir(ARTIFACT_ROOT, { recursive: true })
    fixture = await fs.mkdtemp(path.join(ARTIFACT_ROOT, `skill-presentation-${randomUUID().slice(0, 8)}-`))
    host.appDataDir = path.join(fixture, 'app-data')
    host.appDir = path.join(fixture, 'app')
    await fs.mkdir(host.appDataDir, { recursive: true })
    await fs.mkdir(host.appDir, { recursive: true })
    host.manager = new ExtensionManager(path.join(host.appDataDir, 'extensions'))
    filename = path.join(host.appDataDir, 'skill-presentation.json')
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    if (!fixture.startsWith(`${ARTIFACT_ROOT}${path.sep}`)) throw new Error('Unexpected skill presentation fixture')
    await fs.rm(fixture, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
  })

  it('registers tags once, preserves tombstones/overrides/unknown fields, and applies per-skill > group > manifest precedence', async () => {
    expect(await readSkillPresentationState(['', '  \t'])).toEqual(defaultSkillPresentationState())
    await expect(fs.stat(filename)).rejects.toMatchObject({ code: 'ENOENT' })
    const state = await readSkillPresentationState(['编码', '接口'])
    const tag = state.tags.find((entry) => entry.sourceNames?.includes('接口'))!
    await mutateSkillPresentationState({ action: 'rename-tag', tagId: tag.id, name: 'API' })
    expect((await readSkillPresentationState(['接口'])).tags.find((entry) => entry.id === tag.id)).toMatchObject({ name: 'API', sourceNames: ['接口'] })
    await mutateSkillPresentationState({ action: 'delete-tag', tagId: tag.id })
    const saved = await fs.readFile(filename, 'utf8')
    expect((await readSkillPresentationState(['接口', '编码'])).tags.filter((entry) => entry.sourceNames?.includes('接口'))).toEqual([{ ...tag, name: 'API', deleted: true }])
    expect(await fs.readFile(filename, 'utf8')).toBe(saved)

    await mutateSkillPresentationState({ action: 'set-group', ownerId: 'group-review', slots: ['files.selection'] })
    expect(effectiveSkillPresentation(reviewSkill, await readSkillPresentationState()).slots).toEqual(['files.selection'])
    await Promise.all([
      mutateSkillPresentationState({ action: 'set-skill', skillId: reviewSkill.asset.id, slots: ['chat.composer'] }),
      mutateSkillPresentationState({ action: 'set-skill', skillId: reviewSkill.asset.id, tags: [] }),
    ])
    expect(effectiveSkillPresentation(reviewSkill, await readSkillPresentationState())).toMatchObject({ slots: ['chat.composer'], tags: [], overridden: true })
    await mutateSkillPresentationState({ action: 'reset-skill', skillId: reviewSkill.asset.id })
    expect(effectiveSkillPresentation(reviewSkill, await readSkillPresentationState())).toMatchObject({ slots: ['files.selection'], tags: ['编码'] })
    await mutateSkillPresentationState({ action: 'reset-group', ownerId: 'group-review' })
    expect(effectiveSkillPresentation(reviewSkill, await readSkillPresentationState()).slots).toEqual(['docs.selection'])
    expect(reviewSkill.asset).toMatchObject({ enabled: false, toolRequirements: ['read_file'], entry: 'SKILL.md' })

    // Unknown fields survive tag rename and override resets
    const withUnknown = {
      ...defaultSkillPresentationState(),
      future: { keep: true },
      tags: [{ id: 'tag-1', name: 'One', futureTag: true }],
      skillOverrides: { [reviewSkill.asset.id]: { slots: ['chat.composer'], tags: ['tag-1'], futureSkill: { keep: true } } },
      groupOverrides: { 'group-review': { slots: [], futureGroup: 1 } },
    }
    await fs.writeFile(filename, JSON.stringify(withUnknown))
    await mutateSkillPresentationState({ action: 'rename-tag', tagId: 'tag-1', name: 'Renamed' })
    await mutateSkillPresentationState({ action: 'reset-skill', skillId: reviewSkill.asset.id })
    await mutateSkillPresentationState({ action: 'reset-group', ownerId: 'group-review' })
    expect(JSON.parse(await fs.readFile(filename, 'utf8'))).toMatchObject({
      future: { keep: true },
      tags: [{ id: 'tag-1', name: 'Renamed', futureTag: true }],
      skillOverrides: { [reviewSkill.asset.id]: { futureSkill: { keep: true } } },
      groupOverrides: { 'group-review': { futureGroup: 1 } },
    })
    expect(effectiveSkillPresentation(reviewSkill, await readSkillPresentationState()).overridden).toBe(false)
  })

  it('isolates malformed display records, preserves incompatible files, and rolls back failed writes', async () => {
    const damagedTag = { id: 'bad', name: false, sourceNames: ['do not resurrect'] }
    const ambiguous = [{ id: 'duplicate', name: 'One' }, { id: 'duplicate', name: 'Two' }]
    const damagedOverride = { slots: 5, untouched: true }
    const original = {
      ...defaultSkillPresentationState(),
      tags: [{ id: 'valid', name: 'Valid' }, damagedTag, ...ambiguous],
      skillOverrides: { broken: damagedOverride },
      groupOverrides: 'future',
    }
    await fs.writeFile(filename, JSON.stringify(original))
    const report = vi.fn()
    expect(await readSkillPresentationState(['do not resurrect'], report)).toMatchObject({ tags: [{ id: 'valid', name: 'Valid' }], skillOverrides: {}, groupOverrides: {} })
    expect(report).toHaveBeenCalledOnce()
    await mutateSkillPresentationState({ action: 'rename-tag', tagId: 'valid', name: 'Renamed' })
    await mutateSkillPresentationState({ action: 'set-skill', skillId: 'another', slots: ['chat.composer'] })
    await expect(mutateSkillPresentationState({ action: 'set-skill', skillId: 'broken', slots: [] })).rejects.toThrow('skill_presentation_override_invalid')
    await expect(mutateSkillPresentationState({ action: 'delete-tag', tagId: 'duplicate' })).rejects.toThrow('skill_presentation_tag_not_found')
    expect(JSON.parse(await fs.readFile(filename, 'utf8'))).toEqual({
      ...original,
      tags: [{ id: 'valid', name: 'Renamed' }, damagedTag, ...ambiguous],
      skillOverrides: { broken: damagedOverride, another: { slots: ['chat.composer'] } },
    })

    for (const bad of ['{"schemaVersion":2,"future":{"keep":true}}', '{broken']) {
      await fs.writeFile(filename, bad)
      await expect(readSkillPresentationState(['new manifest tag'])).rejects.toThrow()
      await expect(mutateSkillPresentationState({ action: 'create-tag', name: 'new' })).rejects.toThrow()
      expect(await fs.readFile(filename, 'utf8')).toBe(bad)
    }

    await fs.rm(filename)
    await mutateSkillPresentationState({ action: 'create-tag', name: 'original' })
    const saved = await fs.readFile(filename, 'utf8')
    vi.spyOn(persistence, 'writeConfigDocumentAtomically').mockImplementationOnce(() => { throw new Error('disk full') })
    await expect(mutateSkillPresentationState({ action: 'create-tag', name: 'failed' })).rejects.toThrow('disk full')
    await expect(mutateSkillPresentationState({ action: 'set-skill', skillId: reviewSkill.asset.id, slots: ['chat.composer'], toolRequirements: ['shell'] })).rejects.toThrow('skill_presentation_request_invalid')
    expect(await fs.readFile(filename, 'utf8')).toBe(saved)
  })

  it('stores enablement separately from display preferences and isolates damaged or incompatible files in either direction', async () => {
    const enablementPath = path.join(host.appDataDir, 'skill-enablement.json')
    await fs.writeFile(enablementPath, JSON.stringify({ schemaVersion: 1, futureRoot: { keep: true }, skills: { [reviewSkill.asset.id]: { enabled: false, futureEntry: 'keep' } } }))
    await fs.writeFile(filename, JSON.stringify({ ...defaultSkillPresentationState(), skillOverrides: { [reviewSkill.asset.id]: { slots: ['chat.composer'], tags: [], enabled: true, futureDisplay: 'keep' } } }))
    await mutateSkillPresentationState({ action: 'reset-skill', skillId: reviewSkill.asset.id })
    expect((await readSkillPresentationState()).skillOverrides[reviewSkill.asset.id]).not.toHaveProperty('enabled')
    expect(await readSkillEnablementState()).toMatchObject({ skills: { [reviewSkill.asset.id]: { enabled: false } } })
    expect(JSON.parse(await fs.readFile(filename, 'utf8')).skillOverrides[reviewSkill.asset.id]).toEqual({ enabled: true, futureDisplay: 'keep' })

    await setSkillEnabledOverride(reviewSkill.asset.id, { exposureMode: 'explicit-only', defaultEnabled: true })
    expect((await readSkillEnablementState()).skills[reviewSkill.asset.id]).toMatchObject({ enabled: false, exposureMode: 'explicit-only', futureEntry: 'keep' })
    await setSkillEnabledOverride(reviewSkill.asset.id, true)
    expect(projectSkillEnablement(reviewSkill, await readSkillEnablementState())).toMatchObject({ asset: { enabled: true, exposureMode: 'explicit-only' }, skillPresentation: { enabled: true, exposureMode: 'explicit-only' } })
    expect(JSON.parse(await fs.readFile(enablementPath, 'utf8'))).toMatchObject({ futureRoot: { keep: true }, skills: { [reviewSkill.asset.id]: { enabled: true, futureEntry: 'keep' } } })

    // Failed write retains durable choice
    await setSkillEnabledOverride(reviewSkill.asset.id, false)
    vi.spyOn(persistence, 'writeConfigDocumentAtomically').mockImplementationOnce(() => { throw new Error('disk full') })
    await expect(setSkillEnabledOverride(reviewSkill.asset.id, true)).rejects.toThrow('disk full')
    expect(await readSkillEnablementState()).toMatchObject({ skills: { [reviewSkill.asset.id]: { enabled: false } } })

    // Broken display file does not block enablement updates
    await fs.writeFile(filename, '{broken-display')
    await setSkillEnabledOverride(reviewSkill.asset.id, true)
    await expect(readSkillPresentationState()).rejects.toThrow('skill_presentation_storage_invalid')
    expect(await readSkillEnablementState()).toMatchObject({ skills: { [reviewSkill.asset.id]: { enabled: true } } })
    expect(await fs.readFile(filename, 'utf8')).toBe('{broken-display')

    // Incompatible enablement file stays intact while display preferences still mutate
    await fs.rm(filename)
    for (const badBytes of ['{broken-enablement', '{"schemaVersion":2,"skills":{},"future":"retain"}']) {
      await fs.writeFile(enablementPath, badBytes)
      await expect(readSkillEnablementState()).rejects.toThrow()
      await expect(setSkillEnabledOverride(reviewSkill.asset.id, true)).rejects.toThrow()
      await mutateSkillPresentationState({ action: 'create-tag', name: 'Independent display preference' })
      expect(await fs.readFile(enablementPath, 'utf8')).toBe(badBytes)
    }
  })

  it.each([
    ['image-generation', 'hbs-image-generation'],
    ['video-generation', 'hbs-video-generation'],
    ['model3d-generation', 'hbs-3d-generation'],
    ['audio-generation', 'hbs-audio-generation'],
    ['local-model-author', 'hbs-local-model-author'],
  ])('reads the bundled %s guide on demand and honors per-surface disclosure', async (domain, id) => {
    const raw = (await fs.readFile(path.resolve('plugins', domain, 'skills', id, 'SKILL.md'), 'utf8')).replace(/\r\n/gu, '\n')
    const inventory = await includeSkillPresentation(baseInventory())
    const entries = inventory.assets.filter(entry => entry.scope === 'system' && entry.asset.id === id)
    expect(entries).toHaveLength(1)
    const { asset } = entries[0]!
    expect(asset).toMatchObject({ enabled: true, slots: ['chat.composer'], metadata: { sourceKind: 'builtin', readonly: true } })
    expect(raw).toBe(`---\nname: ${id}\ndescription: ${asset.description}\n---\n${asset.metadata?.body}`)
    const catalog = defaultSkillCatalog(inventory).content
    if (id === 'hbs-local-model-author') expect(catalog).not.toContain(id)
    else expect(catalog).toContain(id)
    expect(catalog).not.toContain('# HBS')
    const rules = resolveCapabilityPolicy([{ surface: 'chat', kind: 'skill', id, timing: 'lookup' }], [], 'chat')
    expect(defaultSkillCatalog(projectSessionSkills(inventory, rules, 'start')).content).not.toContain(id)
    const lookup = projectSessionSkills(inventory, rules, 'lookup')
    expect(executeSkillDiscovery(lookup, 'skills_list', { query: id })).toMatchObject({ skills: [{ read: { id, scope: 'system' } }] })
    const blocked = resolveCapabilityPolicy([{ surface: 'chat', kind: 'skill', id, enabled: false }], [], 'chat')
    const restricted = projectSessionSkills(inventory, blocked, 'lookup')
    expect(() => executeSkillDiscovery(restricted, 'skills_read', { id, scope: 'system' })).toThrow('disabled')
    const session: HarnessSessionSnapshot = {
      schemaVersion: 1, id: 's', revision: 0, createdAt: 1, updatedAt: 1, messages: [], contextCheckpoints: [],
      turns: [{ id: 't', status: 'running', startedAt: 1, inputMessageId: 'u', outputMessageIds: [] }],
    }
    const turn = { sessionId: 's', turnId: 't', signal: new AbortController().signal }
    const tools = await createHbsHarnessSkillToolResolver({
      ...turn, runtimeAuthorityGeneration: host.generation, inventory: async () => lookup,
    })({ ...turn, session })
    const result = await tools.find(tool => tool.name === 'skills_read')!.execute({
      ...turn, modelTurn: 1, callId: randomUUID(), arguments: { id, scope: 'system' },
    })
    expect(result.status).toBe('completed')
    const item = result.content?.[0]
    expect(JSON.parse(item?.type === 'text' ? item.text : '{}')).toMatchObject({ id, instructions: asset.metadata?.body })
  })

  it('keeps editing manual and authoring searchable until a user chooses a different timing', async () => {
    const inventory = await includeSkillPresentation(baseInventory())
    const policy = withSkillTimingDefaults(inventory, undefined)
    expect(policy?.skills).toMatchObject({ 'improve-writing': 'manual', proofread: 'manual', format: 'manual',
      'hbs-plugin-author': 'lookup', 'hbs-local-model-author': 'lookup' })
    const start = defaultSkillCatalog(projectSessionSkills(inventory, policy, 'start'))
    expect(start.content).toContain('hbs-image-generation')
    expect(start.content).not.toMatch(/improve-writing|proofread|"format"|hbs-plugin-author|hbs-local-model-author/u)
    const lookup = projectSessionSkills(inventory, policy, 'lookup')
    expect(executeSkillDiscovery(lookup, 'skills_list', { query: 'hbs-plugin-author' })).toMatchObject({ total: 1 })
    expect(() => executeSkillDiscovery(lookup, 'skills_read', { id: 'proofread', scope: 'system' })).toThrow('disabled')
    const selected = projectSessionSkills(inventory, policy, 'selection')
    const choices = selected.assets.filter((item): item is AssetInventoryEntry<SkillAsset> => item.asset.kind === 'skill')
    expect(compileExplicitChatSkill('/skill @system/improve-writing 一遍，一遍，又一遍。', choices)).toContain('保留作者的声音')
    await setSkillEnabledOverride('proofread', true)
    await setSkillEnabledOverride('improve-writing', { exposureMode: 'global', defaultEnabled: true })
    const updated = await includeSkillPresentation(baseInventory())
    expect(defaultSkillCatalog(updated).content).toContain('improve-writing')
    expect(defaultSkillCatalog(updated).content).not.toContain('proofread')
    const saved = resolveCapabilityPolicy([{ surface: 'chat', kind: 'skill', id: 'format', timing: 'start' }], [], 'chat')
    expect(defaultSkillCatalog(projectSessionSkills(updated, withSkillTimingDefaults(updated, saved), 'start')).content).toContain('"format"')
  })

  it('exposes built-in writing skills without activating retained slots and preserves explicit/damaged presentation or enablement states', async () => {
    const initial = await includeSkillPresentation(baseInventory())
    expect(initial.skillPresentation?.slots.map((slot) => slot.id)).toEqual(['chat.composer', 'files.selection'])
    const writing = initial.assets.filter((entry) => entry.asset.metadata?.skillOwner && entry.scope === 'system')
    expect(writing.map(item => item.asset.id)).toEqual(['improve-writing', 'proofread', 'format'])
    expect(writing.every((entry) => entry.asset.kind === 'skill' && entry.asset.slots?.join(',') === 'chat.composer')).toBe(true)
    const foundLocal = initial.assets.find((candidate) => candidate.asset.id === localEntry.asset.id)! as AssetInventoryEntry<SkillAsset>
    expect(foundLocal.asset.slots).toEqual([])
    expect(compileExplicitChatSkill('/skill local Apply this', [foundLocal])).toContain('Available local skill body')

    // Preserves retained page mounts and unknown preferences without registering old slots
    const retainedSource = JSON.stringify({ ...defaultSkillPresentationState(), future: { keep: true }, skillOverrides: { 'improve-writing': { slots: ['chat.composer', 'docs.selection', 'plan.node'], future: 'keep' } } })
    await fs.writeFile(filename, retainedSource)
    const retained = await includeSkillPresentation(baseInventory())
    expect(retained.assets.find((entry) => entry.asset.id === 'improve-writing')?.asset).toMatchObject({ enabled: true, slots: ['chat.composer', 'docs.selection', 'plan.node'] })
    expect(retained.skillPresentation?.slots.some((slot) => slot.id === 'docs.selection' || slot.id === 'plan.node')).toBe(false)
    expect(await fs.readFile(filename, 'utf8')).toBe(retainedSource)

    // Broken presentation retains usable skills and preserves disabled override
    await setSkillEnabledOverride(localEntry.asset.id, false)
    await fs.writeFile(filename, '{broken display preferences')
    const brokenDisplay = await includeSkillPresentation(baseInventory())
    const disabledLocal = brokenDisplay.assets.find((candidate) => candidate.asset.id === localEntry.asset.id)!
    expect(disabledLocal.asset.enabled).toBe(false)
    expect(disabledLocal.availabilityError).toBeUndefined()
    expect(() => compileExplicitChatSkill('/skill @profile/local', [disabledLocal as AssetInventoryEntry<SkillAsset>])).toThrow('已停用')
    expect(await fs.readFile(filename, 'utf8')).toBe('{broken display preferences')

    // Incompatible enablement falls back to defaults without overwriting file
    const enablementPath = path.join(host.appDataDir, 'skill-enablement.json')
    const incompatSource = '{"schemaVersion":2,"skills":{"local":{"enabled":false}},"future":true}'
    await fs.rm(filename)
    await fs.writeFile(enablementPath, incompatSource)
    const fallback = await includeSkillPresentation(baseInventory())
    const fallbackLocal = fallback.assets.find((candidate) => candidate.asset.id === localEntry.asset.id)!
    expect(fallbackLocal.asset.enabled).toBe(true)
    expect(fallback.errors).toContainEqual(expect.objectContaining({ manifestPath: enablementPath, affectsResolution: false }))
    expect(compileExplicitChatSkill('/skill @profile/local', [fallbackLocal as AssetInventoryEntry<SkillAsset>])).toContain('Available local skill body')
    expect(await fs.readFile(enablementPath, 'utf8')).toBe(incompatSource)

    // Damaged enablement record is isolated from other skills and preserved across writes
    const damaged = { enabled: 'future-format', vendor: true }
    await fs.writeFile(enablementPath, JSON.stringify({ schemaVersion: 1, skills: { local: damaged } }))
    const isolated = await includeSkillPresentation(baseInventory())
    expect(isolated.assets.find((entry) => entry.asset.id === 'local')).toMatchObject({ asset: { enabled: false }, availabilityError: expect.stringContaining('可用状态未知') })
    expect(isolated.assets.find((entry) => entry.asset.id === 'improve-writing')).toMatchObject({ asset: { enabled: true } })
    await expect(setSkillEnabledOverride('local', true)).rejects.toThrow('skill_enablement_entry_invalid')
    await setSkillEnabledOverride('improve-writing', false)
    expect(JSON.parse(await fs.readFile(enablementPath, 'utf8')).skills).toEqual({ local: damaged, 'improve-writing': { enabled: false } })
  })

  it('discovers declared bundle skills without reading unrelated app settings and reports unreadable extension registries', async () => {
    const bundle = path.join(fixture, 'bundle')
    await fs.mkdir(path.join(bundle, '.hbs'), { recursive: true })
    await fs.writeFile(path.join(bundle, '.hbs', 'extension.json'), JSON.stringify({ schemaVersion: 1, id: 'skill-bundle', name: 'Skill bundle', version: '1.0.0', contributes: { skills: [{ id: 'bundled', entry: 'SKILL.md', slots: ['chat.composer'] }] } }))
    await fs.writeFile(path.join(bundle, 'SKILL.md'), '# Bundle skill\nUse this exact body.\n')
    const manager = getExtensionManager()
    const installed = await manager.installDirectory(bundle)
    const id = 'extension:skill-bundle:bundled'
    await setSkillEnabledOverride(id, false)
    expect((await includeSkillPresentation(baseInventory())).assets.find((entry) => entry.asset.id === id)?.asset.enabled).toBe(false)
    await manager.setEnabled(installed.id, false)
    await setSkillEnabledOverride(id, true)
    expect((await includeSkillPresentation(baseInventory())).assets.find((entry) => entry.asset.id === id)?.asset.enabled).toBe(false)
    await manager.setEnabled(installed.id, true)

    const settings = path.join(host.appDataDir, 'extensions', 'data', installed.id, 'settings.json')
    await fs.mkdir(path.dirname(settings), { recursive: true })
    await fs.writeFile(settings, '{broken app settings')
    expect((await manager.list()).extensions.find((entry) => entry.id === installed.id)?.diagnostics)
      .toContainEqual(expect.objectContaining({ code: 'settings_unreadable' }))
    const result = await includeSkillPresentation(baseInventory())
    expect(result.errors).toEqual([])
    expect(result.assets.find((entry) => entry.asset.id === id)?.asset).toMatchObject({ enabled: true, metadata: { body: '# Bundle skill\nUse this exact body.\n' } })
    expect(await fs.readFile(settings, 'utf8')).toBe('{broken app settings')

    // Unreadable extension registry leaves base inventory intact
    const registry = path.join(host.appDataDir, 'extensions', 'registry.json')
    await fs.writeFile(registry, '{broken registry')
    const degraded = await includeSkillPresentation(baseInventory())
    expect(degraded.assets.find((entry) => entry.asset.id === localEntry.asset.id)).toBeDefined()
    expect(degraded.assets.some((entry) => entry.scope === 'system')).toBe(true)
    expect(degraded.errors.some((entry) => entry.manifestPath === registry)).toBe(true)
    expect(await fs.readFile(registry, 'utf8')).toBe('{broken registry')
  })
})
