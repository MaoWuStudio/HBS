// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { assertObjectJsonSchema, createHarnessCore, type HarnessSessionSnapshot, type HarnessTool, type JsonObject } from '@hongbaoshu/harness-core'
import type { RuntimePromptImageMediaType } from '@shared/runtime/context/runtimePromptImage'
import type { ChatUserTurnDraftAttachment } from '@shared/chat/chatUserTurnDraft'
import { CHAT_ATTACHMENT_ADDRESS_ROOT, createChatAttachmentReadAddress } from '@shared/contracts/chatAttachmentRead'
import { parseHbsStoredFileContentUrl, readHbsStoredMediaRoute } from '@shared/providers/googleMultimodalFiles'
import { resolveDedicatedRuntimeToolSchemaDefinitionExact } from '@shared/tools/dedicatedRuntimeToolSchema'

const fixture = vi.hoisted(() => ({ root: '' }))
vi.mock('../../persistence/app-storage-paths', () => ({ resolveAppStorageBaseDir: () => fixture.root }))

import { createSession, closeDatabase, getDb, getSessionHistoryRevision } from '../../persistence/database/app-database'
import { truncateHbsHarnessCoreSessionMessagesFrom } from '../../persistence/database/hbs-harness-core-history-operations'
import { HbsHarnessStorage } from '../../persistence/database/hbs-harness-storage'
import { createHbsHarnessCoreUserMetadata } from '../../persistence/database/hbs-harness-core-presentation'
import { HBS_HARNESS_CORE_SESSION_PROFILE } from '../../persistence/database/hbs-harness-core-session-profile'
import { createHbsHarnessCoreSessionBranchThrough } from '../../persistence/database/hbs-harness-core-session-branch'
import { encodeHarnessMessageToHbsDbMessage } from '../../persistence/database/hbs-harness-message-codec'
import { beginSessionHistoryRewind, undoSessionHistoryRewind, loadSessionHistoryRewindArchivePage } from '../../persistence/database/session-history-rewind'
import { getMainSessionRuntimeAuthorityGeneration, revokeMainSessionRuntimeAuthority } from '../../persistence/session-runtime-authority-lifecycle'
import { initializeSessionRuntimeCacheLifecycle, shutdownSessionRuntimeCacheLifecycle } from '../../chat/history/chat-session-runtime-cache-lifecycle'
import { tryAcquireMainSessionOperation } from '../../session-operations/main-session-operation-admission'
import { createHbsHarnessSessionReadToolBinding } from './hbs-harness-workspace-runtime-tools'
import { createHbsHarnessProgrammaticTools } from './hbs-harness-programmatic-tools'
import { createHbsHarnessSessionReadToolResolver } from './hbs-harness-session-attachment-tools'
import { hasHbsSessionFileAttachments } from './hbs-harness-session-attachment-tools'
import { MediaToolingService } from '../../workspace/media/media-tooling'
import { initializeAttachmentDocumentCache, shutdownAttachmentDocumentCache } from './attachment-document-cache'
import { readSessionAttachmentBytes, readSessionFileAttachments, readSessionViewImageBytes } from '../../persistence/database/session-file-attachments'
import { readChatAttachmentBytes, retainChatStoredFile } from '../../persistence/chat-stored-file'
import { readChatAttachmentPreviewTarget } from '../../persistence/chat-attachment-preview-target'
import { normalizeRendererChatUserTurnDraft } from '../../chat/dispatch/chat-user-turn-admission'
import { readChatAttachmentOfficePreview } from '../../workspace/files/office-file-preview'
import { createMainOwnedWorkspaceFilesystemAuthorityPort, issueMainOwnedWorkspaceContext } from '../../workspace/files/workspace-filesystem-authority-composition'
import { releaseMainWorkspaceToolExecutionContext } from '../../sandbox/execution-context/tool-execution-context'
import { executeMainOwnedManualWorkspaceCapability } from '../../tools/workspace-files/main-owned-workspace-capability-executor'
import { issueManualWorkbenchWorkspaceCapabilityGrant } from '../../tools/workspace-files/manual-workbench-workspace-capability-grant'
import { createBuiltinCapability } from '@shared/runtime/runtimeCapabilityRegistry'
import { strToU8, zipSync } from 'fflate'
import { encode } from 'iconv-lite'
import { encodeFixture } from '../../providers/assets/test-support/image-fixtures.mts'
import type { AppConfig } from '../../config/config-store'
import { createDecodedProviderImageSidecar, type ProviderImageSidecar } from '../../providers/assets/provider-image-sidecar'
import { runRuntimeImageGeneration } from '../../tools/image-generation/runtime-image-generation-service'
import { notebookFixtureBytes, notebookImageFixture, notebookNumberFixtureBytes } from '../../workspace/files/test-support/notebook-fixture'

const artifactParent = path.resolve('.tmp/test-artifacts')
const source = { workspacePath: 'F:\\unregistered-source', relativePath: 'never-open-me.pdf' }
const textBytes = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('保存原件\nsecond line', 'utf16le')])
const pdfBytes = Buffer.from('%PDF-1.4\n\x00\xff exact original\n%%EOF', 'latin1')
const zipBytes = Buffer.from('504b03040000000000000000000000000000000000000000000000000000', 'hex')
const svgBytes = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><text>中文图形</text></svg>')
const wordBytes = Buffer.from(zipSync(Object.fromEntries(Object.entries({
  '[Content_Types].xml': '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/></Types>',
  '_rels/.rels': '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="r1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
  'word/document.xml': '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:pPr><w:pStyle w:val="Title"/></w:pPr><w:r><w:t>原始附件标题</w:t></w:r></w:p></w:body></w:document>',
  'word/styles.xml': '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/></w:style></w:styles>',
  'word/_rels/document.xml.rels': '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="styles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>',
  'customXml/large.xml': `<retained>${'original'.repeat(40_000)}</retained>`,
}).map(([name, text]) => [name, strToU8(text)])), { level: 0 }))
const attachments: ChatUserTurnDraftAttachment[] = [
  { type: 'file', name: 'notes.txt', mimeType: 'text/plain', content: textBytes.toString('base64') },
  { type: 'file', name: 'report.pdf', mimeType: 'application/pdf', content: pdfBytes.toString('base64'), source },
  { type: 'file', name: 'archive.zip', mimeType: 'application/zip', content: zipBytes.toString('base64') },
  { type: 'file', name: 'word-v1.docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', content: wordBytes.toString('base64') },
  { type: 'file', name: 'analysis.ipynb', mimeType: 'application/x-ipynb+json', content: notebookFixtureBytes.toString('base64') },
  { type: 'file', name: 'precise.ipynb', mimeType: 'application/x-ipynb+json', content: notebookNumberFixtureBytes.toString('base64') },
  { type: 'file', name: 'pixel.png', mimeType: 'image/png', content: notebookImageFixture.base64 },
  { type: 'file', name: 'drawing.svg', mimeType: 'image/svg+xml', content: svgBytes.toString('base64') },
]
let sessionId = ''

function pdfPages(input: Parameters<MediaToolingService['readChatAttachmentDocument']>[0], values: readonly string[]) {
  const pages: Array<{ number: number; characters: number; withoutText: boolean }> = []
  let characters = 0
  for (let index = input.pdfStartPage ?? 0; index < values.length; index++) {
    const value = values[index] + '\n'
    fs.writeFileSync(path.join(input.pdfOutputDirectory!, `page-${index + 1}.txt`), value)
    pages.push({ number: index + 1, characters: Array.from(value).length, withoutText: !values[index].trim() })
    characters += Array.from(value).length
    if (characters > input.length) break
  }
  return { pages, pageCount: values.length, guidance: 'Render pages with the PDF skill before deciding whether OCR is needed.' }
}

async function seed(userAttachments = attachments) {
  createSession({ id: sessionId, title: 'Attachments', createdAt: 1, updatedAt: 4, hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE, harnessSessionTranscriptOwnerSeed: 'core_v1' })
  const snapshot: HarnessSessionSnapshot = {
    schemaVersion: 1, id: sessionId, revision: 0, createdAt: 1, updatedAt: 4,
    messages: [
      { id: 'u1', role: 'user', createdAt: 1, content: [{ type: 'text', text: 'first' }], metadata: createHbsHarnessCoreUserMetadata({ displayContent: 'first', userMessageId: 'u1', attachments: userAttachments.slice(0, 1) }) },
      { id: 'a1', role: 'assistant', createdAt: 2, content: [{ type: 'text', text: 'answer' }] },
      { id: 'u2', role: 'user', createdAt: 3, content: [{ type: 'text', text: 'second' }], metadata: createHbsHarnessCoreUserMetadata({ displayContent: 'second', userMessageId: 'u2', attachments: userAttachments.slice(1) }) },
      { id: 'a2', role: 'assistant', createdAt: 4, content: [{ type: 'text', text: 'answer' }] },
    ],
    turns: [
      { id: 't1', status: 'completed', inputMessageId: 'u1', assistantMessageId: 'a1', outputMessageIds: ['a1'], startedAt: 1, completedAt: 2 },
      { id: 't2', status: 'completed', inputMessageId: 'u2', assistantMessageId: 'a2', outputMessageIds: ['a2'], startedAt: 3, completedAt: 4 },
    ], contextCheckpoints: [],
  }
  await new HbsHarnessStorage({ resolveDatabase: getDb }).save(snapshot, null)
}

async function reader(
  id = sessionId,
  vision = true,
  mediaTypes: readonly RuntimePromptImageMediaType[] = ['image/png'],
  multimodalFiles: boolean | 'pdf' = false,
  apiProvider?: string,
) {
  const snapshot = await new HbsHarnessStorage({ resolveDatabase: getDb }).load(id)
  if (!snapshot) throw new Error('Missing session snapshot')
  const turnId = `reader-${randomUUID()}`
  const signal = new AbortController().signal
  const binding = createHbsHarnessSessionReadToolBinding({
    sessionId: id,
    turnId,
    runtimeAuthorityGeneration: getMainSessionRuntimeAuthorityGeneration(id),
    ...(vision ? { providerImageMediaTypes: mediaTypes } : {}),
    ...(multimodalFiles ? { providerMultimodalFileSupport: multimodalFiles } : {}),
    apiProvider,
  })
  const tools = await binding.resolveTools({ sessionId: id, turnId, signal, session: { ...snapshot, turns: [...snapshot.turns, { id: turnId, status: 'running', inputMessageId: 'read-input', outputMessageIds: [], startedAt: 5, runtimeId: 'reader-runtime' }] } })
  const tool = tools[0] as HarnessTool
  expect(tools.map(item => item.name)).toEqual(['read'])
  return {
    binding,
    turnId,
    async run(args: JsonObject, executionSessionId = id) {
      return tool.execute({ sessionId: executionSessionId, turnId, modelTurn: 1, callId: randomUUID(), arguments: args, signal })
    },
    async read(args: JsonObject) {
      const result = await this.run(args)
      expect(result.status).toBe('completed')
      const part = result.content[0]
      if (part?.type !== 'text') throw new Error('Expected text result')
      return JSON.parse(part.text) as Record<string, unknown>
    },
  }
}

describe('retained session attachment authority and original bytes', () => {
  beforeEach(async () => {
    fs.mkdirSync(artifactParent, { recursive: true })
    fixture.root = fs.mkdtempSync(path.join(artifactParent, 'session-attachment-'))
    initializeAttachmentDocumentCache()
    sessionId = `attachment-${randomUUID()}`
    await seed()
  })
  afterEach(async () => {
    await shutdownAttachmentDocumentCache()
    vi.restoreAllMocks()
    await closeDatabase()
    if (path.dirname(fixture.root) === artifactParent) await fs.promises.rm(fixture.root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
  })

  it('binds audio independently from read, retains the selected version and denies missing or unbound sources', async () => {
    const wav = Buffer.alloc(44 + 32000)
    wav.write('RIFF')
    wav.writeUInt32LE(wav.length - 8, 4)
    wav.write('WAVEfmt ', 8)
    wav.writeUInt32LE(16, 16)
    wav.writeUInt16LE(1, 20)
    wav.writeUInt16LE(1, 22)
    wav.writeUInt32LE(16000, 24)
    wav.writeUInt32LE(32000, 28)
    wav.writeUInt16LE(2, 32)
    wav.writeUInt16LE(16, 34)
    wav.write('data', 36)
    wav.writeUInt32LE(32000, 40)
    sessionId = 'audio-' + randomUUID()
    await seed([{ type: 'file', name: 'silence.wav', content: wav.toString('base64'), mimeType: 'audio/wav' }])
    const address = createChatAttachmentReadAddress(readSessionFileAttachments(sessionId)[0]!.attachmentId)
    const turnId = 'read-' + randomUUID()
    const session = await new HbsHarnessStorage({ resolveDatabase: getDb }).load(sessionId)
    const signal = new AbortController().signal
    const tools = async (read: boolean, disabled = false) => createHbsHarnessSessionReadToolBinding({
      sessionId, turnId, runtimeAuthorityGeneration: getMainSessionRuntimeAuthorityGeneration(sessionId),
      providerMediaReadRoute: 'google', providerMultimodalFileSupport: true, sessionFileReadEnabled: read,
      sessionMediaReadEnabled: true, providerMediaReadDisabled: disabled,
    }).resolveTools({
      sessionId, turnId, signal,
      session: { ...session!, turns: [...session!.turns, { id: turnId, status: 'running', inputMessageId: 'read-input', outputMessageIds: [], startedAt: 5, runtimeId: 'reader-runtime' }] },
    })
    const invoke = (tool: HarnessTool, args: JsonObject) => tool.execute({ sessionId, turnId, modelTurn: 1, callId: randomUUID(), arguments: args, signal })
    const onlyMedia = await tools(false)
    expect(onlyMedia.map(tool => tool.name)).toEqual(['media_read'])
    const media = onlyMedia[0]!
    const whole = await invoke(media, { path: address })
    const file = whole.content.find(part => part.type === 'file')
    expect(file).toMatchObject({ name: 'silence.wav', source: { type: 'url', mediaType: 'audio/wav' } })
    expect(file).not.toHaveProperty('slice')
    if (file?.source.type !== 'url') throw new Error('Expected versioned media source')
    expect(readHbsStoredMediaRoute(file.source.url)).toBe('google')
    const stored = parseHbsStoredFileContentUrl(file.source.url)!
    expect((await readChatAttachmentBytes({ content: '', storedFile: stored })).equals(wav)).toBe(true)
    const clip = await invoke(media, { path: address, tracks: ['audio'], start_sec: 0.2, end_sec: 0.5 })
    expect(clip.content[1]).toMatchObject({ slice: { audio: { startOffsetSeconds: 0.2, endOffsetSeconds: 0.5 } }, source: { sha256: stored.sha256 } })
    for (const args of [{ path: 'outside.wav' }, { path: createChatAttachmentReadAddress('elsewhere') },
      { path: address, tracks: ['video'] }, { path: address, start_sec: 1, end_sec: 1 }, { path: address, fps: 2 }] as JsonObject[]) {
      expect((await invoke(media, args)).status).toBe('failed')
    }
    const readers = await tools(true)
    expect(readers.map(tool => tool.name)).toEqual(['read', 'media_read'])
    const legacy = { path: address, format: 'media', slice: { audio: { start_offset_seconds: 0.2, end_offset_seconds: 0.5 } } }
    expect(await readers[0]!.validate?.(legacy)).toMatchObject({ valid: true })
    expect((await invoke(readers[0]!, legacy)).status).toBe('completed')
    const disabled = await tools(true, true)
    expect(disabled.map(tool => tool.name)).toEqual(['read'])
    expect((await invoke(disabled[0]!, legacy)).status).toBe('failed')
  })

  it('recovers a delivered file from committed session history without reviving revoked source grants', async () => {
    const bytes = Buffer.from('RIFF....WAVEoriginal')
    const filename = path.join(fixture.root, 'audition.wav')
    await fs.promises.writeFile(filename, bytes)
    const handle = await fs.promises.open(filename)
    const storedFile = await retainChatStoredFile(handle.fd, bytes.length, undefined, 'audio').finally(() => handle.close())
    await fs.promises.writeFile(filename, Buffer.from('RIFF....WAVEreplaced'))
    const admitted = normalizeRendererChatUserTurnDraft({ version: 1, messageId: 'u1', displayContent: 'check',
      attachments: [{ type: 'file', name: 'audition.wav', mimeType: 'audio/wav', content: '', storedFile }],
    })
    if (!admitted.ok) throw new Error(admitted.reasonCode)
    sessionId = 'delivery-' + randomUUID()
    await seed([...admitted.admission.attachments])
    await closeDatabase()
    const source = { sessionId, messageId: 'u1', attachmentIndex: 0 }
    const restored = readChatAttachmentPreviewTarget(source)
    expect(restored.storedFile).toEqual(storedFile)
    expect(await readChatAttachmentBytes(restored)).toEqual(bytes)
    expect(() => readChatAttachmentPreviewTarget({ ...source, sessionId: 'other-session' })).toThrow()
    const mutation = tryAcquireMainSessionOperation({ sessionId, owner: 'history_mutation' })
    if (!mutation.ok) throw new Error('History mutation lease unavailable')
    try { await truncateHbsHarnessCoreSessionMessagesFrom({ sessionId, messageId: 'u1' }) } finally { mutation.lease.release() }
    expect(() => readChatAttachmentPreviewTarget(source)).toThrow()
  })

  it('reloads original PDF/ZIP/text bytes and decodes text through the existing UTF-16 owner', async () => {
    await closeDatabase()
    const tool = await reader()
    const list = await tool.read({ path: CHAT_ATTACHMENT_ADDRESS_ROOT })
    const files = list.attachments as Array<{ path: string; attachmentId: string; name: string }>
    expect(files.map((file) => file.name)).toEqual(attachments.map((file) => file.name))
    for (const [index, file] of files.entries()) {
      expect(await tool.read({ path: file.path, format: 'bytes', length: Buffer.byteLength(attachments[index].content, 'base64') })).toMatchObject({ content: attachments[index].content, nextCursor: null })
    }
    const firstPage = await tool.read({ path: files[0].path, format: 'text', length: 4 })
    expect(firstPage).toMatchObject({ content: '保存原件', encoding: 'utf-16le', offsetUnit: 'characters', nextCursor: expect.any(String) })
    expect(await tool.read(firstPage.nextRead as JsonObject)).toMatchObject({ content: '\nsec', offset: 4 })
    expect(await tool.read({ path: files[0].path, format: 'text', start: 4, length: 4 })).toMatchObject({ content: '\nsec', offset: 4, offsetUnit: 'characters' })
    expect(await tool.read({ path: files[1].path, format: 'bytes', start: 3, length: 3 })).toMatchObject({ content: pdfBytes.subarray(3, 6).toString('base64'), offset: 3, offsetUnit: 'bytes' })
    expect(await tool.run({ ...firstPage.nextRead as JsonObject, start: 4 })).toMatchObject({ status: 'failed' })
    const binary = await tool.run({ path: files[1].path, format: 'text' })
    expect(binary.status).toBe('failed')
    expect(JSON.stringify(binary.content)).toContain('不是纯文本')
    expect(await tool.run({ path: createChatAttachmentReadAddress('F:\\unregistered-source\\never-open-me.pdf'), format: 'bytes' })).toMatchObject({ status: 'failed' })
    expect(await tool.run({ path: 'F:\\unregistered-source\\never-open-me.pdf' })).toMatchObject({ status: 'failed' })
    await expect(tool.run({ path: CHAT_ATTACHMENT_ADDRESS_ROOT }, 'other-session')).rejects.toThrow(/exact HBS turn/)
  })

  it('reads an exact window from a large Host original after reopening history and rejects a replaced blob', async () => {
    const filename = path.join(fixture.root, 'large.bin')
    const byteLength = 21 * 1024 * 1024
    const sentinel = Buffer.from('retained tail')
    const start = byteLength - sentinel.length
    const source = await fs.promises.open(filename, 'w+')
    let storedFile: NonNullable<ChatUserTurnDraftAttachment['storedFile']>
    try {
      await source.write(sentinel, 0, sentinel.length, start)
      storedFile = await retainChatStoredFile(source.fd, byteLength)
    } finally { await source.close() }
    sessionId = `attachment-${randomUUID()}`
    await seed([{ type: 'file', name: 'large.bin', content: '', mimeType: 'application/octet-stream', storedFile }])
    await closeDatabase()
    const tool = await reader()
    const list = await tool.read({ path: CHAT_ATTACHMENT_ADDRESS_ROOT })
    const [file] = list.attachments as Array<{ path: string; byteLength: number }>
    expect(file.byteLength).toBe(byteLength)
    const args = { path: file.path, format: 'bytes', start, length: sentinel.length }
    expect(await tool.read(args)).toMatchObject({ content: sentinel.toString('base64'), nextCursor: null })
    const blob = await fs.promises.open(path.join(fixture.root, 'chat-original-files', storedFile.id), 'r+')
    try { await blob.write(Buffer.from('replacement!!'), 0, sentinel.length, start) }
    finally { await blob.close() }
    expect(await tool.run(args)).toMatchObject({ status: 'failed' })
  })

  it('previews the retained Word original and saves exact working bytes through the existing authorized write owner', async () => {
    expect(wordBytes.byteLength).toBeGreaterThan(256 * 1024)
    const file = readSessionFileAttachments(sessionId).find(file => file.name === 'word-v1.docx')!
    const address = createChatAttachmentReadAddress(file.attachmentId)
    const tool = await reader()
    expect(await tool.read({ path: address })).toMatchObject({ availableFormats: ['metadata', 'bytes', 'zip_entries', 'zip_entry_text', 'zip_entry_bytes'], workingCopy: { tool: 'write', source_attachment: address } })
    const identity = { sessionId, messageId: file.messageId, attachmentIndex: file.attachmentIndex }
    const preview = () => readChatAttachmentOfficePreview(identity, { requestId: randomUUID() }, new AbortController().signal)
    expect(await preview()).toMatchObject({ kind: 'document', warnings: [], nodes: [{ tag: 'h1', children: [{ text: '原始附件标题' }] }] })
    await expect(readChatAttachmentOfficePreview({ ...identity, sessionId: 'unrelated-session' }, { requestId: randomUUID() }, new AbortController().signal)).rejects.toThrow('找不到')
    const workspace = path.join(fixture.root, 'workspace')
    fs.mkdirSync(workspace)
    const dependencies = { loadWorkspaces: () => [{ id: 'attachment-workspace', name: 'Attachment work', path: workspace, branch: '', sessionId }] }
    const authority = createMainOwnedWorkspaceFilesystemAuthorityPort(dependencies)
    const capability = createBuiltinCapability('file_write')
    const execute = async (args: Record<string, unknown>, accessMode: 'workspace-write' | 'read-only' = 'workspace-write') => {
      const context = issueMainOwnedWorkspaceContext(dependencies, { workspaceId: 'attachment-workspace', folderPath: workspace, accessMode, sessionId, actor: 'user', persistence: 'runtime' })
      try {
        const grant = issueManualWorkbenchWorkspaceCapabilityGrant({ executionContext: context, capabilityId: capability.id, args })
        if (!grant) throw new Error('Expected manual grant')
        return await executeMainOwnedManualWorkspaceCapability({ capability, args, sessionId, workspacePath: workspace }, { executionContext: context, manualGrant: grant, filesystemAuthority: authority })
      } finally { releaseMainWorkspaceToolExecutionContext(context) }
    }
    await expect(execute({ path: 'copy.docx', source_attachment: address }, 'read-only')).rejects.toThrow()
    await expect(execute({ path: 'copy.docx', source_attachment: address, content: 'different' })).rejects.toThrow('不能同时')
    expect(await execute({ path: 'copy.docx', source_attachment: address })).toMatchObject({ ok: true, data: { byteLength: wordBytes.length, verified: true, originalPreserved: true } })
    expect(fs.readFileSync(path.join(workspace, 'copy.docx'))).toEqual(wordBytes)
    fs.writeFileSync(path.join(workspace, 'copy.docx'), 'edited work copy')
    expect(await preview()).toMatchObject({ kind: 'document', text: '原始附件标题' })
    expect(readSessionFileAttachments(sessionId).find(item => item.attachmentId === file.attachmentId)?.content).toBe(wordBytes.toString('base64'))
    expect(await execute({ path: 'copy.docx', source_attachment: address })).toMatchObject({ ok: true, data: { originalPreserved: true } })
    expect(fs.readFileSync(path.join(workspace, 'copy.docx'))).toEqual(wordBytes)
    beginSessionHistoryRewind({ sessionId, userMessageId: 'u2', requestId: 'rewind-original-copy', expectedHistoryRevision: getSessionHistoryRevision(sessionId) })
    await expect(execute({ path: 'after-rewind.docx', source_attachment: address })).rejects.toThrow('找不到')
    await expect(preview()).rejects.toThrow('找不到')
    expect(fs.existsSync(path.join(workspace, 'after-rewind.docx'))).toBe(false)
  })

  it('keeps originals across rewind, restart, undo and fork, while clear revokes an already issued reader', async () => {
    const originalReader = await reader()
    const originalList = await originalReader.read({ path: CHAT_ATTACHMENT_ADDRESS_ROOT })
    const files = originalList.attachments as Array<{ path: string; attachmentId: string }>
    const rewind = beginSessionHistoryRewind({ sessionId, userMessageId: 'u2', requestId: 'rewind-files', expectedHistoryRevision: getSessionHistoryRevision(sessionId) })
    const rewindId = rewind.rewindStatus.pending!.rewindId
    expect((await (await reader()).read({ path: CHAT_ATTACHMENT_ADDRESS_ROOT })).attachments).toHaveLength(1)
    expect(await originalReader.run({ path: files[1].path, format: 'bytes' })).toMatchObject({ status: 'failed' })
    expect(await (await reader()).run({ path: files[1].path, format: 'bytes' })).toMatchObject({ status: 'failed' })
    expect(loadSessionHistoryRewindArchivePage({ sessionId, rewindId }).messagePage.messages[0].attachments).toEqual(attachments.slice(1))
    await closeDatabase()
    undoSessionHistoryRewind({ sessionId, rewindId, expectedHistoryRevision: getSessionHistoryRevision(sessionId) })
    expect(await (await reader()).read({ path: CHAT_ATTACHMENT_ADDRESS_ROOT })).toEqual(originalList)
    const forkId = `${sessionId}-fork`
    createHbsHarnessCoreSessionBranchThrough({ sourceSessionId: sessionId, throughMessageId: 'a2', targetSession: { id: forkId, title: 'fork', createdAt: 10, updatedAt: 10 } })
    expect(await (await reader(forkId)).read({ path: CHAT_ATTACHMENT_ADDRESS_ROOT })).toEqual(originalList)
    const held = await reader()
    const mutation = tryAcquireMainSessionOperation({ sessionId, owner: 'history_mutation' })
    if (!mutation.ok) throw new Error('History mutation lease unavailable')
    try { await truncateHbsHarnessCoreSessionMessagesFrom({ sessionId, messageId: 'u1' }) } finally { mutation.lease.release() }
    expect(await held.run({ path: files[1].path, format: 'bytes' })).toMatchObject({ status: 'failed' })
    expect(hasHbsSessionFileAttachments(sessionId)).toBe(false)
    expect(await (await reader(forkId)).read({ path: files[1].path, format: 'bytes' })).toMatchObject({ content: pdfBytes.toString('base64') })
  })

  it('reuses completed PDF pages and deletes the private originals and projections on shutdown', async () => {
    const paths: string[] = []
    vi.spyOn(MediaToolingService.prototype, 'readChatAttachmentDocument').mockImplementation(async (input) => {
      paths.push(input.absolutePath)
      expect(fs.readFileSync(input.absolutePath)).toEqual(pdfBytes)
      expect(input.absolutePath).not.toContain('unregistered-source')
      return pdfPages(input, ['extracted PDF text'])
    })
    const tool = await reader()
    const files = (await tool.read({ path: CHAT_ATTACHMENT_ADDRESS_ROOT })).attachments as Array<{ path: string }>
    for (let attempt = 0; attempt < 2; attempt += 1) expect(await tool.read({ path: files[1].path, format: 'pdf_text' })).toMatchObject({ text: 'extracted PDF text\n' })
    expect(paths).toHaveLength(1)
    expect(paths.every((file) => fs.existsSync(file))).toBe(true)
    await shutdownAttachmentDocumentCache()
    expect(paths.every((file) => !fs.existsSync(file))).toBe(true)
    expect(await tool.read({ path: files[1].path, format: 'bytes' })).toMatchObject({ content: pdfBytes.toString('base64') })
  })

  it('pages attachment listings and exact bytes using returned read arguments', async () => {
    const tool = await reader()
    let page = await tool.read({ path: CHAT_ATTACHMENT_ADDRESS_ROOT, length: 1 })
    const names: string[] = []
    while (true) {
      names.push(...(page.attachments as Array<{ name: string }>).map(file => file.name))
      expect(page.offsetUnit).toBe('items')
      if (page.nextRead === null) break
      page = await tool.read(page.nextRead as JsonObject)
    }
    expect(names).toEqual(attachments.map(file => file.name))
    const files = (await tool.read({ path: CHAT_ATTACHMENT_ADDRESS_ROOT })).attachments as Array<{ path: string }>
    const chunks: Buffer[] = []
    page = await tool.read({ path: files[1].path, format: 'bytes', length: 3 })
    while (true) {
      expect(page.offsetUnit).toBe('bytes')
      chunks.push(Buffer.from(page.content as string, 'base64'))
      if (page.nextRead === null) break
      page = await tool.read(page.nextRead as JsonObject)
    }
    expect(Buffer.concat(chunks)).toEqual(pdfBytes)
  })

  it('rejects cursors used with another resource, format, session or changed listing', async () => {
    const tool = await reader()
    const list = await tool.read({ path: CHAT_ATTACHMENT_ADDRESS_ROOT, length: 1 })
    const files = (await tool.read({ path: CHAT_ATTACHMENT_ADDRESS_ROOT })).attachments as Array<{ path: string }>
    const bytes = await tool.read({ path: files[1].path, format: 'bytes', length: 2 })
    expect(await tool.run({ ...bytes.nextRead as JsonObject, path: files[2].path })).toMatchObject({ status: 'failed' })
    expect(await tool.run({ ...bytes.nextRead as JsonObject, format: 'pdf_text' })).toMatchObject({ status: 'failed' })
    const forkId = `${sessionId}-cursor-fork`
    createHbsHarnessCoreSessionBranchThrough({ sourceSessionId: sessionId, throughMessageId: 'a2', targetSession: { id: forkId, title: 'fork', createdAt: 10, updatedAt: 10 } })
    expect(await (await reader(forkId)).run(bytes.nextRead as JsonObject)).toMatchObject({ status: 'failed' })
    beginSessionHistoryRewind({ sessionId, userMessageId: 'u2', requestId: 'rewind-cursor', expectedHistoryRevision: getSessionHistoryRevision(sessionId) })
    expect(await (await reader()).run(list.nextRead as JsonObject)).toMatchObject({ status: 'failed' })
  })

  it('keeps filesystem line reads on the admitted reader and rejects mixed pagination', async () => {
    const snapshot = await new HbsHarnessStorage({ resolveDatabase: getDb }).load(sessionId)
    if (!snapshot) throw new Error('Missing snapshot')
    const turnId = 'mixed-read-turn'
    const inputSchema = resolveDedicatedRuntimeToolSchemaDefinitionExact('file_read')!.createParameters()
    assertObjectJsonSchema(inputSchema)
    const execute = vi.fn(async () => ({ status: 'completed' as const, content: [{ type: 'text' as const, text: 'line two' }] }))
    const resolve = createHbsHarnessSessionReadToolResolver({ sessionId, turnId, runtimeAuthorityGeneration: getMainSessionRuntimeAuthorityGeneration(sessionId),
      workspaceReader: { name: 'read', inputSchema, execute },
    })
    const signal = new AbortController().signal
    const context = { sessionId, turnId, signal, session: { ...snapshot, turns: [...snapshot.turns, { id: turnId, status: 'running' as const, inputMessageId: 'read-input', outputMessageIds: [], startedAt: 5, runtimeId: 'reader-runtime' }] } }
    const tools = await resolve(context)
    expect(tools.map(tool => tool.name)).toEqual(['read'])
    const request = { sessionId, turnId, modelTurn: 1, callId: 'file-lines', arguments: { path: 'notes.txt', offset: 2, limit: 1 }, signal }
    expect(await tools[0].execute(request)).toMatchObject({ status: 'completed', content: [{ text: 'line two' }] })
    expect(execute).toHaveBeenCalledWith(request)
    expect(await tools[0].execute({ ...request, arguments: { path: CHAT_ATTACHMENT_ADDRESS_ROOT, offset: 1 } })).toMatchObject({ status: 'failed' })
    expect(await tools[0].execute({ ...request, arguments: { path: 'notes.txt', format: 'bytes' } })).toMatchObject({ status: 'failed' })
    expect(execute).toHaveBeenCalledOnce()
    const tool = await reader()
    expect(await tool.run({ path: 'notes.txt' })).toMatchObject({ status: 'failed' })
    expect(await tool.read({ path: CHAT_ATTACHMENT_ADDRESS_ROOT })).toMatchObject({ attachments: expect.any(Array) })
  })

  it('continues PDF and ZIP inspection without exporting originals to filesystem authority', async () => {
    const calls: Array<{ format: string; offset: number; entry?: string }> = []
    vi.spyOn(MediaToolingService.prototype, 'readChatAttachmentDocument').mockImplementation(async input => {
      calls.push({ format: input.format, offset: input.offset ?? 0, ...(input.entry ? { entry: input.entry } : {}) })
      if (input.format === 'zip_entries') return { entries: [{ name: 'notes.txt' }], offset: 0, nextOffset: null }
      if (input.format === 'zip_entry_text') {
        fs.writeFileSync(input.entryOutputPath!, 'firstlast')
        return { entry: input.entry, byteLength: 9 }
      }
      return pdfPages(input, ['page one', 'page two'])
    })
    const tool = await reader()
    const files = (await tool.read({ path: CHAT_ATTACHMENT_ADDRESS_ROOT })).attachments as Array<{ path: string }>
    const pdf = await tool.read({ path: files[1].path, format: 'pdf_text', length: 9 })
    expect(await tool.read(pdf.nextRead as JsonObject)).toMatchObject({ text: 'page two\n', offsetUnit: 'characters', nextCursor: null })
    expect(await tool.read({ path: files[2].path, format: 'zip_entries' })).toMatchObject({ entries: [{ name: 'notes.txt' }], offsetUnit: 'items' })
    const zip = await tool.read({ path: files[2].path, format: 'zip_entry_text', entry: 'notes.txt', length: 5 })
    expect(await tool.read(zip.nextRead as JsonObject)).toMatchObject({ content: 'last', offsetUnit: 'characters', nextCursor: null })
    expect(calls).toEqual([
      { format: 'pdf_text', offset: 0 }, { format: 'zip_entries', offset: 0 },
      { format: 'zip_entry_text', offset: 0, entry: 'notes.txt' },
    ])
  })

  it('reads ZIP text by code points using the complete entry encoding and keeps exact byte access', async () => {
    const original = '<w:t>中文𠀀</w:t>'
    const entries: Record<string, Buffer> = {
      'utf8.xml': Buffer.from(original),
      'utf16le.xml': Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(original, 'utf16le')]),
      'utf16be.xml': Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(original, 'utf16le').swap16()]),
      'gb18030.xml': encode(original, 'gb18030'),
      'late-gb18030.xml': encode('a'.repeat(65536) + '中文𠀀', 'gb18030'),
      'binary.bin': Buffer.from([0, 255, 128, 1]),
    }
    const privatePaths: string[] = []
    vi.spyOn(MediaToolingService.prototype, 'readChatAttachmentDocument').mockImplementation(async input => {
      const bytes = entries[input.entry!]
      if (input.format === 'zip_entry_text') {
        privatePaths.push(input.entryOutputPath!)
        fs.writeFileSync(input.entryOutputPath!, bytes)
        return { entry: input.entry, byteLength: bytes.length }
      }
      const window = bytes.subarray(input.offset, input.offset + input.length)
      privatePaths.push(input.entryOutputPath!)
      fs.writeFileSync(input.entryOutputPath!, window)
      return { entry: input.entry, byteLength: bytes.length, offset: input.offset,
        nextOffset: input.offset + window.length < bytes.length ? input.offset + window.length : null }
    })
    const tool = await reader()
    const files = (await tool.read({ path: CHAT_ATTACHMENT_ADDRESS_ROOT })).attachments as Array<{ path: string }>
    const zip = files[2].path
    for (const entry of ['utf8.xml', 'utf16le.xml', 'utf16be.xml', 'gb18030.xml']) {
      let page = await tool.read({ path: zip, format: 'zip_entry_text', entry, length: 7 })
      expect(page.content).toBe('<w:t>中文')
      let content = page.content as string
      while (page.nextRead) {
        page = await tool.read(page.nextRead as JsonObject)
        content += page.content
      }
      expect(content).toBe(original)
    }
    expect(await tool.read({ path: zip, format: 'zip_entry_text', entry: 'late-gb18030.xml', start: 65536, length: 1 })).toMatchObject({ content: '中', encoding: 'gb18030' })
    const binary = await tool.run({ path: zip, format: 'zip_entry_text', entry: 'binary.bin' })
    expect(binary.status).toBe('failed')
    expect(JSON.stringify(binary.content)).toContain('zip_entry_bytes')
    let bytePage = await tool.read({ path: zip, format: 'zip_entry_bytes', entry: 'binary.bin', length: 1 })
    const chunks = [Buffer.from(bytePage.content as string, 'base64')]
    while (bytePage.nextRead) {
      bytePage = await tool.read(bytePage.nextRead as JsonObject)
      expect(bytePage.offsetUnit).toBe('bytes')
      chunks.push(Buffer.from(bytePage.content as string, 'base64'))
    }
    expect(Buffer.concat(chunks)).toEqual(entries['binary.bin'])
    await shutdownAttachmentDocumentCache()
    expect(privatePaths.every(file => !fs.existsSync(file))).toBe(true)
  })

  it('reads an explicit large ZIP byte page through the real Python helper and retains exact continuation', async () => {
    const bytes = Buffer.alloc(8 * 1024 * 1024, 65)
    const archive = Buffer.from(zipSync({ 'large.bin': bytes }, { level: 0 }))
    attachments.push({ type: 'file', name: 'large.zip', mimeType: 'application/zip', content: archive.toString('base64') })
    try {
      // Persist the new attachment through the same storage owner as uploads.
      const storage = new HbsHarnessStorage({ resolveDatabase: getDb })
      const snapshot = (await storage.load(sessionId))!
      await storage.save({ ...snapshot, revision: snapshot.revision + 1, messages: [...snapshot.messages,
        { id: 'large-input', role: 'user', createdAt: 5, content: [{ type: 'text', text: 'Inspect ZIP' }], metadata: createHbsHarnessCoreUserMetadata({ displayContent: 'Inspect ZIP', userMessageId: 'large-input', attachments: attachments.slice(-1) }) },
      ], turns: [...snapshot.turns, { id: 'large-turn', status: 'completed', inputMessageId: 'large-input', outputMessageIds: [], startedAt: 5, completedAt: 5 }] }, snapshot.revision)
      const tool = await reader()
      const files = (await tool.read({ path: CHAT_ATTACHMENT_ADDRESS_ROOT })).attachments as Array<{ path: string; name: string }>
      const address = files.find(item => item.name === 'large.zip')!.path
      expect(Buffer.from((await tool.read({ path: address, format: 'bytes', length: archive.length })).content as string, 'base64').equals(archive)).toBe(true)
      const whole = await tool.read({ path: address, format: 'zip_entry_bytes', entry: 'large.bin', length: bytes.length })
      expect(Buffer.from(whole.content as string, 'base64').equals(bytes)).toBe(true)
      expect(whole.nextCursor).toBeNull()
      const first = await tool.read({ path: address, format: 'zip_entry_bytes', entry: 'large.bin', length: bytes.length / 2 })
      const second = await tool.read(first.nextRead as JsonObject)
      expect(Buffer.concat([Buffer.from(first.content as string, 'base64'), Buffer.from(second.content as string, 'base64')]).equals(bytes)).toBe(true)
      expect(second.nextCursor).toBeNull()
    } finally { attachments.pop() }
  }, 30_000)

  it('rejects obsolete byte-based text cursors and exposes PDF text-layer diagnostics', async () => {
    vi.spyOn(MediaToolingService.prototype, 'readChatAttachmentDocument').mockImplementation(async input => pdfPages(input, ['']))
    const tool = await reader()
    const files = (await tool.read({ path: CHAT_ATTACHMENT_ADDRESS_ROOT })).attachments as Array<{ path: string }>
    const page = await tool.read({ path: files[0].path, format: 'text', length: 1 })
    const cursor = JSON.parse(Buffer.from(page.nextCursor as string, 'base64url').toString('utf8'))
    cursor.version = 1
    expect(await tool.run({ path: files[0].path, format: 'text', cursor: Buffer.from(JSON.stringify(cursor)).toString('base64url') })).toMatchObject({ status: 'failed' })
    expect(await tool.read({ path: files[1].path, format: 'pdf_text' })).toMatchObject({
      textLayerOnly: true, textLayer: { pagesWithoutText: [1], complete: true },
      guidance: expect.stringContaining('OCR'), workingCopy: { source_attachment: files[1].path },
    })
    expect(await tool.read({ path: files[1].path, format: 'bytes' })).toMatchObject({ content: pdfBytes.toString('base64') })
  })

  it('reads a retained notebook WebP and prepares its send copy without granting filesystem authority', async () => {
    const { resolveProviderPromptImageSupport } = await import('../../ai/provider-vision-capability')
    const { createProviderImagePreparation } = await import('../../ai/provider-manager-image-preparation')
    const data = (await encodeFixture({ create: { width: 2, height: 2, channels: 4, background: 'red' } }, { format: 'webp' })).toString('base64')
    const notebook = JSON.stringify({ nbformat: 4, nbformat_minor: 5, metadata: {}, cells: [{ cell_type: 'code', execution_count: 1, metadata: {}, source: [],
      outputs: [{ output_type: 'display_data', metadata: {}, data: { 'image/webp': data } }],
    }] })
    sessionId += '-webp'
    await seed([...attachments, { type: 'file', name: 'webp.ipynb', mimeType: 'application/x-ipynb+json', content: Buffer.from(notebook).toString('base64') }])
    const support = resolveProviderPromptImageSupport({ provider: 'xai', model: 'vision', endpoint: 'https://api.x.ai/v1', inputModalities: ['image'], enabled: true })
    const tool = await reader(sessionId, true, support.mediaTypes)
    const files = (await tool.read({ path: CHAT_ATTACHMENT_ADDRESS_ROOT })).attachments as Array<{ path: string; name: string }>
    const args = { path: files.find(file => file.name === 'webp.ipynb')!.path, format: 'notebook', notebook_image: { cell: 0, output: 0 } }
    let samples = 0
    const scope = createProviderImagePreparation()
    const lease = scope.wrap({ model: { async *stream(request) {
      if (++samples === 1) yield { type: 'tool_call', call: { id: 'notebook-webp', name: 'read', arguments: args, argumentsJson: JSON.stringify(args) } }
      else {
        const result = request.messages.find(message => message.toolResult?.callId === 'notebook-webp')!
        expect(result.toolResult?.status).toBe('completed')
        expect(result.content.find(part => part.type === 'image')).toMatchObject({ source: { mediaType: 'image/png' }, width: 2, height: 2 })
      }
      yield { type: 'done' }
    } }, release() {} }, { provider: 'xai', model: 'vision', baseUrl: 'https://api.x.ai/v1' }, { sessionId })
    try {
      const core = createHarnessCore({ storage: new HbsHarnessStorage({ resolveDatabase: getDb }), model: lease.model!, compactor: null, resolveTools: tool.binding.resolveTools })
      const events = []
      for await (const event of core.runTurn({ sessionId, turnId: tool.turnId, message: [{ type: 'text', text: 'Read the retained notebook image.' }] })) events.push(event)
      expect(events.at(-1)?.type).toBe('turn_completed')
      expect(samples).toBe(2)
      expect((await core.getSession(sessionId))?.messages.find(message => message.toolResult?.callId === 'notebook-webp')?.content.find(part => part.type === 'image'))
        .toMatchObject({ source: { mediaType: 'image/webp', data } })
    } finally { lease.release(); scope.dispose() }
  })

  it('reads notebook cells, stored outputs and image selections without filesystem authority', async () => {
    const tool = await reader()
    const files = (await tool.read({ path: CHAT_ATTACHMENT_ADDRESS_ROOT })).attachments as Array<{ path: string; name: string }>
    const address = files.find(file => file.name === 'analysis.ipynb')!.path
    expect(await tool.read({ path: address })).toMatchObject({ availableFormats: ['metadata', 'bytes', 'text', 'notebook'] })
    const first = await tool.read({ path: address, format: 'notebook', length: 1 })
    expect(first).toMatchObject({ totalCells: 3, offsetUnit: 'cells', cells: [{ index: 0, id: 'intro', source: '# 中文😀\n![plot](attachment:plot.png)' }] })
    expect(JSON.stringify(first)).not.toContain(notebookImageFixture.base64)
    const second = await tool.read(first.nextRead as JsonObject)
    expect(second).toMatchObject({ cells: [{ index: 1, outputs: [
      { text: '中文 output\n' }, { data: { 'text/plain': 'plot', 'application/json': { toolName: 'file_read', data: { retained: true } } } },
      { errorName: 'ValueError', traceback: 'first line\nsecond line' },
    ] }] })
    const selectors: JsonObject[] = [{ cell: 0, attachment: 'plot.png' }, { cell: 1, output: 1 }]
    for (const selector of selectors) {
      const image = await tool.run({ path: address, format: 'notebook', notebook_image: selector })
      expect(image.status).toBe('completed')
      expect(image.content.find(part => part.type === 'image')).toMatchObject({ source: { mediaType: 'image/png', data: notebookImageFixture.base64 } })
    }
    const noVision = await reader(sessionId, false)
    expect(await noVision.run({ path: address, format: 'notebook', notebook_image: { cell: 1, output: 1 } })).toMatchObject({ status: 'failed' })
    expect(await noVision.read({ path: address, format: 'notebook', start: 2 })).toMatchObject({ cells: [{ source: 'raw cell' }], nextRead: null })
    expect(await tool.read({ path: address, format: 'bytes' })).toMatchObject({ content: notebookFixtureBytes.toString('base64') })
    expect(await tool.run({ path: address, format: 'notebook', notebook_image: { cell: 0, attachment: '../missing.png' } })).toMatchObject({ status: 'failed' })
    expect(await tool.run({ path: address, format: 'notebook', entry: 'invalid' })).toMatchObject({ status: 'failed' })
    expect(await tool.run({ path: address, format: 'notebook', cursor: 'invalid' })).toMatchObject({ status: 'failed' })
  })

  it('retains precise notebook output values and the exact original attachment after parsing', async () => {
    const tool = await reader()
    const files = (await tool.read({ path: CHAT_ATTACHMENT_ADDRESS_ROOT })).attachments as Array<{ path: string; name: string }>
    const address = files.find(file => file.name === 'precise.ipynb')!.path
    const result = await tool.read({ path: address, format: 'notebook', start: 1, length: 1 })
    expect(result.numberPrecision).toEqual(expect.stringContaining('literal strings'))
    expect(result.cells).toMatchObject([{ executionCount: '9007199254740993', outputs: [
      { text: '中文 output\n' }, { data: { 'application/json': { data: {
        integer: '9007199254740993', fraction: '0.12345678901234567890', overflow: '1e400', underflow: '1e-400',
      } } } }, { errorName: 'ValueError' },
    ] }])
    expect(await tool.read({ path: address, format: 'text' })).toMatchObject({ content: notebookNumberFixtureBytes.toString('utf8') })
    expect(await tool.read({ path: address, format: 'bytes' })).toMatchObject({ content: notebookNumberFixtureBytes.toString('base64') })
  })

  it('advertises supported image attachment formats and reads SVG as inert source text', async () => {
    const tool = await reader()
    const files = (await tool.read({ path: CHAT_ATTACHMENT_ADDRESS_ROOT })).attachments as Array<{ path: string; name: string }>
    const raster = files.find(file => file.name === 'pixel.png')!.path
    expect(await tool.read({ path: raster })).toMatchObject({ availableFormats: ['metadata', 'bytes'] })
    expect(await tool.run({ path: raster, format: 'text' })).toMatchObject({ status: 'failed' })
    expect(await tool.read({ path: raster, format: 'bytes' })).toMatchObject({ content: notebookImageFixture.base64 })
    const svg = files.find(file => file.name === 'drawing.svg')!.path
    expect(await tool.read({ path: svg })).toMatchObject({ availableFormats: ['metadata', 'bytes', 'text'] })
    expect(await tool.read({ path: svg, format: 'text' })).toMatchObject({ content: svgBytes.toString('utf8') })
    expect(await tool.read({ path: svg, format: 'bytes' })).toMatchObject({ content: svgBytes.toString('base64') })
  })

  it('applies the document limit of the current provider to the same retained PDF', async () => {
    const byteLength = 50 * 1024 * 1024 + 1
    const source = await fs.promises.open(path.join(fixture.root, 'large.pdf'), 'w+')
    let storedFile: NonNullable<ChatUserTurnDraftAttachment['storedFile']>
    try {
      await source.write(pdfBytes)
      await source.truncate(byteLength)
      storedFile = await retainChatStoredFile(source.fd, byteLength)
    } finally { await source.close() }
    sessionId = `attachment-${randomUUID()}`
    await seed([{ type: 'file', name: 'large.pdf', content: '', mimeType: 'application/pdf', storedFile }])
    const args = { path: createChatAttachmentReadAddress(readSessionFileAttachments(sessionId)[0]!.attachmentId), format: 'media' }
    const developer = await reader(sessionId, true, [], true, 'google')
    const vertex = await reader(sessionId, true, [], true, 'google-vertex')
    const pdfOnly = await reader(sessionId, true, [], 'pdf')
    expect(await developer.run(args)).toMatchObject({ status: 'failed', content: [{ text: expect.stringContaining('50 MB') }] })
    expect(await pdfOnly.run(args)).toMatchObject({ status: 'failed' })
    const accepted = await vertex.run(args)
    expect(accepted.status).toBe('completed')
    expect(accepted.content.find(part => part.type === 'file')).toMatchObject({ source: { type: 'url', byteLength, sha256: storedFile.sha256 } })
  })

  it('projects native multimodal file parts with slicing controls when providerMultimodalFileSupport is enabled', async () => {
    const disabledTool = await reader(sessionId, true, ['image/png'], false)
    const files = (await disabledTool.read({ path: CHAT_ATTACHMENT_ADDRESS_ROOT })).attachments as Array<{ path: string; name: string }>
    const pdfAddress = files.find(file => file.name === 'report.pdf')!.path
    const docxAddress = files.find(file => file.name === 'word-v1.docx')!.path
    const zipAddress = files.find(file => file.name === 'archive.zip')!.path

    expect((await disabledTool.read({ path: pdfAddress })).availableFormats).not.toContain('media')
    expect(await disabledTool.run({ path: pdfAddress, format: 'media' })).toMatchObject({ status: 'failed' })

    const pdfTool = await reader(sessionId, true, ['image/png'], 'pdf')
    expect((await pdfTool.read({ path: pdfAddress })).availableFormats).toContain('media')
    expect((await pdfTool.read({ path: docxAddress })).availableFormats).not.toContain('media')
    expect(await pdfTool.run({ path: docxAddress, format: 'media' })).toMatchObject({ status: 'failed' })
    expect(await pdfTool.run({ path: pdfAddress, format: 'media', slice: { pages: { startPage: 1 } } })).toMatchObject({ status: 'failed' })
    const whole = await pdfTool.run({ path: pdfAddress, format: 'media' })
    expect(whole.content.find(part => part.type === 'file')).toMatchObject({ source: { mediaType: 'application/pdf', data: pdfBytes.toString('base64') } })

    const mediaTool = await reader(sessionId, true, ['image/png'], true)
    expect((await mediaTool.read({ path: pdfAddress })).availableFormats).toContain('media')
    expect((await mediaTool.read({ path: docxAddress })).availableFormats).toContain('media')
    expect((await mediaTool.read({ path: zipAddress })).availableFormats).not.toContain('media')

    const slicedPdf = await mediaTool.run({
      path: pdfAddress,
      format: 'media',
      detail: 'high',
      slice: { pages: { startPage: 2, endPage: 5, contentLayers: ['page_text', 'page_image'] } },
    })
    expect(slicedPdf.status).toBe('completed')
    expect(slicedPdf.content.find(part => part.type === 'file')).toEqual({
      type: 'file',
      name: 'report.pdf',
      detail: 'high',
      source: {
        type: 'base64',
        data: pdfBytes.toString('base64'),
        mediaType: 'application/pdf',
      },
      slice: {
        pages: { startPage: 2, endPage: 5, contentLayers: ['page_text', 'page_image'] },
      },
    })

    // Rejects mismatched slice kind (spreadsheet slice on PDF)
    expect(await mediaTool.run({
      path: pdfAddress,
      format: 'media',
      slice: { spreadsheet: { sheet_index: 1 } },
    })).toMatchObject({ status: 'failed' })
  })

  function imageQuery(id: string, args: JsonObject = {}, available = true, delegated = false) {
    const view: HarnessTool = { name: 'view_image', inputSchema: { type: 'object' }, execute() { throw new Error('Listing must never invoke a tool.') } }
    const catalog = createHbsHarnessProgrammaticTools([view], false, delegated).find(tool => tool.name === 'access_tool_catalog')!
    return catalog.execute({
      sessionId: id, callId: randomUUID(), turnId: 't', modelTurn: 1, signal: new AbortController().signal,
      availableToolNames: available ? ['view_image', 'access_tool_catalog'] : ['access_tool_catalog'],
      arguments: { query: '@images', arguments_json: JSON.stringify(args) },
    })
  }

  async function imagePage(id: string, args?: JsonObject) {
    const result = await imageQuery(id, args)
    expect(result.status).toBe('completed')
    expect(result.content).toHaveLength(1)
    const part = result.content[0]
    if (part?.type !== 'text') throw new Error('Image catalog must be metadata only')
    return JSON.parse(part.text) as { images: Array<{ path: string; source: string; tool?: string }>; nextCursor: string | null }
  }

  it('restricts @images to the admitted main-session viewer and finds raster file uploads without opening them', async () => {
    expect(await imagePage(sessionId)).toMatchObject({ images: [{ source: 'user', name: 'pixel.png' }], nextCursor: null })
    expect((await imageQuery(sessionId, {}, false)).status).toBe('failed')
    expect((await imageQuery(sessionId, {}, true, true)).status).toBe('failed')
    const invalid: JsonObject[] = [{ sessionId: 'other' }, { cursor: '../other' }, { source: 'other' }, { limit: 0 }]
    for (const args of invalid) {
      expect((await imageQuery(sessionId, args)).status).toBe('failed')
    }
    getDb().prepare(`UPDATE messages SET metadata=json_set(metadata, '$.harnessCoreMessageV1.modelVisibility', 'history_only')
      WHERE session_id = ? AND role = 'user'`).run(sessionId)
    expect((await imagePage(sessionId)).images).toEqual([])
  })

  it('recalls selected screenshots after compaction under current view authority without making copies into new attachments', async () => {
    const id = 'image-history-' + randomUUID()
    createSession({ id, title: 'Screenshots', createdAt: 1, updatedAt: 20, hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE, harnessSessionTranscriptOwnerSeed: 'core_v1' })
    const raw = await encodeFixture({ create: { width: 18, height: 12, channels: 4, background: { r: 200, g: 80, b: 10, alpha: 1 } } })
    const image = { type: 'image' as const, source: { type: 'base64' as const, mediaType: 'image/png', data: raw.toString('base64') }, width: 18, height: 12 }
    const calls = ['observe', 'browser', 'extract_keyframes', 'read_tool_result', 'view_image', 'generate_image']
      .map((name, i) => ({ name, id: `c${i}`, arguments: {}, argumentsJson: '{}' }))
    const receipts: Record<string, JsonObject> = {
      view_image: { path: createChatAttachmentReadAddress('history-1') },
      generate_image: { delivery: 'file_only' },
    }
    const messages: HarnessSessionSnapshot['messages'] = [
      { id: 'u1', role: 'user', createdAt: 1, content: [{ type: 'text', text: 'Check the design' }, { ...image, name: 'design.png' }] },
      { id: 'a1', role: 'assistant', createdAt: 2, content: [], toolCalls: calls },
      ...calls.map(({ id: callId, name: toolName }, i) => ({
        id: `r${i}`, role: 'tool' as const, createdAt: 3 + i, content: i === 2 ? [image, image] : [image],
        toolResult: { toolName, callId, status: 'completed' as const, isError: false },
        ...(receipts[toolName] && { metadata: { hbsProgramData: receipts[toolName] } }),
      })),
      { id: 'final', role: 'assistant', createdAt: 12, content: [{ type: 'text', text: 'Done' }] },
    ]
    await new HbsHarnessStorage({ resolveDatabase: getDb }).save({
      schemaVersion: 1, id, revision: 0, createdAt: 1, updatedAt: 20, messages,
      turns: [{ id: 't1', status: 'completed', inputMessageId: 'u1', assistantMessageId: 'final', outputMessageIds: messages.slice(1).map(m => m.id), startedAt: 1, completedAt: 12 }],
      contextCheckpoints: [{ id: 'cp', sourceMessageCount: messages.length, sourceMessageIds: messages.map(m => m.id),
        createdAt: 14, summary: [{ type: 'text', text: 'Finished' }], estimatedTokensBefore: 5000, estimatedTokensAfter: 50 }],
    }, null)

    const first = await imagePage(id, { limit: 1 })
    expect(first.images).toMatchObject([{ tool: 'extract_keyframes' }])
    expect(first.nextCursor).toBeTruthy()
    const next = await imagePage(id, { cursor: first.nextCursor })
    expect(next.images).toMatchObject([{ tool: 'extract_keyframes' }, { tool: 'browser' }, { tool: 'observe' }, { source: 'user', name: 'design.png' }])
    expect(next.images[0]!.path).not.toBe(first.images[0]!.path)
    expect(JSON.stringify(next)).not.toContain(raw.toString('base64'))
    expect((await imagePage(id, { source: 'user' })).images).toEqual([next.images[3]])
    const address = next.images[2]!.path
    await expect(readSessionViewImageBytes(id, next.images[3]!.path)).resolves.toEqual(raw)
    await expect(readSessionAttachmentBytes(id, address)).rejects.toThrow()
    await expect(readSessionViewImageBytes(sessionId, address)).rejects.toThrow('unavailable')
    const workspace = path.join(fixture.root, 'history-workspace')
    fs.mkdirSync(workspace)
    const deps = { loadWorkspaces: () => [{ id: 'ws', name: 'History', path: workspace, branch: '', sessionId: id }] }
    const context = issueMainOwnedWorkspaceContext(deps, { workspaceId: 'ws', folderPath: workspace, accessMode: 'read-only', sessionId: id, actor: 'user', persistence: 'runtime' })
    try {
      const capability = createBuiltinCapability('view_image')
      const args = { path: address, detail: 'original' }
      const authorize = vi.fn(async (name: string, bytes: Buffer, reread: () => Promise<Buffer>) => {
        expect(name).toBe(address)
        expect(bytes).toEqual(raw)
        expect(await reread()).toEqual(raw)
      })
      const view = () => executeMainOwnedManualWorkspaceCapability({ capability, args, sessionId: id, workspacePath: workspace }, {
        executionContext: context, manualGrant: issueManualWorkbenchWorkspaceCapabilityGrant({ executionContext: context, capabilityId: capability.id, args })!,
        filesystemAuthority: createMainOwnedWorkspaceFilesystemAuthorityPort(deps), authorizeImageRead: authorize,
        providerImageMaxBytes: 1024 * 1024, createProviderImageSidecar: (bytes, detail) => createDecodedProviderImageSidecar(bytes, detail),
        onProviderMediaReady: sidecar => sidecar.dispose(),
      })
      authorize.mockRejectedValueOnce(new Error('transfer denied'))
      await expect(view()).rejects.toThrow('transfer denied')
      expect(await view()).toMatchObject({ ok: true, data: { imageAvailable: true, width: 18, height: 12, detail: 'original' } })
      expect(authorize).toHaveBeenCalledTimes(2)
      authorize.mockImplementationOnce(async () => { revokeMainSessionRuntimeAuthority(id, 'context_reset') })
      await expect(view()).rejects.toThrow('revoked')
    } finally { releaseMainWorkspaceToolExecutionContext(context) }

    const fork = id + '-fork'
    createHbsHarnessCoreSessionBranchThrough({ sourceSessionId: id, throughMessageId: 'final', targetSession: { id: fork, title: 'Fork', createdAt: 21, updatedAt: 21 } })
    const forked = await imagePage(fork, { source: 'tool' })
    expect(forked.images).toHaveLength(4)
    const forkAddress = forked.images[3]!.path
    expect(forkAddress).not.toBe(address)
    await expect(readSessionViewImageBytes(fork, address)).rejects.toThrow('unavailable')
    beginSessionHistoryRewind({ sessionId: id, userMessageId: 'u1', requestId: 'rewind-images', expectedHistoryRevision: getSessionHistoryRevision(id) })
    expect((await imagePage(id)).images).toEqual([])
    await expect(readSessionViewImageBytes(id, address)).rejects.toThrow('unavailable')
    await expect(readSessionViewImageBytes(fork, forkAddress)).resolves.toEqual(raw)
    // Listing probes lengths only. An external change to the indexed blob is
    // caught on the exact read, even though the previously listed path exists.
    getDb().prepare('UPDATE session_image_blobs SET bytes = zeroblob(length(bytes)) WHERE bytes = ?').run(raw)
    expect((await imagePage(fork, { source: 'tool' })).images).toEqual(forked.images)
    await expect(readSessionViewImageBytes(fork, forkAddress)).rejects.toThrow('session_image_blob_invalid')
  })

  it('exposes inline chat-uploaded images through hongbaoshu://attachment for read, write, view_image, generate_image, fork, and rewind', async () => {
    const imgSessionId = `inline-images-${randomUUID()}`
    const firstPng = await encodeFixture({
      create: { width: 32, height: 24, channels: 4, background: { r: 220, g: 40, b: 60, alpha: 1 } },
    })
    const secondPng = await encodeFixture({
      create: { width: 40, height: 28, channels: 4, background: { r: 40, g: 160, b: 220, alpha: 1 } },
    })

    createSession({
      id: imgSessionId,
      title: 'Inline images',
      createdAt: 1,
      updatedAt: 2,
      hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE,
      harnessSessionTranscriptOwnerSeed: 'core_v1',
    })
    const snapshot: HarnessSessionSnapshot = {
      schemaVersion: 1,
      id: imgSessionId,
      revision: 0,
      createdAt: 1,
      updatedAt: 2,
      messages: [
        {
          id: 'u-img-1',
          role: 'user',
          createdAt: 1,
          content: [
            { type: 'text', text: 'Use image 1 and image 2 as references.' },
            { type: 'image', source: { type: 'base64', mediaType: 'image/png', data: firstPng.toString('base64') }, name: 'image.png', width: 32, height: 24 },
            { type: 'image', source: { type: 'base64', mediaType: 'image/png', data: secondPng.toString('base64') }, name: 'image.png', width: 40, height: 28 },
          ],
          metadata: createHbsHarnessCoreUserMetadata({ displayContent: 'Use image 1 and image 2 as references.', userMessageId: 'u-img-1' }),
        },
        { id: 'a-img-1', role: 'assistant', createdAt: 2, content: [{ type: 'text', text: 'ack' }] },
      ],
      turns: [
        { id: 't-img-1', status: 'completed', inputMessageId: 'u-img-1', assistantMessageId: 'a-img-1', outputMessageIds: ['a-img-1'], startedAt: 1, completedAt: 2 },
      ],
      contextCheckpoints: [],
    }
    await new HbsHarnessStorage({ resolveDatabase: getDb }).save(snapshot, null)

    expect(hasHbsSessionFileAttachments(imgSessionId)).toBe(true)

    const tool = await reader(imgSessionId)
    const listed = await tool.read({ path: CHAT_ATTACHMENT_ADDRESS_ROOT })
    const items = listed.attachments as Array<{ path: string; attachmentId: string; kind: string; name: string; width: number; height: number; byteLength: number }>
    expect(items).toHaveLength(2)
    expect(items[0]).toMatchObject({ kind: 'image', name: 'image.png', mimeType: 'image/png', width: 32, height: 24, byteLength: firstPng.byteLength })
    expect(items[1]).toMatchObject({ kind: 'image', name: 'image.png', mimeType: 'image/png', width: 40, height: 28, byteLength: secondPng.byteLength })
    expect(items[0].path).not.toBe(items[1].path)
    expect(items[0].attachmentId).toMatch(/^image-[a-f0-9]{32}$/u)

    const img1Meta = await tool.read({ path: items[0].path })
    expect(img1Meta).toMatchObject({
      kind: 'image',
      availableFormats: ['metadata', 'bytes'],
      workingCopy: { tool: 'write', source_attachment: items[0].path },
    })
    expect(String(img1Meta.imageHelper)).toContain('generate_image')
    expect(await tool.read({ path: items[0].path, format: 'bytes', length: firstPng.byteLength })).toMatchObject({
      content: firstPng.toString('base64'),
      nextCursor: null,
    })
    expect(await tool.run({ path: items[0].path, format: 'text' })).toMatchObject({ status: 'failed' })

    // Workspace tools: write(source_attachment) + view_image(crop/detail) + generate_image(sourceImages)
    const workspace = path.join(fixture.root, 'img-workspace')
    fs.mkdirSync(workspace)
    const dependencies = { loadWorkspaces: () => [{ id: 'img-ws', name: 'Img WS', path: workspace, branch: '', sessionId: imgSessionId }] }
    const authority = createMainOwnedWorkspaceFilesystemAuthorityPort(dependencies)
    const roContext = issueMainOwnedWorkspaceContext(dependencies, { workspaceId: 'img-ws', folderPath: workspace, accessMode: 'read-only', sessionId: imgSessionId, actor: 'user', persistence: 'runtime' })
    const rwContext = issueMainOwnedWorkspaceContext(dependencies, { workspaceId: 'img-ws', folderPath: workspace, accessMode: 'workspace-write', sessionId: imgSessionId, actor: 'user', persistence: 'runtime' })

    try {
      // 1. write(source_attachment) copies exact raw bytes to writable workspace, blocked in read-only
      const writeCap = createBuiltinCapability('file_write')
      const writeArgs = { path: 'saved-ref.png', source_attachment: items[0].path }
      const roWriteGrant = issueManualWorkbenchWorkspaceCapabilityGrant({ executionContext: roContext, capabilityId: writeCap.id, args: writeArgs })!
      await expect(executeMainOwnedManualWorkspaceCapability({ capability: writeCap, args: writeArgs, sessionId: imgSessionId, workspacePath: workspace }, { executionContext: roContext, manualGrant: roWriteGrant, filesystemAuthority: authority })).rejects.toThrow()
      const rwWriteGrant = issueManualWorkbenchWorkspaceCapabilityGrant({ executionContext: rwContext, capabilityId: writeCap.id, args: writeArgs })!
      expect(await executeMainOwnedManualWorkspaceCapability({ capability: writeCap, args: writeArgs, sessionId: imgSessionId, workspacePath: workspace }, { executionContext: rwContext, manualGrant: rwWriteGrant, filesystemAuthority: authority })).toMatchObject({ ok: true, data: { byteLength: firstPng.byteLength, verified: true, originalPreserved: true } })
      expect(fs.readFileSync(path.join(workspace, 'saved-ref.png'))).toEqual(firstPng)

      // 2. view_image with crop + detail="original" works directly on hongbaoshu://attachment/image-... even in read-only mode
      const viewCap = createBuiltinCapability('view_image')
      const viewArgs = { path: items[1].path, detail: 'original', crop: { x: 4, y: 4, width: 16, height: 12, unit: 'px' } }
      const viewGrant = issueManualWorkbenchWorkspaceCapabilityGrant({ executionContext: roContext, capabilityId: viewCap.id, args: viewArgs })!
      const receivedSidecars: ProviderImageSidecar[] = []
      const viewResult = await executeMainOwnedManualWorkspaceCapability(
        { capability: viewCap, args: viewArgs, sessionId: imgSessionId, workspacePath: workspace },
        {
          executionContext: roContext,
          manualGrant: viewGrant,
          filesystemAuthority: authority,
          providerImageMaxBytes: 10 * 1024 * 1024,
          createProviderImageSidecar: (bytes, detail) => createDecodedProviderImageSidecar(bytes, detail),
          onProviderMediaReady: (sidecar) => {
            receivedSidecars.push(sidecar)
          },
        },
      )
      expect(viewResult).toMatchObject({
        ok: true,
        data: { path: items[1].path, width: 16, height: 12, sourceWidth: 40, sourceHeight: 28, detail: 'original', imageAvailable: true },
      })
      expect(receivedSidecars).toHaveLength(1)
      receivedSidecars[0]?.dispose()

      // 3. generate_image directly reads both session inline images into OpenAI multipart FormData even in read-only sandbox
      const generatedPng = await encodeFixture({ create: { width: 16, height: 16, channels: 4, background: { r: 10, g: 200, b: 80, alpha: 1 } } })
      const genFetch = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({
        data: [{ b64_json: generatedPng.toString('base64'), output_format: 'png' }],
      }), { status: 200, headers: { 'content-type': 'application/json' } }))
      const imgConfig = {
        providers: {
          openai: {
            apiKeys: [{ id: 'k1', name: 'Primary', apiKey: 'sk-test-1', enabled: true }],
            baseUrl: 'https://api.openai.com/v1',
          },
        },
        imageGenerationSettings: { execution: 'openai', openaiModel: 'gpt-image-2.6-sunburst', googleModel: 'gemini-nano-banana-2.1' },
      } as unknown as AppConfig
      const genOutcome = await runRuntimeImageGeneration({
        args: {
          prompt: 'Compose subject from image 1 using pose from image 2',
          sourceImages: [items[0].path, items[1].path],
        },
        sessionId: imgSessionId,
        executionContext: roContext,
        filesystemAuthority: authority,
        readOnlySandbox: true,
        configSnapshot: imgConfig,
        fetchImpl: genFetch,
      })
      expect(genOutcome.status).toBe('completed')
      expect(genFetch).toHaveBeenCalledOnce()
      const [genUrl, genInit] = genFetch.mock.calls[0]!
      expect(String(genUrl)).toBe('https://api.openai.com/v1/images/edits')
      const formImages = (genInit?.body as FormData).getAll('image[]')
      expect(formImages).toHaveLength(2)
      expect(Buffer.from(await (formImages[0] as Blob).arrayBuffer())).toEqual(firstPng)
      expect(Buffer.from(await (formImages[1] as Blob).arrayBuffer())).toEqual(secondPng)

      // 4. Cross-session isolation: another session cannot access imgSessionId's inline image URI
      const otherGen = await runRuntimeImageGeneration({
        args: { prompt: 'Unauthorized cross-session edit', sourceImages: [items[0].path] },
        sessionId,
        executionContext: roContext,
        filesystemAuthority: authority,
        readOnlySandbox: true,
        configSnapshot: imgConfig,
        fetchImpl: genFetch,
      })
      expect(otherGen).toMatchObject({ status: 'failed', reasonCode: 'image_input_file_read_failed' })

      // 5. Forked session inherits inline images via history_image_refs
      const forkId = `${imgSessionId}-fork`
      createHbsHarnessCoreSessionBranchThrough({
        sourceSessionId: imgSessionId,
        throughMessageId: 'a-img-1',
        targetSession: { id: forkId, title: 'Forked inline images', createdAt: 10, updatedAt: 10 },
      })
      const forkTool = await reader(forkId)
      const forkListed = await forkTool.read({ path: CHAT_ATTACHMENT_ADDRESS_ROOT })
      expect((forkListed.attachments as Array<{ path: string }>).map(item => item.path)).toEqual([items[0].path, items[1].path])
      expect(await forkTool.read({ path: items[1].path, format: 'bytes', length: secondPng.byteLength })).toMatchObject({
        content: secondPng.toString('base64'),
        nextCursor: null,
      })

      // 6. Rewinding removes visibility of the inline images from the current session while leaving the fork intact
      beginSessionHistoryRewind({
        sessionId: imgSessionId,
        userMessageId: 'u-img-1',
        requestId: 'rewind-inline-images',
        expectedHistoryRevision: getSessionHistoryRevision(imgSessionId),
      })
      expect(hasHbsSessionFileAttachments(imgSessionId)).toBe(false)
      const postRewindGen = await runRuntimeImageGeneration({
        args: { prompt: 'After rewind', sourceImages: [items[0].path] },
        sessionId: imgSessionId,
        executionContext: roContext,
        filesystemAuthority: authority,
        readOnlySandbox: true,
        configSnapshot: imgConfig,
        fetchImpl: genFetch,
      })
      expect(postRewindGen).toMatchObject({ status: 'failed', reasonCode: 'image_input_file_read_failed' })
      expect(await (await reader(forkId)).read({ path: items[0].path, format: 'bytes', length: firstPng.byteLength })).toMatchObject({
        content: firstPng.toString('base64'),
      })
    } finally {
      releaseMainWorkspaceToolExecutionContext(roContext)
      releaseMainWorkspaceToolExecutionContext(rwContext)
    }
  })
})

describe('public retained attachment read cache lifecycle', () => {
  type HelperInput = Parameters<MediaToolingService['readChatAttachmentDocument']>[0]
  type ToolResult = Awaited<ReturnType<HarnessTool['execute']>>
  const makePdfBytes = (version = 'one') => Buffer.from(`%PDF-1.4\nretained ${version}\n%%EOF`)
  const zipEntry = 'nested/data.txt'
  const zipText = 'A😀BCDE'
  const cacheZipBytes = Buffer.from(zipSync({ [zipEntry]: strToU8(zipText) }))
  const cacheParents = new Set<string>()
  const releases: Array<() => void> = []
  let cacheSessionId = ''

  function deferred<T>() {
    let resolve!: (value: T) => void
    let reject!: (reason: unknown) => void
    const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
    return { promise, resolve, reject }
  }

  function remember(input: HelperInput) {
    cacheParents.add(path.dirname(path.dirname(path.dirname(input.absolutePath))))
  }

  function writePdf(input: HelperInput, texts = ['abcdef', 'second page']) {
    remember(input)
    if (!input.pdfOutputDirectory || input.pdfStartPage === undefined) throw new Error('Expected paged PDF helper contract')
    const pages: Array<{ number: number; characters: number; withoutText: boolean }> = []
    let characters = 0
    for (let index = input.pdfStartPage; index < texts.length; index += 1) {
      const content = texts[index] + '\n'
      const size = Array.from(content).length
      fs.writeFileSync(path.join(input.pdfOutputDirectory, `page-${index + 1}.txt`), content)
      pages.push({ number: index + 1, characters: size, withoutText: !texts[index].trim() })
      characters += size
      if (characters > input.length) break
    }
    return { pageCount: texts.length, pages, guidance: 'Text layer only; inspect rendered pages without text.' }
  }

  function writeZip(input: HelperInput) {
    remember(input)
    if (!input.entryOutputPath || input.entry !== zipEntry) throw new Error('Expected retained ZIP entry contract')
    const bytes = Buffer.from(zipText)
    fs.writeFileSync(input.entryOutputPath, bytes)
    return { entry: zipEntry, byteLength: bytes.length }
  }

  async function saveAttachment(bytes: Buffer) {
    const storage = new HbsHarnessStorage({ resolveDatabase: getDb })
    const previous = await storage.load(cacheSessionId)
    const userAttachments: ChatUserTurnDraftAttachment[] = [
      { type: 'file', name: 'report.pdf', mimeType: 'application/pdf', content: bytes.toString('base64') },
      { type: 'file', name: 'archive.zip', mimeType: 'application/zip', content: cacheZipBytes.toString('base64') },
    ]
    const user = {
      id: 'u1', role: 'user' as const, createdAt: 1, content: [{ type: 'text' as const, text: 'read the retained attachment' }],
      metadata: createHbsHarnessCoreUserMetadata({ displayContent: 'read the retained attachment', userMessageId: 'u1', attachments: userAttachments }),
    }
    if (previous) {
      const row = encodeHarnessMessageToHbsDbMessage(cacheSessionId, user)
      expect(getDb().prepare('UPDATE messages SET metadata = ?, attachments = ? WHERE session_id = ? AND id = ?').run(row.metadata, row.attachments, cacheSessionId, 'u1').changes).toBe(1)
    } else {
      const snapshot: HarnessSessionSnapshot = {
        schemaVersion: 1, id: cacheSessionId, revision: 0, createdAt: 1, updatedAt: 2,
        messages: [user, { id: 'a1', role: 'assistant', createdAt: 2, content: [{ type: 'text', text: 'ready' }] }],
        turns: [{ id: 't1', status: 'completed', inputMessageId: 'u1', assistantMessageId: 'a1', outputMessageIds: ['a1'], startedAt: 1, completedAt: 2 }],
        contextCheckpoints: [],
      }
      await storage.save(snapshot, null)
    }
    return createChatAttachmentReadAddress(readSessionFileAttachments(cacheSessionId)[0].attachmentId)
  }

  async function cacheReader(signal = new AbortController().signal, id = cacheSessionId) {
    const snapshot = await new HbsHarnessStorage({ resolveDatabase: getDb }).load(id)
    if (!snapshot) throw new Error('Missing session snapshot')
    const turnId = `reader-${randomUUID()}`
    const binding = createHbsHarnessSessionReadToolBinding({ sessionId: id, turnId, runtimeAuthorityGeneration: getMainSessionRuntimeAuthorityGeneration(id) })
    const tools = await binding.resolveTools({
      sessionId: id, turnId, signal,
      session: { ...snapshot, turns: [...snapshot.turns, { id: turnId, status: 'running', inputMessageId: 'read-input', outputMessageIds: [], startedAt: 3, runtimeId: 'reader-runtime' }] },
    })
    expect(tools.map((tool) => tool.name)).toEqual(['read'])
    const tool = tools[0]
    return { run: (args: JsonObject) => tool.execute({ sessionId: id, turnId, modelTurn: 1, callId: randomUUID(), arguments: args, signal }) }
  }

  function completed(result: ToolResult): JsonObject {
    expect(result.status).toBe('completed')
    const part = result.content[0]
    if (part?.type !== 'text') throw new Error('Expected a text result')
    return JSON.parse(part.text) as JsonObject
  }

  beforeEach(async () => {
    fs.mkdirSync(artifactParent, { recursive: true })
    fixture.root = fs.mkdtempSync(path.join(artifactParent, 'attachment-cache-public-'))
    cacheSessionId = `cache-${randomUUID()}`
    createSession({ id: cacheSessionId, title: 'Attachment cache', createdAt: 1, updatedAt: 2, hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE, harnessSessionTranscriptOwnerSeed: 'core_v1' })
    await saveAttachment(makePdfBytes())
    initializeSessionRuntimeCacheLifecycle()
  })

  afterEach(async () => {
    for (const release of releases.splice(0)) release()
    await shutdownSessionRuntimeCacheLifecycle()
    vi.restoreAllMocks()
    await closeDatabase()
    for (const directory of cacheParents) {
      if (path.basename(directory).startsWith('hbs-chat-attachment-cache-') && fs.existsSync(directory) && fs.readdirSync(directory).length === 0) fs.rmdirSync(directory)
    }
    cacheParents.clear()
    if (path.dirname(fixture.root) === artifactParent) await fs.promises.rm(fixture.root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
  })

  it('rejects the old cursor and reparses changed bytes under the same retained attachment id', async () => {
    const helper = vi.spyOn(MediaToolingService.prototype, 'readChatAttachmentDocument').mockImplementation(async (input) => writePdf(input, [fs.readFileSync(input.absolutePath).includes(Buffer.from('two')) ? 'UVWXYZ' : 'abcdef']))
    const tool = await cacheReader()
    const address = createChatAttachmentReadAddress(readSessionFileAttachments(cacheSessionId)[0].attachmentId)
    const first = completed(await tool.run({ path: address, format: 'pdf_text', length: 3 }))
    expect(first).toMatchObject({ text: 'abc', nextCursor: expect.any(String) })
    expect(completed(await tool.run(first.nextRead as JsonObject))).toMatchObject({ text: 'def' })
    expect(helper).toHaveBeenCalledTimes(1)
    expect(await saveAttachment(makePdfBytes('two'))).toBe(address)
    expect(await tool.run(first.nextRead as JsonObject)).toMatchObject({ status: 'failed' })
    expect(helper).toHaveBeenCalledTimes(1)
    expect(completed(await tool.run({ path: address, format: 'pdf_text', length: 3 }))).toMatchObject({ text: 'UVW' })
    expect(helper).toHaveBeenCalledTimes(2)
    expect(helper.mock.calls[0][0].absolutePath).not.toBe(helper.mock.calls[1][0].absolutePath)
    expect(readSessionFileAttachments(cacheSessionId)[0].content).toBe(makePdfBytes('two').toString('base64'))
  })

  it('shares concurrent extraction while one reader cancels and the other continues', async () => {
    const entered = deferred<HelperInput>(), gate = deferred<void>()
    releases.push(() => gate.resolve())
    const helper = vi.spyOn(MediaToolingService.prototype, 'readChatAttachmentDocument').mockImplementation(async (input) => { remember(input); entered.resolve(input); await gate.promise; return writePdf(input) })
    const firstController = new AbortController(), secondController = new AbortController()
    const first = await cacheReader(firstController.signal), second = await cacheReader(secondController.signal)
    const args = { path: createChatAttachmentReadAddress(readSessionFileAttachments(cacheSessionId)[0].attachmentId), format: 'pdf_text', length: 3 }
    const one = first.run(args), two = second.run(args)
    const input = await entered.promise
    expect(helper).toHaveBeenCalledTimes(1)
    firstController.abort(new Error('Only first reader stopped'))
    expect(await one).toMatchObject({ status: 'cancelled' })
    expect(input.signal?.aborted).toBe(false)
    gate.resolve()
    expect(completed(await two)).toMatchObject({ text: 'abc' })
    expect(completed(await (await cacheReader()).run(args))).toMatchObject({ text: 'abc' })
    expect(helper).toHaveBeenCalledTimes(1)
  })

  it('extends PDF pages once and rebuilds a missing prefix before extending a later window', async () => {
    const helper = vi.spyOn(MediaToolingService.prototype, 'readChatAttachmentDocument').mockImplementation(async (input) => writePdf(input, ['abcdef', 'second page', 'third page']))
    const tool = await cacheReader()
    const address = createChatAttachmentReadAddress(readSessionFileAttachments(cacheSessionId)[0].attachmentId)
    expect(completed(await tool.run({ path: address, format: 'pdf_text', length: 3 }))).toMatchObject({ text: 'abc' })
    expect(completed(await tool.run({ path: address, format: 'pdf_text', start: 3, length: 5 }))).toMatchObject({ text: 'def\ns' })
    expect(helper.mock.calls.map(([input]) => input.pdfStartPage)).toEqual([0, 1])
    fs.unlinkSync(path.join(helper.mock.calls[0][0].pdfOutputDirectory!, 'page-1.txt'))
    expect(completed(await tool.run({ path: address, format: 'pdf_text', start: 2, length: 20 }))).toMatchObject({ text: 'cdef\nsecond page\nthi' })
    expect(helper.mock.calls.map(([input]) => input.pdfStartPage)).toEqual([0, 1, 0])
  })

  it('keeps a fork with identical attachment ids and bytes in a separate session cache', async () => {
    const helper = vi.spyOn(MediaToolingService.prototype, 'readChatAttachmentDocument').mockImplementation(async (input) => writePdf(input))
    const sourceAttachment = readSessionFileAttachments(cacheSessionId)[0]
    const args = { path: createChatAttachmentReadAddress(sourceAttachment.attachmentId), format: 'pdf_text', length: 3 }
    expect(completed(await (await cacheReader()).run(args))).toMatchObject({ text: 'abc' })
    const forkId = `${cacheSessionId}-fork`
    createHbsHarnessCoreSessionBranchThrough({ sourceSessionId: cacheSessionId, throughMessageId: 'a1', targetSession: { id: forkId, title: 'fork', createdAt: 10, updatedAt: 10 } })
    expect(readSessionFileAttachments(forkId)[0]).toMatchObject({ attachmentId: sourceAttachment.attachmentId, content: sourceAttachment.content })
    const fork = await cacheReader(undefined, forkId)
    expect(completed(await fork.run(args))).toMatchObject({ text: 'abc' })
    expect(helper).toHaveBeenCalledTimes(2)
    const originalPath = helper.mock.calls[0][0].absolutePath, forkPath = helper.mock.calls[1][0].absolutePath
    expect(forkPath).not.toBe(originalPath)
    revokeMainSessionRuntimeAuthority(cacheSessionId, 'context_reset')
    await vi.waitFor(() => expect(fs.existsSync(originalPath)).toBe(false))
    expect(fs.existsSync(forkPath)).toBe(true)
    expect(completed(await fork.run(args))).toMatchObject({ text: 'abc' })
    expect(helper).toHaveBeenCalledTimes(2)
  })

  it('aborts extraction after the final reader cancels, removes partial files and permits a fresh attempt', async () => {
    const entered = deferred<HelperInput>(), gate = deferred<void>()
    releases.push(() => gate.resolve())
    const helper = vi.spyOn(MediaToolingService.prototype, 'readChatAttachmentDocument').mockImplementationOnce(async (input) => {
      remember(input)
      fs.writeFileSync(path.join(input.pdfOutputDirectory!, 'page-1.txt'), 'partial')
      input.signal!.addEventListener('abort', () => gate.reject(input.signal!.reason), { once: true })
      entered.resolve(input)
      await gate.promise
      return writePdf(input)
    }).mockImplementation(async (input) => writePdf(input))
    const oneController = new AbortController(), twoController = new AbortController()
    const one = await cacheReader(oneController.signal), two = await cacheReader(twoController.signal)
    const args = { path: createChatAttachmentReadAddress(readSessionFileAttachments(cacheSessionId)[0].attachmentId), format: 'pdf_text', length: 3 }
    const first = one.run(args), second = two.run(args)
    const input = await entered.promise
    oneController.abort(); expect(await first).toMatchObject({ status: 'cancelled' })
    expect(input.signal?.aborted).toBe(false)
    twoController.abort(); expect(await second).toMatchObject({ status: 'cancelled' })
    expect(input.signal?.aborted).toBe(true)
    await vi.waitFor(() => expect(fs.existsSync(input.pdfOutputDirectory!)).toBe(false))
    expect(completed(await (await cacheReader()).run(args))).toMatchObject({ text: 'abc' })
    expect(helper).toHaveBeenCalledTimes(2)
  })

  it('does not revive a revoked projection when an old helper finishes after the new generation', async () => {
    const entered = deferred<HelperInput>(), gate = deferred<void>()
    releases.push(() => gate.resolve())
    const helper = vi.spyOn(MediaToolingService.prototype, 'readChatAttachmentDocument').mockImplementationOnce(async (input) => {
      remember(input); entered.resolve(input); await gate.promise; return writePdf(input, ['late stale'])
    }).mockImplementation(async (input) => writePdf(input, ['fresh current']))
    const old = await cacheReader()
    const args = { path: createChatAttachmentReadAddress(readSessionFileAttachments(cacheSessionId)[0].attachmentId), format: 'pdf_text', length: 5 }
    const pending = old.run(args)
    const input = await entered.promise
    revokeMainSessionRuntimeAuthority(cacheSessionId, 'context_reset')
    expect(input.signal?.aborted).toBe(true)
    const current = await cacheReader()
    expect(completed(await current.run(args))).toMatchObject({ text: 'fresh' })
    gate.resolve()
    expect(await pending).toMatchObject({ status: 'failed' })
    await vi.waitFor(() => expect(fs.existsSync(path.dirname(input.absolutePath))).toBe(false))
    expect(completed(await current.run(args))).toMatchObject({ text: 'fresh' })
    expect(helper).toHaveBeenCalledTimes(2)
    expect(await old.run(args)).toMatchObject({ status: 'failed' })
  })

  it('reports a genuine parser failure once, removes its partial output, and retries only on a new read', async () => {
    let failedDirectory = ''
    const helper = vi.spyOn(MediaToolingService.prototype, 'readChatAttachmentDocument').mockImplementationOnce(async (input) => {
      remember(input); failedDirectory = input.pdfOutputDirectory!
      fs.writeFileSync(path.join(failedDirectory, 'page-1.txt'), 'uncommitted partial result')
      throw new Error('fixture parser failed')
    }).mockImplementation(async (input) => writePdf(input))
    const tool = await cacheReader()
    const args = { path: createChatAttachmentReadAddress(readSessionFileAttachments(cacheSessionId)[0].attachmentId), format: 'pdf_text', length: 3 }
    const failed = await tool.run(args)
    expect(failed).toMatchObject({ status: 'failed' })
    expect(JSON.stringify(failed.content)).toContain('fixture parser failed')
    expect(helper).toHaveBeenCalledTimes(1)
    expect(fs.existsSync(failedDirectory)).toBe(false)
    expect(completed(await tool.run(args))).toMatchObject({ text: 'abc' })
    expect(completed(await tool.run(args))).toMatchObject({ text: 'abc' })
    expect(helper).toHaveBeenCalledTimes(2)
    expect(readSessionFileAttachments(cacheSessionId)[0].content).toBe(makePdfBytes().toString('base64'))
  })

  it('retains successful earlier PDF pages when a later extraction fails', async () => {
    let failedDirectory = ''
    const helper = vi.spyOn(MediaToolingService.prototype, 'readChatAttachmentDocument')
      .mockImplementationOnce(async (input) => writePdf(input))
      .mockImplementationOnce(async (input) => {
        remember(input); failedDirectory = input.pdfOutputDirectory!
        expect(input.pdfStartPage).toBe(1)
        fs.writeFileSync(path.join(failedDirectory, 'page-2.txt'), 'uncommitted later page')
        throw new Error('fixture later page failed')
      }).mockImplementation(async (input) => writePdf(input))
    const tool = await cacheReader()
    const first = { path: createChatAttachmentReadAddress(readSessionFileAttachments(cacheSessionId)[0].attachmentId), format: 'pdf_text', length: 3 }
    expect(completed(await tool.run(first))).toMatchObject({ text: 'abc' })
    const cachedPage = path.join(helper.mock.calls[0][0].pdfOutputDirectory!, 'page-1.txt')
    const later = { ...first, start: 7 }
    const failed = await tool.run(later)
    expect(failed).toMatchObject({ status: 'failed' })
    expect(JSON.stringify(failed.content)).toContain('fixture later page failed')
    expect(helper).toHaveBeenCalledTimes(2)
    expect(fs.existsSync(failedDirectory)).toBe(false)
    expect(fs.existsSync(cachedPage)).toBe(true)
    expect(completed(await tool.run(first))).toMatchObject({ text: 'abc' })
    expect(helper).toHaveBeenCalledTimes(2)
    expect(completed(await tool.run(later))).toMatchObject({ text: 'sec' })
    expect(helper.mock.calls.map(([input]) => input.pdfStartPage)).toEqual([0, 1, 1])
  })

  it('reuses one decoded ZIP entry for Unicode text pages and exact byte windows', async () => {
    const address = createChatAttachmentReadAddress(readSessionFileAttachments(cacheSessionId)[1].attachmentId)
    const helper = vi.spyOn(MediaToolingService.prototype, 'readChatAttachmentDocument').mockImplementation(async (input) => writeZip(input))
    const tool = await cacheReader()
    const first = completed(await tool.run({ path: address, format: 'zip_entry_text', entry: zipEntry, length: 2 }))
    expect(first).toMatchObject({ content: 'A😀', offsetUnit: 'characters' })
    expect(completed(await tool.run(first.nextRead as JsonObject))).toMatchObject({ content: 'BC' })
    const bytes = completed(await tool.run({ path: address, format: 'zip_entry_bytes', entry: zipEntry, start: 1, length: 4 }))
    expect(bytes).toMatchObject({ content: Buffer.from('😀').toString('base64'), offsetUnit: 'bytes' })
    expect(helper).toHaveBeenCalledTimes(1)
    expect(readSessionFileAttachments(cacheSessionId)[1].content).toBe(cacheZipBytes.toString('base64'))
  })

  it.each(['pdf_text', 'zip_entry_text'] as const)('rebuilds missing private %s data from the retained original', async (format) => {
    const address = createChatAttachmentReadAddress(readSessionFileAttachments(cacheSessionId)[format === 'pdf_text' ? 0 : 1].attachmentId)
    let output = ''
    const helper = vi.spyOn(MediaToolingService.prototype, 'readChatAttachmentDocument').mockImplementation(async (input) => {
      output = input.pdfOutputDirectory ? path.join(input.pdfOutputDirectory, 'page-1.txt') : input.entryOutputPath!
      return format === 'pdf_text' ? writePdf(input) : writeZip(input)
    })
    const tool = await cacheReader()
    const args = { path: address, format, length: 2, ...(format === 'zip_entry_text' ? { entry: zipEntry } : {}) }
    const first = completed(await tool.run(args))
    fs.unlinkSync(output)
    const rebuilt = completed(await tool.run(args))
    expect(format === 'pdf_text' ? rebuilt.text : rebuilt.content).toBe(format === 'pdf_text' ? first.text : first.content)
    expect(helper).toHaveBeenCalledTimes(2)
  })

  it('cleans up at shutdown and starts a new private run instead of reusing the previous extraction', async () => {
    const helper = vi.spyOn(MediaToolingService.prototype, 'readChatAttachmentDocument').mockImplementation(async (input) => writePdf(input))
    const tool = await cacheReader()
    const args = { path: createChatAttachmentReadAddress(readSessionFileAttachments(cacheSessionId)[0].attachmentId), format: 'pdf_text', length: 3 }
    expect(completed(await tool.run(args))).toMatchObject({ text: 'abc' })
    const original = helper.mock.calls[0][0].absolutePath
    await shutdownSessionRuntimeCacheLifecycle()
    expect(fs.existsSync(original)).toBe(false)
    expect(await tool.run(args)).toMatchObject({ status: 'failed' })
    expect(helper).toHaveBeenCalledTimes(1)
    initializeSessionRuntimeCacheLifecycle()
    expect(completed(await (await cacheReader()).run(args))).toMatchObject({ text: 'abc' })
    expect(helper).toHaveBeenCalledTimes(2)
    expect(helper.mock.calls[1][0].absolutePath).not.toBe(original)
  })

  it('waits for all source cleanups before reporting a shutdown cleanup failure', async () => {
    const helper = vi.spyOn(MediaToolingService.prototype, 'readChatAttachmentDocument').mockImplementation(async (input) => input.format === 'pdf_text' ? writePdf(input) : writeZip(input))
    const tool = await cacheReader()
    const files = readSessionFileAttachments(cacheSessionId)
    completed(await tool.run({ path: createChatAttachmentReadAddress(files[0].attachmentId), format: 'pdf_text', length: 2 }))
    completed(await tool.run({ path: createChatAttachmentReadAddress(files[1].attachmentId), format: 'zip_entry_text', entry: zipEntry, length: 2 }))
    const failedSource = path.dirname(helper.mock.calls[0][0].absolutePath)
    const delayedSource = path.dirname(helper.mock.calls[1][0].absolutePath)
    const runDirectory = path.dirname(failedSource)
    const reached = deferred<void>(), gate = deferred<void>()
    releases.push(() => gate.resolve())
    const remove = fs.promises.rm.bind(fs.promises)
    const removal = vi.spyOn(fs.promises, 'rm').mockImplementation(async (target, options) => {
      if (String(target) === failedSource) throw Object.assign(new Error('fixture cleanup denied'), { code: 'EPERM' })
      if (String(target) === delayedSource) { reached.resolve(); await gate.promise }
      return remove(target, options)
    })
    let settled = false
    const closing = shutdownSessionRuntimeCacheLifecycle().then(() => { settled = true; return undefined }, (error) => { settled = true; return error as Error })
    try {
      await reached.promise
      expect(settled).toBe(false)
      gate.resolve()
      expect(await closing).toBeInstanceOf(Error)
      expect(fs.existsSync(delayedSource)).toBe(false)
    } finally {
      gate.resolve(); await closing; removal.mockRestore()
      if (path.dirname(runDirectory) === [...cacheParents][0]) await remove(runDirectory, { recursive: true, force: true })
    }
  })

  it('starts a usable run even when an abandoned run cannot be cleaned up', async () => {
    const helper = vi.spyOn(MediaToolingService.prototype, 'readChatAttachmentDocument').mockImplementation(async (input) => writePdf(input))
    const tool = await cacheReader()
    const args = { path: createChatAttachmentReadAddress(readSessionFileAttachments(cacheSessionId)[0].attachmentId), format: 'pdf_text', length: 3 }
    completed(await tool.run(args))
    const cacheParent = path.dirname(path.dirname(path.dirname(helper.mock.calls[0][0].absolutePath)))
    await shutdownSessionRuntimeCacheLifecycle()
    const abandonedPid = 424242
    const abandoned = path.join(cacheParent, `run-${abandonedPid}-${randomUUID()}`)
    fs.mkdirSync(abandoned)
    fs.writeFileSync(path.join(abandoned, 'partial.bin'), 'old private output')
    const kill = process.kill.bind(process)
    const probe = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (pid === abandonedPid) throw Object.assign(new Error('fixture dead process'), { code: 'ESRCH' })
      return kill(pid, signal)
    })
    const remove = fs.promises.rm.bind(fs.promises)
    const removal = vi.spyOn(fs.promises, 'rm').mockImplementation(async (target, options) => {
      if (String(target) === abandoned) throw Object.assign(new Error('fixture old cleanup denied'), { code: 'EPERM' })
      return remove(target, options)
    })
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      initializeSessionRuntimeCacheLifecycle()
      expect(completed(await (await cacheReader()).run(args))).toMatchObject({ text: 'abc' })
      expect(helper).toHaveBeenCalledTimes(2)
      expect(fs.existsSync(abandoned)).toBe(true)
      expect(logged).toHaveBeenCalled()
    } finally {
      await shutdownSessionRuntimeCacheLifecycle()
      removal.mockRestore(); probe.mockRestore(); logged.mockRestore()
      await remove(abandoned, { recursive: true, force: true })
    }
  })
})
