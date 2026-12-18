// SPDX-License-Identifier: MPL-2.0
import { build as bundle } from 'esbuild'
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import ts from 'typescript'
import { build as viteBuild } from 'vite'
import react from '@vitejs/plugin-react'

const entries = {
  chat: 'chat/test-support/chat-ui-benchmark.fixture.tsx',
  workbench: 'workbench/test-support/workbench-concurrency.fixture.tsx',
  send: 'workbench/test-support/first-send-performance.fixture.ts',
}

// Count work only in the isolated build. Missing/ambiguous probes invalidate the
// measurement instead of silently turning a renamed function into zero work.
function workCounters(scenarios) {
  const names = new Set(['UserMessageTemplate', 'AssistantMessageTemplate', 'buildReplyTimeline'])
  if (scenarios.includes('workbench')) {
    names.add('projectPrototypeMessages')
    names.add('pruneSessionMessageCache')
    names.add('flushPendingStreamPatches')
  }
  const seen = new Set()
  return {
    name: 'performance-work-counters',
    enforce: 'pre',
    transform(source, id) {
      if (!/\/(?:UserMessageTemplate|AssistantMessageTemplate|chatReplyTimeline|prototypeMessageProjection|sessionMessageCache|useWorkbenchBridge)\.tsx?$/.test(id)) return
      const file = ts.createSourceFile(id, source, ts.ScriptTarget.Latest, true)
      const changes = []
      function visit(node) {
        const body = ts.isFunctionDeclaration(node) ? node.body
          : ts.isVariableDeclaration(node) && node.initializer && ts.isArrowFunction(node.initializer) ? node.initializer.body : null
        const name = body && node.name?.getText(file)
        if (name && names.has(name) && ts.isBlock(body)) {
          if (seen.has(name)) throw new Error(`Duplicate measurement point: ${name}`)
          seen.add(name)
          const start = body.getStart(file) + 1
          if (name === 'flushPendingStreamPatches') {
            changes.push([start, 'const __perfStart = performance.now(); try {'])
            changes.push([body.end - 1, '} finally { globalThis.__hbsBenchmarkSpan?.("streamFlush", performance.now() - __perfStart) }'])
          } else {
            const arg = name === 'projectPrototypeMessages' ? ', arguments[0]?.at(-1)?.id' : ''
            changes.push([start, `globalThis.__hbsBenchmarkWork?.("${name}"${arg});`])
          }
        }
        ts.forEachChild(node, visit)
      }
      visit(file)
      for (const [at, text] of changes.sort(([a], [b]) => b - a)) source = source.slice(0, at) + text + source.slice(at)
      return source
    },
    buildEnd(error) {
      if (error) return
      for (const name of names) if (!seen.has(name)) throw new Error(`Missing measurement point: ${name}`)
    },
  }
}

export async function buildRenderer(root, scenarios) {
  const input = {}
  const frontend = path.resolve('src/frontends/default')
  for (const name of scenarios) {
    const entry = path.relative(root, path.join(frontend, entries[name])).replaceAll('\\', '/')
    input[name] = path.join(root, name + '.html')
    await writeFile(input[name], `<!doctype html><html lang="zh-CN"><head><meta charset="UTF-8">
<style>html,body,#root{height:100%;margin:0}*{box-sizing:border-box}</style></head>
<body><div id="root"></div><script type="module" src="${entry}"></script></body></html>`)
  }
  await viteBuild({
    root, configFile: false, publicDir: false, envDir: false, base: './', mode: 'production',
    logLevel: 'error', plugins: [workCounters(scenarios), react()],
    resolve: {
      alias: {
        '@': path.resolve('src'), '@shared': path.resolve('shared'),
        '@hongbaoshu/frontend-api': path.resolve('packages/frontend-api/src'),
        '@hongbaoshu/harness-core': path.resolve('packages/harness-core/src/index.ts'),
        '@hongbaoshu/ai': path.resolve('packages/ai/src/index.ts'),
        'decode-named-character-reference': path.resolve('node_modules/decode-named-character-reference/index.js'),
        './dompurify/dompurify.js': path.resolve('node_modules/dompurify/dist/purify.es.mjs'),
      },
      dedupe: ['react', 'react-dom'],
    },
    build: { outDir: 'ui', emptyOutDir: false, rolldownOptions: { input } },
  })
}

export async function buildHost(directory, name) {
  const db = 'electron/services/persistence/database'
  const fixture = name === 'turn' ? 'active-turn' : 'first-send'
  const storage = path.join(directory, 'database')
  await mkdir(storage)
  const result = await bundle({
    entryPoints: {
      host: `${db}/${fixture}-performance.fixture.ts`,
      'wal-checkpoint-worker': `${db}/wal-checkpoint-worker.ts`,
      'session-compression-worker': `${db}/session-compression-worker.ts`,
    },
    outdir: directory, bundle: true, platform: 'node', format: 'cjs', packages: 'external',
    tsconfig: 'tsconfig.json', metafile: true, loader: { '.py': 'text' },
    define: { 'import.meta.url': '__bundleUrl' },
    banner: { js: "const __bundleUrl = require('node:url').pathToFileURL(__filename).href" },
    alias: { '@shared': path.resolve('shared'), '@hongbaoshu/harness-core': path.resolve('packages/harness-core/src/index.ts') },
    plugins: [{
      name: 'synthetic-storage',
      setup(builder) {
        builder.onResolve({ filter: /\?raw$/ }, args => ({
          path: path.resolve(args.resolveDir, args.path.slice(0, -4)), namespace: 'raw',
        }))
        builder.onLoad({ filter: /.*/, namespace: 'raw' }, async args => ({
          contents: await readFile(args.path, 'utf8'), loader: 'text',
        }))
        builder.onResolve({ filter: /\/app-storage-paths$/ }, () => ({ path: 'root', namespace: 'synthetic' }))
        builder.onLoad({ filter: /.*/, namespace: 'synthetic' }, () => ({
          contents: `export function resolveAppStorageBaseDir() { return ${JSON.stringify(storage)} }
            export async function resolveAppStorageBaseDirAsync() { return resolveAppStorageBaseDir() }`,
        }))
      },
    }],
  })
  const inputs = Object.keys(result.metafile.inputs)
  const host = result.metafile.outputs[path.relative(process.cwd(), path.join(directory, 'host.js')).replaceAll('\\', '/')]
  if (!host?.inputs['synthetic:root']?.bytesInOutput || inputs.some(file => file.includes('/app-storage-paths'))) {
    throw new Error('Cannot prove database isolation. Refusing to launch the fixture.')
  }
  if (name === 'send') await copyFile('scripts/fixtures/chat-ui-benchmark/first-send-preload.cjs', path.join(directory, 'preload.cjs'))
}
