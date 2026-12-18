// SPDX-License-Identifier: MPL-2.0
import { _electron as electron } from 'playwright-core';
import { createRequire } from 'node:module';
import { mkdir, cp, writeFile, appendFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const require = createRequire(path.join(repo, 'package.json'));
export async function launch(label, source = repo, devUrlInput = 'http://127.0.0.1:5417') {
  const devUrl = new URL(devUrlInput);
  if (!['127.0.0.1', 'localhost'].includes(devUrl.hostname)) throw new Error('Use the local Vite development server');
  if (typeof label !== 'string' || !label) throw new Error('A new run label is required');
  source = path.resolve(source);
  const artifacts = path.join(repo, '.tmp/test-artifacts');
  const directory = path.resolve(artifacts, label);
  if (path.dirname(directory) !== artifacts) throw new Error('label must name a direct child of .tmp/test-artifacts');
  await mkdir(artifacts, { recursive: true });
  await mkdir(directory);
  const appRoot = path.join(directory, 'application');
  await mkdir(appRoot, { recursive: true });
  for (const name of ['package.json', 'public', 'docs/manual', 'build/plugins', 'build/runtime-command-broker']) await cp(path.join(repo, name), path.join(appRoot, name), { recursive: true });
  const requests = [], errors = [], control = { chunks: 600, delay: 50 };
  const server = http.createServer(async (request, response) => {
    if (request.method === 'GET') {
      if (request.url.includes('/models')) {
        response.setHeader('Content-Type', 'application/json');
        response.end(JSON.stringify({ object: 'list', data: [{ id: 'deepseek-chat', object: 'model', owned_by: 'fixture' }] }));
      } else {
        response.setHeader('Content-Type', 'text/html; charset=utf-8');
        response.end('<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>本地混合面板测试</title><h1>独立浏览器测试页</h1><input placeholder="保留未提交内容"><p>仅供本地验证。</p></html>');
      }
      return;
    }
    const chunks = []; for await (const chunk of request) chunks.push(chunk);
    const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const entry={ path: request.url, start: Date.now(), stream: payload.stream, messageCount: payload.messages?.length }; requests.push(entry); response.on('close',()=>{entry.closedAt=Date.now();entry.finished=response.writableFinished;});
    const id = `fixture-${requests.length}`;
    if (!payload.stream) {
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify({ id, object: 'chat.completion', created: 1, model: 'deepseek-chat', choices: [{ index: 0, message: { role: 'assistant', content: '本地非流式响应完整结束。' }, finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } }));
      return;
    }
    response.setHeader('Content-Type', 'text/event-stream'); response.flushHeaders();
    const total = control.chunks;
    for (let i = 0; i < total && !response.destroyed && !control.finish; i++) {
      response.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model: 'deepseek-chat', choices: [{ index: 0, delta: { ...(i === 0 ? { role: 'assistant' } : {}), content: `第 ${i} 段内容，保留完整输出。\n` }, finish_reason: null }] })}\n\n`);
      if (control.delay) await new Promise(resolve => setTimeout(resolve, control.delay));
    }
    response.end(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model: 'deepseek-chat', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 100, total_tokens: 200 } })}\n\ndata: [DONE]\n\n`);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  const env = { ...process.env, HBS_FULL_APP_SOURCE: source, HBS_FULL_APP_RUN: directory, HBS_FULL_APP_APP_ROOT: appRoot, HBS_FULL_APP_PROVIDER: `${url}/v1`, VITE_DEV_SERVER_URL: devUrl.origin };
  delete env.ELECTRON_RUN_AS_NODE; delete env.NODE_OPTIONS;
  let app, closing;
  const close = () => closing ??= (async () => {
    try { await app?.close(); }
    finally { server.closeAllConnections(); if (server.listening) await new Promise(resolve => server.close(resolve)); }
  })();
  try {
    app = await electron.launch({ executablePath: require('electron'), args: [path.join(repo, 'scripts/fixtures/desktop-app-performance/main.cjs')], env, timeout: 120000 });
    app.process().stdout.on('data', data => { void appendFile(path.join(directory, 'main.log'), data); });
    app.process().stderr.on('data', data => { void appendFile(path.join(directory, 'main.log'), data); });
    const page = await app.firstWindow(); page.on('pageerror', error => errors.push(String(error)));
    await page.waitForURL(`${devUrl.origin}/**`, { timeout: 120000 });
    await page.waitForSelector('textarea', { timeout: 120000 });
    return { app, page, server, url, devUrl: devUrl.origin, control, requests, errors, directory, close };
  } catch (error) {
    try { await close(); }
    catch (cleanupError) { throw new AggregateError([error, cleanupError], 'Isolated application startup and cleanup failed'); }
    throw error;
  }
}

// Shared persisted sessions and document fixtures for panel/lifecycle checks.
export async function seedMixed(run) {
  const directory=path.join(run.directory,'workspace');await mkdir(directory,{recursive:true});
  await writeFile(path.join(directory,'review.md'),'# 混合工作面验证\n\n'+Array.from({length:100},(_,i)=>`## 记录 ${i}\n\n保留中文内容、表格与代码。\n\n| 编号 | 状态 |\n| --- | --- |\n| ${i} | 完整 |\n\n`).join(''));
  await writeFile(path.join(directory,'sample.ts'),Array.from({length:1200},(_,i)=>`export const entry${i} = { name: '完整测试内容 ${i}', value: ${i} };`).join('\n'));
  const xlsx=require('xlsx'),book=xlsx.utils.book_new();xlsx.utils.book_append_sheet(book,xlsx.utils.aoa_to_sheet(Array.from({length:500},(_,i)=>Array.from({length:12},(_,j)=>i*12+j))),'数据');await writeFile(path.join(directory,'sample.xlsx'),xlsx.write(book,{type:'buffer',bookType:'xlsx'}));
  const {zipSync,strToU8}=require('fflate');const zip=zipSync({'[Content_Types].xml':strToU8('<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'),'_rels/.rels':strToU8('<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'),'word/document.xml':strToU8('<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>'+Array.from({length:80},(_,i)=>`<w:p><w:r><w:t>文档段落 ${i}：混合工作面、中文输入与完整记录。</w:t></w:r></w:p>`).join('')+'<w:sectPr/></w:body></w:document>')});await writeFile(path.join(directory,'sample.docx'),zip);
  const sessions=await run.app.evaluate(async(_,directory)=>{
    await new Promise(resolve => setImmediate(resolve));
    const p=globalThis.__fullAppProbe,call=p.exported;const workspaces=[{id:'mixed-workspace',name:'混合验证',path:directory,branch:'',kind:'main'}];call('updateConfig')({workspaces});
    const ids=[];
    for(let s=0;s<3;s++){
      const session=call('createMainOwnedSession')({title:`混合长会话 ${s+1}`,provisional:false,initialMetadata:{preferredBackendType:'native_agent',preferredApiProvider:'deepseek',preferredModelId:'api_deepseek::deepseek-chat',preferredModelLabel:'DeepSeek Chat',preferredWorkspaceId:'mixed-workspace'}});
      const messages=[],turns=[],at=Date.now()-100000;
      for(let i=0;i<256;i++){const user=`${session.id}-u-${i}`,assistant=`${session.id}-a-${i}`;messages.push({id:user,role:'user',createdAt:at+i*2,content:[{type:'text',text:`历史问题 ${i}：检查完整性。`}]},{id:assistant,role:'assistant',createdAt:at+i*2+1,content:[{type:'text',text:`历史回答 ${i}\n\n`+'保留所有历史内容与语义。'.repeat(40)}]});turns.push({id:`${session.id}-turn-${i}`,inputMessageId:user,assistantMessageId:assistant,status:'completed',startedAt:at+i*2,completedAt:at+i*2+1,outputMessageIds:[assistant]})}
      await new(call('HbsHarnessStorage'))({resolveDatabase:call('getDb')}).save({schemaVersion:1,id:session.id,revision:0,createdAt:at,updatedAt:at+600,modelId:'deepseek-chat',messages,turns,contextCheckpoints:[]},null);ids.push(session.id);
    }return ids;
  },directory);
  await run.page.reload();await run.page.waitForSelector('textarea');
  return {directory,sessions};
}
