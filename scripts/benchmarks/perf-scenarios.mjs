// SPDX-License-Identifier: MPL-2.0
import assert from 'node:assert/strict'
import path from 'node:path'

export async function chat({ page, app, directory, plan }) {
  const { chatRounds: rounds, samples: count } = plan
  await page.waitForFunction(() => Boolean(window.chatUiBenchmark), null, { timeout: 60_000 })
  const results = []
  const runInput = async label => {
    await page.evaluate(label => window.chatUiBenchmark.arm(label, 'input'), label)
    await page.keyboard.type('a')
    await page.waitForFunction(async () => { await window.chatUiBenchmark.waitSample(); return true })
  }
  const runMenu = async () => {
    const button = page.getByRole('button', { name: '模型与推理设置', exact: true })
    await page.evaluate(() => window.chatUiBenchmark.arm('menu-open', 'click'))
    await button.click()
    await page.waitForFunction(async () => { await window.chatUiBenchmark.waitSample(); return true })
    await page.locator('[data-screen-label="模型选择器"]').waitFor({ state: 'visible' })
    await button.click()
    await page.locator('[data-screen-label="模型选择器"]').waitFor({ state: 'detached' })
  }
  for (const size of rounds) {
    await page.evaluate(size => window.chatUiBenchmark.mount(size), size)
    const textarea = page.locator('textarea').first()
    await textarea.focus()
    for (let index = 0; index < 5; index++) await runInput('warmup')
    await runMenu()
    await textarea.focus()
    const before = await page.evaluate(() => window.chatUiBenchmark.snapshot())
    await page.evaluate(() => window.chatUiBenchmark.startObserving())
    for (let index = 0; index < count; index++) await runInput('idle-input')
    for (let index = 0; index < count; index++) await page.evaluate(() => window.chatUiBenchmark.stream())
    await textarea.focus()
    for (let index = 0; index < count; index++) {
      await page.evaluate(() => window.chatUiBenchmark.stream())
      await runInput('active-input')
    }
    for (let index = 0; index < count; index++) await runMenu()
    const observed = await page.evaluate(() => window.chatUiBenchmark.stopObserving())
    assert.equal(observed.snapshot.draft, before.draft + 'a'.repeat(count * 2), 'Input did not reach the composer')
    assert.equal(observed.snapshot.historyMessages, size * 2, 'Unexpected loaded history')
    results.push({ rounds: size, before, ...observed })
  }
  const viewport = await checkViewport(page, app, directory)
  return { results, viewport }
}

async function checkViewport(page, app, directory) {
  await page.evaluate(() => window.chatUiBenchmark.mount(512))
  // Establish a live tail before wheeling, so this measures another delta
  // during streaming, not the transition out of the completed reply layout.
  await page.evaluate(() => window.chatUiBenchmark.stream())
  await page.evaluate(() => window.chatUiBenchmark.settleViewport())
  const latest = await page.evaluate(() => window.chatUiBenchmark.viewport())
  if (latest.bottomGap > 3) assert.fail(`Initial conversation did not open at latest: ${JSON.stringify(latest)}`)
  const scrollBounds = await page.locator('[data-hbs-msgscroll]').boundingBox()
  if (!scrollBounds) assert.fail('Message scroll surface is missing')
  // The left edge hosts the history navigation rail and its hover panel.
  await page.mouse.move(scrollBounds.x + scrollBounds.width / 2, scrollBounds.y + scrollBounds.height / 2)
  const wheelPositions = []
  let wheelStreamed
  for (let index = 1; index <= 4; index++) {
    await page.mouse.wheel(0, -24)
    await page.evaluate(() => window.chatUiBenchmark.settleViewport())
    const wheeled = await page.evaluate(() => window.chatUiBenchmark.viewport())
    const previous = index === 1 ? latest : index === 2 ? wheelStreamed : wheelPositions.at(-1)
    if (Math.abs(previous.scrollTop - wheeled.scrollTop - 24) > 3) assert.fail(`Wheel displacement mismatch: ${JSON.stringify({ previous, index, wheeled })}`)
    wheelPositions.push(wheeled)
    if (index === 1) {
      await page.evaluate(() => window.chatUiBenchmark.stream())
      await page.evaluate(() => window.chatUiBenchmark.settleViewport())
      wheelStreamed = await page.evaluate(id => window.chatUiBenchmark.viewport(id), wheeled.messageId)
      assert.ok(wheeled.offset !== null && wheelStreamed.offset !== null && Math.abs(wheelStreamed.offset - wheeled.offset) <= 3,
        `Reader anchor changed: ${JSON.stringify({ wheeled, wheelStreamed })}`)
    }
  }
  await page.evaluate(() => window.chatUiBenchmark.scrollTop())
  const oldest = await page.evaluate(() => window.chatUiBenchmark.viewport('user-0'))
  if (oldest.offset === null || oldest.offset < -3 || oldest.offset > 80) assert.fail(`Oldest history could not be revealed: ${JSON.stringify(oldest)}`)
  await page.evaluate(() => window.chatUiBenchmark.jump('user-256'))
  const target = await page.evaluate(() => window.chatUiBenchmark.viewport('user-256'))
  if (target.offset === null || Math.abs(target.offset - 20) > 3) assert.fail(`Unloaded target could not be revealed: ${JSON.stringify(target)}`)
  await page.evaluate(() => window.chatUiBenchmark.prepend())
  const prepended = await page.evaluate(() => window.chatUiBenchmark.viewport('user-256'))
  if (Math.abs(prepended.offset - target.offset) > 3) assert.fail(`Prepending moved the reading anchor: ${JSON.stringify({ target, prepended })}`)
  await page.evaluate(() => window.chatUiBenchmark.stream())
  await page.evaluate(() => window.chatUiBenchmark.settleViewport())
  const streamed = await page.evaluate(() => window.chatUiBenchmark.viewport('user-256'))
  if (Math.abs(streamed.offset - target.offset) > 3) assert.fail('Streaming pulled the reader away from history')
  await page.evaluate(() => window.chatUiBenchmark.makeLongCode('assistant-256'))
  const expand = page.locator('[data-message-id="assistant-256"]').getByRole('button', { name: '展开全部 80 行', exact: true })
  await expand.evaluate(button => button.click())
  await page.evaluate(() => window.chatUiBenchmark.settleViewport())
  const expanded = await page.evaluate(() => window.chatUiBenchmark.viewport('user-256'))
  if (Math.abs(expanded.offset - target.offset) > 3) assert.fail('Code expansion moved the reading anchor')
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(600, 900))
  await page.evaluate(() => window.chatUiBenchmark.settleViewport())
  const resized = await page.evaluate(() => window.chatUiBenchmark.viewport('user-256'))
  if (resized.offset === null || Math.abs(resized.offset - target.offset) > 3) assert.fail(`Width change moved the reading anchor: ${JSON.stringify(resized)}`)
  await page.locator('textarea').first().fill('窄窗口下继续编辑草稿，保持文字完整、光标可见、操作按钮可用。'.repeat(12))
  await page.evaluate(() => window.chatUiBenchmark.settleViewport())
  await page.screenshot({ path: path.join(directory, 'viewport-narrow-light.png') })
  await page.evaluate(() => window.chatUiBenchmark.theme('dark'))
  await page.screenshot({ path: path.join(directory, 'viewport-narrow-dark.png') })
  await page.evaluate(() => window.chatUiBenchmark.theme('light'))
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1280, 900))
  await page.evaluate(() => window.chatUiBenchmark.settleViewport())
  await page.evaluate(() => window.chatUiBenchmark.jump('user-10'))
  await page.evaluate(() => window.chatUiBenchmark.jump('user-256'))
  await page.locator('[data-message-id="assistant-256"]').getByRole('button', { name: '收起', exact: true }).waitFor({ state: 'attached' })
  await page.getByRole('button', { name: '回到底部', exact: true }).click()
  await page.waitForFunction(() => window.chatUiBenchmark.viewport().bottomGap <= 3, null, { timeout: 5000 })
  await page.evaluate(() => window.chatUiBenchmark.settleViewport())
  const returned = await page.evaluate(() => window.chatUiBenchmark.viewport())
  if (returned.bottomGap > 3) assert.fail('Return-to-latest did not reach the tail')
  await page.locator('[data-message-id="assistant-511"]').evaluate(row => { row.tabIndex = -1; row.focus() })
  await page.keyboard.press('Control+A')
  const selection = await page.evaluate(() => {
    const text = getSelection()?.toString() ?? ''
    return { characters: text.length, userPrompts: text.match(/轮：请检查这一处实现/g)?.length ?? 0, hasLast: text.includes('第 512 轮'), mountedRows: document.querySelectorAll('[data-hbs-turn],[data-hbs-reply]').length }
  })
  if (selection.userPrompts !== 520 || !selection.hasLast) assert.fail(`Select-all did not include loaded history: ${JSON.stringify(selection)}`)
  await page.evaluate(() => { getSelection()?.removeAllRanges() })
  await page.evaluate(() => window.chatUiBenchmark.settleViewport())
  return { latest, wheelPositions, wheelStreamed, oldest, target, prepended, streamed, expanded, resized, returned, selection, expandedStateSurvivedUnmount: true }
}

export async function workbench({ page, plan }) {
  const { background: counts, workbenchRounds: rounds, samples, cycles } = plan
  await page.waitForFunction(() => Boolean(window.workbenchConcurrency), null, { timeout: 60_000 })
  const results = []
  const waitSample = () => page.waitForFunction(async () => { await window.workbenchConcurrency.waitSample(); return true })
  const input = async action => {
    await page.evaluate(action => window.workbenchConcurrency.arm(action, 'input'), action)
    await page.keyboard.type('a')
    await waitSample()
  }
  const menu = async () => {
    const button = page.locator('[data-fixture-main]').getByRole('button', { name: '模型与推理设置', exact: true })
    await page.evaluate(() => window.workbenchConcurrency.arm('menu', 'click'))
    await button.click()
    await waitSample()
    await button.click()
  }
  for (const background of counts) {
    const tabs = background === 1 ? 0 : background === 4 ? 5 : 15
    await page.evaluate(config => window.workbenchConcurrency.mount(config), { rounds, background, tabs })
    await page.locator('[data-fixture-main] textarea').first().waitFor()
    const textarea = page.locator('[data-fixture-main] textarea').first()
    await textarea.focus()
    for (let i = 0; i < 5; i++) await input('warmup')
    await page.evaluate(() => window.workbenchConcurrency.stream())
    await menu(); await textarea.focus()
    const before = await page.evaluate(() => window.workbenchConcurrency.snapshot())
    await page.evaluate(() => window.workbenchConcurrency.start())
    for (let i = 0; i < samples; i++) await page.evaluate(() => window.workbenchConcurrency.stream())
    await page.evaluate(() => window.workbenchConcurrency.startTraffic())
    await textarea.focus()
    for (let i = 0; i < samples; i++) await input('stream-input')
    for (let i = 0; i < samples; i++) await menu()
    await page.evaluate(() => window.workbenchConcurrency.stopTraffic())
    const visible = await page.evaluate(() => window.workbenchConcurrency.stop())
    assert.equal(visible.snapshot.drafts[0], before.drafts[0] + 'a'.repeat(samples), 'Concurrent output changed or lost the foreground draft')
    await page.evaluate(() => window.workbenchConcurrency.hidden(true)); await page.evaluate(() => window.workbenchConcurrency.start())
    for (let i = 0; i < samples; i++) await page.evaluate(() => window.workbenchConcurrency.stream())
    const hidden = await page.evaluate(() => window.workbenchConcurrency.stop())
    await page.evaluate(() => window.workbenchConcurrency.hidden(false))
    await page.evaluate(() => window.workbenchConcurrency.start())
    // Always switch away from the current session. The first sample must
    // exercise the same path as all subsequent samples.
    for (let i = 0; i < samples; i++) await page.evaluate(i => window.workbenchConcurrency.switchSession(i + 1), i)
    for (let i = 0; i < samples; i++) await page.evaluate(i => window.workbenchConcurrency.coldSwitch(i), i)
    const switching = await page.evaluate(() => window.workbenchConcurrency.stop())
    await page.evaluate(() => window.workbenchConcurrency.switchSession(0))
    await page.evaluate(() => window.workbenchConcurrency.start())
    await page.evaluate(() => window.workbenchConcurrency.burst())
    await page.evaluate(() => window.workbenchConcurrency.nonStreaming())
    const completion = await page.evaluate(() => window.workbenchConcurrency.stop())
    await page.evaluate(() => window.workbenchConcurrency.task()); await page.evaluate(() => window.workbenchConcurrency.start())
    for (let i = 0; i < samples; i++) await page.evaluate(() => window.workbenchConcurrency.taskChanges())
    const tasks = await page.evaluate(() => window.workbenchConcurrency.stop())
    const taskViewport = await page.evaluate(() => {
      const scroll = document.querySelector('[data-hbs-msgscroll="agent-task"]')
      const title = scroll?.closest('section')?.querySelector('header .hbs-agent-topbar-title')
      const rect = title?.getBoundingClientRect()
      return {
        rows: scroll?.querySelectorAll('[data-hbs-turn],[data-hbs-reply]').length ?? 0,
        headingVisible: Boolean(rect?.width && rect.height && rect.top >= 0 && rect.bottom <= innerHeight && title.textContent),
      }
    })
    const taskGeometry = await page.evaluate(() => window.workbenchConcurrency.taskGeometry())
    const environment = []
    for (let i = 0; i < 3; i++) { environment.push(await page.evaluate(() => window.workbenchConcurrency.environment(false))); environment.push(await page.evaluate(() => window.workbenchConcurrency.environment(true))) }
    const taskGeometryAfterEnvironment = await page.evaluate(() => window.workbenchConcurrency.taskGeometry())
    results.push({ background, tabs, before, visible, hidden, switching, completion, tasks, taskViewport, taskGeometry, taskGeometryAfterEnvironment, environment })
  }
  const largeResult = plan.quick ? null : await page.evaluate(() => window.workbenchConcurrency.largeBurst())
  await page.evaluate(config => window.workbenchConcurrency.mount(config), { rounds, background: counts.at(-1), tabs: 0 })
  const lifecycle = []
  for (let i = 0; i < cycles; i++) {
    await page.evaluate(i => window.workbenchConcurrency.switchSession(i), i)
    await page.evaluate(i => window.workbenchConcurrency.file(i), i)
    await page.evaluate(() => window.workbenchConcurrency.openTabs(5))
    await page.waitForFunction(() => window.workbenchConcurrency.snapshot().frames === 5)
    await page.evaluate(() => window.workbenchConcurrency.stream())
    await page.evaluate(() => window.workbenchConcurrency.closeTabs())
    await page.evaluate(() => window.workbenchConcurrency.panel('session'))
    await page.waitForFunction(() => {
      const state = window.workbenchConcurrency.snapshot()
      return !state.frames && !state.host.liveExtensionDocuments
    })
    lifecycle.push(await page.evaluate(() => window.workbenchConcurrency.snapshot()))
  }
  return { results, largeResult, lifecycle }
}

export async function send({ page, plan }) {
  await page.waitForFunction(() => Boolean(window.firstSendPerformance))
  const text = '请检查首条消息的响应。'
  const nextDraft = '发送后继续输入的新草稿'
  async function submit(hold = false) {
    await page.evaluate(hold => window.firstSendPerformance.prepare(hold), hold)
    const textarea = page.locator('[data-fixture-main] textarea').first()
    await textarea.fill(text)
    await textarea.press('Enter')
    if (hold) {
      await page.waitForFunction(() => window.firstSendPerformance.ready())
      await textarea.fill(nextDraft)
      await page.evaluate(() => window.firstSendPerformance.release())
    }
    await page.waitForFunction(() => window.firstSendPerformance.completed())
    const result = await page.evaluate(() => window.firstSendPerformance.result())
    assert.deepEqual(result.errors, [])
    assert.deepEqual(result.state.messages.map(message => message.role), ['user', 'assistant'])
    assert.equal(result.state.messages[0].content, text)
    assert.equal(result.state.messages[1].isComplete, true)
    assert.equal(result.state.draft, hold ? nextDraft : '')
    assert.equal(result.host.active, 0)
    if (hold) {
      assert.ok(result.snapshots.some(row => row.feedback && row.optimistic && !row.messages), 'Missing optimistic first turn')
      assert.equal(await page.locator('[data-fixture-main] [data-hbs-optimistic-turn]').count(), 0)
    }
    return result
  }
  const cold = await submit()
  const results = []
  for (let i = 0; i < plan.warmup; i++) await submit()
  for (let i = 0; i < plan.samples; i++) results.push(await submit())
  const held = await submit(true)
  return { cold, results, held }
}
