// SPDX-License-Identifier: MPL-2.0
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { checkSdkPackage } from './sdk-package.mjs'

const root = path.resolve(import.meta.dirname, '../..')
const base = path.join(root, '.tmp/test-artifacts')
const npm = process.env.npm_execpath
assert.ok(npm, 'Run the smoke through npm.')
mkdirSync(base, { recursive: true })
const consumer = mkdtempSync(path.join(base, 'ai-package-'))

function run(cwd, ...args) {
  execFileSync(process.execPath, args, { cwd, stdio: 'inherit', windowsHide: true })
}

try {
  let archive = process.argv[2]
  if (!archive) {
    run(root, npm, 'pack', '--workspace', '@hongbaoshu/ai', '--pack-destination', consumer, '--silent')
    const archives = readdirSync(consumer).filter(name => name.endsWith('.tgz'))
    assert.equal(archives.length, 1)
    archive = path.join(consumer, archives[0])
  }
  writeFileSync(path.join(consumer, 'package.json'), '{"private":true,"type":"module"}')
  run(consumer, npm, 'install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund', path.resolve(archive))
  const installed = path.join(consumer, 'node_modules/@hongbaoshu/ai')
  checkSdkPackage(consumer, 'ai', 'Hello HBS stop')
  assert.equal(readFileSync(path.join(installed, 'dist/LICENSE'), 'utf8'), readFileSync(path.join(root, 'LICENSE'), 'utf8'))

  writeFileSync(path.join(consumer, 'consumer.ts'), `
import {
  assembleOpenAICompatibleCompletion, normalizeAnthropicMessagesToolTurn, createModel,
  projectOpenAICompatibleTools, projectAnthropicMessagesTools, type ProviderToolTurn,
} from '@hongbaoshu/ai'

const tools = [{ name: 'read', inputSchema: { type: 'object', properties: {} } }]
if (projectOpenAICompatibleTools(tools)[0].function.name !== projectAnthropicMessagesTools(tools)[0].name)
  throw new Error('Tool names diverged')
const turns: ProviderToolTurn[] = [
  assembleOpenAICompatibleCompletion({ choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] }),
  normalizeAnthropicMessagesToolTurn({ content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' }),
]
if (!turns.every(turn => turn.terminationStatus === 'completed' && turn.content === 'ok'))
  throw new Error('Unexpected provider result')
for (const protocol of ['responses', 'google_generate_content'] as const) {
  const model = createModel({ protocol, model: 'test', stream: false,
    send: () => protocol === 'responses'
      ? { status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }] }
      : { candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] },
  })
  if ((await model.complete('hello')).text !== 'ok') throw new Error('Standalone sampling failed')
}
`)
  writeFileSync(path.join(consumer, 'tsconfig.json'), JSON.stringify({
    compilerOptions: { module: 'NodeNext', target: 'ES2022', lib: ['ES2022', 'DOM'], types: [], strict: true },
    files: ['consumer.ts', 'quick-start.mts'],
  }))
  run(consumer, path.join(root, 'node_modules/typescript/bin/tsc'), '--project', 'tsconfig.json')
  run(consumer, 'consumer.js')
  console.log('AI package passed offline installation, declaration and runtime checks.')
} finally {
  rmSync(consumer, { recursive: true, force: true })
}
