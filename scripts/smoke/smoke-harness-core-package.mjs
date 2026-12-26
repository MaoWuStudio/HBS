// SPDX-License-Identifier: MPL-2.0
import assert from 'node:assert/strict'
import { copyFileSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { checkSdkPackage } from './sdk-package.mjs'

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const runDirectory = path.join(
  repositoryRoot,
  '.tmp',
  'test-artifacts',
  `harness-core-package-${process.pid}-${Date.now()}`,
)
const consumerDirectory = path.join(runDirectory, 'consumer')
const npmCli = process.env.npm_execpath
assert.ok(npmCli, 'npm_execpath is required to run the package smoke.')

function run(command, args, cwd) {
  const result = spawnSync(command, args, {
    cwd,
    encoding: 'utf8',
    stdio: 'pipe',
  })
  if (result.status !== 0) {
    const output = [result.error?.message, result.stdout, result.stderr].filter(Boolean).join('\n')
    throw new Error(`${command} ${args.join(' ')} failed.\n${output}`)
  }
  return result.stdout.trim()
}

function runNpm(args, cwd) {
  return run(process.execPath, [npmCli, ...args], cwd)
}

function packageArchive(name, supplied) {
  if (supplied) return path.resolve(supplied)
  const args = ['pack', '--workspace', '@hongbaoshu/' + name, '--pack-destination', runDirectory, '--silent']
  if (name === 'harness-core') {
    runNpm(['run', 'build:harness-core'], repositoryRoot)
    args.push('--ignore-scripts')
  }
  const filename = runNpm(args, repositoryRoot)
  return path.join(runDirectory, filename)
}

try {
  mkdirSync(consumerDirectory, { recursive: true })
  const archivePath = packageArchive('harness-core', process.argv[2])
  writeFileSync(path.join(consumerDirectory, 'package.json'), JSON.stringify({
    name: 'harness-core-package-smoke',
    private: true,
    type: 'module',
  }, null, 2))
  runNpm([
    'install',
    '--offline',
    '--ignore-scripts',
    '--no-package-lock',
    '--no-audit',
    '--no-fund',
    archivePath,
  ], consumerDirectory)

  const installedPackageDirectory = path.join(
    consumerDirectory,
    'node_modules',
    '@hongbaoshu',
    'harness-core',
  )
  const installedManifest = checkSdkPackage(consumerDirectory, 'harness-core', 'Hello!')
  const standalone = 'tool-orchestration.mts'
  copyFileSync(path.join(repositoryRoot, 'examples/agent', standalone), path.join(consumerDirectory, standalone))
  assert.equal(run(process.execPath, [standalone], consumerDirectory), 'Two parallel reads, one serial write')
  for (const legalPath of [
    'LICENSE',
    'LICENSING.md',
    'NOTICE',
    'tsconfig.json',
    'tsconfig.build.json',
    'third_party/openai-codex/LICENSE',
    'third_party/openai-codex/NOTICE',
    'third_party/openai-codex/SOURCE.md',
  ]) {
    assert.equal(
      readFileSync(path.join(installedPackageDirectory, legalPath), 'utf8'),
      readFileSync(path.join(repositoryRoot, 'packages/harness-core', legalPath), 'utf8'),
      `The installed Harness Core package must retain ${legalPath}.`,
    )
  }
  assert.equal(
    readFileSync(path.join(installedPackageDirectory, 'LICENSE'), 'utf8'),
    readFileSync(path.join(repositoryRoot, 'LICENSE'), 'utf8'),
    'Harness Core must carry the same complete MPL as its HBS host.',
  )
  const sourceDirectory = path.join(repositoryRoot, 'packages/harness-core/src')
  const sourceFiles = readdirSync(sourceDirectory, { recursive: true })
    .filter((name) => name.endsWith('.ts'))
  assert.ok(sourceFiles.length > 0, 'Harness Core must ship its preferred TypeScript source.')
  for (const sourceFile of sourceFiles) {
    assert.equal(
      readFileSync(path.join(installedPackageDirectory, 'src', sourceFile), 'utf8'),
      readFileSync(path.join(sourceDirectory, sourceFile), 'utf8'),
      `The installed Harness Core package must retain source ${sourceFile}.`,
    )
  }
  assert.deepEqual(
    installedManifest.dependencies ?? {},
    JSON.parse(readFileSync(path.join(repositoryRoot, 'packages/harness-core/package.json'), 'utf8')).dependencies ?? {},
    'The installed package must preserve its declared runtime dependencies.',
  )
  assert.equal(installedManifest.main, './dist/index.js')
  assert.equal(installedManifest.types, './dist/index.d.ts')
  assert.match(
    readFileSync(path.join(installedPackageDirectory, 'README.md'), 'utf8'),
    /provider-neutral AI Harness runtime/i,
  )

  writeFileSync(path.join(consumerDirectory, 'runtime-smoke.mjs'), `
import assert from 'node:assert/strict'
import {
  createHarnessCore,
  DEFAULT_COMPACTION_SYSTEM_PROMPT,
  DEFAULT_HARNESS_CONFIG,
} from '@hongbaoshu/harness-core'

const text = (value) => ({ type: 'text', text: value })
const collect = async (source) => {
  const events = []
  for await (const event of source) events.push(event)
  return events
}

const chatRequests = []
const chatCore = createHarnessCore({
  compactor: null,
  model: {
    async *stream(request) {
      chatRequests.push(request)
      yield { type: 'text_delta', delta: \`answer-\${chatRequests.length}\` }
      yield { type: 'done', finishReason: 'stop' }
    },
  },
})
assert.deepEqual(chatCore.config, DEFAULT_HARNESS_CONFIG)
assert.ok(Object.isFrozen(chatCore.config))
const image = {
  type: 'image',
  source: { type: 'base64', mediaType: 'image/png', data: 'aGVsbG8=' },
  detail: 'auto',
  width: 1,
  height: 1,
}
assert.equal((await collect(chatCore.runTurn({
  sessionId: 'multimodal-chat',
  message: [text('inspect'), image],
  context: [{ id: 'location', content: [text('building=A'), image] }],
}))).at(-1)?.type, 'turn_completed')
assert.equal((await collect(chatCore.runTurn({
  sessionId: 'multimodal-chat',
  message: [text('continue')],
}))).at(-1)?.type, 'turn_completed')
assert.equal(chatRequests.length, 2)
assert.deepEqual(chatRequests[0].messages[0].content, [text('inspect'), image])
assert.deepEqual(chatRequests[0].context[0].content, [text('building=A'), image])
assert.ok(chatRequests[1].messages.some((message) => (
  message.content.some((part) => part.type === 'image')
)))
assert.equal((await chatCore.getSession('multimodal-chat'))?.messages.length, 4)
assert.deepEqual((await chatCore.listSessions()).map((session) => session.id), ['multimodal-chat'])
await chatCore.deleteSession('multimodal-chat')
assert.equal(await chatCore.getSession('multimodal-chat'), null)
assert.deepEqual(await chatCore.listSessions(), [])

let toolExecutions = 0
let toolModelTurn = 0
const toolCore = createHarnessCore({
  model: {
    capabilities: { toolCalls: true, reasoning: false },
    async *stream(request) {
      toolModelTurn += 1
      if (toolModelTurn === 1) {
        assert.equal(request.tools[0]?.name, 'lookup')
        yield {
          type: 'tool_call',
          call: {
            id: 'lookup-1',
            name: 'lookup',
            arguments: { query: 'ward' },
            argumentsJson: '{"query":"ward"}',
          },
        }
        yield { type: 'done', finishReason: 'tool_calls' }
        return
      }
      assert.ok(request.messages.some((message) => message.role === 'tool'))
      yield { type: 'text_delta', delta: 'tool loop completed' }
      yield { type: 'done', finishReason: 'stop' }
    },
  },
  tools: [{
    name: 'lookup',
    inputSchema: {
      type: 'object',
      properties: { query: { type: 'string' } },
      required: ['query'],
      additionalProperties: false,
    },
    execute(context) {
      toolExecutions += 1
      assert.deepEqual(context.arguments, { query: 'ward' })
      return { status: 'completed', content: [text('ward=A3')] }
    },
  }],
})
const toolEvents = await collect(toolCore.runTurn({
  sessionId: 'tool-loop',
  message: [text('find ward')],
}))
assert.equal(toolExecutions, 1)
assert.equal(toolModelTurn, 2)
assert.ok(toolEvents.some((event) => event.type === 'tool_call'))
assert.ok(toolEvents.some((event) => event.type === 'tool_result'))
const toolSession = await toolCore.getSession('tool-loop')
assert.equal(toolSession?.messages.filter((message) => message.role === 'tool').length, 1)
assert.equal(toolSession?.messages.at(-1)?.role, 'assistant')

let answerCalls = 0
let summaryCalls = 0
const compactionCore = createHarnessCore({
  model: {
    async *stream(request) {
      if (request.trailingUserInstruction?.includes(DEFAULT_COMPACTION_SYSTEM_PROMPT)) {
        summaryCalls += 1
        yield { type: 'text_delta', delta: 'Earlier turns summarized.' }
        yield { type: 'done', finishReason: 'stop' }
        return
      }
      answerCalls += 1
      yield { type: 'text_delta', delta: \`reply-\${answerCalls}-\${'r'.repeat(24)}\` }
      yield { type: 'done', finishReason: 'stop' }
    },
  },
  config: {
    context: {
      defaultContextWindowTokens: 2_200,
      reservedOutputTokens: 100,
      compactionMaxOutputTokens: 100,
      compactAtRatio: 0.65,
      compactToRatio: 0.4,
      minimumMessagesBeforeCompaction: 2,
      retainRecentMessages: 1,
    },
    retry: { maxAttempts: 1 },
  },
})
let compacted = false
for (let index = 0; index < 4; index += 1) {
  const events = await collect(compactionCore.runTurn({
    sessionId: 'automatic-compaction',
    message: [text(\`question-\${index}-\${'q'.repeat(420)}\`)],
  }))
  compacted ||= events.some((event) => event.type === 'context_compacted')
  assert.equal(
    events.at(-1)?.type,
    'turn_completed',
    \`unexpected compaction terminal event: \${JSON.stringify(events.at(-1))}\`,
  )
}
const compactedSession = await compactionCore.getSession('automatic-compaction')
assert.equal(answerCalls, 4)
assert.ok(summaryCalls > 0)
assert.equal(compacted, true)
assert.ok((compactedSession?.contextCheckpoints.length ?? 0) > 0)
assert.equal(compactedSession?.messages.length, 8)
`)
  run(process.execPath, ['runtime-smoke.mjs'], consumerDirectory)

  writeFileSync(path.join(consumerDirectory, 'type-smoke.ts'), `
import {
  createHarnessCore,
  type HarnessModel,
  type HarnessTurnInput,
} from '@hongbaoshu/harness-core'

const model: HarnessModel = {
  async *stream() {
    yield { type: 'done' as const, finishReason: 'stop' }
  },
}
const input: HarnessTurnInput = {
  sessionId: 'typed-package-smoke',
  message: [{ type: 'text', text: 'hello' }],
}
createHarnessCore({ model, compactor: null }).runTurn(input)
`)
  writeFileSync(path.join(consumerDirectory, 'tsconfig.json'), JSON.stringify({
    compilerOptions: {
      target: 'ES2022',
      lib: ['ES2022', 'DOM'],
      module: 'NodeNext',
      moduleResolution: 'NodeNext',
      strict: true,
      noEmit: true,
      skipLibCheck: false,
    },
    include: ['type-smoke.ts', 'quick-start.mts'],
  }, null, 2))
  run(process.execPath, [
    path.join(repositoryRoot, 'node_modules', 'typescript', 'bin', 'tsc'),
    '--project',
    'tsconfig.json',
  ], consumerDirectory)

  const installedDist = path.join(
    consumerDirectory,
    'node_modules',
    '@hongbaoshu',
    'harness-core',
    'dist',
  )
  const sourceMap = JSON.parse(readFileSync(path.join(installedDist, 'index.js.map'), 'utf8'))
  assert.ok(
    Array.isArray(sourceMap.sourcesContent) && sourceMap.sourcesContent.some(Boolean),
    'Published source maps must embed their source content.',
  )
  console.log('Harness Core package consumer smoke passed.')

  // Keep the standalone check above independent. Only now add the packed AI adapter.
  const aiArchive = packageArchive('ai', process.argv[3])
  runNpm(['install', '--offline', '--ignore-scripts', '--no-package-lock', '--no-audit', '--no-fund',
    aiArchive], consumerDirectory)
  for (const name of ['ai', 'harness-core']) {
    const installed = path.join(consumerDirectory, 'node_modules', '@hongbaoshu', name)
    assert.equal(realpathSync(installed), path.join(realpathSync(consumerDirectory), 'node_modules', '@hongbaoshu', name))
  }
  const examples = path.join(repositoryRoot, 'examples/agent')
  const files = readdirSync(examples).filter(name => name.endsWith('.mts'))
  for (const file of files) copyFileSync(path.join(examples, file), path.join(consumerDirectory, file))
  run(process.execPath, [path.join(repositoryRoot, 'node_modules/typescript/bin/tsc'),
    '--ignoreConfig', '--noEmit', '--strict', '--allowImportingTsExtensions', '--module', 'NodeNext',
    '--target', 'ES2022', '--types', 'node', ...files], consumerDirectory)
  assert.equal(run(process.execPath, ['basic-chat.mts'], consumerDirectory), '收到 stop')
  assert.deepEqual(run(process.execPath, ['streaming.mts'], consumerDirectory).split(/\r?\n/), ['第一段', '已取消'])
  run(process.execPath, ['tool-calling.mts'], consumerDirectory)
  run(process.execPath, ['persistent-agent.mts'], consumerDirectory)
  console.log('Packed AI and Harness Core examples passed offline.')
} finally {
  rmSync(runDirectory, { recursive: true, force: true })
}
