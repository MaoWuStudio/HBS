// SPDX-License-Identifier: MPL-2.0
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'
import { build, preview, type PreviewServer } from 'vite'
import { describe, expect, it } from 'vitest'

describe('file viewer Electron Monaco and annotation flow', () => {
  const execute = promisify(execFile)

  it('retains the real Monaco draft and undo across file, preview and diff changes, and renders the annotation flow at narrow widths', async () => {
    const project = path.resolve('.')
    const parent = path.join(project, '.tmp/test-artifacts')
    const artifacts = path.join(parent, `file-viewer-${randomUUID()}`)
    const rendererModule = (relativePath: string) => JSON.stringify(relativePath.replace(/^src\//u, '@/'))
    const report = path.join(artifacts, 'report.json')
    await fs.promises.mkdir(artifacts, { recursive: true })
    let server: PreviewServer | undefined
    try {
      await fs.promises.writeFile(path.join(artifacts, 'index.html'), '<!doctype html><html><head><meta charset="UTF-8"></head><body><div id="root"></div><script type="module" src="./renderer.tsx"></script></body></html>')
      await fs.promises.writeFile(path.join(artifacts, 'renderer.tsx'), `
import React,{useState} from 'react';import {createRoot} from 'react-dom/client';import {MemoryRouter} from 'react-router-dom';
import {CodeViewer} from ${rendererModule('src/features/files/components/CodeViewer.tsx')};import {useFileAnnotations} from ${rendererModule('src/features/files/components/useFileAnnotations.tsx')};
import {receiveComposerInsertions} from ${rendererModule('src/features/chat/composer/composerInsertion.ts')};import ${rendererModule('src/styles/variables.css')};import ${rendererModule('src/frontends/default/prototype.css')};
const records=[];window.fixtureMode=import.meta.env.MODE;window.insertions=[];window.mutations=[];receiveComposerInsertions(item=>window.insertions.push(item),{scope:'main',sessionId:null});
const summary=record=>({id:record.id,quotePreview:record.quote.slice(0,160),notePreview:record.note.slice(0,160),selection:record.selection,createdAt:record.createdAt,updatedAt:record.updatedAt,resolved:!!record.resolved,replyCount:record.replies?.length||0,attachmentCount:0});
window.workbench={getWorkspaceFileDiff:async()=>({path:'reading.md',diffText:'diff --git a/reading.md b/reading.md\\n--- a/reading.md\\n+++ b/reading.md\\n@@ -1 +1 @@\\n-old text\\n+new text\\n',cacheKey:'diff',lineCount:6,isLargeDiff:false}),
listWorkspaceFileAnnotations:async()=>({items:records.map(summary),nextCursor:null}),readWorkspaceFileAnnotation:async({annotationId})=>records.find(item=>item.id===annotationId),
mutateWorkspaceFileAnnotations:async({mutation})=>{window.mutations.push(mutation);const record={id:'ann-1',documentPath:'reading.md',quote:mutation.quote,note:mutation.note,selection:mutation.selection,createdAt:new Date().toISOString(),updatedAt:new Date().toISOString(),visibility:'visible',agentMode:'on-demand'};records.push(record);return{annotation:record,changedAnnotationId:record.id}},readWorkspaceFileAnnotationAttachment:async()=>{throw new Error('No fixture attachments')}};
function Fixture(){const[workspace,setWorkspace]=useState('F:/alpha');const[drafts,setDrafts]=useState({'F:/alpha':'# Alpha document\\n\\nAn original paragraph in Alpha.\\n','F:/beta':'# Beta document\\n\\nAn original paragraph in Beta.\\n'});window.selectWorkspace=setWorkspace;window.drafts=drafts;window.editSource=async(text)=>{const monaco=await import('monaco-editor');const model=monaco.editor.getModels().find(item=>item.getValue()===drafts[workspace]);if(!model)throw new Error('Current Monaco model missing');model.pushStackElement();model.pushEditOperations([],[{range:model.getFullModelRange(),text}],()=>[]);model.pushStackElement()};
const content=drafts[workspace],key=workspace+':reading.md';const annotations=useFileAnnotations({workspacePath:workspace,relativePath:'reading.md',operationContext:null,resourceKey:key,file:null,visible:true});
return <div style={{height:'100vh',display:'flex',flexDirection:'column'}}><div style={{padding:'9px 14px',fontSize:11,color:'var(--text-tertiary)',borderBottom:'1px solid var(--border)'}}>Files · {workspace}</div><div className="file-viewer-host"><CodeViewer resourceKey={key} workspacePath={workspace} filePath="reading.md" fileKind="markdown" fileContent={content} editable onChange={event=>setDrafts(current=>({...current,[event.resourceKey.split(':reading.md')[0]]:event.content}))} onControllerReady={controller=>window.editorController=controller} headerActions={annotations.headerActions} annotations={annotations.summaries} onAnnotate={annotations.annotate} onOpenAnnotation={annotations.open}/>{annotations.overlay}</div></div>};createRoot(document.getElementById('root')).render(<MemoryRouter><Fixture/></MemoryRouter>);
`)
      // Build one module graph, as the shipped frontend does. A dev dependency-optimizer restart
      // can leave the fixture and its hooks holding different React instances on a cold checkout.
      await build({ configFile: false, mode: 'development', root: artifacts, publicDir: false, logLevel: 'error',
        resolve: { dedupe: ['react', 'react-dom'], alias: { '@': path.join(project, 'src'), '@shared': path.join(project, 'shared'), '@hongbaoshu/harness-core': path.join(project, 'packages/harness-core/src/index.ts'), '@hongbaoshu/frontend-api/experimental': path.join(project, 'packages/frontend-api/src/experimental/index.ts'), '@hbs-selected-frontend': path.join(project, 'src/frontends/default/DefaultFrontendRoot.tsx') } },
        esbuild: { jsx: 'automatic' }, build: { outDir: 'dist', minify: false, sourcemap: false },
      })
      server = await preview({ configFile: false, root: artifacts, publicDir: false, logLevel: 'error', build: { outDir: 'dist' }, preview: { host: '127.0.0.1', port: 0, strictPort: false } })
      const address = server.httpServer!.address()
      if (!address || typeof address === 'string') throw new Error('fixture_server_address_missing')
      const url = `http://127.0.0.1:${address.port}/index.html`
      await fs.promises.writeFile(path.join(artifacts, 'main.cjs'), `
const {app,BrowserWindow}=require('electron'),fs=require('node:fs/promises'),assert=require('node:assert/strict');
app.setPath('userData',${JSON.stringify(path.join(artifacts, 'user-data'))});let win,stage='load';const messages=[];const report=${JSON.stringify(report)};
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));const until=async(check,label)=>{const deadline=Date.now()+25000;while(Date.now()<deadline){try{const value=await check();if(value)return value}catch{}await sleep(40)}throw new Error(label)};
app.whenReady().then(async()=>{win=new BrowserWindow({show:false,width:960,height:720,webPreferences:{contextIsolation:true,sandbox:true,backgroundThrottling:false}});win.webContents.on('console-message',event=>messages.push(event.message));await win.loadURL(${JSON.stringify(url)});
const js=code=>win.webContents.executeJavaScript(code);const click=label=>js('Array.from(document.querySelectorAll("button")).find(button=>!button.closest("[hidden]")&&(button.textContent==='+JSON.stringify(label)+'||button.getAttribute("aria-label")==='+JSON.stringify(label)+'))?.click()');
await until(()=>js('document.querySelector("article h1")?.textContent==="Alpha document"'),'Markdown preview missing');
stage='lazy-source-switch';await click('源码');await js('window.selectWorkspace("F:/beta")');await until(()=>js('document.body.textContent.includes("Files · F:/beta")'),'Beta state missing');await click('源码');await until(()=>js('Boolean(document.querySelector(".monaco-editor [role=textbox]"))'),'Monaco did not load');
await js('window.editSource("# Edited Beta draft\\\\n\\\\nChanged from Monaco.\\\\n")');
await until(()=>js('window.drafts["F:/beta"].includes("Edited Beta draft")'),'Monaco edit did not preserve the selected resource owner');assert.equal(await js('window.drafts["F:/alpha"]'),'# Alpha document\\n\\nAn original paragraph in Alpha.\\n');
stage='undo-through-modes';await click('预览');await until(()=>js('document.querySelector("article h1")?.textContent==="Edited Beta draft"'),'Draft preview missing');await click('切换文件变更');await until(()=>js('document.body.textContent.includes("new text")'),'File diff missing');await click('源码');assert.equal(await js('window.editorController.canUndoResource("F:/beta:reading.md")'),true);assert.equal(await js('window.editorController.undoResource("F:/beta:reading.md")'),true);await until(()=>js('window.drafts["F:/beta"].startsWith("# Beta document")'),'Undo lost after mode changes');
stage='file-cache';await js('window.selectWorkspace("F:/alpha")');await until(()=>js('document.body.textContent.includes("Files · F:/alpha")'),'Alpha state missing');await click('源码');await until(()=>js('document.querySelector(".monaco-editor")?.textContent.replace(/\\\\s+/g," ").includes("Alpha document")'),'Wrong original restored');await click('预览');
stage='selection-and-annotation';await js('(()=>{const paragraph=document.querySelector("article p"),range=document.createRange();range.selectNodeContents(paragraph);const selection=getSelection();selection.removeAllRanges();selection.addRange(range);paragraph.dispatchEvent(new PointerEvent("pointerup",{bubbles:true}))})()');await until(()=>js('Boolean(document.querySelector(".file-selection-toolbar"))'),'Selection toolbar missing');await click('批注');await until(()=>js('Boolean(document.querySelector(".annotation-composer textarea"))'),'Annotation composer missing');
await js('(()=>{const field=document.querySelector(".annotation-composer textarea");Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value").set.call(field,"Explain this paragraph and keep the source attached.");field.dispatchEvent(new Event("input",{bubbles:true}))})()');assert.equal(await js('window.mutations.length'),0);
await sleep(100);await fs.writeFile(${JSON.stringify(path.join(artifacts, 'annotation-wide.png'))},(await win.webContents.capturePage()).toPNG());win.setContentSize(440,700);await sleep(120);assert.equal(await js('(()=>{const panel=document.querySelector(".file-annotations-panel");return panel.getBoundingClientRect().right<=innerWidth&&panel.scrollWidth<=panel.clientWidth})()'),true);await fs.writeFile(${JSON.stringify(path.join(artifacts, 'annotation-narrow.png'))},(await win.webContents.capturePage()).toPNG());
await click('保存批注');await until(()=>js('Boolean(document.querySelector(".annotation-thread"))'),'Saved annotation thread missing');assert.equal(await js('window.insertions.length'),0);await click('添加此批注到对话');await until(()=>js('window.insertions.length===1'),'Manual quote missing');const insertion=await js('window.insertions[0]');assert.equal(insertion.quote.text,'An original paragraph in Alpha.');assert.equal(insertion.quote.source.workspacePath,'F:/alpha');assert.equal(insertion.quote.annotation.id,'ann-1');
await fs.writeFile(report,JSON.stringify({ok:true,stage,messages}));win.destroy();app.exit(0)}).catch(async error=>{const page=win?await win.webContents.executeJavaScript('JSON.stringify({mode:window.fixtureMode,html:document.body.innerHTML,drafts:window.drafts})').catch(()=>null):null;await fs.writeFile(report,JSON.stringify({error:String(error),stack:error.stack,stage,messages,page}));if(win)await fs.writeFile(${JSON.stringify(path.join(artifacts, 'failure.png'))},(await win.webContents.capturePage()).toPNG()).catch(()=>{});win?.destroy();app.exit(1)});
`)
      const environment = { ...process.env }; delete environment.ELECTRON_RUN_AS_NODE
      let failure: unknown
      try { await execute(process.execPath, [path.join(artifacts, 'main.cjs')], { cwd: project, env: environment, windowsHide: true, timeout: 110_000 }) } catch (error) { failure = error }
      const result = JSON.parse(await fs.promises.readFile(report, 'utf8')) as Record<string, unknown>
      expect(result, failure ? String(failure) : undefined).toMatchObject({ ok: true })
    } finally {
      const httpServer = server?.httpServer
      if (httpServer) await new Promise<void>((resolve, reject) => httpServer.close((error) => error ? reject(error) : resolve()))
      if (process.env.HBS_KEEP_VISUAL_ARTIFACTS === '1') console.log(`File viewer visual artifacts: ${artifacts}`)
      else if (path.dirname(artifacts) === parent) await fs.promises.rm(artifacts, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  }, 120_000)
})
