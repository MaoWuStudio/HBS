// SPDX-License-Identifier: MPL-2.0
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { build } from 'esbuild'
import { zipSync } from 'fflate'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { HbsBrowserTextSnapshot } from '@hongbaoshu/frontend-api/plugin'
import { BrowserTranslationService, type BrowserTranslationModel } from './browser-translation-service'
import { decodeBlockHtmlSegments, recoverBlockSegmentsByAnchorSubstring } from './local-nmt/bergamot-html-alignment'
import { inferBergamotSourceLanguage, normalizeBergamotLanguage, resolveBergamotRoute, type BergamotManifest } from './local-nmt/bergamot-manifest'
import { BergamotEngineHost, BrowserLocalNmtError, createLocalBergamotTranslationModel } from './local-nmt/bergamot-translation-model'
import { BrowserLanguagePackStore, resolveBundledBergamotDirectory } from './local-nmt/browser-language-pack-store'

const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex')

describe('local Bergamot NMT manifest, alignment, pack store, worker and sidecar', () => {
  let rootTempDir = ''
  let compiledWorkerPath = ''
  const testDirs: string[] = []

  beforeAll(async () => {
    const artifactsBase = path.resolve('.tmp/test-artifacts')
    await mkdir(artifactsBase, { recursive: true })
    rootTempDir = await mkdtemp(path.join(artifactsBase, 'local-nmt-test-'))
    await build({
      entryPoints: {
        'bergamot-translation-worker': 'electron/services/browser/local-nmt/bergamot-translation-worker.ts',
      },
      outdir: rootTempDir,
      bundle: true,
      platform: 'node',
      format: 'cjs',
      packages: 'external',
      logLevel: 'silent',
    })
    compiledWorkerPath = path.join(rootTempDir, 'bergamot-translation-worker.js')
  })

  afterEach(async () => {
    for (const dir of testDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true })
    }
  })

  afterAll(async () => {
    if (rootTempDir) {
      await rm(rootTempDir, { recursive: true, force: true, maxRetries: 3 })
    }
  })

  it('normalizes language tags and resolves direct and English-pivot routes accurately', () => {
    expect(normalizeBergamotLanguage('简体中文')).toBe('zh-Hans')
    expect(normalizeBergamotLanguage('zh-CN')).toBe('zh-Hans')
    expect(normalizeBergamotLanguage('繁體中文')).toBe('zh-Hant')
    expect(normalizeBergamotLanguage('zh-TW')).toBe('zh-Hant')
    expect(normalizeBergamotLanguage('English')).toBe('en')
    expect(normalizeBergamotLanguage('en-GB')).toBe('en')
    expect(normalizeBergamotLanguage('ja-JP')).toBe('ja')

    const installedOnlyBundled = new Set(['en_zh-Hans', 'zh-Hans_en'])
    expect(resolveBergamotRoute({ code: 'en', raw: 'en' }, '简体中文', installedOnlyBundled)).toEqual({
      status: 'ready', sourceLang: 'en', targetLang: 'zh-Hans', modelIds: ['en_zh-Hans'],
    })
    expect(resolveBergamotRoute({ code: 'zh-Hans', raw: 'zh-CN' }, 'English', installedOnlyBundled)).toEqual({
      status: 'ready', sourceLang: 'zh-Hans', targetLang: 'en', modelIds: ['zh-Hans_en'],
    })
    expect(resolveBergamotRoute({ code: 'ja', raw: 'ja' }, '简体中文', installedOnlyBundled)).toEqual({
      status: 'missing-pack', sourceLang: 'ja', targetLang: 'zh-Hans', missingModelIds: ['ja_en'], packCode: 'ja', packLabel: '日语', requiredDirection: 'inbound',
    })
    const withJaInbound = new Set(['en_zh-Hans', 'zh-Hans_en', 'ja_en'])
    expect(resolveBergamotRoute({ code: 'ja', raw: 'ja' }, '简体中文', withJaInbound)).toEqual({
      status: 'ready', sourceLang: 'ja', targetLang: 'zh-Hans', modelIds: ['ja_en', 'en_zh-Hans'],
    })
    expect(resolveBergamotRoute({ code: 'zh-Hans', raw: 'zh' }, '日语', withJaInbound)).toEqual({
      status: 'missing-pack', sourceLang: 'zh-Hans', targetLang: 'ja', missingModelIds: ['en_ja'], packCode: 'ja', packLabel: '日语', requiredDirection: 'outbound',
    })
  })

  it('infers source languages from scripts and Latin stopwords when <html lang> is absent', () => {
    expect(inferBergamotSourceLanguage('', [{ text: 'これは日本語のテストページです。設定から言語パックを追加できます。' }]).code).toBe('ja')
    expect(inferBergamotSourceLanguage('', [{ text: '오프라인 번역 엔진에 오신 것을 환영합니다.' }]).code).toBe('ko')
    expect(inferBergamotSourceLanguage('', [{ text: 'Добро пожаловать в локальный переводчик веб-страниц без облака.' }]).code).toBe('ru')
    expect(inferBergamotSourceLanguage('en', [{
      text: 'Bienvenue dans notre documentation technique pour les développeurs avec une configuration simple et rapide dans votre navigateur.',
    }]).code).toBe('fr')
  })

  it('preserves inline hyperlink boundaries across reordered English spans and CJK collapsed spans', () => {
    const zhItems = [
      { id: 'p1', text: '请前往', block: 'b1' },
      { id: 'p2', text: '设置页面', block: 'b1' },
      { id: 'p3', text: '下载所需语言包。', block: 'b1' },
    ]
    const reorderedHtml = '<span data-seg="0">Go to</span> <span data-seg="1">the Settings page</span> <span data-seg="0">to</span> <span data-seg="2">download</span> <span data-seg="0">the</span> <span data-seg="2">required language pack.</span>'
    const decoded = decodeBlockHtmlSegments(reorderedHtml, zhItems)
    expect(decoded.missingNonEmptyIndices).toEqual([])
    expect(decoded.segments).toEqual(['Go to', 'the Settings page', 'to download the required language pack.'])

    const enItems = [
      { id: 'e1', text: 'Click ', block: 'b2' },
      { id: 'e2', text: 'Settings', block: 'b2' },
      { id: 'e3', text: ' to manage your offline language packs.', block: 'b2' },
    ]
    const collapsedCjkHtml = '<span data-seg="0"></span><span data-seg="1"></span><span data-seg="2">单击“设置”以管理您的离线语言包。</span>'
    const cjkDecoded = decodeBlockHtmlSegments(collapsedCjkHtml, enItems)
    expect(cjkDecoded.missingNonEmptyIndices).toEqual([0, 1])

    const recovered = recoverBlockSegmentsByAnchorSubstring(cjkDecoded.fullPlainText, enItems, ['单击 ', '设置', ' 以管理您的离线语言包。'])
    expect(recovered).toEqual(['单击“', '设置', '”以管理您的离线语言包。'])
  })

  it('downloads, verifies SHA-256, imports local zip archives, protects built-in packs, and uninstalls extension packs', async () => {
    const dir = await mkdtemp(path.join(rootTempDir, 'pack-store-'))
    testDirs.push(dir)
    const bundledDir = path.join(dir, 'bundled')
    const userPacksDir = path.join(dir, 'user-packs')

    const jsBytes = Buffer.from('function loadBergamot() {}')
    const wasmBytes = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00])
    const enzhBytes = Buffer.from('enzh-weights')
    const zhenBytes = Buffer.from('zhen-weights')
    const jaInModel = Buffer.from('ja-en-model-weights')
    const jaInVocab = Buffer.from('ja-en-vocab')
    const jaOutModel = Buffer.from('en-ja-model-weights')
    const jaOutVocab = Buffer.from('en-ja-vocab')

    await mkdir(path.join(bundledDir, 'runtime'), { recursive: true })
    await mkdir(path.join(bundledDir, 'models', 'en_zh-Hans'), { recursive: true })
    await mkdir(path.join(bundledDir, 'models', 'zh-Hans_en'), { recursive: true })
    await writeFile(path.join(bundledDir, 'runtime', 'bergamot-translator.js'), jsBytes)
    await writeFile(path.join(bundledDir, 'runtime', 'bergamot-translator.wasm'), wasmBytes)
    await writeFile(path.join(bundledDir, 'models', 'en_zh-Hans', 'model.bin'), enzhBytes)
    await writeFile(path.join(bundledDir, 'models', 'zh-Hans_en', 'model.bin'), zhenBytes)

    const fakeManifest: BergamotManifest = {
      schemaVersion: 1,
      package: 'bergamot-translator',
      license: 'MPL-2.0',
      cdnBaseUrl: 'https://cdn.test.invalid/',
      mirrors: [{ id: 'mozilla', label: 'Mozilla CDN', baseUrl: 'https://cdn.test.invalid/' }],
      runtime: {
        release: 'v0.6.0',
        version: '3.0',
        jsLoader: { fileName: 'bergamot-translator.js', localPath: 'x', size: jsBytes.length, sha256: sha256(jsBytes) },
        wasm: { fileName: 'bergamot-translator.wasm', location: 'w', size: wasmBytes.length, sha256: sha256(wasmBytes) },
      },
      pivotLanguage: { code: 'en', label: '英语', nativeLabel: 'English', aliases: ['en'] },
      bundledModelIds: ['en_zh-Hans', 'zh-Hans_en'],
      languages: [
        { code: 'zh-Hans', label: '简体中文', nativeLabel: '简体中文', bundled: true, aliases: ['zh'], inboundModelId: 'zh-Hans_en', outboundModelId: 'en_zh-Hans' },
        { code: 'ja', label: '日语', nativeLabel: '日本語', bundled: false, aliases: ['ja'], inboundModelId: 'ja_en', outboundModelId: 'en_ja' },
      ],
      models: {
        'en_zh-Hans': {
          id: 'en_zh-Hans', fromLang: 'en', toLang: 'zh-Hans', version: '2.2', tier: 'base', bundled: true, totalBytes: enzhBytes.length,
          files: [{ fileType: 'model', fileName: 'model.bin', location: 'enzh.bin', size: enzhBytes.length, sha256: sha256(enzhBytes) }],
        },
        'zh-Hans_en': {
          id: 'zh-Hans_en', fromLang: 'zh-Hans', toLang: 'en', version: '2.0', tier: 'base', bundled: true, totalBytes: zhenBytes.length,
          files: [{ fileType: 'model', fileName: 'model.bin', location: 'zhen.bin', size: zhenBytes.length, sha256: sha256(zhenBytes) }],
        },
        ja_en: {
          id: 'ja_en', fromLang: 'ja', toLang: 'en', version: '2.0', tier: 'base', bundled: false, totalBytes: jaInModel.length + jaInVocab.length,
          files: [
            { fileType: 'model', fileName: 'model.jaen.bin', location: 'jaen.bin', size: jaInModel.length, sha256: sha256(jaInModel) },
            { fileType: 'vocab', fileName: 'vocab.jaen.spm', location: 'jaen.spm', size: jaInVocab.length, sha256: sha256(jaInVocab) },
          ],
        },
        en_ja: {
          id: 'en_ja', fromLang: 'en', toLang: 'ja', version: '2.3', tier: 'base', bundled: false, totalBytes: jaOutModel.length + jaOutVocab.length,
          files: [
            { fileType: 'model', fileName: 'model.enja.bin', location: 'enja.bin', size: jaOutModel.length, sha256: sha256(jaOutModel) },
            { fileType: 'vocab', fileName: 'vocab.enja.spm', location: 'enja.spm', size: jaOutVocab.length, sha256: sha256(jaOutVocab) },
          ],
        },
      },
    }

    const remotePayloads = new Map<string, Uint8Array>([
      ['https://cdn.test.invalid/jaen.bin', jaInModel],
      ['https://cdn.test.invalid/jaen.spm', jaInVocab],
      ['https://cdn.test.invalid/enja.bin', jaOutModel],
      ['https://cdn.test.invalid/enja.spm', jaOutVocab],
    ])

    const store = new BrowserLanguagePackStore({
      bundledDir,
      userPacksDir,
      manifest: fakeManifest,
      fetchImpl: (async (url) => {
        const bytes = remotePayloads.get(String(url))
        if (!bytes) return new Response(null, { status: 404 })
        return new Response(Buffer.from(bytes))
      }) as typeof fetch,
    })

    const initial = await store.getSnapshot()
    expect(initial.runtimeReady).toBe(true)
    expect(initial.packs.find((p) => p.code === 'zh-Hans')?.installedDirection).toBe('bidirectional')
    expect(initial.packs.find((p) => p.code === 'ja')?.installedDirection).toBe('none')

    await expect(store.removePack('zh-Hans')).rejects.toThrow('browser_language_pack_bundled_protected')

    const afterInbound = await store.installPack('ja', 'inbound')
    expect(afterInbound.packs.find((p) => p.code === 'ja')?.installedDirection).toBe('inbound')

    remotePayloads.set('https://cdn.test.invalid/enja.bin', Buffer.from('corrupted-en-ja-model'))
    await expect(store.installPack('ja', 'bidirectional')).rejects.toThrow('browser_language_pack_integrity_failed')
    expect(store.listInstalledModelIds().has('ja_en')).toBe(true)
    expect(store.listInstalledModelIds().has('en_ja')).toBe(false)

    const archivePath = path.join(dir, 'ja-outbound.zip')
    const zipped = zipSync({
      'en_ja/model.enja.bin': new Uint8Array(jaOutModel),
      'en_ja/vocab.enja.spm': new Uint8Array(jaOutVocab),
    })
    await writeFile(archivePath, zipped)
    const imported = await store.importPackArchiveFromPath(archivePath)
    expect(imported.importedModelIds).toEqual(['en_ja'])
    expect(imported.snapshot.packs.find((p) => p.code === 'ja')?.installedDirection).toBe('bidirectional')

    const afterRemove = await store.removePack('ja')
    expect(afterRemove.packs.find((p) => p.code === 'ja')?.installedDirection).toBe('none')
  })

  it('fans out page duplicates, caches cross-page results and only translates a collapsed link anchor', async () => {
    const store = new BrowserLanguagePackStore({ bundledDir: resolveBundledBergamotDirectory(), userPacksDir: path.join(rootTempDir, 'cache-packs') })
    const runner = vi.fn(async (_models: unknown, items: readonly { text: string; isHtml: boolean }[]) =>
      items.map(item => item.isHtml ? '<span data-seg="0">打开设置并继续。</span>' : item.text === 'Settings' ? '设置' : '打开'))
    const host = new BergamotEngineHost({ packStore: store, translateRunner: runner })
    const snapshot = { url: 'https://example.test', title: '', version: '', language: 'en', documentRevision: 0, paragraphs: [] }
    const local = createLocalBergamotTranslationModel({ snapshot, targetLanguage: 'zh-Hans', packStore: store, engineHost: host })
    const plain = { id: 'same', text: 'Open' }
    const group = [{ id: 'a', text: 'Open ', block: 'sentence' }, { id: 'link', text: 'Settings', block: 'sentence' }, { id: 'b', text: ' and continue.', block: 'sentence' }]
    const complete = (paragraphs: typeof group | typeof plain[], signal: AbortSignal) => local.complete({ paragraphs, signal, language: 'zh-Hans', instructions: '', onUsage: () => {} })
    try {
      const signal = new AbortController().signal
      const [first] = await Promise.all([complete([plain, plain, ...group], signal), complete([plain], signal)])
      expect(first.slice(2).map(p => p.text)).toEqual(['打开', '设置', '并继续。'])
      expect(runner.mock.calls.map(call => call[1].length)).toEqual([2, 1])
      expect(runner.mock.calls[0][1]).toMatchObject([{ isHtml: false, alignment: false }, { isHtml: true, alignment: true }])
      expect(runner.mock.calls[1][1]).toEqual([{ text: 'Settings', isHtml: false, alignment: false }])
      await complete([plain, ...group], new AbortController().signal)
      host.evictModels(['zh-Hans_en'])
      await complete([plain], new AbortController().signal)
      expect(runner).toHaveBeenCalledTimes(2)
      host.evictModels(['en_zh-Hans'])
      await complete([plain], signal)
      expect(runner).toHaveBeenCalledTimes(3)
    } finally { host.stop(); store.stop() }
  })

  it('bounds simultaneous fallback requests and retires every idle worker', async () => {
    const script = path.join(rootTempDir, 'pool-lane.cjs')
    await writeFile(script, [
      "const { parentPort, threadId } = require('node:worker_threads')",
      "parentPort.on('message', ({id,items}) => setTimeout(() => parentPort.postMessage({id,ok:true,texts:items.map(() => String(threadId))}), 20))",
    ].join('\n'))
    const store = new BrowserLanguagePackStore({ bundledDir: resolveBundledBergamotDirectory(), userPacksDir: rootTempDir })
    const host = new BergamotEngineHost({ packStore: store, workerScriptPath: script, idleTimeoutMs: 50 })
    try {
      const model = store.resolveInstalledModelFiles('en_zh-Hans')!
      const values = await Promise.all(Array.from({ length: 12 }, (_, n) => host.translateItems([model], [{ text: String(n), isHtml: false }], new AbortController().signal)))
      expect(new Set(values.flat()).size).toBeGreaterThanOrEqual(2)
      expect(new Set(values.flat()).size).toBeLessThanOrEqual(4)
      await expect.poll(() => host.isWorkerAlive()).toBe(false)
    } finally { host.stop(); store.stop() }
  })

  it('uses independent WASM lanes concurrently when native startup fails', async () => {
    const store = new BrowserLanguagePackStore({ bundledDir: resolveBundledBergamotDirectory(), userPacksDir: path.join(rootTempDir, 'fallback-packs') })
    const host = new BergamotEngineHost({ packStore: store, workerScriptPath: compiledWorkerPath, sidecarPath: path.join(rootTempDir, 'missing.exe'), idleTimeoutMs: 80 })
    const route = store.resolveInstalledModelFiles('en_zh-Hans')!
    const backends: string[] = []
    try {
      const replies = await Promise.all(['Hello world.', 'This computer is offline.'].map(text => host.translateItems([route], [{ text, isHtml: false }], new AbortController().signal, backend => backends.push(backend))))
      expect(replies.every(reply => /[\p{Script=Han}]/u.test(reply[0]))).toBe(true)
      expect(backends).toEqual(['wasm-worker', 'wasm-worker'])
      await expect.poll(() => host.isWorkerAlive()).toBe(false)
    } finally { host.stop(); store.stop() }
  })

  it('runs real bidirectional en <-> zh-Hans inference in the isolated Bergamot WASM worker and auto-reaps on idle', async () => {
    const bundledDir = resolveBundledBergamotDirectory()
    const store = new BrowserLanguagePackStore({ bundledDir, userPacksDir: path.join(rootTempDir, 'real-worker-packs') })
    const host = new BergamotEngineHost({ packStore: store, workerScriptPath: compiledWorkerPath, idleTimeoutMs: 80 })

    try {
      expect(() => createLocalBergamotTranslationModel({
        snapshot: {
          url: 'https://example.jp/', title: 'テスト', documentRevision: 1, version: 'v1', language: 'ja',
          paragraphs: [{ id: 'p1', text: '設定画面から言語パックをダウンロードしてください。', sourceHash: 'h1' }],
        },
        targetLanguage: '简体中文', packStore: store, engineHost: host,
      })).toThrowError(BrowserLocalNmtError)

      const enSnapshot = {
        url: 'https://example.com/docs', title: 'Offline Translation', documentRevision: 1, version: 'v1', language: 'en',
        paragraphs: [
          { id: 'p1', text: 'Your browsing data never leaves your computer.', sourceHash: 'h1' },
          { id: 'p2', text: 'Click ', sourceHash: 'h2', blockId: 'b1' },
          { id: 'p3', text: 'Settings', sourceHash: 'h3', blockId: 'b1' },
          { id: 'p4', text: ' to manage your offline language packs.', sourceHash: 'h4', blockId: 'b1' },
        ],
      }
      const enToZhModel = createLocalBergamotTranslationModel({ snapshot: enSnapshot, targetLanguage: '简体中文', packStore: store, engineHost: host })
      const enToZhResult = await enToZhModel.complete({
        paragraphs: enSnapshot.paragraphs.map((p) => ({ id: p.id, text: p.text, ...(p.blockId ? { block: p.blockId } : {}) })),
        language: '简体中文', instructions: '', signal: new AbortController().signal, onUsage: () => undefined,
      })

      expect(enToZhResult).toHaveLength(4)
      expect(enToZhResult[0].text).toMatch(/浏览|计算机|数据/u)
      expect(enToZhResult[2].text.trim().length).toBeGreaterThan(0)
      expect(enToZhResult.slice(1).map((r) => r.text).join('')).toContain('设置')
      expect(host.isWorkerAlive()).toBe(true)

      const zhSnapshot = {
        url: 'https://example.cn/guide', title: '指南', documentRevision: 1, version: 'v2', language: 'zh-CN',
        paragraphs: [{ id: 'z1', text: '欢迎使用本地离线翻译，无需联网即可快速阅读外文网页。', sourceHash: 'hz1' }],
      }
      const zhToEnModel = createLocalBergamotTranslationModel({ snapshot: zhSnapshot, targetLanguage: '英语', packStore: store, engineHost: host })
      const zhToEnResult = await zhToEnModel.complete({
        paragraphs: [{ id: 'z1', text: zhSnapshot.paragraphs[0].text }],
        language: '英语', instructions: '', signal: new AbortController().signal, onUsage: () => undefined,
      })
      expect(zhToEnResult[0].text.toLowerCase()).toContain('offline')

      await new Promise((resolve) => setTimeout(resolve, 160))
      expect(host.isWorkerAlive()).toBe(false)
    } finally {
      host.stop()
      store.stop()
    }
  }, 30_000)

  it.skipIf(process.platform !== 'win32')('runs direct and pivot inference in native sidecar, projects HTML, cancels a request and exits on idle', async () => {
    const executable = path.resolve('build/bergamot-sidecar/win32-' + process.arch, 'hbs-bergamot-sidecar.exe')
    const bytes = readFileSync(executable)
    const manifest = JSON.parse(readFileSync(path.join(path.dirname(executable), 'hbs-bergamot-sidecar.manifest.json'), 'utf8'))
    expect(manifest).toMatchObject({
      ...JSON.parse(execFileSync(executable, ['--contract-version'], { encoding: 'utf8' })),
      arch: process.arch, sha256: createHash('sha256').update(bytes).digest('hex'),
      peMachine: bytes.readUInt16LE(bytes.readUInt32LE(0x3c) + 4),
    })
    const store = new BrowserLanguagePackStore({ bundledDir: path.resolve('build/bergamot'), userPacksDir: path.resolve('.tmp/test-artifacts/bergamot-native-packs') })
    const en = store.resolveInstalledModelFiles('en_zh-Hans')!, zh = store.resolveInstalledModelFiles('zh-Hans_en')!
    const child = spawn(executable, ['--idle-ms', '350'], { windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'] })
    const exit = once(child, 'exit')
    const waiters = new Map<number, (reply: { ok: boolean; texts: string[]; error?: string }) => void>()
    createInterface({ input: child.stdout }).on('line', line => {
      const reply = JSON.parse(line)
      waiters.get(reply.id)?.(reply)
      waiters.delete(reply.id)
    })
    let sequence = 0
    const request = (payload: object) => new Promise<{ ok: boolean; texts: string[]; error?: string }>(resolve => {
      const id = ++sequence
      waiters.set(id, resolve)
      child.stdin.write(JSON.stringify({ ...payload, id }) + '\n')
    })
    const translate = (models: typeof en[], texts: string[], isHtml = false) => request({ type: 'translate', models, items: texts.map(text => ({ text, isHtml })) })
    try {
      expect((await request({ type: 'load', models: [en, zh] })).ok).toBe(true)
      const [forward, reverse] = await Promise.all([translate([en], ['Hello world.', 'Open the settings.']), translate([zh], ['你好，世界。'])])
      expect(forward.texts[0]).toMatch(/世界/u)
      expect(reverse.texts[0]).toMatch(/world/iu)
      expect((await translate([en, zh], ['The computer is offline.'])).texts[0]).toMatch(/computer|offline/iu)
      const html = (await translate([en], ['Click <span data-seg="1">Settings</span> to continue.'], true)).texts[0]
      expect(html).toContain('data-seg="1"')
      expect(html).toMatch(/[\p{Script=Han}]/u)
      const pending = translate([en], Array<string>(80).fill('This article describes the history of the city.'))
      const target = sequence
      const cancelled = request({ type: 'cancel', requestId: target })
      expect(await pending).toMatchObject({ ok: false, error: 'cancelled' })
      expect((await cancelled).ok).toBe(true)
      expect((await request({ type: 'evict', modelIds: [en.id] })).ok).toBe(true)
      expect((await translate([zh], ['谢谢。'])).texts[0]).toMatch(/thank/iu)
      expect(await exit).toEqual([0, null])
    } finally { child.kill(); store.stop() }
  }, 30_000)
})

describe('BrowserTranslationService caching, incremental updates and scheduling', () => {
  const directories: string[] = []
  async function fixture() {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'hbs-translation-test-'))
    directories.push(directory)
    const filename = path.join(directory, 'translations.json')
    return { filename, service: new BrowserTranslationService(filename) }
  }
  afterEach(async () => {
    for (const directory of directories.splice(0)) {
      if (!path.resolve(directory).startsWith(path.resolve(os.tmpdir()) + path.sep) || !path.basename(directory).startsWith('hbs-translation-test-')) throw new Error('unsafe test cleanup')
      await rm(directory, { recursive: true, force: true })
    }
  })

  const source = (texts = ['First', 'Second']): HbsBrowserTextSnapshot => ({
    url: 'https://example.test/page', title: 'Example', documentRevision: 1, version: 'snapshot', language: 'en',
    paragraphs: texts.map((text, index) => ({ id: `p${index}`, text, sourceHash: text })),
  })
  const model = (calls: string[][]): BrowserTranslationModel => ({
    provider: 'fixture', model: 'synthetic',
    async complete(input) {
      calls.push(input.paragraphs.map(row => row.text))
      input.onUsage(5, 3)
      return input.paragraphs.map(row => ({ id: row.id, text: `${input.language}:${row.text}` }))
    },
  })
  async function completed(service: BrowserTranslationService, id: string) {
    await expect.poll(async () => (await service.state()).records.find(row => row.id === id)?.status).toBe('completed')
    return (await service.getRecord(id))!
  }

  it('reuses completed cache, preserves persistent history and translates only changed paragraphs', async () => {
    const { service, filename } = await fixture(), calls: string[][] = []
    const first = await service.start(source(), model(calls), { language: '中文', instructions: '' }); await completed(service, first.id)
    expect((await service.start(source(), model(calls), { language: '中文', instructions: '' })).id).toBe(first.id)
    expect(calls).toEqual([['First', 'Second']])
    await service.edit(first.id, 'p0', '人工修订')
    const changed = await service.start(source(['First', 'Changed']), model(calls), { language: '中文', instructions: '' }), result = await completed(service, changed.id)
    expect(calls[1]).toEqual(['Changed']); expect(result.paragraphs[0]).toMatchObject({ text: '人工修订', edited: true })
    expect((await new BrowserTranslationService(filename).state()).records).toHaveLength(2)
  })

  it('does not treat the referenced translation in another language as completed output', async () => {
    const { service } = await fixture(), calls: string[][] = []
    const first = await service.start(source(), model(calls), { language: '中文', instructions: '' }); await completed(service, first.id)
    const next = await service.start(source(), model(calls), { language: '日本語', instructions: '', previousId: first.id })
    const translated = await completed(service, next.id)
    expect(translated.paragraphs[0].text).toBe('日本語:First'); expect(calls).toHaveLength(2)
  })

  it('keeps an unreadable history record while valid translations and settings remain usable', async () => {
    const { service, filename } = await fixture(), calls: string[][] = []
    const first = await service.start(source(), model(calls), { language: '中文', instructions: '' })
    await completed(service, first.id)
    const stored = JSON.parse(await readFile(filename, 'utf8'))
    const unreadable = { ...stored.records[0], id: 'old-record', paragraphs: [{ source: 'original evidence' }], future: { retain: true } }
    stored.records.unshift(unreadable)
    await writeFile(filename, JSON.stringify(stored))
    const reopened = new BrowserTranslationService(filename)
    expect((await reopened.state()).records.map(row => row.id)).toEqual([first.id])
    await reopened.settings({ ...(await reopened.state()).settings, language: '日本語' })
    const second = await reopened.start(source(), model(calls), { language: '日本語', instructions: '' })
    await completed(reopened, second.id)
    const saved = JSON.parse(await readFile(filename, 'utf8'))
    expect(saved.records).toContainEqual(unreadable)
    expect(saved.settings.language).toBe('日本語')
  })

  it('keeps an intentionally empty manual translation during incremental updates', async () => {
    const { service } = await fixture(), calls: string[][] = []
    const first = await service.start(source(), model(calls), { language: '中文', instructions: '' }); await completed(service, first.id)
    await service.edit(first.id, 'p0', '')
    const next = await service.start(source(['First', 'Changed']), model(calls), { language: '中文', instructions: '' })
    expect((await completed(service, next.id)).paragraphs[0]).toMatchObject({ text: '', edited: true })
    expect(calls[1]).toEqual(['Changed'])
  })

  it('cancels the owned run and retains existing completed translations', async () => {
    const { service } = await fixture(), calls: string[][] = []
    const first = await service.start(source(), model(calls), { language: '中文', instructions: '' }); await completed(service, first.id)
    const waiting: BrowserTranslationModel = { provider: 'fixture', model: 'wait', complete: input => new Promise((_resolve, reject) => { input.signal.addEventListener('abort', () => reject(input.signal.reason), { once: true }); if (input.signal.aborted) reject(input.signal.reason) }) }
    const next = await service.start(source(), waiting, { language: '日本語', instructions: '' }); await service.cancel(next.id)
    expect((await service.state()).records.find(row => row.id === next.id)?.status).toBe('cancelled')
    expect((await service.state()).records.find(row => row.id === first.id)?.status).toBe('completed')
  })

  it('projects interrupted jobs without rewriting the history file or requiring valid settings to read it', async () => {
    const { service, filename } = await fixture(), calls: string[][] = []
    const first = await service.start(source(), model(calls), { language: '中文', instructions: '' })
    await completed(service, first.id)
    const stored = JSON.parse(await readFile(filename, 'utf8'))
    const damaged = { ...stored.settings, provider: 12, untouched: 'retained' }
    const raw = JSON.stringify({ ...stored, settings: damaged, records: [...stored.records, { ...stored.records[0], id: 'orphan', status: 'running' }] })
    await writeFile(filename, raw)
    const reopened = new BrowserTranslationService(filename)
    expect(await reopened.state()).toMatchObject({ settingsIssue: expect.stringContaining('无法读取'), records: [{ id: first.id, status: 'completed' }, { id: 'orphan', status: 'interrupted' }] })
    expect(await readFile(filename, 'utf8')).toBe(raw)
    await reopened.edit(first.id, 'p0', 'new text')
    expect(JSON.parse(await readFile(filename, 'utf8')).settings).toEqual(damaged)
    await reopened.settings({ ...(await reopened.state()).settings, language: '日本語' })
    expect(await reopened.state()).not.toHaveProperty('settingsIssue')
    expect(JSON.parse(await readFile(filename, 'utf8')).settings).toMatchObject({ language: '日本語', untouched: 'retained' })
  })

  it('keeps inline segments of the same semantic block in one batch and clears failed runs without touching completed ones', async () => {
    const { service } = await fixture()
    const batches: { id: string; text: string; block?: string }[][] = []
    const snapshot: HbsBrowserTextSnapshot = {
      url: 'https://example.test/docs', title: 'Docs', documentRevision: 1, version: 'v1', language: 'en',
      paragraphs: [
        ...Array.from({ length: 27 }, (_, index) => ({ id: `solo-${index}`, text: `Paragraph ${index}`, sourceHash: `h-${index}`, blockId: `b-${index}` })),
        { id: 'inline-1', text: 'Read the ', sourceHash: 'i1', blockId: 'shared-block' },
        { id: 'inline-2', text: 'API guide', sourceHash: 'i2', blockId: 'shared-block' },
        { id: 'inline-3', text: ' before deploying.', sourceHash: 'i3', blockId: 'shared-block' },
      ],
    }
    const blockModel: BrowserTranslationModel = {
      provider: 'fixture', model: 'synthetic',
      async complete(input) { batches.push(input.paragraphs); return input.paragraphs.map(p => ({ id: p.id, text: `译:${p.text}` })) },
    }
    const run = await service.start(snapshot, blockModel, { language: '简体中文', instructions: '' })
    await completed(service, run.id)
    const sharedBatch = batches.find(batch => batch.some(item => item.id === 'inline-1'))!
    expect(sharedBatch.map(item => item.id)).toEqual(expect.arrayContaining(['inline-1', 'inline-2', 'inline-3']))

    const failingModel: BrowserTranslationModel = { provider: 'fixture', model: 'broken', async complete() { throw new Error('synthetic provider error') } }
    const failed = await service.start({ ...snapshot, url: 'https://example.test/broken' }, failingModel, { language: '简体中文', instructions: '' })
    await expect.poll(async () => (await service.state()).records.find(r => r.id === failed.id)?.status).toBe('failed')
    await service.clearFailed()
    expect((await service.state()).records.map(r => r.id)).toEqual([run.id])
  })

  it('leaves model-omitted paragraphs untranslated, marks the run incomplete, and retries only missing paragraphs', async () => {
    const { service } = await fixture()
    const calls: string[][] = []
    let attempt = 0
    const partialModel: BrowserTranslationModel = {
      provider: 'fixture', model: 'partial',
      async complete(input) {
        calls.push(input.paragraphs.map(row => row.text))
        input.onUsage(4, 2)
        attempt += 1
        if (attempt === 1) return [{ id: input.paragraphs[0]!.id, text: `中文:${input.paragraphs[0]!.text}` }]
        return input.paragraphs.map(row => ({ id: row.id, text: `中文:${row.text}` }))
      },
    }
    const first = await service.start(source(['First', 'Second', 'Third']), partialModel, { language: '中文', instructions: '' })
    await expect.poll(async () => (await service.state()).records.find(r => r.id === first.id)?.status).toBe('failed')
    const partialState = (await service.getRecord(first.id))!
    expect(partialState.completed).toBe(1)
    expect(partialState.paragraphs).toMatchObject([
      { id: 'p0', text: '中文:First', translated: true },
      { id: 'p1', text: '', translated: false },
      { id: 'p2', text: '', translated: false },
    ])
    const retry = await service.start(source(['First', 'Second', 'Third']), partialModel, { language: '中文', instructions: '' })
    const finished = await completed(service, retry.id)
    expect(calls).toEqual([['First', 'Second', 'Third'], ['Second', 'Third']])
    expect(finished.paragraphs).toMatchObject([
      { id: 'p0', text: '中文:First', translated: true },
      { id: 'p1', text: '中文:Second', translated: true },
      { id: 'p2', text: '中文:Third', translated: true },
    ])
  })

  it('defaults to local-nmt engine and translates all paragraphs afresh when upgrading a page to ai-model', async () => {
    const { service } = await fixture()
    expect((await service.state()).settings.engine).toBe('local-nmt')
    const nmtCalls: string[][] = [], aiCalls: string[][] = []
    const localModel: BrowserTranslationModel = {
      provider: 'local-nmt', model: 'bergamot-base',
      async complete(input) { nmtCalls.push(input.paragraphs.map(p => p.text)); return input.paragraphs.map(p => ({ id: p.id, text: `机翻:${p.text}` })) },
    }
    const aiModel: BrowserTranslationModel = {
      provider: 'openai', model: 'gpt-6-luna',
      async complete(input) { aiCalls.push(input.paragraphs.map(p => p.text)); return input.paragraphs.map(p => ({ id: p.id, text: `精翻:${p.text}` })) },
    }
    const nmtRun = await service.start(source(['Alpha', 'Beta']), localModel, { language: '简体中文', instructions: '' })
    const nmtDone = await completed(service, nmtRun.id)
    expect(nmtDone.engine).toBe('local-nmt')
    expect(nmtCalls).toEqual([['Alpha', 'Beta']])

    const aiRun = await service.start(source(['Alpha', 'Beta']), aiModel, { language: '简体中文', instructions: '' })
    const aiDone = await completed(service, aiRun.id)
    expect(aiDone.engine).toBe('ai-model')
    expect(aiCalls).toEqual([['Alpha', 'Beta']])
    expect(aiDone.paragraphs.map(p => p.text)).toEqual(['精翻:Alpha', '精翻:Beta'])
  })

  it('persists autoTranslateNonSystemLanguage, exposes systemDisplayLanguage, and deduplicates zero-progress failed runs on retry', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'hbs-translation-test-'))
    directories.push(directory)
    const filename = path.join(directory, 'translations.json')
    const service = new BrowserTranslationService(filename, () => 'zh-Hans-CN')

    const initial = await service.state()
    expect(initial.systemDisplayLanguage).toBe('zh-Hans-CN')
    expect(initial.settings.autoTranslateNonSystemLanguage).toBe(false)

    await service.settings({ ...initial.settings, autoTranslateNonSystemLanguage: true })
    expect((await service.state()).settings.autoTranslateNonSystemLanguage).toBe(true)

    const failingModel: BrowserTranslationModel = { provider: 'anthropic', model: 'sonnet', async complete() { throw new Error('missing credentials') } }
    const firstFail = await service.start(source(['Hello', 'World']), failingModel, { language: '简体中文', instructions: '' })
    await expect.poll(async () => (await service.state()).records.find(r => r.id === firstFail.id)?.status).toBe('failed')
    const secondFail = await service.start(source(['Hello', 'World']), failingModel, { language: '简体中文', instructions: '' })
    await expect.poll(async () => (await service.state()).records.find(r => r.id === secondFail.id)?.status).toBe('failed')
    expect((await service.state()).records.map(r => r.id)).toEqual([secondFail.id])
  })

  it('reprioritizes unscheduled blocks and emits deltas without writing until the run finishes', async () => {
    const { service, filename } = await fixture()
    const snapshot = source(Array.from({ length: 5 }, (_, i) => String(i) + ' distinct '.repeat(330)))
    snapshot.paragraphs.forEach((p, i) => { p.priority = i === 4 ? 0 : 2; p.blockId = 'block-' + i })
    const calls: string[] = [], events: string[] = []
    const release: (() => void)[] = []
    service.subscribe(delta => { if (delta) events.push(...delta.deltaParagraphs.map(p => p.id)) })
    const row = await service.start(snapshot, {
      provider: 'test', model: 'wait',
      async complete({ paragraphs }) {
        calls.push(paragraphs[0].id)
        await new Promise<void>(resolve => { release.push(resolve) })
        return paragraphs.map(p => ({ id: p.id, text: 'Translated' }))
      },
    }, { language: '中文', instructions: '' })
    expect(calls).toEqual(['p4'])
    service.reprioritize(row.id, ['block-2'])
    release.shift()!()
    await expect.poll(() => calls.length).toBe(2)
    expect(calls[1]).toBe('p2')
    await expect(readFile(filename)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(events).toEqual(['p4'])
    expect((await service.state()).records[0]).not.toHaveProperty('paragraphs')
    for (let i = 2; i <= 5; i++) {
      await expect.poll(() => calls.length).toBe(i)
      release.shift()!()
    }
    const done = await completed(service, row.id)
    expect(done.paragraphs.map(p => p.id)).toEqual(snapshot.paragraphs.map(p => p.id))
    expect(JSON.parse(await readFile(filename, 'utf8')).records[0].status).toBe('completed')
  })
})
