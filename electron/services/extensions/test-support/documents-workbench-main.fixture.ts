// SPDX-License-Identifier: MPL-2.0
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { app, BrowserWindow, ipcMain, protocol, type WebFrameMain } from 'electron'
import { createHarnessCore, UTF8_BYTE_UPPER_BOUND_INPUT_TOKEN_ESTIMATOR } from '@hongbaoshu/harness-core'
import { getExtensionManager } from '../extension-manager-instance'
import { registerExtensionsHandlers } from '../../../ipc/extensions/extensions-handler'
import { bindLiveMediaWindow } from '../../../ipc/runtime/live-video-grant'
import { registerChatComposerDraftHandler } from '../../../ipc/chat/composer/chat-composer-draft-handler'
import { createDocumentsAiPort, registerDocumentsHandlers } from '../../../ipc/workspace/documents-handler'
import { DocumentsEditingService } from '../../workspace/documents/documents-editing-service'
import { SelectionAiPersistedRunCoordinator } from '../../chat/selection-ai/selection-ai-persisted-run-coordinator'
import { completeSelectionAiPersistedProviderRun } from '../../chat/selection-ai/selection-ai-persisted-provider-completion'
import { createHostPinnedAppLocation } from '../../host/host-pinned-app-location'
import { createMainOwnedSession } from '../../persistence/main-owned-session-service'
import { getDb, closeDatabase } from '../../persistence/database/app-database'
import { readChatAttachmentBytes } from '../../persistence/chat-stored-file'
import { WorkspaceRegistryService } from '../../workspace/registry/workspace-registry-service'
import { normalizeFilesystemPathForComparison } from '../../sandbox/filesystem/filesystem-path-normalization'
import { createMainOwnedWorkspaceFilesystemAuthorityPort, createMainOwnedWorkspaceSidecarAuthorityHost } from '../../workspace/files/workspace-filesystem-authority-composition'
import { installWorkspaceFilesystemAuthorityPort } from '../../workspace/files/workspace-filesystem-authority-port'
import { installWorkspaceSidecarAuthorityHost } from '../../workspace/sidecars/workspace-sidecar-authority-port'
import { EXTENSION_CHANNELS } from '@shared/extensions/extensionContracts'
import { CHAT_TURN_CONTROL_CHANGED_CHANNEL } from '@shared/chat/chatTurnControl'
import type { HbsDocumentsMethods, HbsDocumentsMethod, HbsDocumentsResult } from '@hongbaoshu/frontend-api/experimental'

const directory = path.resolve(process.argv[2]), host = path.join(directory, 'host')
app.setPath('userData', path.join(directory, 'user-data'))
protocol.registerSchemesAsPrivileged([{ scheme: 'hbs-extension', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } }])
let win: BrowserWindow | undefined, stage = 'setup', releaseModel: (() => void) | undefined
const messages: string[] = [], modelInputs: string[] = []
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
const until = async (read: () => Promise<unknown> | unknown, label: string) => { for (let n = 0; n < 200; n++) { if (await read()) return; await sleep(40) } throw new Error(label) }
const ui = (code: string) => win!.webContents.executeJavaScript(code)
const input = (selector: string, value: string) => `(()=>{const element=document.querySelector(${JSON.stringify(selector)});if(!element)throw new Error('Missing input');const prototype=element.tagName==='TEXTAREA'?HTMLTextAreaElement.prototype:HTMLInputElement.prototype;Object.getOwnPropertyDescriptor(prototype,'value').set.call(element,${JSON.stringify(value)});element.dispatchEvent(new Event('input',{bubbles:true}));})()`
const button = (label: string) => `(()=>{const buttons=[...document.querySelectorAll('button')];const element=buttons.find(item=>item.offsetParent!==null&&item.textContent.trim()===${JSON.stringify(label)});if(!element)throw new Error('Missing button '+${JSON.stringify(label)}+' '+JSON.stringify(buttons.map(item=>({text:item.textContent,visible:!!item.offsetParent,rect:item.getBoundingClientRect().toJSON()}))));element.click()})()`
const frames = () => win!.webContents.mainFrame.frames.filter(frame => frame.url.startsWith('hbs-extension:'))
async function request<M extends HbsDocumentsMethod>(frame: WebFrameMain, method: M, input: HbsDocumentsMethods[M]['input']): Promise<HbsDocumentsMethods[M]['output']> {
  const result = await frame.executeJavaScript(`new Promise(resolve=>{const requestId=crypto.randomUUID();const listen=event=>{if(event.data?.requestId===requestId){window.removeEventListener('message',listen);resolve(event.data.result)}};window.addEventListener('message',listen);parent.postMessage({channel:'hbs:app',requestId,type:'documents:request',request:${JSON.stringify({ method, input })}},'*')})`)
  const checked = result as HbsDocumentsResult<HbsDocumentsMethods[M]['output']>
  assert.equal(checked.ok, true, JSON.stringify(checked)); return checked.value
}
const timeout = setTimeout(() => { void fs.writeFile(path.join(directory, 'report.json'), JSON.stringify({ ok: false, stage, messages, error: 'timeout' })).finally(() => app.exit(2)) }, 85_000)
void app.whenReady().then(async () => {
  const workspace = { id: 'documents-electron-workspace', name: 'Documents 验证', path: path.join(directory, 'workspace'), branch: '' }
  await fs.mkdir(workspace.path, { recursive: true })
  const unreadableCatalog = path.join(workspace.path, 'docs', 'unreadable')
  await fs.mkdir(unreadableCatalog, { recursive: true })
  const originalOpenDirectory = fs.opendir.bind(fs)
  let denyCatalog = true
  fs.opendir = (async (...args: Parameters<typeof fs.opendir>) => {
    if (denyCatalog && String(args[0]) === unreadableCatalog) throw Object.assign(new Error('fixture access denied'), { code: 'EACCES' })
    return originalOpenDirectory(...args)
  }) as typeof fs.opendir
  const registry = new WorkspaceRegistryService({ normalizeFilesystemPathForComparison }); registry.saveWorkspaces([workspace])
  const dependencies = { loadWorkspaces: () => registry.loadWorkspaces() }
  installWorkspaceFilesystemAuthorityPort(createMainOwnedWorkspaceFilesystemAuthorityPort(dependencies))
  installWorkspaceSidecarAuthorityHost(createMainOwnedWorkspaceSidecarAuthorityHost(dependencies))
  const sessions = ['主会话', '侧会话'].map(title => createMainOwnedSession({ title, provisional: false, initialMetadata: { preferredBackendType: 'native_agent', preferredApiProvider: 'fixture', preferredModelId: 'api_fixture::model-a' } }))
  ipcMain.handle('d1:bootstrap', () => ({ workspace, sessions }))
  const coordinator = new SelectionAiPersistedRunCoordinator({ completeProvider: request => completeSelectionAiPersistedProviderRun(request, async params => {
    let text = '', completed = false
    const runtime = createHarnessCore({ tools: [], compactor: null, inputTokenEstimator: UTF8_BYTE_UPPER_BOUND_INPUT_TOKEN_ESTIMATOR,
      model: { async *stream(request) {
        modelInputs.push(JSON.stringify(request))
        await new Promise<void>(resolve => { releaseModel = resolve })
        yield { type: 'text_delta', delta: '改写结果' }
        yield { type: 'done', finishReason: 'stop' }
      } } })
    for await (const event of runtime.runTurn({ sessionId: request.newSessionId, systemPrompt: params.systemPrompt, message: [{ type: 'text', text: params.userPrompt }] })) {
      if (event.type === 'text_delta') text += event.delta
      if (event.type === 'turn_completed') completed = true
      if (event.type === 'turn_failed') throw new Error(event.message)
    }
    return { assistantResponseText: text, completed, ok: completed }
  }) })
  const documents = new DocumentsEditingService(getDb(), createDocumentsAiPort(async () => coordinator))
  const entry = path.join(host, 'index.html'), location = createHostPinnedAppLocation({ packagedEntryPath: entry })
  win = new BrowserWindow({ show: false, width: 1320, height: 900, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, preload: path.join(host, 'preload.cjs'), backgroundThrottling: false } })
  win.webContents.on('console-message', event => messages.push(event.message))
  // Match the main window's document lifetime before installing the extension handlers.
  bindLiveMediaWindow(win.webContents, () => {})
  registerChatComposerDraftHandler(() => win ?? null, location)
  registerExtensionsHandlers(() => win ?? null, location, documents); registerDocumentsHandlers(() => win ?? null, location, documents)
  await win.loadFile(entry)
  await until(() => ui('Boolean(window.d1?.navigate && document.querySelector("[data-d1-main-composer] textarea"))'), 'Host UI did not mount')
  assert.equal(frames().length, 0)
  const manager = getExtensionManager(), installed = await manager.installDirectory(path.join(directory, 'package'))
  assert.equal(installed.packageId, 'example.d1-notes')
  win.webContents.send(EXTENSION_CHANNELS.changed, await manager.list())
  await until(() => ui('Boolean(document.querySelector(\'[aria-label="Documents"]\'))'), 'Documents action missing')
  await ui('document.querySelector(\'[aria-label="Documents"]\').click()')
  await until(async () => frames().length === 1 && await frames()[0].executeJavaScript('Boolean(document.querySelector(\'[aria-label="新文档或目录名称"]\'))'), 'Candidate not loaded')
  const first = frames()[0]
  await until(() => first.executeJavaScript('document.querySelector(".document-sidebar [role=status]")?.textContent.includes("docs/unreadable")'), 'Partial catalog warning missing')
  assert.deepEqual((await request(first, 'catalog.list', {})).issues, [{ path: 'docs/unreadable', code: 'unreadable' }])
  await until(() => ui('document.querySelector("iframe").getBoundingClientRect().width>300'), 'Workspace view is not visible')
  await sleep(150)
  assert.deepEqual(await first.executeJavaScript('({origin:window.origin,preload:typeof window.workbench,parent:(()=>{try{return Boolean(parent.document)}catch{return false}})()})'), { origin: 'null', preload: 'undefined', parent: false })
  if (process.env.HBS_D1_VISUAL_REVIEW === '1') {
    const queue = { version: 1, sessionId: sessions[0].id, revision: 1, queue: [], pausedReason: null, active: false, defaultMode: 'queue' }
    win.webContents.send(CHAT_TURN_CONTROL_CHANGED_CHANNEL, { ...queue, goalsUnavailable: true,
      isolatedQueue: [{ id: 'visual-isolated', content: '这条保存的输入仍然保留，可以单独取消。', reason: 'send' }] })
    await until(() => ui('document.body.textContent.includes("记录无法读取，原内容已保留")'), 'Isolated queue warning missing')
    await win.webContents.capturePage(); await sleep(120)
    await fs.writeFile(path.join(directory, 'partial-catalog-queue.png'), (await win.webContents.capturePage()).toPNG())
    win.setSize(780, 900); await sleep(150)
    await fs.writeFile(path.join(directory, 'partial-catalog-queue-narrow.png'), (await win.webContents.capturePage()).toPNG())
    win.setSize(1320, 900)
    win.webContents.send(CHAT_TURN_CONTROL_CHANGED_CHANNEL, { ...queue, revision: 2 })
  }
  stage = 'editing'
  await first.executeJavaScript(input('[aria-label="新文档或目录名称"]', '原稿'))
  await first.executeJavaScript(button('＋ 新建文档'))
  await until(() => first.executeJavaScript('Boolean(document.querySelector(\'[contenteditable="true"]\'))'), 'BlockNote did not mount')
  await first.executeJavaScript('document.querySelector(\'[contenteditable="true"]\').focus();document.execCommand("insertText",false,"原文")')
  // Observe on the Main thread: an in-flight async read can block Windows rename
  // while the Host atomically saves on this same thread.
  await until(() => readFileSync(path.join(workspace.path, '原稿.md'), 'utf8').includes('原文'), 'Rich editor did not save through Host')
  await first.executeJavaScript(`(() => {
    const editor = document.querySelector('[contenteditable=true]')
    editor.focus()
    document.execCommand('insertText', false, '连续')
    document.execCommand('insertText', false, '输入')
    document.querySelector('.source-toggle').click()
  })()`)
  await until(() => first.executeJavaScript(`document.querySelector('[aria-label="Markdown 正文"]')?.value.includes('连续输入')`), 'Switch to source lost the pending block edits')
  await first.executeJavaScript(button('保存'))
  await until(() => readFileSync(path.join(workspace.path, '原稿.md'), 'utf8').includes('连续输入'), 'Immediate save lost the pending block edits')
  let entries = (await request(first, 'catalog.list', {})).entries, a = entries.find(item => item.name === '原稿.md')!
  assert.ok(a)
  denyCatalog = false
  await fs.writeFile(path.join(unreadableCatalog, 'recovered.md'), '# Readable again')
  await until(() => first.executeJavaScript('!document.querySelector(".document-sidebar [role=status]")'), 'Recovered catalog warning remained')
  fs.opendir = originalOpenDirectory
  await first.executeJavaScript(input('[aria-label="新文档或目录名称"]', '第二篇')); await first.executeJavaScript(button('＋ 新建文档'))
  await until(() => first.executeJavaScript('document.querySelectorAll(\'[role="tab"]\').length===2'), 'Multi-document tabs missing')
  await first.executeJavaScript('document.querySelector(\'[role="tab"]\').click()')
  let snapshot = await request(first, 'editing.read', { documentId: a.id })
  const markdown = '---\ncustom: preserved\n---\n# 标题\n\n原文 原文\n\n- 列表\n\n```ts\nconst x = 1\n```\n'.replace(/\n/gu, '\r\n')
  snapshot = await request(first, 'editing.transact', { documentId: a.id, expectedRevision: snapshot.revision, commandId: crypto.randomUUID(), edits: [{ from: 0, to: snapshot.markdown.length, expectedText: snapshot.markdown, insert: markdown }] })
  await request(first, 'editing.flush', { documentId: a.id })
  await until(() => first.executeJavaScript('document.querySelector(".documents-body").textContent.includes("const x")'), 'Formatted content did not reach editor')
  const selectOriginal = `(()=>{const source=[...document.querySelectorAll('[aria-label="Markdown 正文"]')].find(node=>node.offsetParent!==null);if(source){const at=source.value.indexOf('原文');source.focus();source.setSelectionRange(at,at+2);source.dispatchEvent(new MouseEvent('mouseup',{bubbles:true}));document.dispatchEvent(new Event('selectionchange'));return}const root=[...document.querySelectorAll('[contenteditable="true"]')].find(node=>node.offsetParent!==null);if(!root)throw new Error('Missing editor');const walker=document.createTreeWalker(root,NodeFilter.SHOW_TEXT);let node;while(node=walker.nextNode()){const at=node.textContent.indexOf('原文');if(at>=0){const range=document.createRange();range.setStart(node,at);range.setEnd(node,at+2);const selection=getSelection();selection.removeAllRanges();selection.addRange(range);document.dispatchEvent(new Event('selectionchange'));return}}throw new Error('Missing quote')})()`
  stage = 'annotations-references'
  await first.executeJavaScript(selectOriginal); await sleep(100)
  await first.executeJavaScript(input('[aria-label="批注内容"]', '保留这条批注'))
  const originalSize = 43 * 1024 * 1024 + 1
  await first.executeJavaScript(`(()=>{const input=document.querySelector('[aria-label="批注附件"]'),bytes=new Uint8Array(${originalSize});bytes.set(new TextEncoder().encode('原始附件'));bytes[bytes.length-1]=203;const transfer=new DataTransfer();transfer.items.add(new File([bytes],'note.txt',{type:'text/plain'}));input.files=transfer.files;input.dispatchEvent(new Event('change',{bubbles:true}))})()`)
  await until(() => first.executeJavaScript('document.querySelector(".document-annotations").textContent.includes("note.txt")'), 'Attachment import missing')
  await first.executeJavaScript(button('添加批注'))
  await until(async () => (await request(first, 'editing.read', { documentId: a.id })).annotations.length === 1, 'Annotation not persisted')
  await first.executeJavaScript(input('[aria-label="批注内容"]', '回复内容')); await first.executeJavaScript(button('回复'))
  await until(() => first.executeJavaScript('document.querySelector(".document-annotations").textContent.includes("↳ 回复内容")'), 'Reply did not update')
  await first.executeJavaScript(button('解决')); await until(() => first.executeJavaScript('document.body.textContent.includes("恢复批注")'), 'Resolve did not update')
  await first.executeJavaScript(button('恢复批注'))
  await ui(input('[data-d1-main-composer] textarea', '已有主草稿'))
  await first.executeJavaScript(selectOriginal); await sleep(60); await first.executeJavaScript(button('引用到主会话'))
  await until(() => ui(`document.querySelector('[data-d1-main-composer] [data-cluster-kind="sel"] [role="button"]')?.textContent.includes("原稿")`), 'Main draft quote missing')
  assert.equal(await ui('document.querySelector("[data-d1-main-composer] textarea").value'), '已有主草稿')
  await first.executeJavaScript(button('批注引用到侧会话'))
  await until(() => ui('document.body.textContent.includes("1 条批注")'), 'Side annotation draft missing')
  assert.equal(modelInputs.length, 0)
  snapshot = await request(first, 'editing.read', { documentId: a.id })
  const from = snapshot.markdown.indexOf('原文')
  const reference = await request(first, 'references.capture', { documentId: a.id, expectedRevision: snapshot.revision, anchor: { from, to: from + 2, quote: '原文' }, annotationId: snapshot.annotations[0].id })
  const projected = await request(first, 'references.attachments', { referenceId: reference.id })
  assert.deepEqual(projected.issues, [])
  assert.equal(projected.attachments[0].storedFile?.byteLength, originalSize)
  assert.equal((await readChatAttachmentBytes(projected.attachments[0], { start: 0, length: Buffer.byteLength('原始附件') })).toString(), '原始附件')
  assert.equal((await readChatAttachmentBytes(projected.attachments[0], { start: originalSize - 1, length: 1 }))[0], 203)
  stage = 'reference-location'
  const secondFrom = snapshot.markdown.lastIndexOf('原文')
  const secondReference = await request(first, 'references.capture', { documentId: a.id, expectedRevision: snapshot.revision, anchor: { from: secondFrom, to: secondFrom + 2, quote: '原文' } })
  const expectedSelectionStart = snapshot.markdown.slice(0, secondFrom).replace(/\r\n?/gu, '\n').length
  for (let repeat = 0; repeat < 2; repeat++) {
    await ui(`window.d1.openSource(${JSON.stringify(secondReference.source)})`)
    await until(() => first.executeJavaScript(`(()=>{const text=document.querySelector('[aria-label="Markdown 正文"]');return text===document.activeElement&&text.selectionStart===${expectedSelectionStart}&&text.selectionEnd===${expectedSelectionStart + 2}})()`), 'Returned reference did not select the second identical source range')
    await first.executeJavaScript('document.activeElement.setSelectionRange(0,0)')
  }
  const b = (await request(first, 'catalog.list', {})).entries.find(item => item.name === '第二篇.md')!
  const emptyB = await request(first, 'editing.open', { documentId: b.id }), richText = '**重复** **重复**\n'
  const richB = await request(first, 'editing.transact', { documentId: b.id, expectedRevision: emptyB.revision, commandId: crypto.randomUUID(), edits: [{ from: 0, to: 0, expectedText: '', insert: richText }] })
  await request(first, 'editing.flush', { documentId: b.id })
  const richFrom = richText.lastIndexOf('重复')
  const richReference = await request(first, 'references.capture', { documentId: b.id, expectedRevision: richB.revision, anchor: { from: richFrom, to: richFrom + 2, quote: '重复' } })
  await ui(`window.d1.openSource(${JSON.stringify(richReference.source)})`)
  await until(() => first.executeJavaScript(`getSelection()?.toString()==='重复'&&!document.querySelector('.documents-body>div:not([hidden]) [aria-label="Markdown 正文"]')`), 'Rich source navigation did not retain the existing editor mode')
  assert.equal(await first.executeJavaScript(`(()=>{const root=document.querySelector('.documents-body>div:not([hidden]) [contenteditable="true"]'),selection=getSelection(),range=document.createRange();range.selectNodeContents(root);range.setEnd(selection.anchorNode,selection.anchorOffset);return range.toString().endsWith('重复 ')})()`), true)
  const observedB = await request(first, 'editing.read', { documentId: b.id })
  await request(first, 'editing.transact', { documentId: b.id, expectedRevision: observedB.revision, commandId: crypto.randomUUID(), edits: [{ from: 0, to: richText.length, expectedText: richText, insert: '' }] })
  await request(first, 'editing.flush', { documentId: b.id })
  await ui(`window.d1.openSource(${JSON.stringify(reference.source)})`)
  await until(() => first.executeJavaScript(`document.activeElement?.dataset.documentAnnotation===${JSON.stringify(snapshot.annotations[0].id)}`), 'Returned annotation did not focus its existing thread')
  stage = 'ai-writeback'
  await first.executeJavaScript(selectOriginal); await sleep(60)
  await first.executeJavaScript(input('[aria-label="AI 修改要求"]', '改写原文'))
  await first.executeJavaScript(button('生成修改提案'))
  await until(() => modelInputs.length === 1, 'Real Harness test provider was not called')
  await first.executeJavaScript('document.querySelectorAll(\'[role="tab"]\')[1].click()')
  releaseModel!()
  await until(() => getDb().prepare('SELECT COUNT(*) AS count FROM sessions').get() && first.executeJavaScript('!document.querySelector("button:disabled")?.textContent.includes("生成修改提案")'), 'AI did not settle')
  await sleep(200)
  assert.equal(await first.executeJavaScript('document.querySelector(".documents-body>div:not([hidden]) h1").textContent'), '第二篇')
  await first.executeJavaScript('document.querySelector(\'[role="tab"]\').click()')
  await until(() => first.executeJavaScript('document.body.textContent.includes("应用提案")'), 'A proposal missing after switching back')
  await first.executeJavaScript(button('应用提案'))
  const aiMarkdown = markdown.replace('原文', '改写结果')
  await until(() => readFileSync(path.join(workspace.path, a.path), 'utf8') === aiMarkdown, 'Proposal did not save A')
  assert.equal(await fs.readFile(path.join(workspace.path, '第二篇.md'), 'utf8'), '')
  await first.executeJavaScript(button('撤销'))
  await until(() => readFileSync(path.join(workspace.path, a.path), 'utf8') === markdown, 'Undo did not restore selection')
  await first.executeJavaScript(button('重做'))
  await until(() => readFileSync(path.join(workspace.path, a.path), 'utf8') === aiMarkdown, 'Redo did not preserve transaction')
  assert.ok(modelInputs[0].includes('原文'))
  stage = 'identity-layout'
  const folder = await request(first, 'catalog.create', { parentId: null, kind: 'folder', name: '目录', commandId: crypto.randomUUID() })
  await request(first, 'catalog.rename', { entryId: a.id, name: '改名.md', commandId: crypto.randomUUID() })
  a = await request(first, 'catalog.move', { entryId: a.id, parentId: folder.id, commandId: crypto.randomUUID() })
  assert.equal((await request(first, 'references.resolve', { referenceId: reference.id })).entry?.id, a.id)
  await first.executeJavaScript('window.retainedEditor="same-frame"')
  await ui(`window.d1.openSource(${JSON.stringify(reference.source)})`)
  await until(() => first.executeJavaScript('document.body.textContent.includes("原文已改变，未自动定位旧选区")'), 'Changed source was incorrectly treated as locatable')
  assert.equal(await first.executeJavaScript('window.retainedEditor'), 'same-frame')
  await first.executeJavaScript('document.querySelector(\'[aria-label="页面菜单"]\').click()'); await first.executeJavaScript(button('在侧工作面打开'))
  await until(async () => frames().length === 2 && await frames()[1].executeJavaScript('Boolean(document.querySelector(".document-sidebar"))'), 'Second view missing')
  const second = frames().find(frame => frame !== first)!
  await until(() => ui(`[...document.querySelectorAll('iframe')].find(frame=>frame.src===${JSON.stringify(second.url)})?.getBoundingClientRect().width>150`), 'Second view is not visible')
  await sleep(150)
  await until(() => second.executeJavaScript('document.body.textContent.includes("改名")'), 'Second catalog missing')
  await second.executeJavaScript(button('▤ 改名'))
  await until(() => second.executeJavaScript('Boolean(document.querySelector(".document-editor"))'), 'Second editor missing')
  const stale = await request(second, 'editing.read', { documentId: a.id })
  snapshot = await request(first, 'editing.read', { documentId: a.id })
  snapshot = await request(first, 'editing.transact', { documentId: a.id, expectedRevision: snapshot.revision, commandId: crypto.randomUUID(), edits: [{ from: snapshot.markdown.length, to: snapshot.markdown.length, expectedText: '', insert: '\n另一视图修改\n' }] })
  const conflict = await second.executeJavaScript(`new Promise(resolve=>{const requestId=crypto.randomUUID();window.addEventListener('message',function receive(event){if(event.data?.requestId===requestId){window.removeEventListener('message',receive);resolve(event.data.result)}});parent.postMessage({channel:'hbs:app',requestId,type:'documents:request',request:{method:'editing.transact',input:${JSON.stringify({ documentId: a.id, expectedRevision: stale.revision, commandId: crypto.randomUUID(), edits: [] })}}},'*')})`)
  assert.equal((conflict as { error: { code: string } }).error.code, 'conflict')
  await request(first, 'editing.flush', { documentId: a.id })
  stage = 'multi-view-close-cancel'
  await second.executeJavaScript(button('▤ 改名'))
  await until(() => second.executeJavaScript('Boolean(document.querySelector(\'[aria-label="Markdown 正文"]\'))'), 'Second source editor missing')
  const secondBeforeClose = await request(second, 'editing.read', { documentId: a.id }), rejectedDraft = secondBeforeClose.markdown + '\r\n拒绝关闭页的未提交输入\r\n'
  await second.executeJavaScript('document.querySelector(\'[aria-label="Markdown 正文"]\').dispatchEvent(new CompositionEvent("compositionstart",{bubbles:true,data:"保留"}))')
  await second.executeJavaScript(input('[aria-label="Markdown 正文"]', rejectedDraft))
  const rejectedBinding = await manager.readAppDocumentsBinding(installed.id, 'documents', second.url)
  const originalClose = documents.close
  documents.close = function (...args) {
    if (args[0] === rejectedBinding.bindingId) return Promise.reject(new Error('fixture: second view checkpoint persistence failed'))
    return originalClose.apply(this, args)
  }
  const firstBeforeFailedUpdate = first.url, secondBeforeFailedUpdate = second.url
  const failedManifestPath = path.join(directory, 'package', 'plugin.json'), failedManifest = JSON.parse(await fs.readFile(failedManifestPath, 'utf8'))
  failedManifest.version = '0.1.0-d1-close-rejected'; await fs.writeFile(failedManifestPath, JSON.stringify(failedManifest))
  try { await assert.rejects(manager.updateDirectory(installed.id, path.join(directory, 'package')), /second view checkpoint persistence failed/u) }
  finally { documents.close = originalClose }
  assert.equal(first.url, firstBeforeFailedUpdate); assert.equal(second.url, secondBeforeFailedUpdate)
  assert.equal(manager.matchesAppDocument(first.url, installed.id, 'documents'), true)
  assert.equal(manager.matchesAppDocument(second.url, installed.id, 'documents'), true)
  await until(() => first.executeJavaScript('!document.querySelector(".documents").inert'), 'Prepared first view remained closed after the second view rejected')
  assert.equal((await request(first, 'editing.read', { documentId: a.id })).markdown, secondBeforeClose.markdown)
  assert.equal(await second.executeJavaScript('document.querySelector(\'[aria-label="Markdown 正文"]\').value'), rejectedDraft.replace(/\r\n?/gu, '\n'))
  await second.executeJavaScript(input('[aria-label="Markdown 正文"]', secondBeforeClose.markdown))
  await second.executeJavaScript('document.querySelector(\'[aria-label="Markdown 正文"]\').dispatchEvent(new CompositionEvent("compositionend",{bubbles:true}))')
  for (const placement of ['floating', 'expanded', 'docked']) { await ui(`window.d1.place(${JSON.stringify(placement)})`); await sleep(150); assert.equal(await first.executeJavaScript('window.retainedEditor'), 'same-frame') }
  await ui('window.d1.place("expanded")'); await sleep(100); await ui('window.d1.returnPanel()'); await sleep(300)
  assert.equal(await ui('window.d1.path().startsWith("/apps/")'), true)
  await ui('window.d1.place("docked")')
  await sleep(150)
  const dockFrames = await ui('Array.from(document.querySelectorAll("iframe")).filter(frame=>frame.offsetParent!==null).map(frame=>({url:frame.src,rect:frame.getBoundingClientRect().toJSON(),parents:(()=>{const result=[];for(let node=frame;node;node=node.parentElement)result.push({tag:node.tagName,cls:node.className,rect:node.getBoundingClientRect().toJSON(),style:node.getAttribute("style")});return result})()}))')
  assert.ok(dockFrames.every((frame: { rect: { height: number } }) => frame.rect.height > 200), JSON.stringify(dockFrames))
  for (const theme of ['light', 'dark', 'paper', 'eink']) {
    await ui(`document.documentElement.dataset.theme=${JSON.stringify(theme)};document.documentElement.dataset.hbsTheme=${JSON.stringify(theme)}`); await sleep(100)
    assert.equal(await first.executeJavaScript('document.documentElement.dataset.theme'), theme)
    assert.equal(await first.executeJavaScript('getComputedStyle(document.body).getPropertyValue("--surface-1").trim()'), await ui('getComputedStyle(document.body).getPropertyValue("--surface-1").trim()'))
    // Hidden Electron windows need a compositor frame after moving an OOPIF.
    // Prime the capture rather than accepting a blank iframe as visual evidence.
    await win.webContents.capturePage(); await sleep(120)
    await fs.writeFile(path.join(directory, `${theme}.png`), (await win.webContents.capturePage()).toPNG())
  }
  win.setSize(780, 900); await sleep(200); await fs.writeFile(path.join(directory, 'narrow.png'), (await win.webContents.capturePage()).toPNG())
  win.setSize(1320, 900)
  stage = 'disable-recovery'
  const beforePendingRun = await request(first, 'editing.read', { documentId: a.id }), aiFrom = beforePendingRun.markdown.indexOf('改写结果')
  await first.executeJavaScript(`(()=>{const requestId=crypto.randomUUID();parent.postMessage({channel:'hbs:app',requestId,type:'documents:request',request:{method:'editing.propose',input:${JSON.stringify({ documentId: a.id, expectedRevision: beforePendingRun.revision, commandId: crypto.randomUUID(), anchor: { from: aiFrom, to: aiFrom + 4, quote: '改写结果' }, instruction: '不会写回的在途请求' })}}},'*')})()`)
  await until(() => modelInputs.length === 2, 'Second model request did not start')
  if (!await first.executeJavaScript('Boolean([...document.querySelectorAll(\'[aria-label="Markdown 正文"]\')].find(node=>node.offsetParent!==null))')) await first.executeJavaScript(button('块编辑'))
  await until(() => first.executeJavaScript('Boolean(document.querySelector(\'[aria-label="Markdown 正文"]\'))'), 'Source editor missing')
  const accepted = await request(first, 'editing.read', { documentId: a.id }), pendingText = accepted.markdown + '\r\n输入法尚未提交\r\n'
  await first.executeJavaScript('document.querySelector(\'[aria-label="Markdown 正文"]\').dispatchEvent(new CompositionEvent("compositionstart",{bubbles:true,data:"输入"}))')
  await first.executeJavaScript(input('[aria-label="Markdown 正文"]', pendingText))
  await first.executeJavaScript(input('[aria-label="新文档或目录名称"]', '组合输入'))
  await first.executeJavaScript(button('＋ 新建文档'))
  await until(() => first.executeJavaScript('Boolean([...document.querySelectorAll(\'[contenteditable="true"]\')].find(node=>node.offsetParent!==null))'), 'Composition editor missing')
  await first.executeJavaScript(`(()=>{const editor=[...document.querySelectorAll('[contenteditable="true"]')].find(node=>node.offsetParent!==null);editor.focus();editor.dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true,data:'组合'}));document.execCommand('insertText',false,'富文本组合输入')})()`)
  await sleep(100)
  const oldUrl = first.url
  const disabled = await ui(`window.workbench.extensionsSetEnabled({extensionId:${JSON.stringify(installed.id)},enabled:false})`)
  assert.equal(disabled.ok, true, JSON.stringify(disabled)); await until(() => frames().length === 0, 'Disabled frames remained')
  releaseModel!(); await sleep(100)
  const late = await ui(`window.workbench.extensionsDocumentsRequest({extensionId:${JSON.stringify(installed.id)},appId:'documents',documentUrl:${JSON.stringify(oldUrl)},request:{method:'editing.read',input:{documentId:${JSON.stringify(a.id)}}}})`)
  assert.equal(late.ok, false)
  assert.equal((await ui(`window.workbench.extensionsSetEnabled({extensionId:${JSON.stringify(installed.id)},enabled:true})`)).ok, true)
  await until(async () => frames().length === 1 && await frames()[0].executeJavaScript('Boolean(document.querySelector(".document-sidebar"))'), 'Re-enabled app missing')
  let reopened = frames()[0]
  await until(() => ui('document.querySelector("iframe").getBoundingClientRect().width>300'), 'Re-enabled view is not visible')
  await sleep(150)
  await until(() => reopened.executeJavaScript('document.body.textContent.includes("改名")'), 'Reopened catalog missing')
  await reopened.executeJavaScript(button('▤ 改名'))
  await until(() => reopened.executeJavaScript('document.body.textContent.includes("恢复草稿 1")'), 'Uncommitted composition was not retained')
  await reopened.executeJavaScript(button('恢复草稿 1')); await reopened.executeJavaScript(button('保存'))
  await until(() => readFileSync(path.join(workspace.path, a.path), 'utf8') === pendingText, 'Recovery did not save the exact pending draft')
  const composition = (await request(reopened, 'catalog.list', {})).entries.find(item => item.name === '组合输入.md')!
  const compositionState = await request(reopened, 'editing.open', { documentId: composition.id })
  assert.ok(compositionState.recoveredDrafts.some(item => item.markdown.includes('富文本组合输入')) || compositionState.markdown.includes('富文本组合输入'))
  assert.equal((getDb().prepare("SELECT COUNT(*) AS count FROM document_editing_records WHERE kind='proposals'").get() as { count: number }).count, 1)
  stage = 'package-update'
  const beforeUpdate = await request(reopened, 'editing.read', { documentId: a.id }), updateDraft = beforeUpdate.markdown + '\r\n更新前未提交输入\r\n'
  await reopened.executeJavaScript('document.querySelector(\'[aria-label="Markdown 正文"]\').dispatchEvent(new CompositionEvent("compositionstart",{bubbles:true,data:"更新"}))')
  await reopened.executeJavaScript(input('[aria-label="Markdown 正文"]', updateDraft))
  const oldUpdateUrl = reopened.url, manifestPath = path.join(directory, 'package', 'plugin.json')
  const updatedManifest = JSON.parse(await fs.readFile(manifestPath, 'utf8')); updatedManifest.version = '0.1.0-d1-update'
  await fs.writeFile(manifestPath, JSON.stringify(updatedManifest))
  const updated = await manager.updateDirectory(installed.id, path.join(directory, 'package'))
  assert.equal(updated.id, installed.id); assert.equal(updated.enabled, true)
  assert.equal(manager.matchesAppDocument(oldUpdateUrl, installed.id, 'documents'), false)
  win.webContents.send(EXTENSION_CHANNELS.changed, await manager.list())
  await until(async () => frames().length === 1 && frames()[0].url !== oldUpdateUrl && await frames()[0].executeJavaScript('Boolean(document.querySelector(".document-sidebar"))'), 'Updated package did not rebuild its view')
  reopened = frames()[0]
  await until(() => reopened.executeJavaScript('document.body.textContent.includes("改名")'), 'Updated catalog missing')
  await until(() => ui(`Array.from(document.querySelectorAll('iframe')).some(frame=>frame.src===${JSON.stringify(reopened.url)}&&frame.getBoundingClientRect().width>300)`), 'Updated view is not visible')
  await until(() => reopened.executeJavaScript(`[...document.querySelectorAll('button')].some(item=>item.offsetParent!==null&&item.textContent.trim()==='▤ 改名')`), 'Updated frame has not completed layout')
  await reopened.executeJavaScript(button('▤ 改名'))
  const afterUpdate = await request(reopened, 'editing.read', { documentId: a.id })
  const updateRecoveryIndex = afterUpdate.recoveredDrafts.findIndex(item => item.markdown === updateDraft)
  assert.ok(updateRecoveryIndex >= 0, 'Update lost the uncommitted composition')
  await until(() => reopened.executeJavaScript(`document.body.textContent.includes(${JSON.stringify(`恢复草稿 ${updateRecoveryIndex + 1}`)})`), 'Update recovery did not reach UI')
  await reopened.executeJavaScript(button(`恢复草稿 ${updateRecoveryIndex + 1}`)); await reopened.executeJavaScript(button('保存'))
  await until(() => readFileSync(path.join(workspace.path, a.path), 'utf8') === updateDraft, 'Updated view did not restore the exact pending input')
  stage = 'renderer-restart'
  const crashingUrl = reopened.url
  const beforeCrash = await request(reopened, 'editing.read', { documentId: a.id }), crashText = beforeCrash.markdown + '\r\n已接纳的崩溃恢复\r\n'
  await request(reopened, 'editing.transact', { documentId: a.id, expectedRevision: beforeCrash.revision, commandId: crypto.randomUUID(), edits: [{ from: beforeCrash.markdown.length, to: beforeCrash.markdown.length, expectedText: '', insert: '\r\n已接纳的崩溃恢复\r\n' }] })
  const crashed = new Promise<void>(resolve => win!.webContents.once('render-process-gone', () => resolve()))
  win.webContents.forcefullyCrashRenderer(); await crashed
  await until(() => !manager.matchesAppDocument(crashingUrl, installed.id, 'documents'), 'Crashed generation retained authority')
  await win.loadFile(entry)
  await until(() => ui('Boolean(document.querySelector(\'[aria-label="Documents"]\'))'), 'Host reload did not recover installed package')
  await ui('document.querySelector(\'[aria-label="Documents"]\').click()')
  await until(async () => frames().length === 1 && await frames()[0].executeJavaScript('Boolean(document.querySelector(".document-sidebar"))'), 'Crashed app did not reopen')
  const afterCrash = await request(frames()[0], 'editing.open', { documentId: a.id })
  assert.equal(afterCrash.markdown, crashText)
  stage = 'reinstall'
  // Workspace documents belong to the workspace. Seed plugin-owned state to
  // exercise retention of the installation identity and disabled preference.
  await manager.writeAppState(installed.id, 'documents', { lastDocumentId: a.id })
  await ui(`window.workbench.extensionsSetEnabled({extensionId:${JSON.stringify(installed.id)},enabled:false})`)
  await manager.uninstall(installed.id); win.webContents.send(EXTENSION_CHANNELS.changed, await manager.list())
  const reinstalled = await manager.installDirectory(path.join(directory, 'package')); assert.equal(reinstalled.id, installed.id); assert.equal(reinstalled.enabled, false)
  assert.equal(await fs.readFile(path.join(workspace.path, a.path), 'utf8'), crashText)
  await fs.writeFile(path.join(directory, 'report.json'), JSON.stringify({ ok: true, messages, modelCalls: modelInputs.length, documentId: a.id, documentPath: a.path }))
  clearTimeout(timeout); await closeDatabase(); win.destroy(); app.exit(0)
}).catch(async error => {
  clearTimeout(timeout)
  // A renderer crash can dispose the frame tree before diagnostics run.
  const pages = await (async () => {
    if (!win || win.isDestroyed() || win.webContents.isCrashed()) return []
    const children = frames()
    return Promise.all([ui('JSON.stringify({text:document.body.innerText.slice(-1500),caps:[...document.querySelectorAll("[data-hbs-cap]")].map(node=>node.outerHTML.slice(0,350))})'),
      ...children.map(async frame => frame.executeJavaScript('document.body.innerText.slice(-2500)'))])
  })().catch(() => [])
  await fs.writeFile(path.join(directory, 'report.json'), JSON.stringify({ ok: false, stage, error: String(error), stack: error.stack, messages, pages }))
  await closeDatabase(); win?.destroy(); app.exit(1)
})
