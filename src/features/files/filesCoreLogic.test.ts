// SPDX-License-Identifier: MPL-2.0
import { Box3 } from 'three'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { HbsFrontendError, HbsWorkspaceView } from '@hongbaoshu/frontend-api/experimental'
import type { DocumentAnnotationRecord } from '@shared/documents/documentAnnotations'
import { sceneFormat, type ScenePacket } from '@shared/workspace/scenePreview'
import type { WorkspaceFileContent } from '@shared/workspace/workspaceFiles'
import type { Workspace } from '@/store'
import { createAdaptiveMinimapLineVisual, resolveAdaptiveMinimapLayout } from './components/AdaptiveMinimap'
import { resolveInlinePreviewSource, resolvePreviewSourceLabel } from './components/fileViewerFormatting'
import { countMonacoTextLines } from './components/MonacoCodePane'
import { locateFileAnnotationMarkers } from './fileAnnotationAnchors'
import { buildFileAnnotationQuotes } from './fileAnnotationComposer'
import { resolveFileOpenStrategy } from './fileOpenRegistry'
import {
  applyFilesSaveOutcome,
  buildFilesDraftOwnerScope,
  buildOwnedWorkspaceDraftKey,
  createFilesAsyncOperationCoordinator,
  loadPersistedFilesDrafts,
} from './filesDraftLifecycle'
import { FilesDraftStorage } from './filesDraftStorage'
import { MAX_REVEALED_PATH_ATTEMPTS, rememberRevealedPathAttempt } from './filesViewSupport'
import { runFilesWorkspaceConnection } from './filesWorkspaceConnection'
import { disposeScene, loadSceneAsset } from './scene/sceneAsset'

describe('AdaptiveMinimap line projection', () => {
  it('projects only the requested Monaco line', () => {
    expect(createAdaptiveMinimapLineVisual('\tconst answer = 42   ')).toEqual({
      isBlank: false,
      text: '  const answer = 42',
      tone: 'keyword',
    })
  })

  it('bounds a rendered line without materializing the rest of the file', () => {
    const line = createAdaptiveMinimapLineVisual('x'.repeat(100_000))
    expect(line.text).toHaveLength(160)
    expect(line.tone).toBe('default')
  })

  it('preserves blank-line projection', () => {
    expect(createAdaptiveMinimapLineVisual('   ')).toEqual({
      isBlank: true,
      text: '',
      tone: 'default',
    })
  })

  it('keeps a short file at the same thumbnail scale as a filled viewport', () => {
    const short = resolveAdaptiveMinimapLayout(4, 552, 1, 4, 80)
    const full = resolveAdaptiveMinimapLayout(400, 552, 1, 40, 80)
    expect(short.lineBandHeight).toBe(full.lineBandHeight)
    expect(short.drawableHeight).toBe(27)
    expect(short.windowEndLine).toBe(4)
  })
})

describe('file viewer preview boundary', () => {
  const opaquePreviewUrl = 'hbs-media://preview/8091f20b-196e-4d52-a005-41107569c503'

  it.each([
    [{ mimeType: 'image/png', previewContentBase64: 'AA==' }, 'data:image/png;base64,AA=='],
    [{ mimeType: 'image/svg+xml', previewContentBase64: 'PHN2Zy8+' }, 'data:image/svg+xml;base64,PHN2Zy8+'],
    [{ mimeType: 'image/png', previewUrl: opaquePreviewUrl }, opaquePreviewUrl],
    [{ mimeType: 'image/svg+xml', previewUrl: opaquePreviewUrl }, opaquePreviewUrl],
    [{ mimeType: 'application/pdf', previewUrl: opaquePreviewUrl }, opaquePreviewUrl],
    [{ mimeType: 'audio/mpeg', previewUrl: opaquePreviewUrl }, opaquePreviewUrl],
    [{ mimeType: 'video/mp4', previewUrl: opaquePreviewUrl }, opaquePreviewUrl],
  ])('returns a local inline source or an opaque Main-issued URL', (file, expected) => {
    expect(resolveInlinePreviewSource(file)).toBe(expected)
  })

  it('prefers the bounded opaque URL when a transitional payload also carries legacy inline bytes', () => {
    const file = { mimeType: 'image/png', previewUrl: opaquePreviewUrl, previewContentBase64: 'AA==' }
    expect(resolveInlinePreviewSource(file)).toBe(opaquePreviewUrl)
    expect(resolvePreviewSourceLabel(file)).toBe('hbs-media://')
  })

  it('keeps legacy inline bytes usable when no valid opaque URL is available', () => {
    const file = { mimeType: 'application/pdf', previewUrl: 'hbs-media://preview/not-a-token', previewContentBase64: 'JVBERg==' }
    expect(resolveInlinePreviewSource(file)).toBe('data:application/pdf;base64,JVBERg==')
    expect(resolvePreviewSourceLabel(file)).toBe('embedded')
  })

  it.each([
    { mimeType: 'application/pdf', previewUrl: 'https://attacker.example/document.pdf' },
    { mimeType: 'image/png', previewUrl: 'file:///C:/Users/example/secret.png' },
    { mimeType: 'video/mp4', previewUrl: 'hbs-media://local/?path=C%3A%5Csecret.mp4' },
    { mimeType: 'text/html', previewUrl: 'data:text/html;base64,PGgxPmJvb208L2gxPg==' },
    { mimeType: 'text/html', previewContentBase64: 'PGgxPmJvb208L2gxPg==' },
  ])('does not produce an implicit media source during the permission cutover', (file) => {
    expect(resolveInlinePreviewSource(file)).toBeNull()
  })
})

describe('MonacoCodePane text metrics', () => {
  it.each([
    ['', 1],
    ['one', 1],
    ['one\ntwo', 2],
    ['one\r\ntwo\r\n', 3],
    ['one\rtwo', 1],
  ])('counts lines without materializing a line array', (content, expected) => {
    expect(countMonacoTextLines(content)).toBe(expected)
  })

  it('scans a large file in one pass', () => {
    expect(countMonacoTextLines(`${'line\n'.repeat(100_000)}tail`)).toBe(100_001)
  })
})

describe('File annotation original projection', () => {
  const location = { folderPath: 'F:/source', relativePath: 'docs/original.md' }
  const record: DocumentAnnotationRecord = {
    id: 'ann-1',
    documentPath: location.relativePath,
    quote: `  original\r\n${'大段原文'.repeat(300_000)}\r\n`,
    note: `  user note\r\n${'long '.repeat(500_000)}`,
    agentMode: 'on-demand',
    visibility: 'visible',
    createdAt: '2026-09-07',
    updatedAt: '2026-09-07',
  }

  it('preserves complete quote and comment originals beyond the old manifest budget', () => {
    const result = buildFileAnnotationQuotes([record], location)
    expect(result).toEqual([{
      kind: 'quote',
      quote: {
        text: record.quote,
        sourceRole: 'user',
        scope: 'selection',
        sourceLabel: record.documentPath,
        source: { workspacePath: 'F:/source', relativePath: location.relativePath },
        annotation: { id: record.id, note: record.note },
      },
    }])
  })

  it('only locates an actual excerpt and follows a unique moved excerpt', () => {
    const base = { id: 'ann-1', quotePreview: 'needle', notePreview: '', createdAt: '', updatedAt: '', resolved: false, attachmentCount: 0, replyCount: 0 }
    expect(locateFileAnnotationMarkers('new\nheader\nneedle', [{ ...base, selection: { startLine: 1, endLine: 1 } }])).toEqual([{ id: 'ann-1', line: 3, number: 1 }])
    expect(locateFileAnnotationMarkers('gone', [base])).toEqual([])
    expect(locateFileAnnotationMarkers('needle\nneedle', [base])).toEqual([])
  })
})

describe('file open registry media previews', () => {
  const opaquePreviewUrl = 'hbs-media://preview/8091f20b-196e-4d52-a005-41107569c503'

  function createMetadataFile(overrides: Partial<WorkspaceFileContent> = {}): WorkspaceFileContent {
    return {
      path: 'asset.png',
      absolutePath: 'C:\\workspace\\asset.png',
      kind: 'image',
      mimeType: 'image/png',
      extension: '.png',
      content: '',
      byteLength: 1024,
      encoding: '',
      encodingConfidence: 'certain',
      encodingSource: 'empty',
      isText: false,
      isPreviewable: true,
      previewUrl: opaquePreviewUrl,
      readMode: 'metadata',
      fallbackReason: 'too-large',
      ...overrides,
    }
  }

  it.each(['.xlsx', '.xls', '.xlsm', '.ods', '.tsv', '.docx', '.docm', '.pptx', '.pptm'])('uses the readonly Office owner for %s even when the old byte preview is metadata-only', (extension) => {
    const strategy = resolveFileOpenStrategy(createMetadataFile({ path: `office${extension}`, kind: 'binary', extension, isPreviewable: false, previewUrl: undefined, byteLength: 12 * 1024 * 1024, mimeType: 'application/octet-stream' }))
    expect(strategy).toMatchObject({ kind: 'office', viewerId: 'office', capabilities: { supportsInlineView: true, editable: false } })
  })

  it('keeps CSV in its existing table/source viewer while routing TSV to the Host spreadsheet reader', () => {
    const csv = createMetadataFile({ path: 'data.csv', extension: '.csv', kind: 'text', isText: true, mimeType: 'text/csv', content: 'name,note\nA,"one\ntwo"', readMode: 'full' })
    expect(resolveFileOpenStrategy(csv)).toMatchObject({ kind: 'csv', viewerId: 'table' })
    const tsv = { ...csv, path: 'data.tsv', extension: '.tsv', mimeType: 'text/tab-separated-values', content: 'name\tnote\nA\tone,two' }
    expect(resolveFileOpenStrategy(tsv)).toMatchObject({ kind: 'office', viewerId: 'office' })
  })

  it.each([
    [{ kind: 'image' as const, mimeType: 'image/png', extension: '.png' }, 'image', 'image'],
    [{ kind: 'image' as const, mimeType: 'image/svg+xml', extension: '.svg', isText: true }, 'svg', 'svg'],
    [{ kind: 'pdf' as const, mimeType: 'application/pdf', extension: '.pdf' }, 'pdf', 'pdf'],
    [{ kind: 'audio' as const, mimeType: 'audio/mpeg', extension: '.mp3' }, 'audio', 'media'],
    [{ kind: 'video' as const, mimeType: 'video/mp4', extension: '.mp4' }, 'video', 'media'],
  ])('keeps metadata-only %s resources inline when Main issued an opaque URL', (overrides, kind, viewerId) => {
    const strategy = resolveFileOpenStrategy(createMetadataFile(overrides))
    expect(strategy.kind).toBe(kind)
    expect(strategy.viewerId).toBe(viewerId)
    expect(strategy.capabilities.supportsInlineView).toBe(true)
    expect(strategy.capabilities.supportsPreviewMode).toBe(true)
  })

  it('preserves the legacy embedded-preview path', () => {
    const strategy = resolveFileOpenStrategy(createMetadataFile({ previewUrl: undefined, previewContentBase64: 'AA==' }))
    expect(strategy.viewerId).toBe('image')
    expect(strategy.capabilities.supportsInlineView).toBe(true)
  })

  it('keeps large SVG source available through the explicit text strategy', () => {
    const file = createMetadataFile({
      path: 'diagram.svg',
      absolutePath: 'C:\\workspace\\diagram.svg',
      mimeType: 'image/svg+xml',
      extension: '.svg',
      isText: true,
    })
    const strategy = resolveFileOpenStrategy(file, { preferredOpenKind: 'text' })
    expect(strategy.kind).toBe('text')
    expect(strategy.viewerId).toBe('large-text')
  })

  it('falls back when metadata has no preview source', () => {
    const strategy = resolveFileOpenStrategy(createMetadataFile({ previewUrl: undefined, previewContentBase64: undefined }))
    expect(strategy.viewerId).toBe('fallback')
    expect(strategy.capabilities.supportsInlineView).toBe(false)
    expect(strategy.capabilities.supportsPreviewMode).toBe(false)
  })
})

describe('Files draft lifecycle and storage', () => {
  it('keeps failed saves dirty with the submitted content intact', () => {
    const scope = buildFilesDraftOwnerScope({ workspaceId: 'workspace-a', workspacePath: 'D:\\workspace-a', sessionId: 'session-a' })
    const draftKey = buildOwnedWorkspaceDraftKey(scope, 'notes.txt')
    const drafts = { [draftKey]: 'unsaved content' }
    const baselines = { [draftKey]: 'old content' }
    const result = applyFilesSaveOutcome({ succeeded: false, drafts, baselines, draftKey, submittedContent: 'unsaved content', savedContent: 'unsaved content' })
    expect(result.drafts).toBe(drafts)
    expect(result.baselines).toBe(baselines)
    expect(result.drafts[draftKey]).toBe('unsaved content')
  })

  it('does not clear edits typed while an older save was in flight', () => {
    const scope = buildFilesDraftOwnerScope({ workspaceId: 'a', workspacePath: '/a', sessionId: 's' })
    const draftKey = buildOwnedWorkspaceDraftKey(scope, 'notes.txt')
    const result = applyFilesSaveOutcome({ succeeded: true, drafts: { [draftKey]: 'newer edit' }, baselines: { [draftKey]: 'old content' }, draftKey, submittedContent: 'submitted edit', savedContent: 'submitted edit' })
    expect(result.baselines[draftKey]).toBe('submitted edit')
    expect(result.drafts[draftKey]).toBe('newer edit')
  })

  it('rejects a late A read after B becomes the active owner', () => {
    const coordinator = createFilesAsyncOperationCoordinator()
    const ownerA = buildFilesDraftOwnerScope({ workspaceId: 'a', workspacePath: '/a', sessionId: 's-a' })
    const ownerB = buildFilesDraftOwnerScope({ workspaceId: 'b', workspacePath: '/b', sessionId: 's-b' })
    coordinator.activateOwner(ownerA)
    const readA = coordinator.begin('file-read', ownerA)
    coordinator.activateOwner(ownerB)
    const readB = coordinator.begin('file-read', ownerB)
    expect(coordinator.isCurrent(readA)).toBe(false)
    expect(coordinator.isCurrent(readB)).toBe(true)
  })

  it('rejects a late A save completion after switching to B', () => {
    const coordinator = createFilesAsyncOperationCoordinator()
    const ownerA = buildFilesDraftOwnerScope({ workspaceId: 'a', workspacePath: '/a', sessionId: 's-a' })
    const ownerB = buildFilesDraftOwnerScope({ workspaceId: 'b', workspacePath: '/b', sessionId: 's-b' })
    coordinator.activateOwner(ownerA)
    const saveA = coordinator.begin('file-write', ownerA)
    coordinator.activateOwner(ownerB)
    expect(coordinator.isCurrent(saveA)).toBe(false)
  })

  it('does not let a read started before save completion overwrite saved file state', () => {
    const coordinator = createFilesAsyncOperationCoordinator()
    const owner = buildFilesDraftOwnerScope({ workspaceId: 'a', workspacePath: '/a', sessionId: 's' })
    coordinator.activateOwner(owner)
    const staleRead = coordinator.begin('file-read', owner)
    const save = coordinator.begin('file-write', owner)
    expect(coordinator.isCurrent(staleRead)).toBe(false)
    expect(coordinator.isCurrent(save)).toBe(true)
  })

  it('imports legacy drafts without crossing workspace or session owners', () => {
    const ownerA = buildFilesDraftOwnerScope({ workspaceId: 'a', workspacePath: 'C:\\Repo', sessionId: 's-a' })
    const ownerB = buildFilesDraftOwnerScope({ workspaceId: 'b', workspacePath: 'C:\\Repo', sessionId: 's-b' })
    const keyA = buildOwnedWorkspaceDraftKey(ownerA, 'draft.txt')
    const keyB = buildOwnedWorkspaceDraftKey(ownerB, 'draft.txt')
    const restored = loadPersistedFilesDrafts({ getItem: () => JSON.stringify({ version: 1, drafts: { [keyA]: 'A', [keyB]: 'B' } }) })
    expect(restored[keyA]).toBe('A')
    expect(restored[keyB]).toBe('B')
    expect(ownerA).not.toBe(ownerB)
  })

  it('persists multi-megabyte drafts independently and reloads the latest values', async () => {
    const records = new Map<string, string>()
    const storage = {
      read: async () => Object.fromEntries(records),
      write: async (changes: ReadonlyMap<string, string | undefined>) => {
        for (const [key, text] of changes) {
          if (text === undefined) records.delete(key)
          else records.set(key, text)
        }
      },
    }
    const owner = new FilesDraftStorage(storage)
    const large = '中'.repeat(3 * 1024 * 1024)
    const writes = [
      owner.update(drafts => ({ ...drafts, first: 'old text' })),
      owner.update(drafts => ({ ...drafts, second: large })),
      owner.update(drafts => ({ ...drafts, first: 'latest text' })),
    ]
    expect(owner.hasUnpersistedDrafts()).toBe(true)
    await expect(owner.canLeaveDraft('first')).resolves.toBe(true)
    await expect(owner.canLeaveDraft('second')).resolves.toBe(true)
    await Promise.all(writes)
    expect(owner.hasUnpersistedDrafts()).toBe(false)
    const restarted = new FilesDraftStorage(storage)
    await restarted.load()
    expect(restarted.snapshot().drafts).toEqual({ first: 'latest text', second: large })
    expect(restarted.hasUnpersistedDrafts()).toBe(false)
    await restarted.update(({ second: _saved, ...drafts }) => drafts)
    expect(records.has('second')).toBe(false)
    expect(records.get('first')).toBe('latest text')
  })

  it('keeps a failed file draft in memory and persists edits to another file', async () => {
    const records = new Map<string, string>()
    let fail = true
    const owner = new FilesDraftStorage({
      read: async () => ({}),
      write: async changes => {
        if (fail && changes.has('first')) throw new Error('storage full')
        for (const [key, value] of changes) if (value !== undefined) records.set(key, value)
      },
    })
    await owner.update(drafts => ({ ...drafts, first: 'unsaved' }))
    await owner.update(drafts => ({ ...drafts, second: 'persisted' }))
    expect(owner.snapshot()).toEqual({ drafts: { first: 'unsaved', second: 'persisted' }, unavailable: true })
    expect(owner.hasUnpersistedDrafts()).toBe(true)
    await expect(owner.canLeaveDraft('first')).resolves.toBe(false)
    await expect(owner.canLeaveDraft('second')).resolves.toBe(true)
    expect([...records]).toEqual([['second', 'persisted']])
    fail = false
    await owner.update(drafts => ({ ...drafts, first: 'retry with another edit' }))
    expect(records.get('first')).toBe('retry with another edit')
    expect(owner.snapshot().unavailable).toBe(false)
  })
})

describe('Files view bounded reveal attempts and workspace connection', () => {
  it('retains only recent paths while suppressing repeated attempts', () => {
    const attempts = new Set<string>()
    for (let index = 0; index < MAX_REVEALED_PATH_ATTEMPTS; index += 1) {
      expect(rememberRevealedPathAttempt(attempts, `path-${index}`)).toBe(true)
    }
    expect(rememberRevealedPathAttempt(attempts, 'path-0')).toBe(false)
    expect(rememberRevealedPathAttempt(attempts, 'path-overflow')).toBe(true)
    expect(attempts.size).toBe(MAX_REVEALED_PATH_ATTEMPTS)
    expect(rememberRevealedPathAttempt(attempts, 'path-0')).toBe(false)
    expect(rememberRevealedPathAttempt(attempts, 'path-1')).toBe(true)
  })

  const publicWorkspace: HbsWorkspaceView = Object.freeze({
    id: 'workspace-1', name: 'Project One', path: 'D:\\Project One', kind: 'main', availability: 'available',
  })
  const workspace: Workspace = Object.freeze({
    id: publicWorkspace.id, name: publicWorkspace.name, path: publicWorkspace.path, branch: 'main', isGitRepo: false,
  })
  const error: HbsFrontendError = Object.freeze({
    code: 'unavailable', message: 'The workspace could not be opened.', retryable: true,
  })

  it('reports an unavailable registration capability without activating', async () => {
    const switchWorkspace = vi.fn()
    await expect(runFilesWorkspaceConnection({
      pending: { current: false }, pickAndRegister: null, readWorkspaces: () => [workspace], switchWorkspace,
    })).resolves.toEqual({ status: 'unavailable' })
    expect(switchWorkspace).not.toHaveBeenCalled()
  })

  it('keeps picker cancellation silent and does not activate', async () => {
    const switchWorkspace = vi.fn()
    await expect(runFilesWorkspaceConnection({
      pending: { current: false },
      pickAndRegister: vi.fn().mockResolvedValue({ ok: true, value: { status: 'cancelled' } }),
      readWorkspaces: () => [workspace],
      switchWorkspace,
    })).resolves.toEqual({ status: 'cancelled' })
    expect(switchWorkspace).not.toHaveBeenCalled()
  })

  it('resolves the public id before switching the existing Files browsing surface', async () => {
    const switchWorkspace = vi.fn().mockResolvedValue({ committed: true, workspace })
    await expect(runFilesWorkspaceConnection({
      pending: { current: false },
      pickAndRegister: vi.fn().mockResolvedValue({ ok: true, value: { status: 'registered', workspace: publicWorkspace } }),
      readWorkspaces: () => [workspace],
      switchWorkspace,
    })).resolves.toEqual({ status: 'activated', workspace })
    expect(switchWorkspace).toHaveBeenCalledWith(workspace, [workspace])
  })

  it('preserves safe registration failures from the public client', async () => {
    await expect(runFilesWorkspaceConnection({
      pending: { current: false },
      pickAndRegister: vi.fn().mockResolvedValue({ ok: false, error }),
      readWorkspaces: () => [workspace],
      switchWorkspace: vi.fn(),
    })).resolves.toEqual({ status: 'failed', phase: 'registration', error })
  })

  it.each([
    ['registration', true],
    ['activation', false],
  ] as const)('does not expose thrown %s implementation errors', async (phase, pickerThrows) => {
    await expect(runFilesWorkspaceConnection({
      pending: { current: false },
      pickAndRegister: pickerThrows
        ? vi.fn().mockRejectedValue(new Error('private host detail'))
        : vi.fn().mockResolvedValue({ ok: true, value: { status: 'registered', workspace: publicWorkspace } }),
      readWorkspaces: () => [workspace],
      switchWorkspace: pickerThrows
        ? vi.fn()
        : vi.fn().mockRejectedValue(new Error('private store detail')),
    })).resolves.toEqual({ status: 'failed', phase, error: null })
  })

  it('coalesces duplicate clicks and unlocks after the first request finishes', async () => {
    let finishPicker: ((value: { ok: true; value: { status: 'cancelled' } }) => void) | undefined
    const pickAndRegister = vi.fn(() => new Promise<{ ok: true; value: { status: 'cancelled' } }>((resolve) => {
      finishPicker = resolve
    }))
    const pending = { current: false }
    const input = { pending, pickAndRegister, readWorkspaces: () => [workspace], switchWorkspace: vi.fn() }
    const first = runFilesWorkspaceConnection(input)
    await expect(runFilesWorkspaceConnection(input)).resolves.toEqual({ status: 'pending' })
    expect(pickAndRegister).toHaveBeenCalledTimes(1)
    finishPicker?.({ ok: true, value: { status: 'cancelled' } })
    await expect(first).resolves.toEqual({ status: 'cancelled' })
    expect(pending.current).toBe(false)
    const third = runFilesWorkspaceConnection(input)
    expect(pickAndRegister).toHaveBeenCalledTimes(2)
    finishPicker?.({ ok: true, value: { status: 'cancelled' } })
    await expect(third).resolves.toEqual({ status: 'cancelled' })
  })
})

describe('local 3D delivery', () => {
  const triangle = new Float32Array([0, 0, 0, 2, 0, 0, 0, 1, 0])
  const mesh = {
    asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0, name: 'Panel' }], meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
    bufferViews: [{ buffer: 0, byteLength: triangle.byteLength }],
    accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: 'VEC3', min: [0, 0, 0], max: [2, 1, 0] }],
  }

  function binary() {
    const raw = JSON.stringify({ ...mesh, buffers: [{ byteLength: triangle.byteLength }] })
    const json = Buffer.from(raw.padEnd(Math.ceil(raw.length / 4) * 4))
    const bytes = Buffer.alloc(28 + json.length + triangle.byteLength)
    bytes.write('glTF')
    bytes.writeUInt32LE(2, 4)
    bytes.writeUInt32LE(bytes.length, 8)
    bytes.writeUInt32LE(json.length, 12)
    bytes.write('JSON', 16)
    json.copy(bytes, 20)
    bytes.writeUInt32LE(triangle.byteLength, json.length + 20)
    bytes.write('BIN\0', json.length + 24)
    Buffer.from(triangle.buffer).copy(bytes, json.length + 28)
    return new Uint8Array(bytes)
  }

  beforeAll(() => { if (!globalThis.ProgressEvent) vi.stubGlobal('ProgressEvent', class extends Event {}) })
  afterAll(() => { vi.unstubAllGlobals() })

  it.each(['glb', 'gltf', 'obj', 'stl', 'ply'] as const)('decodes a %s model with its original dimensions', async format => {
    const fixtures = {
      gltf: JSON.stringify({ ...mesh, buffers: [{ byteLength: triangle.byteLength, uri: 'mesh.bin' }] }),
      obj: 'v 0 0 0\nv 2 0 0\nv 0 1 0\nf 1 2 3',
      stl: 'solid part\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 2 0 0\nvertex 0 1 0\nendloop\nendfacet\nendsolid part\n',
      ply: 'ply\nformat ascii 1.0\nelement vertex 3\nproperty float x\nproperty float y\nproperty float z\nend_header\n0 0 0\n2 0 0\n0 1 0\n',
    }
    expect(sceneFormat('part.' + format.toUpperCase())).toBe(format)
    const packet: ScenePacket = {
      format,
      revision: 'a'.repeat(64),
      bundleRevision: 'b'.repeat(64),
      bytes: format === 'glb' ? binary() : new TextEncoder().encode(fixtures[format]),
      resources: format === 'gltf' ? [{ uri: 'mesh.bin', bytes: new Uint8Array(triangle.buffer) }] : [],
    }
    const asset = await loadSceneAsset(packet)
    expect(new Box3().setFromObject(asset).max.toArray()).toEqual([2, 1, 0])
    disposeScene(asset)
  })
})
