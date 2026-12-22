// SPDX-License-Identifier: MPL-2.0
// node scripts/benchmarks/benchmark-browser-control.mjs [samples] [browser executable]
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { build } from 'esbuild'

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const require = createRequire(import.meta.url)
const samples = Number(process.argv[2] ?? 12)
assert.ok(Number.isSafeInteger(samples) && samples > 0 && samples % 2 === 0, 'Use pairs of clicks')
const executable =
  process.argv[3] ??
  [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  ].find(existsSync)
const bundle = path.join(repo, 'build/plugins/browser-control')
const parent = path.join(repo, '.tmp/test-artifacts')
await mkdir(parent, { recursive: true })
const dir = await mkdtemp(path.join(parent, 'browser-control-'))
const profile = path.join(dir, 'profile')
await mkdir(profile)
const runner = path.join(dir, 'main.cjs')
console.log(dir)
const rows = []
const server = createServer((req, response) => {
  const url = new URL(req.url, 'http://localhost')
  if (url.pathname !== '/') {
    response.writeHead(204).end()
    return
  }
  const size = Number(url.searchParams.get('size'))
  const items = Array.from(
    { length: size },
    (_, i) =>
      '<article><span>Message ' + i + ' ' + 'sample '.repeat(15) + '</span><button>Other ' + i + '</button></article>',
  )
  response.setHeader('Content-Type', 'text/html')
  response.end(
    '<!doctype html><title>Local control test</title><style>button{width:115px;height:52px}body{margin:10px}</style>' +
      '<button id="a" onclick="step(1)">OpenMenu</button><button id="b" onclick="step(2)">ChooseItem</button><span id="state">Ready</span>' +
      '<main>' +
      items.join('') +
      '</main><script>let count=0,opened=false; window.onblur=()=>opened=false;' +
      'function step(i){const value="CLICK"+(++count)+"_"+i+"_"+opened+"_"+Date.now();opened=i===1;' +
      'const state=document.querySelector("#state"); if(location.search.includes("fetch"))fetch("/hit");' +
      'if(location.search.includes("delay")){state.textContent="Working";setTimeout(()=>state.textContent=value,160)}else state.textContent=value}</script>',
  )
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const url = 'http://127.0.0.1:' + server.address().port
async function headless() {
  if (!executable) throw new Error('Pass an installed Chromium executable as the second argument.')
  const child = spawn(
    process.execPath,
    [
      path.join(bundle, 'runtime/mcp.cjs'),
      '--headless',
      '--isolated',
      '--idle-timeout',
      '0',
      '--executable-path',
      executable,
      '--output-dir',
      profile,
    ],
    { cwd: profile, windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'] },
  )
  const closed = once(child, 'close')
  const replies = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  let id = 0
  const rpc = async (method, params) => {
    const _meta = {
      'io.modelcontextprotocol/protocolVersion': '2026-07-28',
      'io.modelcontextprotocol/clientCapabilities': {},
      'io.modelcontextprotocol/clientInfo': { name: 'hbs-browser-benchmark', version: '1' },
    }
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params: { ...params, _meta } }) + '\n')
    for (;;) {
      const line = await replies.next()
      assert.ok(!line.done, 'MCP process exited')
      const message = JSON.parse(line.value)
      if (message.id !== id) continue
      assert.ok(message.result && !message.result.isError, JSON.stringify(message.error ?? message.result))
      return message.result
    }
  }
  try {
    await rpc('server/discover', {})
    for (const size of [6, 1000])
      for (const kind of ['local', 'fetch', 'delay']) {
        await rpc('tools/call', { name: 'browser_navigate', arguments: { url: url + '/?size=' + size + '&' + kind } })
        for (let i = -2; i < samples; i++) {
          const t = Date.now()
          const r = await rpc('tools/call', { name: 'browser_click', arguments: { target: i % 2 === 0 ? '#a' : '#b' } })
          const ms = Date.now() - t
          const file = r.content[0].text.match(/\[Snapshot\]\((.+?\.yml)\)/u)?.[1]
          assert.ok(file && path.dirname(file) === profile)
          const snapshot = await readFile(file, 'utf8')
          const hit = /CLICK(\d+)_(\d+)_(true|false)_(\d+)/u.exec(snapshot)
          assert.ok(hit, 'Missing final page update')
          assert.equal(+hit[1], i + 3)
          assert.equal(hit[2], i % 2 === 0 ? '1' : '2')
          assert.equal(hit[3], i % 2 === 0 ? 'false' : 'true')
          if (i >= 0) rows.push({ mode: 'headless', size, kind, ms, hitMs: +hit[4] - t })
        }
      }
  } finally {
    child.stdin.end()
    await closed
  }
}
try {
  await build({
    entryPoints: [path.join(repo, 'scripts/benchmarks/browser-control-fixture.ts')],
    outfile: runner,
    platform: 'node',
    format: 'cjs',
    bundle: true,
    external: ['electron', 'better-sqlite3', 'playwright-core'],
    loader: { '.py': 'text' },
    tsconfig: path.join(repo, 'tsconfig.json'),
    plugins: [
      {
        name: 'browser-fixture',
        setup(builder) {
          builder.onResolve({ filter: /\?raw$/ }, (a) => ({
            path: path.resolve(a.resolveDir, a.path.slice(0, -4)),
            namespace: 'raw',
          }))
          builder.onLoad({ filter: /.*/, namespace: 'raw' }, async (a) => ({
            contents: await readFile(a.path, 'utf8'),
            loader: 'text',
          }))
          builder.onResolve({ filter: /\/session-security-instance$/ }, () => ({ path: 'test', namespace: 'security' }))
          builder.onLoad({ filter: /.*/, namespace: 'security' }, () => ({
            loader: 'ts',
            resolveDir: repo,
            contents:
              'import {sessionSecurityInstanceModuleStub as stub} from "./electron/services/tools/permissions/test-support/session-security-instance-stub.ts";export const {captureHbsSessionSecurityInstanceSnapshot,isIssuedHbsSessionSecurityInstanceSnapshot,revalidateHbsSessionSecurityInstanceSnapshot}=stub;',
          }))
        },
      },
    ],
  })
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  await promisify(execFile)(
    require('electron'),
    [runner, dir, String(server.address().port), bundle, String(samples), '--user-data-dir=' + profile],
    { cwd: dir, windowsHide: true, env },
  )
  rows.push(...JSON.parse(await readFile(path.join(dir, 'electron.json'), 'utf8')))
  await headless()
  const summary = [...new Set(rows.map((row) => [row.mode, row.size, row.kind].join('/')))].map((id) => {
    const group = rows.filter((row) => [row.mode, row.size, row.kind].join('/') === id)
    const p = (key, percentile = 0.5) =>
      Number(
        group
          .map((r) => r[key] ?? 0)
          .sort((a, b) => a - b)
          [Math.ceil(group.length * percentile) - 1].toFixed(1),
      )
    return {
      id,
      n: group.length,
      p50Ms: p('ms'),
      p95Ms: p('ms', 0.95),
      hitMs: p('hitMs'),
      cdp: p('cdp'),
      attach: p('attach'),
      newWindows: p('newWindows'),
    }
  })
  await writeFile(path.join(dir, 'result.json'), JSON.stringify({ summary, rows }, null, 2))
  console.table(summary)
} finally {
  server.close()
  if (path.dirname(dir) === parent && path.dirname(profile) === dir) {
    await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 })
    await rm(runner, { force: true })
  }
}
