// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import path from 'node:path'

import Database from 'better-sqlite3'
import { describe, expect, it, vi } from 'vitest'

vi.mock('electron', async () => (
  await import('../../../test-support/electron-mock')
).createElectronMock().electronMock)

vi.mock('../../tools/programmatic/programmatic-runtime', () => ({ runProgrammaticCode: vi.fn() }))
vi.mock('../../extensions/builtin-module-manager', async (original) => ({
  ...await original<typeof import('../../extensions/builtin-module-manager')>(),
  isBuiltinModuleEnabled: () => false,
}))
vi.mock('../../tools/permissions/session-security-instance', async () => (
  await import('../../tools/permissions/test-support/session-security-instance-stub')
).sessionSecurityInstanceModuleStub)

import {
  assertObjectJsonSchema,
  createHarnessCore,
  validateToolArguments,
  type HarnessModelRequest,
  type JsonObject,
} from '@hongbaoshu/harness-core'
import { createBuiltinCapability } from '@shared/runtime/runtimeCapabilityRegistry'

import { revokeMainSessionRuntimeAuthority } from '../../persistence/session-runtime-authority-lifecycle'
import { runProgrammaticCode } from '../../tools/programmatic/programmatic-runtime'
import { createHbsHarnessProgrammaticToolBinding } from './hbs-harness-workspace-runtime-tools'
import {
  useWorkspaceRuntimeToolsHarness,
  type RuntimeExecutionRecordInput,
} from './test-support/workspace-runtime-tools-harness'

describe('HBS Harness Core workspace file tools', () => {
  const harness = useWorkspaceRuntimeToolsHarness()

  it('runs a patch through admitted child tools and reports partial failure without overwriting or stopping the model', async () => {
    const { observer } = harness.createDurableObserver()
    fs.writeFileSync(path.join(harness.workspaceRoot, 'existing.txt'), 'original')
    const leaf = harness.createBinding(['file_read', 'file_write', 'file_edit'], undefined, {
      resolveDurableExecutionObserver: () => observer,
    }).binding
    const binding = createHbsHarnessProgrammaticToolBinding(leaf)
    let samples = 0
    const core = createHarnessCore({
      compactor: null,
      resolveTools: binding.resolveTools,
      model: { async *stream(request) {
        if (++samples === 1) {
          const args = {
            patch: [
              '*** Begin Patch', '*** Add File: created.txt', '+created',
              '*** Update File: created.txt', '-created', '+updated', '@@', '+appended',
              '*** Add File: existing.txt', '+overwrite', '*** Add File: skipped.txt', '+skip', '*** End Patch',
            ].join('\n'),
          }
          yield { type: 'tool_call', call: { id: 'patch-composition', name: 'apply_patch', arguments: args, argumentsJson: JSON.stringify(args) } }
          yield { type: 'done', finishReason: 'tool_calls' }
        } else {
          expect(request.messages.find(message => message.toolResult?.callId === 'patch-composition')?.toolResult?.status).toBe('failed')
          expect(fs.existsSync(path.join(harness.workspaceRoot, 'created.txt')), JSON.stringify(request.messages.filter(message => message.toolResult))).toBe(true)
          yield { type: 'text_delta', delta: 'The new file was created; the existing file was preserved.' }
          yield { type: 'done', finishReason: 'stop' }
        }
      } },
    })
    const { events } = await harness.runCoreTurn(core, 'Apply the patch')
    expect(events.at(-1)?.type, JSON.stringify(events.at(-1))).toBe('turn_completed')
    expect(samples).toBe(2)
    expect(fs.readFileSync(path.join(harness.workspaceRoot, 'created.txt'), 'utf8')).toBe('updated\nappended\n')
    expect(fs.readFileSync(path.join(harness.workspaceRoot, 'existing.txt'), 'utf8')).toBe('original')
    expect(fs.existsSync(path.join(harness.workspaceRoot, 'skipped.txt'))).toBe(false)
  })

  it('preserves POSIX permissions across edit, write, and apply_patch while stripping setuid and keeping .hongbaoshu memory 0600', async () => {
    const { installPosixModeTestHarness } = await import('../../sandbox/filesystem/test-support/posix-mode-test-harness')
    const posix = installPosixModeTestHarness(0o022)
    const { observer } = harness.createDurableObserver()

    const tsconfigPath = path.join(harness.workspaceRoot, 'tsconfig.json')
    const deployScriptPath = path.join(harness.workspaceRoot, 'deploy.sh')
    const secretEnvPath = path.join(harness.workspaceRoot, 'secret.env')
    const readonlyCfgPath = path.join(harness.workspaceRoot, 'readonly.json')
    const suidScriptPath = path.join(harness.workspaceRoot, 'suid-hook.sh')
    const notebookPath = path.join(harness.workspaceRoot, 'analysis.ipynb')

    fs.writeFileSync(tsconfigPath, '{\n  "compilerOptions": {\n    "strict": false\n  }\n}\n')
    posix.setMode(tsconfigPath, 0o644)
    fs.writeFileSync(deployScriptPath, '#!/bin/sh\necho "deploy v1"\n')
    posix.setMode(deployScriptPath, 0o755)
    fs.writeFileSync(secretEnvPath, 'API_TOKEN=old\n')
    posix.setMode(secretEnvPath, 0o600)
    fs.writeFileSync(readonlyCfgPath, '{"frozen":false}\n')
    posix.setMode(readonlyCfgPath, 0o444)
    fs.writeFileSync(suidScriptPath, '#!/bin/sh\necho "suid v1"\n')
    posix.setMode(suidScriptPath, 0o4755)
    fs.writeFileSync(notebookPath, JSON.stringify({
      nbformat: 4, nbformat_minor: 5, metadata: {},
      cells: [{ id: 'cell-1', cell_type: 'code', metadata: {}, source: ['x = 1\n'], outputs: [], execution_count: null }],
    }, null, 2) + '\n')
    posix.setMode(notebookPath, 0o640)

    const leaf = harness.createBinding(['file_read', 'file_write', 'file_edit'], undefined, {
      resolveDurableExecutionObserver: () => observer,
    }).binding
    const binding = createHbsHarnessProgrammaticToolBinding(leaf)

    let turnStep = 0
    const core = createHarnessCore({
      compactor: null,
      resolveTools: binding.resolveTools,
      model: { async *stream(request) {
        turnStep += 1
        if (turnStep === 1) {
          const readTsconfig = { path: 'tsconfig.json' }
          yield { type: 'tool_call', call: { id: 'call-read-tsconfig', name: 'read', arguments: readTsconfig, argumentsJson: JSON.stringify(readTsconfig) } }
          yield { type: 'done', finishReason: 'tool_calls' }
        } else if (turnStep === 2) {
          const editCall = { path: 'tsconfig.json', edits: [{ old_string: '"strict": false', new_string: '"strict": true' }] }
          const writeExecCall = { path: 'deploy.sh', content: '#!/bin/sh\necho "deploy v2"\n' }
          const patchCall = {
            patch: [
              '*** Begin Patch',
              '*** Update File: secret.env', '@@', '-API_TOKEN=old', '+API_TOKEN=rotated',
              '*** Update File: readonly.json', '@@', '-{"frozen":false}', '+{"frozen":true}',
              '*** Update File: suid-hook.sh', '@@', '-echo "suid v1"', '+echo "suid v2"',
              '*** Add File: src/LeadForm.tsx', '+export function LeadForm() { return null }',
              '*** Update File: analysis.ipynb', '@@', '-        "x = 1\\n"', '+        "x = 42\\n"',
              '*** End Patch',
            ].join('\n'),
          }
          for (const [id, name, args] of [
            ['call-edit-tsconfig', 'edit', editCall],
            ['call-write-deploy', 'write', writeExecCall],
            ['call-apply-patch', 'apply_patch', patchCall],
          ] as const) {
            yield { type: 'tool_call', call: { id, name, arguments: args, argumentsJson: JSON.stringify(args) } }
          }
          yield { type: 'done', finishReason: 'tool_calls' }
        } else {
          for (const callId of ['call-edit-tsconfig', 'call-write-deploy', 'call-apply-patch']) {
            const msg = request.messages.find(m => m.toolResult?.callId === callId)
            expect(msg?.toolResult?.status, `${callId}:${JSON.stringify(msg)}`).toBe('completed')
          }
          yield { type: 'text_delta', delta: 'All tool mutations completed.' }
          yield { type: 'done', finishReason: 'stop' }
        }
      } },
    })

    const { events } = await harness.runCoreTurn(core, 'Update project files')
    expect(events.at(-1)?.type, JSON.stringify(events.at(-1))).toBe('turn_completed')
    expect(JSON.parse(fs.readFileSync(tsconfigPath, 'utf8'))).toEqual({ compilerOptions: { strict: true } })
    expect(posix.readMode(tsconfigPath)).toBe(0o644)
    expect(posix.readMode(deployScriptPath)).toBe(0o755)
    expect(posix.readMode(secretEnvPath)).toBe(0o600)
    expect(posix.readMode(readonlyCfgPath)).toBe(0o444)
    expect(posix.readMode(suidScriptPath)).toBe(0o755)
    expect(posix.readMode(notebookPath)).toBe(0o640)
    expect(posix.readMode(path.join(harness.workspaceRoot, 'src', 'LeadForm.tsx'))).toBe(0o644)
    const hostCtx = harness.executionContext('workspace-write')
    const memTarget = harness.installedFilesystemAuthority!.resolvePathWithinToolExecutionContext(hostCtx, '.hongbaoshu/memory/MEMORY.md', 'write')
    harness.installedFilesystemAuthority!.writeHostAuthorizedFile({
      context: hostCtx, target: memTarget, expectedIdentity: null, content: 'Remember project convention\n',
    })
    expect(posix.readMode(path.join(harness.workspaceRoot, '.hongbaoshu', 'memory', 'MEMORY.md'))).toBe(0o600)
    expect(posix.readMode(path.join(harness.workspaceRoot, '.hongbaoshu'))).toBe(0o700)
  })

  it('admits a new independent write after production startup drains a slow final batch, without replaying old work', async () => {
    const database = new Database(':memory:')
    const appDatabase = await import('../../persistence/database/app-database')
    vi.spyOn(appDatabase, 'getDb').mockReturnValue(database)
    const { createRuntimeDurableExecutionStore } = await import('../runtime-control/runtime-durable-execution-store')
    const {
      initializeRuntimeDurableExecutionControlPlane,
      resolveMainHostDurableExecutionObserver,
      shutdownRuntimeDurableExecutionControlPlane,
    } = await import('../runtime-control/runtime-durable-execution-control-plane')
    shutdownRuntimeDurableExecutionControlPlane()
    const store = createRuntimeDurableExecutionStore(database)
    const invocationId = '1'.repeat(64)
    store.admit({
      invocationId,
      intentDigest: 'a'.repeat(64),
      capabilityDigest: 'b'.repeat(64),
      workspaceDigest: 'c'.repeat(64),
      capabilityId: 'builtin:file_write:v1',
      capabilityName: 'file_write',
      sessionId: 'old-session',
      observedAt: '2026-10-20T00:00:00.000Z',
    })
    let first = true
    const ledger = {
      appendRuntimeDurableExecutionRecord: vi.fn(() => {
        if (first) { first = false; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2_100) }
        return { accepted: [{}], duplicates: [], denied: [], skipped: [] }
      }),
    }
    try {
      expect(await initializeRuntimeDurableExecutionControlPlane({ ledger })).toEqual({ status: 'ready', recovered: 1, projected: 2 })
      const binding = harness.createBinding(['file_write'], undefined, { resolveDurableExecutionObserver: resolveMainHostDurableExecutionObserver }).binding
      const result = await (await harness.resolveTool(binding, 'write')).execute(harness.toolExecutionContext(
        { path: 'independent.txt', content: 'new independent work' },
        { callId: 'new-independent-write' },
      ))
      expect(result.status).toBe('completed')
      expect(fs.readFileSync(path.join(harness.workspaceRoot, 'independent.txt'), 'utf8')).toBe('new independent work')
      expect(store.get(invocationId)).toMatchObject({ state: 'unknown', version: 2 })
      expect(store.listPendingOutbox(1)).toEqual([])
    } finally { shutdownRuntimeDurableExecutionControlPlane(); database.close() }
  })

  it('retains a complete 17 MiB file read through Host snapshots and versioned tail reads without secondary truncation', async () => {
    const markdown = 'x'.repeat(17 * 1024 * 1024) + 'END_TAIL'
    const filename = path.join(harness.workspaceRoot, 'large.txt')
    fs.writeFileSync(filename, markdown)
    const record = vi.fn((_entry: RuntimeExecutionRecordInput) => ({ append: { state: 'accepted' as const } }))
    const native = harness.createBinding(['file_read'], undefined, { recordRuntimeCapabilityExecution: record }).binding
    const direct = await (await harness.resolveTool(native, 'read')).execute(harness.toolExecutionContext({ path: 'large.txt' }))
    expect(direct.status).toBe('completed')
    const disclosed = direct.metadata?.hbsProgramData as { content: string; truncated: boolean; sourceVersion: string }
    expect(disclosed.truncated).toBe(false)
    expect(disclosed.content === markdown).toBe(true)
    expect(disclosed.sourceVersion).toEqual(expect.any(String))
    const ownerData = record.mock.calls[0][0].result.output as { data: { content: string; truncated: boolean } }
    expect(ownerData.data.content === markdown).toBe(true)
    expect(ownerData.data.truncated).toBe(false)
    vi.mocked(runProgrammaticCode).mockImplementation(async input => {
      const result = await input.executeTool('read', { path: 'large.txt' }, input.signal, 'hbs') as { data: { content: string }; resultRef: string }
      expect(result.data.content === disclosed.content).toBe(true)
      const retained = await input.executeTool('read', { resultRef: result.resultRef }, input.signal, 'results') as typeof result
      expect(retained.data.content === disclosed.content).toBe(true)
      const tail = await input.executeTool(
        'read',
        { path: 'large.txt', source_version: disclosed.sourceVersion, offset: 1, limit: 1, column_offset: markdown.length - 7, column_limit: 8 },
        input.signal,
        'hbs',
      ) as { data: { content: string } }
      expect(tail.data.content).toContain('END_TAIL')
      return { status: 'completed', value: 'END_TAIL', logs: [], pendingCalls: 0 }
    })
    let samples = 0
    const binding = createHbsHarnessProgrammaticToolBinding(native)
    const core = createHarnessCore({
      resolveTools: binding.resolveTools,
      compactor: null,
      model: { async *stream(request) {
        if (++samples === 1) yield { type: 'tool_call', call: { id: 'large-read', name: 'run_tool_script', arguments: { code: 'inspect' }, argumentsJson: '{"code":"inspect"}' } }
        else expect(request.messages.find(message => message.toolResult?.callId === 'large-read')?.toolResult?.status).toBe('completed')
        yield { type: 'done', finishReason: samples === 1 ? 'tool_calls' : 'stop' }
      } },
    })
    const { terminal } = await harness.runCoreTurn(core, 'Read the complete file')
    expect(samples).toBe(2)
    expect(terminal).toBe('turn_completed')
    expect(fs.readFileSync(filename, 'utf8')).toBe(markdown)
  }, 30_000)

  it('provides file business values directly to a program without peeling envelopes', async () => {
    fs.writeFileSync(path.join(harness.workspaceRoot, 'notes.txt'), 'alpha beta\n', 'utf8')
    vi.mocked(runProgrammaticCode).mockImplementation(async input => {
      const entries = await input.executeTool('search', { query: 'read' }, input.signal, 'catalog')
      expect(entries).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'read', concurrency: 'parallel_safe' })]))
      expect(await input.executeTool('search', { query: 'read edit glob missing' }, input.signal, 'catalog'))
        .toEqual(expect.arrayContaining([expect.objectContaining({ name: 'read' })]))
      expect(await input.executeTool('search', { query: 'qzxwvvnonexistent' }, input.signal, 'catalog')).toEqual([])
      const spec = await input.executeTool('get', { name: 'read' }, input.signal, 'catalog')
      expect(spec).toMatchObject({ name: 'read', outputDescription: expect.stringContaining('data.content') })
      const result = await input.executeTool('read', { path: 'notes.txt' }, input.signal, 'hbs') as { data: { content: string }; resultRef: string }
      expect(result.data).toMatchObject({ content: 'alpha beta\n' })
      expect(result.data).not.toHaveProperty('runtimeTrace')
      expect(result.data).not.toHaveProperty('toolName')
      expect(await input.executeTool('read', { resultRef: result.resultRef }, input.signal, 'results')).toEqual(result)
      return { status: 'completed', value: { text: result.data.content }, logs: [], pendingCalls: 0 }
    })
    const binding = createHbsHarnessProgrammaticToolBinding(harness.createBinding(['file_read']).binding)
    let requests = 0
    const core = createHarnessCore({
      resolveTools: binding.resolveTools,
      model: { async *stream() {
        if (++requests === 1) {
          yield { type: 'tool_call', call: { id: 'read-program', name: 'run_tool_script', arguments: { code: 'read' }, argumentsJson: '{"code":"read"}' } }
          yield { type: 'done', finishReason: 'tool_calls' }
        } else yield { type: 'done' }
      } },
    })
    await harness.runCoreTurn(core, 'Read and summarize.')
    const result = (await core.getSession(harness.sessionId))!.messages.find(message => message.toolResult?.callId === 'read-program')!
    expect(result.content).toEqual([{ type: 'text', text: JSON.stringify({ value: { text: 'alpha beta\n' }, logs: [], summary: { total: 1, completed: 1, failed: 0, indeterminate: 0, cancelled: 0 } }) }])
    expect(requests).toBe(2)
  })

  it.each(['absolute', 'parent-relative'] as const)('writes and edits outside the project with full access (%s)', async pathKind => {
    const outside = harness.createWorkspace()
    const target = path.join(outside, 'nested', 'notes.txt')
    const requested = pathKind === 'absolute' ? target : path.relative(harness.workspaceRoot, target)
    const { observer } = harness.createDurableObserver()
    const { binding } = harness.createBinding(['file_read', 'file_write', 'file_edit'], undefined, {
      profileId: ':danger-full-access', resolveDurableExecutionObserver: () => observer,
    })
    const write = await (await harness.resolveTool(binding, 'write')).execute(harness.toolExecutionContext({ path: requested, content: 'outside alpha' }, { callId: 'external-create' }))
    expect(write.status, JSON.stringify(write)).toBe('completed')
    const read = await (await harness.resolveTool(binding, 'read')).execute(harness.toolExecutionContext({ path: target }, { callId: 'external-observe' }))
    expect(read.status, JSON.stringify(read)).toBe('completed')
    const edit = await (await harness.resolveTool(binding, 'edit')).execute(harness.toolExecutionContext({ path: requested, edits: [{ old_string: 'alpha', new_string: 'beta' }] }, { callId: 'external-edit' }))
    expect(edit.status, JSON.stringify(edit)).toBe('completed')
    expect(fs.readFileSync(target, 'utf8')).toBe('outside beta')
    expect(fs.readdirSync(path.dirname(target))).toEqual(['notes.txt'])
  })

  it('deep-captures admission and executes file_read through the canonical Host dispatcher', async () => {
    fs.writeFileSync(path.join(harness.workspaceRoot, 'notes.txt'), 'alpha\nbeta\n', 'utf8')
    const { binding, capabilities } = harness.createBinding(['file_read'])
    capabilities[0]!.enabled = false
    capabilities[0]!.audit.executable = false
    const result = await (await harness.resolveTool(binding, 'read')).execute(harness.toolExecutionContext({ path: 'notes.txt' }))
    expect(result.status).toBe('completed')
    expect(harness.authorityPathResolutionCount).toBeGreaterThan(0)
    const text = result.content.find((part) => part.type === 'text')?.text
    expect(text).toBeTypeOf('string')
    expect(text).toContain('alpha')
  })

  it('delivers compact edit receipts and actionable failures while retaining the UI diff', async () => {
    const { observer } = harness.createDurableObserver()
    const { binding } = harness.createBinding(['file_write', 'file_edit'], undefined, { resolveDurableExecutionObserver: () => observer })
    const write = await harness.resolveTool(binding, 'write')
    const edit = await harness.resolveTool(binding, 'edit')
    await write.execute(harness.toolExecutionContext({ path: 'receipt.txt', content: 'alpha beta beta' }, { callId: 'receipt-create' }))
    const failed = await edit.execute(harness.toolExecutionContext({ path: 'receipt.txt', edits: [{ old_string: 'beta', new_string: 'gamma' }] }, { callId: 'receipt-fail' }))
    expect(failed.status).toBe('failed')
    expect(failed.metadata?.hbsProgramData, JSON.stringify(failed)).toMatchObject({ reasonCode: 'multiple_matches', details: { editIndex: 0, matchCount: 2 } })
    expect(JSON.stringify(failed.content)).toContain('surrounding context')
    const done = await edit.execute(harness.toolExecutionContext({
      path: 'receipt.txt',
      edits: [{ old_string: 'alpha', new_string: 'first' }, { old_string: 'beta', new_string: 'gamma', replace_all: true }],
    }, { callId: 'receipt-success' }))
    expect(done.status).toBe('completed')
    expect(done.metadata?.hbsProgramData).toMatchObject({
      editCount: 2, matchCount: 3, replaced: 3, verified: true,
      edits: [{ index: 0, matchCount: 1, replaced: 1 }, { index: 1, matchCount: 2, replaced: 2 }],
    })
    expect(JSON.stringify(done.content)).not.toContain('first gamma gamma')
    expect(JSON.stringify(done.metadata?.hbsProgramData)).not.toContain('frozenDiff')
    expect(JSON.stringify(done.metadata?.hbsToolCallDisplay)).toContain('frozenDiff')
    expect(fs.readFileSync(path.join(harness.workspaceRoot, 'receipt.txt'), 'utf8')).toBe('first gamma gamma')
    expect(harness.authorityWriteCount).toBe(2)
  })

  it('discloses full Unicode long lines and pages explicit version-bound column windows while rejecting a changed file', async () => {
    const target = path.join(harness.workspaceRoot, 'long-line.txt')
    fs.writeFileSync(target, '😀'.repeat(4500) + '目标\nsecond line')
    const read = await harness.resolveTool(harness.createBinding(['file_read']).binding, 'read')
    assertObjectJsonSchema(read.inputSchema)
    const first = await read.execute(harness.toolExecutionContext({ path: 'long-line.txt', offset: 1, limit: 1 }, { callId: 'long-read' }))
    const data = first.metadata?.hbsProgramData as { content: string; sourceVersion: string }
    expect(data.content).toBe('1: ' + '😀'.repeat(4500) + '目标')
    expect(data).not.toHaveProperty('lines')
    let next: JsonObject = { path: 'long-line.txt', offset: 1, limit: 1, column_offset: 1, column_limit: 2000, source_version: data.sourceVersion }
    let joined = ''
    while (next) {
      expect(validateToolArguments(read.inputSchema, next).valid).toBe(true)
      const part = await read.execute(harness.toolExecutionContext(next, { callId: 'column-' + next.column_offset }))
      expect(part.status, JSON.stringify(part)).toBe('completed')
      const value = part.metadata?.hbsProgramData as { content: string; nextRead?: JsonObject; nextColumn?: number }
      joined += value.content.replace(/^1: /, '')
      if (!value.nextColumn) break
      next = value.nextRead!
    }
    expect(joined).toBe('😀'.repeat(4500) + '目标')
    expect(joined).not.toContain('\uFFFD')
    fs.writeFileSync(target, 'a different version')
    const changed = await read.execute(harness.toolExecutionContext({
      path: 'long-line.txt', offset: 1, limit: 1, column_offset: 1, column_limit: 2000, source_version: data.sourceVersion,
    }, { callId: 'changed-read' }))
    expect(changed.status).toBe('failed')
    expect(JSON.stringify(changed.content)).toContain('workspace_file_source_version_changed')
    expect(first.metadata?.hbsProgramData).toBe(data)
  })

  it('discloses complete multi-thousand-line Unicode files and supports version-bound line windows', async () => {
    const original = Array.from({ length: 10000 }, (_, index) => `😀${index}中文`).join('\n')
    fs.writeFileSync(path.join(harness.workspaceRoot, 'middle.txt'), original)
    const read = await harness.resolveTool(harness.createBinding(['file_read']).binding, 'read')
    assertObjectJsonSchema(read.inputSchema)
    const first = await read.execute(harness.toolExecutionContext({ path: 'middle.txt' }, { callId: 'full-middle' }))
    const data = first.metadata?.hbsProgramData as { content: string; sourceVersion: string; truncated: boolean }
    expect(data).toMatchObject({ hostReadMode: 'full', truncated: false })
    expect(data.content).toBe(original)
    expect(data.content).toContain('😀4999中文')
    expect(data.content).not.toMatch(/[\uD800-\uDFFF]/u)
    const part = await read.execute(harness.toolExecutionContext({ path: 'middle.txt', offset: 5000, limit: 1, source_version: data.sourceVersion }, { callId: 'read-middle' }))
    expect(part.metadata?.hbsProgramData).toMatchObject({ content: '5000: 😀4999中文', sourceVersion: data.sourceVersion, hostReadMode: 'partial' })
    expect(fs.readFileSync(path.join(harness.workspaceRoot, 'middle.txt'), 'utf8')).toBe(original)
  })

  it.each([false, true])('completes an existing-file write without requiring a full read (partial read: %s)', async partialRead => {
    const target = path.join(harness.workspaceRoot, 'observed-window.txt')
    fs.writeFileSync(target, Array.from({ length: 61 }, (_, index) => `line ${index}`).join('\n'))
    const { observer } = harness.createDurableObserver()
    const { binding } = harness.createBinding(['file_read', 'file_write'], undefined, { resolveDurableExecutionObserver: () => observer })
    let step = 0
    const requests: HarnessModelRequest[] = []
    const core = createHarnessCore({
      resolveTools: binding.resolveTools,
      model: { async *stream(request) {
        requests.push(request)
        ++step
        if (step === (partialRead ? 3 : 2)) { yield { type: 'text_delta', delta: 'The file was saved.' }; yield { type: 'done' }; return }
        const isRead = partialRead && step === 1
        const args: JsonObject = isRead ? { path: 'observed-window.txt', offset: 2, limit: 1 } : { path: 'observed-window.txt', content: 'replacement' }
        yield { type: 'tool_call', call: { id: `window-step-${step}`, name: isRead ? 'read' : 'write', arguments: args, argumentsJson: JSON.stringify(args) } }
        yield { type: 'done', finishReason: 'tool_calls' }
      } },
    })
    const { terminal } = await harness.runCoreTurn(core, 'Replace the observed file.')
    expect(terminal).toBe('turn_completed')
    expect(step).toBe(partialRead ? 3 : 2)
    const results = requests.at(-1)!.messages.filter(message => message.toolResult)
    expect(results).toHaveLength(partialRead ? 2 : 1)
    expect(results.every(message => message.toolResult?.status === 'completed')).toBe(true)
    if (partialRead) expect(JSON.stringify(results[0]!.content)).toContain('partial')
    expect(harness.authorityWriteCount).toBe(1)
    expect(fs.readFileSync(target, 'utf8')).toBe('replacement')
  })

  it('delivers a real edit failure to the next model step and permits a corrected edit in the same turn', async () => {
    fs.writeFileSync(path.join(harness.workspaceRoot, 'correctable.txt'), 'alpha beta beta')
    const { observer } = harness.createDurableObserver()
    const { binding } = harness.createBinding(['file_read', 'file_edit'], undefined, { resolveDurableExecutionObserver: () => observer })
    let step = 0
    const core = createHarnessCore({
      resolveTools: binding.resolveTools,
      model: { async *stream(request) {
        ++step
        if (step === 4) { yield { type: 'text_delta', delta: 'The corrected edit was saved.' }; yield { type: 'done' }; return }
        if (step === 3) {
          const failed = request.messages.find(message => message.toolResult?.callId === 'ambiguous-edit')!
          expect(failed.toolResult?.status).toBe('failed')
          expect(JSON.stringify(failed.content)).toContain('multiple_matches')
          expect(JSON.stringify(failed.content)).toContain('matchCount')
        }
        const args: JsonObject = step === 1 ? { path: 'correctable.txt' }
          : { path: 'correctable.txt', edits: [{ old_string: step === 2 ? 'beta' : 'alpha beta', new_string: 'alpha gamma' }] }
        yield { type: 'tool_call', call: { id: step === 1 ? 'read-current' : step === 2 ? 'ambiguous-edit' : 'corrected-edit', name: step === 1 ? 'read' : 'edit', arguments: args, argumentsJson: JSON.stringify(args) } }
        yield { type: 'done', finishReason: 'tool_calls' }
      } },
    })
    const { terminal } = await harness.runCoreTurn(core, 'Change the first beta.')
    expect(terminal).toBe('turn_completed')
    expect(step).toBe(4)
    expect(harness.authorityWriteCount).toBe(1)
    expect(fs.readFileSync(path.join(harness.workspaceRoot, 'correctable.txt'), 'utf8')).toBe('alpha gamma beta')
  })

  it.each([false, true])('writes and replaces large text through the actual Core binding (PTC=%s)', async (programmatic) => {
    const { observer } = harness.createDurableObserver()
    const content = 'a'.repeat(262_145) + '中文😀'
    const replacement = content + ' replacement'
    const target = path.join(harness.workspaceRoot, 'large.txt')
    const leaf = harness.createBinding(['file_write', 'file_read'], undefined, { resolveDurableExecutionObserver: () => observer }).binding
    vi.mocked(runProgrammaticCode).mockImplementation(async input => {
      await expect(input.executeTool('write', { path: 'large.txt', content: 42 }, input.signal, 'hbs')).rejects.toMatchObject({ details: { status: 'failed' } })
      expect(fs.existsSync(target)).toBe(false)
      await input.executeTool('write', { path: 'large.txt', content }, input.signal, 'hbs')
      expect(fs.readFileSync(target, 'utf8')).toBe(content)
      await input.executeTool('read', { path: 'large.txt' }, input.signal, 'hbs')
      await input.executeTool('write', { path: 'large.txt', content: replacement }, input.signal, 'hbs')
      return { status: 'completed', value: 'written', logs: [], pendingCalls: 0 }
    })
    const binding = programmatic ? createHbsHarnessProgrammaticToolBinding(leaf) : leaf
    const requests: HarnessModelRequest[] = []
    const core = createHarnessCore({
      resolveTools: binding.resolveTools,
      config: { context: { defaultContextWindowTokens: 2_000_000 } },
      model: { async *stream(request) {
        requests.push(request)
        const step = requests.length
        if (programmatic && step === 1) {
          yield { type: 'tool_call', call: { id: 'large-program', name: 'run_tool_script', arguments: { code: 'write large text' }, argumentsJson: '{"code":"write large text"}' } }
        } else if (!programmatic && step <= 4) {
          const name = step === 3 ? 'read' : 'write'
          const args: JsonObject = step === 3 ? { path: 'large.txt' } : { path: 'large.txt', content: step === 1 ? 42 : step === 2 ? content : replacement }
          yield { type: 'tool_call', call: { id: `large-${step}`, name, arguments: args, argumentsJson: JSON.stringify(args) } }
        }
        yield { type: 'done' }
      } },
    })
    expect((await harness.runCoreTurn(core, 'Write and replace the file.')).terminal).toBe('turn_completed')
    expect(requests).toHaveLength(programmatic ? 2 : 5)
    if (!programmatic) expect(requests[1]!.messages.find(message => message.role === 'tool')?.toolResult?.status).toBe('failed')
    expect(harness.authorityWriteCount).toBe(2)
    expect(fs.readFileSync(target, 'utf8')).toBe(replacement)
  })

  it('executes write and edit durably while memoizing duplicate Core calls', async () => {
    const { observer } = harness.createDurableObserver()
    const names = ['file_write', 'file_edit'] as const
    const { binding } = harness.createBinding(names, names.map((name) => createBuiltinCapability(name)), { resolveDurableExecutionObserver: () => observer })
    const write = await harness.resolveTool(binding, 'write')
    const writeContext = harness.toolExecutionContext({ path: 'notes.txt', content: 'alpha beta' }, { modelTurn: 1, callId: 'call-write' })

    const firstWrite = await write.execute(writeContext)
    const duplicateCall = await write.execute(writeContext)
    expect(firstWrite).toMatchObject({ status: 'completed' })
    expect(duplicateCall).toBe(firstWrite)
    expect(harness.authorityWriteCount).toBe(1)
    expect(fs.readFileSync(path.join(harness.workspaceRoot, 'notes.txt'), 'utf8')).toBe('alpha beta')

    const edit = await harness.resolveTool(binding, 'edit')
    const editResult = await edit.execute(harness.toolExecutionContext({ path: 'notes.txt', edits: [{ old_string: 'beta', new_string: 'gamma' }] }, { modelTurn: 2, callId: 'call-edit' }))
    expect(editResult).toMatchObject({ status: 'completed' })
    expect(harness.authorityWriteCount).toBe(2)
    expect(fs.readFileSync(path.join(harness.workspaceRoot, 'notes.txt'), 'utf8')).toBe('alpha gamma')
  })

  it('reports an unsupported PDF edit to the model and leaves its original bytes on disk', async () => {
    const target = path.join(harness.workspaceRoot, 'report.pdf')
    const original = Buffer.from('%PDF-1.4\nOriginal title\n%%EOF\n')
    fs.writeFileSync(target, original)
    const { observer } = harness.createDurableObserver()
    const { binding } = harness.createBinding(['file_edit'], undefined, { resolveDurableExecutionObserver: () => observer })
    const requests: HarnessModelRequest[] = []
    const core = createHarnessCore({
      resolveTools: binding.resolveTools,
      model: { async *stream(request) {
        requests.push(request)
        if (requests.length === 1) {
          const args = { path: 'report.pdf', edits: [{ old_string: 'Original title', new_string: 'Longer report title' }] }
          yield { type: 'tool_call', call: { id: 'edit-pdf', name: 'edit', arguments: args, argumentsJson: JSON.stringify(args) } }
          yield { type: 'done', finishReason: 'tool_calls' }
        } else yield { type: 'done' }
      } },
    })
    await harness.runCoreTurn(core, 'Edit the title.')
    const result = requests[1]?.messages.find(message => message.toolResult?.callId === 'edit-pdf')
    expect(result?.toolResult?.status).toBe('failed')
    expect(JSON.stringify(result?.content)).toContain('Cannot edit a PDF as plain text')
    expect(harness.authorityWriteCount).toBe(0)
    expect(fs.readFileSync(target)).toEqual(original)
  })

  it('reports mismatched quotes without a mutation and accepts corrected arguments without another read', async () => {
    fs.writeFileSync(path.join(harness.workspaceRoot, 'quoted.py'), 'name = "original"\n', 'utf8')
    const { observer } = harness.createDurableObserver()
    const { binding } = harness.createBinding(['file_read', 'file_edit'], undefined, { resolveDurableExecutionObserver: () => observer })
    const requests: HarnessModelRequest[] = []
    const observedFiles: string[] = []
    const core = createHarnessCore({
      resolveTools: binding.resolveTools,
      model: { async *stream(request) {
        requests.push(request)
        observedFiles.push(fs.readFileSync(path.join(harness.workspaceRoot, 'quoted.py'), 'utf8'))
        const step = requests.length
        if (step <= 3) {
          const name = step === 1 ? 'read' : 'edit'
          const args: JsonObject = step === 1 ? { path: 'quoted.py' }
            : { path: 'quoted.py', edits: [{ old_string: step === 2 ? '“original”' : '"original"', new_string: '"corrected"' }] }
          yield { type: 'tool_call', call: { id: 'quote-edit-' + step, name, arguments: args, argumentsJson: JSON.stringify(args) } }
          yield { type: 'done', finishReason: 'tool_calls' }
        } else yield { type: 'done' }
      } },
    })
    await harness.runCoreTurn(core, 'Correct the name.')
    expect(requests).toHaveLength(4)
    const failure = requests[2]!.messages.find(message => message.toolResult?.callId === 'quote-edit-2')!
    expect(failure.toolResult?.status).toBe('failed')
    expect(JSON.parse((failure.content[0] as { text: string }).text)).toMatchObject({
      status: 'failed_retryable',
      reason: { code: 'match_not_found', safeSummary: expect.stringContaining('Text to replace was not found') },
      nextAction: { kind: 'retry_different_args' },
    })
    expect(observedFiles[2]).toBe('name = "original"\n')
    expect(observedFiles[3]).toBe('name = "corrected"\n')
    expect(requests[3]!.messages.find(message => message.toolResult?.callId === 'quote-edit-3')?.toolResult?.status).toBe('completed')
  })

  it('applies dependent replacements with one write and leaves the file intact when a later edit fails', async () => {
    const { observer } = harness.createDurableObserver()
    const { binding } = harness.createBinding(['file_write', 'file_edit'], undefined, { resolveDurableExecutionObserver: () => observer })
    const write = await harness.resolveTool(binding, 'write')
    await expect(write.execute(harness.toolExecutionContext({ path: 'notes.txt', content: 'alpha beta beta' }, { modelTurn: 1, callId: 'create-notes' }))).resolves.toMatchObject({ status: 'completed' })

    const edit = await harness.resolveTool(binding, 'edit')
    await expect(edit.execute(harness.toolExecutionContext({
      path: 'notes.txt',
      edits: [{ old_string: 'alpha', new_string: 'first' }, { old_string: 'missing', new_string: 'changed' }],
    }, { modelTurn: 2, callId: 'failed-edits' }))).resolves.toMatchObject({ status: 'failed' })
    expect(harness.authorityWriteCount).toBe(1)
    expect(fs.readFileSync(path.join(harness.workspaceRoot, 'notes.txt'), 'utf8')).toBe('alpha beta beta')

    await expect(edit.execute(harness.toolExecutionContext({
      path: 'notes.txt',
      edits: [{ old_string: 'alpha', new_string: 'first' }, { old_string: 'first', new_string: 'done' }, { old_string: 'beta', new_string: '', replace_all: true }],
    }, { modelTurn: 3, callId: 'successful-edits' }))).resolves.toMatchObject({ status: 'completed' })
    expect(harness.authorityWriteCount).toBe(2)
    expect(fs.readFileSync(path.join(harness.workspaceRoot, 'notes.txt'), 'utf8')).toBe('done  ')
  })

  it.each<Parameters<typeof harness.toolExecutionContext>[0]>([
    { old_string: 'alpha', new_string: 'changed' },
    { edits: [{ oldText: 'alpha', newText: 'changed' }] },
    { edits: [{ old_string: 'alpha', new_string: 'changed' }], replace_all: false },
  ])('rejects retired edit arguments without writing: %j', async (args) => {
    const { observer } = harness.createDurableObserver()
    const { binding } = harness.createBinding(['file_write', 'file_edit'], undefined, { resolveDurableExecutionObserver: () => observer })
    const write = await harness.resolveTool(binding, 'write')
    await expect(write.execute(harness.toolExecutionContext({ path: 'notes.txt', content: 'alpha' }, { modelTurn: 1, callId: 'create-notes' }))).resolves.toMatchObject({ status: 'completed' })
    const edit = await harness.resolveTool(binding, 'edit')
    await expect(edit.execute(harness.toolExecutionContext({ path: 'notes.txt', ...args }, { modelTurn: 2, callId: 'retired-edit' }))).resolves.toMatchObject({ status: 'failed' })
    expect(harness.authorityWriteCount).toBe(1)
    expect(fs.readFileSync(path.join(harness.workspaceRoot, 'notes.txt'), 'utf8')).toBe('alpha')
  })

  it('fails closed across bindings when a recorded result has no raw replay authority', async () => {
    const { observer } = harness.createDurableObserver()
    const request = harness.toolExecutionContext({ path: 'recorded.txt', content: 'exactly once' }, { modelTurn: 1, callId: 'call-recorded-write' })
    const firstBinding = harness.createBinding(['file_write'], [createBuiltinCapability('file_write')], { resolveDurableExecutionObserver: () => observer }).binding
    expect(await (await harness.resolveTool(firstBinding, 'write')).execute(request)).toMatchObject({ status: 'completed' })
    expect(harness.authorityWriteCount).toBe(1)

    const replacementBinding = harness.createBinding(['file_write'], [createBuiltinCapability('file_write')], { resolveDurableExecutionObserver: () => observer }).binding
    const replayWithoutAuthority = await (await harness.resolveTool(replacementBinding, 'write')).execute(request)
    expect(replayWithoutAuthority).toMatchObject({
      status: 'indeterminate',
      retryable: false,
      metadata: { reasonCode: 'hbs_workspace_runtime_tool_durable_result_replay_unavailable' },
    })
    expect(harness.authorityWriteCount).toBe(1)
    expect(fs.readFileSync(path.join(harness.workspaceRoot, 'recorded.txt'), 'utf8')).toBe('exactly once')
  })

  it('settles a committed write when cancellation and generation revocation arrive after effect', async () => {
    const { observer } = harness.createDurableObserver()
    const dispatch = new AbortController()
    const { binding } = harness.createBinding(['file_write'], [createBuiltinCapability('file_write')], {
      dispatchSignal: dispatch.signal, resolveDurableExecutionObserver: () => observer,
    })
    harness.afterAuthorityWrite = () => {
      dispatch.abort()
      revokeMainSessionRuntimeAuthority(harness.sessionId, 'chat_generation_stopped')
    }
    const result = await (await harness.resolveTool(binding, 'write')).execute(harness.toolExecutionContext(
      { path: 'committed.txt', content: 'committed before cancellation' },
      { modelTurn: 1, callId: 'call-commit-then-cancel' },
    ))
    expect(result, JSON.stringify(result)).toMatchObject({ status: 'completed' })
    expect(harness.authorityWriteCount).toBe(1)
    expect(fs.readFileSync(path.join(harness.workspaceRoot, 'committed.txt'), 'utf8')).toBe('committed before cancellation')
  })

  it('fails closed with zero writes when durable mutation observation is unavailable', async () => {
    const { binding } = harness.createBinding(['file_write'])
    const result = await (await harness.resolveTool(binding, 'write')).execute(harness.toolExecutionContext(
      { path: 'must-not-exist.txt', content: 'blocked' },
      { modelTurn: 1, callId: 'call-write-without-observer' },
    ))
    expect(result).toMatchObject({
      status: 'failed',
      retryable: false,
      metadata: { reasonCode: 'hbs_workspace_runtime_tool_durable_observer_unavailable' },
    })
    expect(harness.authorityWriteCount).toBe(0)
    expect(fs.existsSync(path.join(harness.workspaceRoot, 'must-not-exist.txt'))).toBe(false)
  })
})
