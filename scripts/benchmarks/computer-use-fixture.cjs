// SPDX-License-Identifier: MPL-2.0
// Launched by benchmark-computer-use.ps1 on its own non-interactive desktop.
const { app, BrowserWindow } = require('electron')
const { spawn } = require('node:child_process')
const { createInterface } = require('node:readline')
const { once } = require('node:events')
const { writeFileSync } = require('node:fs')
const { resolve, dirname } = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')
const assert = require('node:assert/strict')

const count = Number(app.commandLine.getSwitchValue('cu-samples'))
const dir = process.cwd()
assert.equal(app.getPath('userData'), resolve(dir, 'profile'))
assert.ok(Number.isSafeInteger(count) && count > 0)
const executable = resolve(__dirname, '../../build/computer-use-sidecar/win32-x64/hbs-cu-sidecar.exe')
const rows = []
const stages = []
const meta = {
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientCapabilities': {},
  'io.modelcontextprotocol/clientInfo': { name: 'hbs-cu-benchmark', version: '1' },
}

function connect(child) {
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  let id = 0
  createInterface({ input: child.stderr }).on('line', line => {
    if (line.includes('desktop.')) stages.push(line)
  })
  return async (method, params) => {
    const message = { jsonrpc: '2.0', id: ++id, method, params: { ...params, _meta: meta } }
    child.stdin.write(JSON.stringify(message) + '\n')
    for (;;) {
      const line = await lines.next()
      assert.ok(!line.done, 'Sidecar exited before responding')
      const reply = JSON.parse(line.value)
      if (reply.id !== id) continue
      assert.equal(reply.error, undefined)
      return reply.result
    }
  }
}

function html(size) {
  const items = Array.from({ length: size }, (_, i) =>
    '<div role="group" aria-label="Entry ' + i + '"><span>Msg ' + i + '</span><button>More ' + i + '</button></div>')
  return '<title>HBS UIA benchmark</title><style>body{margin:10px}button{width:85px;height:24px;font-size:12px}' +
    'div{font-size:10px;display:inline-block;width:117px}div button{width:65px}</style>' +
    '<button>Alpha99</button><button>Beta99</button><button aria-pressed="false">Toggle99</button>' +
    '<button id="counter">Count0</button><hr>' + items.join('') +
    '<script>window.received=[];document.addEventListener("click",({target})=>{' +
    'received.push(target.textContent);document.getElementById("counter").textContent="Count"+received.length;' +
    'if(target.hasAttribute("aria-pressed"))target.setAttribute("aria-pressed",String(target.getAttribute("aria-pressed")!=="true"))})</script>'
}

async function benchmark() {
  app.setAccessibilitySupportEnabled(true)
  const win = new BrowserWindow({
    x: 40, y: 40, width: 1040, height: 720, opacity: 0, show: false, focusable: false, skipTaskbar: true,
    webPreferences: { backgroundThrottling: false, nodeIntegration: false, contextIsolation: true },
  })
  win.setMenu(null)
  win.setIgnoreMouseEvents(true)
  const windowId = 'hwnd:0x' + win.getNativeWindowHandle().readUInt32LE(0).toString(16)
  const child = spawn(executable, ['--benchmark-uia-only'], {
    cwd: dirname(executable), windowsHide: true, stdio: 'pipe', env: { ...process.env, HBS_CU_LOG: process.env.HBS_CU_LOG || 'hbs_cu_sidecar=debug' },
  })
  const closed = once(child, 'close')
  const rpc = connect(child)
  const call = async (name, args) => {
    const result = await rpc('tools/call', { name, arguments: { window_id: windowId, ...args } })
    const body = JSON.parse(result.content[0].text)
    assert.ok(!result.isError && body.status === 'ok', JSON.stringify(body))
    assert.ok(result.content.every(block => block.type === 'text'))
    if (name === 'act') assert.equal(body.channel_used, 'uia')
    return name === 'observe' ? { ...body, text: result.content.at(-1).text } : body
  }
  try {
    await rpc('server/discover', {})
    for (const size of [6, 120]) {
      await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html(size)))
      win.showInactive()
      await delay(350)
      const expected = []
      // Warm each group separately so toggle animation and its preceding
      // cursor location do not affect the repeated A-B-A cases.
      const samples = Array.from({ length: count + 1 }, (_, i) => i - 1)
      for (const { sample, fields } of [false, true].flatMap(fields => samples.map(sample => ({ sample, fields })))) {
        const start = performance.now()
        const obs = await call('observe', {})
        const elapsed = performance.now() - start
        if (sample >= 0 && !fields) rows.push({ size, op: 'observe', ms: elapsed })
        const ref = label => {
          const row = obs.text.split('\n').find(line => line.includes('[button]') && line.includes('"' + label + '"'))
          assert.ok(row, 'Missing button ' + label)
          return row.match(/@[\w]+:\d+/u)[0]
        }
        const a = { action: 'click', target_ref: ref('Alpha99') }
        const b = { action: 'click', target_ref: ref('Beta99') }
        const toggle = ref('Toggle99')
        const byName = name => ({ action: 'click', target: { name, role: 'button' } })
        const sequence = ['Alpha99', 'Beta99', 'Alpha99']
        const measure = async (op, calls, labels) => {
          const t = performance.now()
          let result
          for (const args of calls) result = await call('act', { snapshot_id: obs.snapshot_id, ...args })
          const ms = performance.now() - t
          expected.push(...labels)
          if (sample >= 0) rows.push({ size, op, ms, scoped: Boolean(result.post_observation?.scope_ref) })
          return result
        }
        if (fields) {
          const local = await measure('toggle scoped', [{ action: 'click', target_ref: toggle, post_observe_ref: toggle }], ['Toggle99'])
          assert.equal(local.post_observation?.scope_ref, toggle)
          assert.match(local.post_observation.elements_text, /\bchecked\b/u)
          const reset = await measure('uncheck', [{
            action: 'uncheck', snapshot_id: local.post_observation.snapshot_id, target_ref: '@1',
          }], ['Toggle99'])
          assert.match(reset.post_observation.elements_text, /\bunchecked\b/u)
        } else {
          await measure('ref', [a], ['Alpha99'])
          await measure('selector', [byName('Alpha99')], ['Alpha99'])
          await measure('three calls', [a, b, a], sequence)
          await measure('batch refs', [{ batch: [a, b, a] }], sequence)
          await measure('batch selectors', [{ batch: sequence.map(byName) }], sequence)
        }
        assert.deepEqual(await win.webContents.executeJavaScript('received.slice()'), expected)
      }
    }
    // Recycled row, same role and bounds. The original ref must not activate the replacement.
    const original = await call('observe', {})
    const originalRef = original.text.split('\n').find(line => line.includes('[button]') && line.includes('"Alpha99"')).split(' ')[0]
    await win.webContents.executeJavaScript('document.querySelector("button").textContent="Reused"')
    await delay(150)
    const stale = await rpc('tools/call', { name: 'act', arguments: {
      window_id: windowId, action: 'click', target_ref: originalRef,
    } })
    const rejection = JSON.parse(stale.content[0].text)
    assert.equal(rejection.error_code, 'ERR_STALE_REF')
    assert.equal(rejection.delivery, 'not_delivered')
    assert.ok(rejection.post_observation?.snapshot_id)
    await win.webContents.executeJavaScript('document.querySelectorAll("button")[1].textContent="Reused";window.index=-1;document.addEventListener("click",e=>window.index=[...document.querySelectorAll("button")].indexOf(e.target))')
    await delay(150)
    await call('act', { action: 'click', target: { name: 'Reused', role: 'button', index: 1 } })
    assert.equal(await win.webContents.executeJavaScript('window.index'), 1)
    await rpc('tools/call', { name: 'turn_ended', arguments: { restore_foreground: false } })
  } finally {
    child.stdin.end()
    await closed
  }
  const summary = []
  for (const size of new Set(rows.map(row => row.size))) {
    for (const op of new Set(rows.map(row => row.op))) {
      const values = rows.filter(row => row.size === size && row.op === op).map(row => row.ms).sort((a, b) => a - b)
      const percentile = p => Number(values[Math.ceil(values.length * p) - 1].toFixed(2))
      summary.push({ size, op, n: values.length, p50_ms: percentile(0.5), p95_ms: percentile(0.95) })
    }
  }
  return summary
}

app.whenReady().then(benchmark)
  .then(summary => writeFileSync(resolve(dir, 'result.json'), JSON.stringify({ electron: process.versions.electron, summary, rows, stages })))
  .catch(error => writeFileSync(resolve(dir, 'result.json'), JSON.stringify({ error: error.stack, rows, stages })))
  .finally(() => app.quit())
