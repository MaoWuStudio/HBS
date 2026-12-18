// SPDX-License-Identifier: MPL-2.0
// Exercise Chromium's native select picker. jsdom cannot model selectedcontent,
// top-layer focus, forced colors or the picker keyboard event targets.
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { build } from 'esbuild'
import executablePath from 'electron'
import { _electron as electron } from 'playwright-core'

const parent = path.resolve('.tmp/test-artifacts')
await mkdir(parent, { recursive: true })
const home = await mkdtemp(path.join(parent, 'desktop-forms-'))
const main = path.join(home, 'main.cjs')
const env = {
  ...process.env, HOME: home, XDG_CONFIG_HOME: path.join(home, 'config'),
  XDG_CACHE_HOME: path.join(home, 'cache'), XDG_DATA_HOME: path.join(home, 'data'),
}
delete env.ELECTRON_RUN_AS_NODE
const contents = `
  import { useState, useRef } from 'react'
  import { createRoot } from 'react-dom/client'
  import { ThemedSelect } from './src/components/ui/ThemedSelect'
  import { SearchField } from './src/components/ui/SearchField'
  import { PrototypeUiProvider, usePrototypeUi } from './src/frontends/default/shell/PrototypeUi'
  import { AgentUsageFilters } from './src/features/agent/AgentUsageFilters'
  import { useUsagePeriod } from './src/features/agent/AgentUsagePeriod'
  import { usageFormatting } from './src/features/agent/agentUsagePresentation'
  import './src/styles/variables.css'
  import './src/frontends/default/prototype.css'
  import './src/features/agent/agentUsageOverview.css'

  const format = usageFormatting('zh-CN', (text, values) => text.replace('{{name}}', values?.name ?? ''), [])
  const choices = [{key:'chat'}, {key:'secretary'}]
  const snapshot = { days: [], groups: { executor: choices, trigger: [{key:'manual'}], origin: choices } }
  function Example() {
    const [selected, change] = useState({})
    const [label, rename] = useState('First')
    const [value, choose] = useState('one')
    const ref = useRef(null)
    const [query, setQuery] = useState('')
    const range = useUsagePeriod(false)
    const { confirm } = usePrototypeUi()
    window.ask = title => confirm({ title, body: title }).then(accepted => window.decisions.push([title, accepted]))
    return <main style={{padding:20}}>
        <AgentUsageFilters workspacePath={null} format={format} range={range} providers={[]} selected={selected} change={change} snapshot={snapshot}/>
        <form>
          <ThemedSelect ref={ref} name="channel" value={value} onChange={event=>choose(event.target.value)} style={{width:130}}>
            <option value="one">{label}</option><option value="two">Second</option>
          </ThemedSelect>
          <button type="button" id="rename" onClick={()=>{ref.current.focus(); rename('新的渠道名称 · A long translated label')}}>Rename</button>
          <ThemedSelect multiple><option>Multi</option></ThemedSelect>
          <ThemedSelect size={2}><option>Listbox</option></ThemedSelect>
        </form>
        <SearchField id="query" aria-label="Search" value={query} onValueChange={setQuery}/>
        <button type="button" id="open" data-hbs-tooltip="Help" onClick={() => window.ask('First')}>Open</button>
      </main>
  }
  window.decisions = []
  createRoot(document.getElementById('root')).render(<PrototypeUiProvider><Example/></PrototypeUiProvider>)
`
await build({
  stdin: { contents, resolveDir: process.cwd(), loader: 'tsx' },
  platform: 'browser', bundle: true, outfile: path.join(home, 'forms.js'), jsx: 'automatic',
  define: { 'process.env.NODE_ENV': '"production"', 'import.meta.hot': 'undefined', 'import.meta.env': '{}' },
})
await writeFile(path.join(home, 'index.html'), '<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="forms.css"><div id="root"></div><script src="forms.js"></script>')
await writeFile(main, `
  const { app, BrowserWindow } = require('electron')
  app.disableHardwareAcceleration()
  app.whenReady().then(() => {
    const win = new BrowserWindow({ show: false, width: 730, height: 740, useContentSize: true,
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } })
    win.loadFile('index.html')
  })
`)
const app = await electron.launch({ executablePath, env, chromiumSandbox: true, args: [main, '--user-data-dir=' + path.join(home, 'profile')] })
try {
  const page = await app.firstWindow()
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  const channel = page.locator('select[name=channel]')
  await page.click('#rename')
  assert.deepEqual(await channel.evaluate(select => {
    const label = select.querySelector('selectedcontent')
    return [document.activeElement === select, select.selectedOptions[0].text === label?.textContent,
      label.scrollWidth > label.clientWidth, new FormData(select.form).get('channel')]
  }), [true, true, true, 'one'])
  await page.keyboard.press('Space')
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Enter')
  assert.equal(await channel.inputValue(), 'two')
  assert.equal(await page.locator('form select:is([size],[multiple]) button').count(), 0)
  await page.emulateMedia({ forcedColors: 'active' })
  assert.notEqual(await channel.evaluate(select => getComputedStyle(select).appearance), 'base-select')
  await page.emulateMedia({ forcedColors: 'none' })

  const trigger = page.locator('.hbs-usage-filter-anchor > button')
  const panel = page.locator('.hbs-usage-panel')
  const picker = panel.locator('select:visible').first()
  await trigger.click()
  await picker.click()
  await page.keyboard.press('Escape')
  assert.equal(await panel.count(), 1)
  await page.keyboard.press('Escape')
  assert.equal(await panel.count(), 0)
  assert.ok(await trigger.evaluate(button => button === document.activeElement))
  for (const [width, theme] of [[730, 'light'], [520, 'dark'], [355, 'paper'], [290, 'eink']]) {
    // OS window frames impose different minimum sizes and DPI rounding.
    await page.setViewportSize({ width, height: 740 })
    assert.equal(await page.evaluate(() => innerWidth), width)
    await page.evaluate(value => { document.documentElement.dataset.hbsTheme = value }, theme)
    await trigger.click()
    await picker.click()
    await page.keyboard.press('ArrowDown')
    await page.keyboard.press('Enter')
    await panel.locator('.hbs-usage-panel-actions button[data-primary]').click()
    assert.equal(await trigger.locator('.hbs-usage-count').textContent(), '1')
    await trigger.click()
    assert.ok(await panel.evaluate(menu => {
      const rect = menu.getBoundingClientRect()
      return document.body.scrollWidth <= innerWidth && rect.left >= 0 && rect.right <= innerWidth
    }))
    await panel.locator('.hbs-usage-panel-actions button:not([data-primary])').click()
    await panel.locator('.hbs-usage-panel-actions button[data-primary]').click()
    assert.equal(await trigger.locator('.hbs-usage-count').count(), 0)
  }
  await page.fill('#query', '  中文文件名  ')
  await page.click('.hbs-field-clear')
  assert.equal(await page.inputValue('#query'), '')
  assert.ok(await page.evaluate(() => document.activeElement.id === 'query'))
  await page.keyboard.press('Tab')
  await page.locator('[role=tooltip]').waitFor()
  await page.keyboard.press('Escape')
  assert.equal(await page.locator('[role=tooltip]').count(), 0)
  await page.click('#open')
  const cancel = page.locator('[data-confirm-action=cancel]')
  assert.ok(await cancel.evaluate(button => button === document.activeElement && button.closest('dialog').matches(':modal')))
  await page.evaluate(() => {
    const previous = document.querySelector('[data-confirm-action=confirm]')
    void window.ask('Replacement')
    previous.click()
  })
  await page.locator('dialog:modal').getByText('Replacement').first().waitFor()
  assert.deepEqual(await page.evaluate(() => window.decisions), [['First', false]])
  await page.keyboard.press('Escape')
  assert.deepEqual(await page.evaluate(() => window.decisions), [['First', false], ['Replacement', false]])
  await page.click('#open')
  await page.click('[data-confirm-action=confirm]')
  assert.deepEqual(await page.evaluate(() => window.decisions.at(-1)), ['First', true])
  assert.deepEqual(errors, [])
} finally {
  await app.close()
}
if (path.dirname(home) === parent) await rm(home, { recursive: true, force: true })
console.log('[desktop-forms] Native selection, live labels, forced colors, nested Escape, responsive filters, search and confirmation ownership passed.')
