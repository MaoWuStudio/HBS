// SPDX-License-Identifier: MPL-2.0
/**
 * Repeatable isolated-environment Electron E2E verifier for the built Video Studio market ZIP.
 * Run with: npx electron extensions/video-studio/test/verify-zip-workbench-flows.mjs
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, openSync, readSync, closeSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { app, BrowserWindow, ipcMain, protocol } from 'electron'
import { build as esbuild } from 'esbuild'
import { unzipSync } from 'fflate'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url))
const { version } = JSON.parse(await readFile(path.join(repoRoot, 'extensions/video-studio/plugin.json'), 'utf8'))
const zipPath = path.join(repoRoot, 'build/extensions', `hbs-video-studio-${version}.zip`)
const artifactsRoot = path.join(repoRoot, '.tmp/test-artifacts')
const keepTmp = process.argv.includes('--keep-tmp')
const require = createRequire(import.meta.url)

// Isolate Electron userData cache per run so parallel or previous sessions never lock disk_cache
const electronUserDataDir = path.join(artifactsRoot, `video-f3-electron-profile-${process.pid}`)
mkdirSync(electronUserDataDir, { recursive: true })
app.setPath('userData', electronUserDataDir)

const MIME_BY_EXT = {
  '.html': 'text/html; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.mp4': 'video/mp4',
  '.json': 'application/json; charset=utf-8',
}

const KNOWN_MEDIA_FORMATS = [
  ['image/png', 'png', b => b.subarray(0, 8).toString('hex') === '89504e470d0a1a0a'],
  ['image/jpeg', 'jpg', b => b.subarray(0, 3).toString('hex') === 'ffd8ff'],
  ['image/webp', 'webp', b => b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP'],
  ['image/gif', 'gif', b => /^GIF8[79]a/u.test(b.toString('latin1', 0, 6))],
  ['audio/wav', 'wav', b => b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WAVE'],
  ['audio/mpeg', 'mp3', b => b.toString('latin1', 0, 3) === 'ID3' || (b[0] === 255 && (b[1] & 224) === 224)],
  ['audio/ogg', 'ogg', b => b.toString('latin1', 0, 4) === 'OggS'],
  ['audio/flac', 'flac', b => b.toString('latin1', 0, 4) === 'fLaC'],
]

protocol.registerSchemesAsPrivileged([
  {
    scheme: 'hbs-extension',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      stream: true,
      corsEnabled: true,
    },
  },
])

function measureToneEnergyHz(pcm16Le, sampleRate, targetHz) {
  const sampleCount = Math.floor(pcm16Le.length / 2)
  if (sampleCount === 0) return 0
  const omega = (2 * Math.PI * targetHz) / sampleRate
  const coeff = 2 * Math.cos(omega)
  let sPrev = 0
  let sPrev2 = 0
  for (let i = 0; i < sampleCount; i += 1) {
    const sample = pcm16Le.readInt16LE(i * 2) / 32768
    const s = sample + coeff * sPrev - sPrev2
    sPrev2 = sPrev
    sPrev = s
  }
  const power = sPrev2 * sPrev2 + sPrev * sPrev - coeff * sPrev * sPrev2
  return Math.sqrt(Math.max(0, power)) / sampleCount
}

async function createRangeResponse(request, filePath) {
  const fileStat = await stat(filePath)
  const total = fileStat.size
  const mime = MIME_BY_EXT[path.extname(filePath).toLowerCase()] ?? 'application/octet-stream'
  const baseHeaders = {
    'content-type': mime,
    'accept-ranges': 'bytes',
    'cache-control': 'no-store',
    'access-control-allow-origin': '*',
    'x-content-type-options': 'nosniff',
  }
  if (request.method === 'HEAD') {
    return new Response(null, { status: 200, headers: { ...baseHeaders, 'content-length': String(total) } })
  }
  const rangeHeader = request.headers.get('range')
  if (rangeHeader) {
    const match = /^bytes=(\d*)-(\d*)$/iu.exec(rangeHeader.trim())
    if (match) {
      const start = match[1] ? Number(match[1]) : Math.max(0, total - Number(match[2] || 0))
      const end = match[2] ? Math.min(total - 1, Number(match[2])) : total - 1
      if (start >= 0 && end >= start && start < total) {
        const len = end - start + 1
        const buf = Buffer.alloc(len)
        const fd = openSync(filePath, 'r')
        try {
          readSync(fd, buf, 0, len, start)
        } finally {
          closeSync(fd)
        }
        return new Response(buf, {
          status: 206,
          headers: {
            ...baseHeaders,
            'content-length': String(len),
            'content-range': `bytes ${start}-${end}/${total}`,
          },
        })
      }
    }
  }
  const body = await readFile(filePath)
  return new Response(body, { status: 200, headers: { ...baseHeaders, 'content-length': String(total) } })
}

async function installZipViaRealHostInstaller(tmpDir) {
  const helperEntry = path.join(tmpDir, 'host-installer-entry.ts')
  const helperBundle = path.join(tmpDir, 'host-installer.cjs')
  await writeFile(
    helperEntry,
    [
      `export { preparePluginPackage } from ${JSON.stringify(path.join(repoRoot, 'electron/services/extensions/plugin-package-source.ts'))}`,
      `export { ExtensionManager } from ${JSON.stringify(path.join(repoRoot, 'electron/services/extensions/extension-manager.ts'))}`,
      `export { resolveMediaToolchain, probeVideoEncoders } from ${JSON.stringify(path.join(repoRoot, 'extensions/video-studio/runtime/packages/media-facts/src/index.ts'))}`,
    ].join('\n'),
    'utf8',
  )
  await esbuild({
    absWorkingDir: repoRoot,
    entryPoints: [helperEntry],
    outfile: helperBundle,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    tsconfig: path.join(repoRoot, 'tsconfig.json'),
    external: ['electron', 'node:*', 'better-sqlite3', 'fsevents', 'playwright', 'playwright-core', 'chromium-bidi/*'],
    plugins: [
      {
        name: 'raw-text-loader',
        setup(buildApi) {
          buildApi.onResolve({ filter: new RegExp('\\?raw$') }, args => ({
            path: path.resolve(args.resolveDir, args.path.replace(/\?raw$/u, '')),
            namespace: 'raw-text',
          }))
          buildApi.onLoad({ filter: new RegExp('.*'), namespace: 'raw-text' }, async args => ({
            contents: await readFile(args.path, 'utf8'),
            loader: 'text',
          }))
        },
      },
    ],
    logLevel: 'silent',
  })

  const { preparePluginPackage, ExtensionManager, resolveMediaToolchain, probeVideoEncoders } = require(helperBundle)
  const realTmp = await realpath(tmpDir)
  const unpackedDir = path.join(realTmp, 'zip-unpacked')
  const stagingRoot = path.join(realTmp, 'staging')
  const storageRoot = path.join(realTmp, 'host-extensions-store')
  await mkdir(unpackedDir, { recursive: true })
  await mkdir(stagingRoot, { recursive: true })
  await mkdir(storageRoot, { recursive: true })

  // Extract the built market ZIP into an isolated staging directory before running real host install validation
  const zipBytes = new Uint8Array(await readFile(zipPath))
  const zipEntries = unzipSync(zipBytes)
  for (const [entryName, data] of Object.entries(zipEntries)) {
    const cleanRel = entryName.replace(/^\/+/u, '')
    if (!cleanRel || cleanRel.endsWith('/')) continue
    const dest = path.join(unpackedDir, cleanRel)
    await mkdir(path.dirname(dest), { recursive: true })
    await writeFile(dest, data)
  }

  const prepared = await preparePluginPackage({
    source: { kind: 'local', path: unpackedDir },
    stagingRoot,
  })
  try {
    assert.equal(prepared.diagnostics.length, 0, `preparePluginPackage diagnostics: ${JSON.stringify(prepared.diagnostics)}`)
    const manager = new ExtensionManager(storageRoot)
    const installed = await manager.installDirectory(prepared.directory, { initialEnabled: true })
    assert.equal(installed.diagnostics.length, 0, `installDirectory diagnostics: ${JSON.stringify(installed.diagnostics)}`)
    const installationId = installed.id
    const installedDir = path.join(storageRoot, 'packages', installationId)
    const pluginDataDir = path.join(storageRoot, 'data', installationId, 'mcp')
    await mkdir(path.join(pluginDataDir, 'media'), { recursive: true })
    return { installed, installedDir, pluginDataDir, storageRoot, resolveMediaToolchain, probeVideoEncoders }
  } finally {
    await prepared.cleanup()
  }
}

async function run() {
  await mkdir(artifactsRoot, { recursive: true })
  const tmpDir = await mkdtemp(path.join(artifactsRoot, 'video-f3-zip-e2e-'))
  let mcpClient = null
  let win = null

  try {
    console.log(`[setup] Using built ZIP: ${zipPath}`)
    const zipStat = await stat(zipPath)
    assert.ok(zipStat.size > 100_000, 'Built ZIP appears empty')

    const { installed, installedDir, pluginDataDir, resolveMediaToolchain, probeVideoEncoders } =
      await installZipViaRealHostInstaller(tmpDir)
    console.log(`[install] Installed ${installed.packageId}@${installed.version} (id=${installed.id}) -> ${installedDir} (diagnostics=0)`)

    // Reuse B2's LGPL-validated toolchain resolver and encoder probe (no GPL encoder preference)
    const tools = await resolveMediaToolchain({
      pluginDataDir,
      envPath: process.env.HBS_VIDEO_B2_TOOL_BIN ?? process.env.PATH,
    })
    const [encoder] = await probeVideoEncoders(tools.ffmpegPath)
    assert.ok(encoder, 'No LGPL-validated H.264 encoder detected by probeVideoEncoders')
    console.log(`[ffmpeg-lgpl] ${tools.ffmpegPath} (encoder=${encoder})`)

    // Generate deterministic synthetic fixtures in tmpDir/fixtures
    const fixturesDir = path.join(tmpDir, 'fixtures')
    await mkdir(fixturesDir, { recursive: true })

    // Flow 1 slow primary MP4: 300s @ 60fps 640x360 (18,000 frames) so real LGPL FFmpeg/ffprobe analysis genuinely exceeds 7.5s
    const slowPrimaryMp4 = path.join(fixturesDir, 'slow-primary-300s-60fps.mp4')
    execFileSync(
      tools.ffmpegPath,
      [
        '-y', '-v', 'error',
        '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=60:duration=300',
        '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=300',
        '-c:v', encoder, '-c:a', 'aac', slowPrimaryMp4,
      ],
      { windowsHide: true },
    )
    const shortMp4 = path.join(fixturesDir, 'short-asr-1.5s.mp4')
    execFileSync(
      tools.ffmpegPath,
      [
        '-y', '-v', 'error',
        '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=25:duration=1.5',
        '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=1.5',
        '-c:v', encoder, '-c:a', 'aac', shortMp4,
      ],
      { windowsHide: true },
    )
    const oldTtsWav = path.join(fixturesDir, 'tts-old-440hz.wav')
    const newTtsWav = path.join(fixturesDir, 'tts-new-1320hz.wav')
    execFileSync(
      tools.ffmpegPath,
      ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=1.2', '-c:a', 'pcm_s16le', oldTtsWav],
      { windowsHide: true },
    )
    execFileSync(
      tools.ffmpegPath,
      ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=1320:sample_rate=48000:duration=1.5', '-c:a', 'pcm_s16le', newTtsWav],
      { windowsHide: true },
    )
    const magentaPngPath = path.join(fixturesDir, 'browser-capture-magenta.png')
    execFileSync(
      tools.ffmpegPath,
      ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'color=c=0xFF00CC:s=320x180:d=0.1', '-frames:v', '1', magentaPngPath],
      { windowsHide: true },
    )
    const magentaDataUrl = `data:image/png;base64,${(await readFile(magentaPngPath)).toString('base64')}`

    // Copy old TTS WAV and still PNG into pluginData/media so Flow 3 starts with real persisted assets
    await writeFile(path.join(pluginDataDir, 'media', 'tts-old-440hz.wav'), await readFile(oldTtsWav))
    await writeFile(path.join(pluginDataDir, 'media', 'anchor-still-card.png'), await readFile(magentaPngPath))

    // Create a mounted workspace slot directory for Flow 3b/3c (consented + unconsented voice subjects)
    const mountedWorkspaceDir = await realpath(tmpDir).then(async base => {
      const ws = path.join(base, 'workspace-tts-mounted')
      await mkdir(path.join(ws, '.hbs/subjects/voice-consented/voices'), { recursive: true })
      await mkdir(path.join(ws, '.hbs/subjects/voice-unconsented/voices'), { recursive: true })
      await writeFile(path.join(ws, '.hbs/subjects/voice-consented/voices/ref-consented.wav'), await readFile(oldTtsWav))
      await writeFile(
        path.join(ws, '.hbs/subjects/voice-consented/subject.json'),
        JSON.stringify({
          id: 'voice-consented',
          kind: 'voice',
          name: '已授权测试声纹',
          voiceProfileId: 'vp-consented',
          consentVerified: true,
          referenceMediaPath: 'voices/ref-consented.wav',
          referenceText: '已授权声纹参考文本',
          styles: ['自然'],
        }),
        'utf8',
      )
      await writeFile(path.join(ws, '.hbs/subjects/voice-unconsented/voices/ref-unconsented.wav'), await readFile(oldTtsWav))
      await writeFile(
        path.join(ws, '.hbs/subjects/voice-unconsented/subject.json'),
        JSON.stringify({
          id: 'voice-unconsented',
          kind: 'voice',
          name: '未授权测试声纹',
          voiceProfileId: 'vp-unconsented',
          consentVerified: false,
          referenceMediaPath: 'voices/ref-unconsented.wav',
          referenceText: '未授权声纹参考文本',
          styles: ['自然'],
        }),
        'utf8',
      )
      return ws
    })
    const mountedProjects = new Map([['e2e-flow3-mounted', mountedWorkspaceDir]])

    // Spawn installed runtime/server.cjs using native `node` matching plugin mcp.json
    const mcpManifest = JSON.parse(await readFile(path.join(installedDir, 'mcp.json'), 'utf8'))
    const serverSpec = mcpManifest.mcpServers['video-engine']
    assert.equal(serverSpec.command, 'node')
    const serverArgs = serverSpec.args.map(arg => arg.replace('${PLUGIN_ROOT}', installedDir))
    const mcpEnv = Object.fromEntries(Object.entries(process.env).filter(([, v]) => v !== undefined))
    mcpEnv.PLUGIN_DATA = pluginDataDir
    mcpEnv.PATH = `${path.dirname(tools.ffmpegPath)}${process.platform === 'win32' ? ';' : ':'}${process.env.PATH ?? ''}`
    if (process.platform === 'win32') {
      delete mcpEnv.Path
      delete mcpEnv.path
    }
    const transport = new StdioClientTransport({
      command: serverSpec.command,
      args: serverArgs,
      env: mcpEnv,
      stderr: 'pipe',
    })
    const serverStderr = []
    transport.stderr?.on('data', chunk => serverStderr.push(String(chunk)))
    mcpClient = new Client({ name: 'hbs-zip-e2e-host', version: '1.0.0' })
    await mcpClient.connect(transport)
    assert.equal(mcpClient.getServerVersion()?.name, 'video-engine')
    console.log(`[mcp] Connected to installed ${serverArgs.at(-1)} via ${serverSpec.command}`)

    const token = randomUUID()
    const baseOrigin = `hbs-extension://${token}`
    const slowStat = await stat(slowPrimaryMp4)
    const shortStat = await stat(shortMp4)
    const activeLeases = new Map([
      [
        'lease-slow-primary',
        {
          leaseId: 'lease-slow-primary',
          path: slowPrimaryMp4,
          name: 'slow-primary-300s-60fps.mp4',
          size: slowStat.size,
          mtimeMs: slowStat.mtimeMs,
          mimeType: 'video/mp4',
          streamUrl: `${baseOrigin}/__file-lease/lease-slow-primary`,
        },
      ],
      [
        'lease-short-asr',
        {
          leaseId: 'lease-short-asr',
          path: shortMp4,
          name: 'short-asr-1.5s.mp4',
          size: shortStat.size,
          mtimeMs: shortStat.mtimeMs,
          mimeType: 'video/mp4',
          streamUrl: `${baseOrigin}/__file-lease/lease-short-asr`,
        },
      ],
    ])
    let nextPickedLeaseIds = ['lease-slow-primary']
    const ttsCalls = []
    const storedMediaReceipts = new Map()

    function assertHostPluginMediaAudioFileName(fileName) {
      if (
        typeof fileName !== 'string'
        || !fileName
        || /[<>:"/\\|?*\u0000-\u001f]/u.test(fileName)
        || fileName.includes('..')
        || /^[.]|[. ]$/u.test(fileName)
      ) {
        throw new Error(`Invalid plugin media file name (ExtensionModalityBridge.withInputFiles): ${String(fileName)}`)
      }
      const ext = path.extname(fileName).slice(1).toLowerCase()
      const fmt = KNOWN_MEDIA_FORMATS.find(([, e]) => e === ext)
      if (!fmt || !fmt[0].startsWith('audio/')) {
        throw new Error(`Unexpected plugin media type (ExtensionModalityBridge.withInputFiles): ${fileName}`)
      }
      return fmt
    }

    async function callMcpToolRaw(tool, rawArgs = {}) {
      const hbsFileLeases = [...activeLeases.values()].map(({ leaseId, path: p, name, size, mtimeMs, mimeType }) => ({
        leaseId,
        path: p,
        name,
        size,
        mtimeMs,
        mimeType,
      }))
      const slotProjects = [...mountedProjects.entries()].map(([id, rootPath]) => ({
        id,
        slotIds: ['video.studio'],
        roots: [rootPath],
      }))
      return await mcpClient.callTool({
        name: tool,
        arguments: rawArgs,
        _meta: {
          hbsFileLeases,
          hbsWorkspaceSlots: { slotIds: ['video.studio'], projects: slotProjects },
        },
      })
    }

    async function callMcpTool(tool, rawArgs = {}) {
      const res = await callMcpToolRaw(tool, rawArgs)
      if (res.isError) {
        const text = res.content?.map(c => (c.type === 'text' ? c.text : '')).join('\n') || 'MCP error'
        throw new Error(text)
      }
      const sc = res.structuredContent
      assert.ok(sc && typeof sc === 'object', `Expected structuredContent envelope from ${tool}`)
      if (sc.ok !== true) {
        throw new Error(sc.error?.message || `Video engine error from ${tool}`)
      }
      return sc.value
    }

    async function waitForMcpJob(projectId, jobId, timeoutMs = 90_000) {
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        const job = await callMcpTool('video_workspace', { action: 'get_job', projectId, jobId })
        if (job.status === 'completed') return job
        if (job.status === 'failed' || job.status === 'cancelled') {
          throw new Error(`Job ${jobId} failed: ${job.errorMessage || job.status}`)
        }
        await new Promise(resolve => setTimeout(resolve, 150))
      }
      throw new Error(`Timed out waiting for job ${jobId}`)
    }

    // Register real hbs-extension:// protocol serving installed UI, plugin media, leases, and mock TTS fixture
    protocol.handle('hbs-extension', async request => {
      const url = new URL(request.url)
      if (url.hostname !== token) return new Response('Forbidden', { status: 403 })
      const rel = decodeURIComponent(url.pathname.replace(/^\/+/u, ''))
      try {
        if (rel.startsWith('__plugin-data/media/')) {
          const name = path.basename(rel.slice('__plugin-data/media/'.length))
          return await createRangeResponse(request, path.join(pluginDataDir, 'media', name))
        }
        if (rel.startsWith('__slot-asset/')) {
          const rest = rel.slice('__slot-asset/'.length)
          const slashIdx = rest.indexOf('/')
          if (slashIdx <= 0) return new Response('Not Found', { status: 404 })
          const projId = rest.slice(0, slashIdx)
          const slotRel = rest.slice(slashIdx + 1)
          const wsRoot = mountedProjects.get(projId)
          if (!wsRoot) return new Response('Not Found', { status: 404 })
          const target = path.resolve(wsRoot, slotRel)
          if (!target.toLowerCase().startsWith(wsRoot.toLowerCase() + path.sep)) {
            return new Response('Forbidden', { status: 403 })
          }
          return await createRangeResponse(request, target)
        }
        if (rel.startsWith('__file-lease/')) {
          const lid = rel.slice('__file-lease/'.length)
          const lease = activeLeases.get(lid)
          if (!lease) return new Response('Not Found', { status: 404 })
          return await createRangeResponse(request, lease.path)
        }
        if (rel.startsWith('__mock-tts/')) {
          const name = path.basename(rel.slice('__mock-tts/'.length))
          return await createRangeResponse(request, path.join(fixturesDir, name))
        }
        const safeRel = path.normalize(rel).replace(/^(\.\.(\/|\\|$))+/u, '')
        return await createRangeResponse(request, path.join(installedDir, safeRel))
      } catch {
        return new Response('Not Found', { status: 404 })
      }
    })

    // Wire host IPC bridge for the Electron shell page
    ipcMain.handle('e2e-host-call', async (_event, msg) => {
      try {
        switch (msg.type) {
          case 'plugin-service:call':
            return await callMcpToolRaw(msg.tool, msg.args ?? {})
          case 'plugin-service:store-media': {
            const bytes = Buffer.from(String(msg.base64 ?? ''), 'base64')
            const fmt = KNOWN_MEDIA_FORMATS.find(([m]) => m === msg.mimeType)
            if (!fmt || !fmt[2](bytes)) throw new Error(`Media type does not match the file (${msg.mimeType})`)
            const mediaId = createHash('sha256').update(bytes).digest('hex')
            const fileName = `${mediaId}.${fmt[1]}`
            await writeFile(path.join(pluginDataDir, 'media', fileName), bytes)
            const receipt = {
              mediaId,
              fileName,
              mimeType: fmt[0],
              byteLength: bytes.byteLength,
              url: `/__plugin-data/media/${fileName}`,
            }
            storedMediaReceipts.set(fileName, receipt)
            return receipt
          }
          case 'modality:get-capabilities':
            return { stt: false, tts: true, video: false, image: false, liveVoice: false }
          case 'file-leases:list':
            return [...activeLeases.values()].map(({ leaseId, name, size, mtimeMs, mimeType, streamUrl }) => ({
              leaseId,
              name,
              size,
              mtimeMs,
              mimeType,
              streamUrl,
            }))
          case 'file-leases:pick':
            return nextPickedLeaseIds
              .map(id => activeLeases.get(id))
              .filter(Boolean)
              .map(({ leaseId, name, size, mtimeMs, mimeType, streamUrl }) => ({
                leaseId,
                name,
                size,
                mtimeMs,
                mimeType,
                streamUrl,
              }))
          case 'modality:tts-synthesize': {
            // Enforce real host ExtensionModalityBridge.withInputFiles contract on referenceMediaFile
            const req = msg.request ?? {}
            if (req.referenceMediaFile !== undefined) {
              const fmt = assertHostPluginMediaAudioFileName(req.referenceMediaFile)
              const mediaPath = path.join(pluginDataDir, 'media', req.referenceMediaFile)
              const refBytes = await readFile(mediaPath)
              if (!fmt[2](refBytes)) {
                throw new Error(`Media type does not match plugin media file (${req.referenceMediaFile})`)
              }
            }
            ttsCalls.push({
              voiceProfileId: req.voiceProfileId,
              referenceMediaFile: req.referenceMediaFile,
              referenceText: req.referenceText,
              text: req.text,
            })
            // Test fixture simulating host TTS modality returning a 1320Hz synthetic WAV
            return {
              mediaUrl: `${baseOrigin}/__mock-tts/tts-new-1320hz.wav`,
              mimeType: 'audio/wav',
              durationMs: 1500,
              wordTimings: [
                { word: '新版', startMs: 0, endMs: 500 },
                { word: '高音', startMs: 500, endMs: 1000 },
                { word: '改字', startMs: 1000, endMs: 1500 },
              ],
            }
          }
          case 'browser:request': {
            const req = msg.request ?? {}
            if (req.method === 'getState') {
              return {
                activeTabId: 'tab-1',
                url: 'about:blank#synthetic-news-article',
                title: '合成测试网页报道',
                canGoBack: false,
                canGoForward: false,
                tabs: [{ id: 'tab-1', title: '合成测试网页报道', url: 'about:blank#synthetic-news-article' }],
              }
            }
            if (req.method === 'captureSnapshot') {
              return {
                url: 'about:blank#synthetic-news-article',
                title: '合成测试网页报道',
                text: '用于验证浏览器存图入素材池流程的本地测试页面。',
                screenshotDataUrl: req.input?.includeScreenshot ? magentaDataUrl : undefined,
              }
            }
            if (req.method === 'saveScreenshot') {
              return { path: magentaPngPath }
            }
            return { ok: true }
          }
          case 'workspace-slots:request': {
            const action = msg.action ?? {}
            if (action.type === 'resolve-asset-url') {
              const wsRoot = mountedProjects.get(action.id)
              if (!wsRoot) throw new Error(`Workspace slot not mounted: ${String(action.id)}`)
              const cleanRel = String(action.relativePath ?? '').replaceAll('\\', '/').replace(/^\/+/u, '')
              const target = path.resolve(wsRoot, cleanRel)
              if (!target.toLowerCase().startsWith(wsRoot.toLowerCase() + path.sep)) {
                throw new Error('Workspace path is outside permitted scope.')
              }
              await stat(target)
              return `${baseOrigin}/__slot-asset/${encodeURIComponent(action.id)}/${cleanRel.split('/').map(encodeURIComponent).join('/')}`
            }
            return {
              slotId: 'video.studio',
              activeProjectId: null,
              panelOpen: false,
              items: [...mountedProjects.entries()].map(([id, rootPath]) => ({
                id,
                name: id,
                rootCount: 1,
                primaryPathLabel: rootPath,
                pathSummary: rootPath,
                available: true,
                pinned: false,
              })),
            }
          }
          case 'conversation-drafts:insert-text':
            return { ok: true, destination: msg.destination ?? 'side' }
          default:
            return null
        }
      } catch (err) {
        console.error(`[e2e-host-call error] type=${msg.type}:`, err)
        throw err
      }
    })

    // Prepare installed ui/index.html srcdoc matching real ExtensionManager host CSP & opaque sandbox
    const installedHtml = await readFile(path.join(installedDir, 'ui/index.html'), 'utf8')
    const csp = [
      `default-src 'none'`,
      `script-src ${baseOrigin} 'unsafe-inline' 'wasm-unsafe-eval'`,
      `worker-src ${baseOrigin} blob:`,
      `style-src ${baseOrigin} 'unsafe-inline'`,
      `img-src ${baseOrigin} data: blob:`,
      `font-src ${baseOrigin} data:`,
      `media-src ${baseOrigin} data: blob:`,
      `connect-src ${baseOrigin}`,
      `base-uri ${baseOrigin}`,
      `form-action 'none'`,
      `object-src 'none'`,
      `frame-src 'none'`,
    ].join('; ')
    const probeScript = `<script>
      window.__e2eAudioScheduled = 0;
      if (typeof AudioBufferSourceNode !== 'undefined') {
        const origStart = AudioBufferSourceNode.prototype.start;
        AudioBufferSourceNode.prototype.start = function(...args) {
          window.__e2eAudioScheduled += 1;
          return origStart.apply(this, args);
        };
      }
    </script>`
    const iframeSrcDoc = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}"><base href="${baseOrigin}/ui/">${probeScript}</head><body>${installedHtml}</body></html>`

    const hostShellHtml = `<!doctype html><html><head><meta charset="utf-8"><style>html,body,iframe{margin:0;padding:0;width:100%;height:100%;border:0;overflow:hidden}</style></head><body><div id="mount" style="width:100%;height:100%"></div><script>
      const { ipcRenderer } = require('electron');
      const SRC_DOC = ${JSON.stringify(iframeSrcDoc).replace(/</gu, '\\u003c')};
      let currentFrame = null;
      let frameSeq = 0;

      window.addEventListener('message', async event => {
        if (!currentFrame || event.source !== currentFrame.contentWindow) return;
        const msg = event.data;
        if (!msg || typeof msg !== 'object') return;
        if (msg.channel === 'hbs:app' && msg.requestId) {
          try {
            const value = await ipcRenderer.invoke('e2e-host-call', msg);
            if (!currentFrame || event.source !== currentFrame.contentWindow) return;
            currentFrame.contentWindow.postMessage({
              channel: 'hbs:app-result',
              requestId: msg.requestId,
              result: { ok: true, value },
            }, '*');
          } catch (err) {
            if (!currentFrame || event.source !== currentFrame.contentWindow) return;
            currentFrame.contentWindow.postMessage({
              channel: 'hbs:app-result',
              requestId: msg.requestId,
              result: { ok: false, error: { message: err && err.message ? err.message : String(err) } },
            }, '*');
          }
        }
      });

      window.__unmountWorkbench = () => {
        const mount = document.getElementById('mount');
        mount.innerHTML = '';
        currentFrame = null;
      };

      window.__mountWorkbench = (projectId) => new Promise(resolve => {
        window.__unmountWorkbench();
        const mount = document.getElementById('mount');
        const iframe = document.createElement('iframe');
        iframe.id = 'workbench-frame-' + (++frameSeq);
        iframe.setAttribute('sandbox', 'allow-scripts');
        iframe.srcdoc = SRC_DOC;
        iframe.onload = () => {
          currentFrame = iframe;
          iframe.contentWindow.postMessage({
            channel: 'hbs:ui-environment',
            theme: 'dark',
            language: 'zh-CN',
            tokens: { '--accent': '#D6764E', '--surface-1': '#161920', '--text-primary': '#F0EFEA' },
          }, '*');
          iframe.contentWindow.postMessage({
            channel: 'hbs:app-ready',
            capabilities: {
              pluginServiceV1: 'read-write',
              fileLeasesV1: true,
              workspaceSlotsV1: true,
              modalityV1: ['tts', 'asr'],
              browserV1: { scope: 'workspace' },
              conversationDraftsV1: true,
            },
          }, '*');
          iframe.contentWindow.postMessage({
            channel: 'hbs:app-context',
            context: {
              active: true,
              queryParams: projectId ? { view: 'project', projectId } : { view: 'home' },
            },
          }, '*');
          resolve(iframe.id);
        };
        mount.appendChild(iframe);
      });
    </script></body></html>`

    const hostShellPath = path.join(tmpDir, 'host-shell.html')
    await writeFile(hostShellPath, hostShellHtml, 'utf8')

    win = new BrowserWindow({
      width: 1280,
      height: 860,
      show: false,
      webPreferences: {
        contextIsolation: false,
        nodeIntegration: true,
        backgroundThrottling: false,
      },
    })
    win.webContents.on('render-process-gone', (_ev, details) => {
      console.error('[render-process-gone]', details)
    })
    win.webContents.on('console-message', ev => {
      if (ev.level === 'error' || ev.level === 'warning') console.error(`[renderer-console:${ev.level}] ${ev.message}`)
    })
    await win.loadFile(hostShellPath)

    async function getIframeWebFrame() {
      const child = win.webContents.mainFrame.frames[0]
      assert.ok(child, 'Workbench iframe must be mounted')
      return child
    }

    async function mountWorkbench(projectId = null) {
      await win.webContents.executeJavaScript(`window.__mountWorkbench(${JSON.stringify(projectId)})`, true)
      await new Promise(resolve => setTimeout(resolve, 400))
      const frame = await getIframeWebFrame()
      const origin = await frame.executeJavaScript('window.origin')
      assert.equal(origin, 'null', 'Workbench iframe must run with real opaque origin')
      if (projectId) {
        await waitUntil(
          () =>
            frame.executeJavaScript(
              `document.querySelector('.vs-island-select')?.value === ${JSON.stringify(projectId)}`,
            ),
          15_000,
          150,
        )
      }
      return frame
    }

    async function unmountWorkbench() {
      await win.webContents.executeJavaScript('window.__unmountWorkbench()', true)
    }

    async function waitUntil(fn, timeoutMs = 45_000, intervalMs = 250) {
      const deadline = Date.now() + timeoutMs
      let lastErr = null
      while (Date.now() < deadline) {
        try {
          const val = await fn()
          if (val) return val
        } catch (err) {
          lastErr = err
        }
        await new Promise(resolve => setTimeout(resolve, intervalMs))
      }
      throw lastErr || new Error('waitUntil timed out')
    }

    const homeFrame = await mountWorkbench()
    await waitUntil(() => homeFrame.executeJavaScript("document.documentElement.dataset.hbsSnapshotReady === 'true'"))
    // Resize the iframe itself so this regression check also works on a small test display.
    async function measureHomeAt(width, height) {
      await win.webContents.executeJavaScript(
        `document.querySelector('iframe').style.cssText = 'width: ${width}px; height: ${height}px'`,
      )
      await waitUntil(() => homeFrame.executeJavaScript(`innerWidth === ${width} && innerHeight === ${height}`))
      return homeFrame.executeJavaScript(`(() => {
        const box = selector => document.querySelector(selector).getBoundingClientRect().toJSON()
        return {
          composer: box('.vs-hero-card'), library: box('.vs-library'),
          recipes: box('.vs-recipes'), scrollWidth: document.querySelector('.vs-home').scrollWidth,
          columns: getComputedStyle(document.querySelector('.vs-recipe-grid')).gridTemplateColumns.split(' ').length,
          headingFontPx: parseFloat(getComputedStyle(document.querySelector('.vs-hero-heading')).fontSize),
        }
      })()`)
    }
    const regular = await measureHomeAt(1236, 760)
    const maximized = await measureHomeAt(2512, 1344)
    for (const layout of [regular, maximized]) {
      assert.equal(layout.columns, 4)
      assert.ok(Math.abs(layout.recipes.left - layout.composer.left) < 1)
      assert.ok(Math.abs(layout.library.left - layout.composer.left) < 1)
      assert.ok(Math.abs(layout.recipes.width - layout.composer.width) < 1)
      assert.ok(Math.abs(layout.library.width - layout.composer.width) < 1)
      assert.ok(layout.recipes.top >= layout.composer.bottom)
      assert.ok(layout.library.top >= layout.recipes.bottom)
    }
    assert.ok(regular.composer.width >= 720 && regular.composer.width <= 820)
    assert.ok(maximized.composer.width >= 1350 && maximized.composer.width <= 1520)
    assert.ok(maximized.composer.width > regular.composer.width * 1.8)
    assert.ok(maximized.composer.height > regular.composer.height * 1.35)
    assert.ok(maximized.headingFontPx > regular.headingFontPx * 1.45)
    assert.ok(regular.scrollWidth <= 1236)
    assert.ok(maximized.scrollWidth <= 2512)
    await win.webContents.executeJavaScript("document.querySelector('iframe').removeAttribute('style')")
    const overview = await homeFrame.executeJavaScript(`(() => {
      const prompt = document.querySelector('#vs-home-prompt')
      prompt.value = '保留剪辑草稿'
      prompt.dispatchEvent(new Event('input'))
      const grid = document.querySelector('.vs-recipe-grid')
      const all = grid.children.length
      document.querySelector('#vs-segment-knowledge').click()
      const filtered = document.querySelectorAll('.vs-recipe-card').length
      document.querySelector('#vs-recipe-policy-voice-essay').click()
      document.querySelector('#vs-segment-recipes').click()
      document.querySelector('#vs-catalog-screen-demo-walkthrough').click()
      return {
        all, filtered,
        draft: document.querySelector('#vs-home-prompt').value,
        recipe: document.querySelector('[aria-label="选择配方"]').textContent,
      }
    })()`)
    assert.equal(overview.all, 8)
    assert.equal(overview.filtered, 2)
    assert.equal(overview.draft, '保留剪辑草稿')
    assert.match(overview.recipe, /产品演示录屏快剪/u)
    await unmountWorkbench()
    console.log('[home] ZIP homepage rendered, filtered recipes and selected a prior preset with draft intact')

    // =========================================================================
    // FLOW 1: Slow primary ingest (> 7.5s) + exit & reopen mid-ingest
    // =========================================================================
    console.log('\n[Flow 1] Testing slow primary ingest (> 7.5s) + mid-ingest exit/reopen + duplicate-refresh guard...')
    await callMcpTool('video_workspace', { action: 'create_project', projectId: 'e2e-flow1', title: 'Flow1 慢素材与重开' })
    nextPickedLeaseIds = ['lease-slow-primary']
    let frame = await mountWorkbench('e2e-flow1')

    await waitUntil(() =>
      frame.executeJavaScript(`Boolean(document.querySelector('.vs-pool-drop:not(:disabled)'))`),
    )
    const ingestStartedAt = Date.now()
    // Click real UI import button
    await frame.executeJavaScript(`document.querySelector('.vs-pool-drop').click()`)

    // Wait until ingest job appears in SQLite as running
    const runningIngest = await waitUntil(async () => {
      const jobs = await callMcpTool('video_workspace', { action: 'list_jobs', projectId: 'e2e-flow1' })
      return jobs.find(j => j.kind === 'ingest_leased_file')
    }, 10_000, 100)
    assert.ok(runningIngest, 'ingest_leased_file job must be created')

    // Exit workbench (destroy iframe completely) mid-ingest, wait 1.5s, then mount a brand-new workbench iframe
    await new Promise(resolve => setTimeout(resolve, 1500))
    const statusAtUnmount = (await callMcpTool('video_workspace', { action: 'get_job', projectId: 'e2e-flow1', jobId: runningIngest.jobId })).status
    assert.equal(statusAtUnmount, 'running', `Expected ingest still running at unmount, got ${statusAtUnmount}`)
    await unmountWorkbench()
    await new Promise(resolve => setTimeout(resolve, 1500))
    const statusAtRemount = (await callMcpTool('video_workspace', { action: 'get_job', projectId: 'e2e-flow1', jobId: runningIngest.jobId })).status
    assert.equal(statusAtRemount, 'running', `Expected ingest still running at remount, got ${statusAtRemount}`)
    frame = await mountWorkbench('e2e-flow1')

    // Wait for ingest to complete, verify elapsed > 7.5s, and wait for auto-launched proxy job to complete
    await waitUntil(async () => {
      const jobs = await callMcpTool('video_workspace', { action: 'list_jobs', projectId: 'e2e-flow1' })
      const ingest = jobs.find(j => j.kind === 'ingest_leased_file')
      return ingest && ingest.status === 'completed' ? ingest : null
    }, 90_000, 250)
    const ingestElapsedMs = Date.now() - ingestStartedAt

    await waitUntil(async () => {
      const jobs = await callMcpTool('video_workspace', { action: 'list_jobs', projectId: 'e2e-flow1' })
      const proxy = jobs.find(j => j.kind === 'start_proxy_job')
      return proxy && proxy.status === 'completed' ? proxy : null
    }, 90_000, 250)

    // Wait for reopened UI to automatically reflect the clip via polling
    await waitUntil(
      () => frame.executeJavaScript(`document.querySelectorAll('.vs-spine-clip').length === 1`),
      15_000,
      250,
    )

    // Repeatedly reopen & refresh 3 times — must NEVER append duplicate clip or launch second proxy
    for (let i = 0; i < 3; i += 1) {
      frame = await mountWorkbench('e2e-flow1')
      await waitUntil(() => frame.executeJavaScript(`document.querySelectorAll('.vs-spine-clip').length === 1`), 15_000)
    }

    const flow1Intent = await callMcpTool('video_timeline_compile', { action: 'get_intent', projectId: 'e2e-flow1' })
    const flow1Jobs = await callMcpTool('video_workspace', { action: 'list_jobs', projectId: 'e2e-flow1' })
    const flow1Proxies = flow1Jobs.filter(j => j.kind === 'start_proxy_job')
    assert.ok(ingestElapsedMs > 7500, `Expected slow primary ingest > 7500ms, got ${ingestElapsedMs}ms`)
    assert.equal(flow1Intent.clips.length, 1, `Expected exactly 1 spine clip, got ${flow1Intent.clips.length}`)
    assert.equal(flow1Proxies.length, 1, `Expected exactly 1 proxy job, got ${flow1Proxies.length}`)
    console.log(
      `[Flow 1 PASS] ingestElapsedMs=${ingestElapsedMs}ms (>7500ms), clips=${flow1Intent.clips.length}, proxyJobs=${flow1Proxies.length} after mid-ingest exit + 3 reopens`,
    )

    // =========================================================================
    // FLOW 2: Reopen project in brand-new workbench -> restore verbatim, display & acoustic events
    // =========================================================================
    console.log('\n[Flow 2] Testing persisted transcript (verbatim, display, acoustic events) in brand-new workbench instance...')
    await callMcpTool('video_workspace', { action: 'create_project', projectId: 'e2e-flow2', title: 'Flow2 持久化逐字稿' })
    const f2Job = await callMcpTool('video_media_facts', {
      action: 'ingest_leased_file',
      projectId: 'e2e-flow2',
      leaseId: 'lease-short-asr',
      role: 'spine',
      autoBootstrap: true,
      assetId: 'asset-f2-asr',
    })
    await waitForMcpJob('e2e-flow2', f2Job.jobId)
    await callMcpTool('video_media_facts', {
      action: 'build_dual_transcript',
      projectId: 'e2e-flow2',
      assetId: 'asset-f2-asr',
      asrResult: {
        words: [
          { word: '嗯', startMs: 0, endMs: 180, speaker: '主播' },
          { word: '今天', startMs: 200, endMs: 480, speaker: '主播' },
          { word: '今天', startMs: 500, endMs: 780, speaker: '主播' },
          { word: '复现', startMs: 800, endMs: 1120, speaker: '主播' },
          { word: '成功', startMs: 1140, endMs: 1460, speaker: '主播' },
        ],
        acousticEvents: [
          { kind: 'laughter', startMs: 480, endMs: 880, confidence: 0.93 },
          { kind: 'scream', startMs: 1100, endMs: 1420, confidence: 0.89 },
        ],
      },
    })

    // Mount brand-new workbench iframe instance with zero cached memory
    frame = await mountWorkbench('e2e-flow2')
    const domFlow2 = await waitUntil(
      () =>
        frame.executeJavaScript(`(() => {
          const verbatim = Array.from(document.querySelectorAll('[data-track="verbatim"] .vs-word')).map(n => ({
            text: n.textContent || '',
            isFiller: n.classList.contains('is-filler'),
          }));
          const display = document.querySelector('[data-track="display"] .vs-sent-display-text')?.textContent || '';
          const inlineEvents = Array.from(document.querySelectorAll('.vs-sent-event-pill')).map(n => n.getAttribute('data-event-kind'));
          if (verbatim.length !== 5 || !display || inlineEvents.length !== 2) return null;
          return { verbatim, display, inlineEvents };
        })()`),
      15_000,
    )
    assert.deepEqual(
      domFlow2.verbatim.map(w => w.text),
      ['嗯', '今天', '今天', '复现', '成功'],
    )
    assert.equal(domFlow2.verbatim[0].isFiller, true, 'Filler word 嗯 should be styled as .is-filler')
    assert.equal(domFlow2.verbatim[1].isFiller, true, 'Repeated word 今天 should be styled as .is-filler')
    assert.equal(domFlow2.display, '今天复现成功')
    assert.deepEqual(domFlow2.inlineEvents, ['laughter', 'scream'])

    // Click 高光 (2) tab and verify both acoustic events render in highlight panel
    const highlightTitles = await frame.executeJavaScript(`(() => {
      const tabs = Array.from(document.querySelectorAll('.vs-seg-tab'));
      const hlTab = tabs.find(t => (t.textContent || '').includes('高光'));
      if (!hlTab) return [];
      hlTab.click();
      return Array.from(document.querySelectorAll('.vs-hl-title')).map(n => n.textContent || '');
    })()`)
    assert.deepEqual(highlightTitles, ['笑声高光', '尖叫高能'])
    console.log(`[Flow 2 PASS] Restored verbatim(5), display("${domFlow2.display}"), events(${domFlow2.inlineEvents.join(',')}) in fresh workbench instance`)

    // =========================================================================
    // FLOW 3: chunked_tts inline sentence edit -> new 1320Hz audio ingested, played & exported
    // =========================================================================
    console.log('\n[Flow 3] Testing chunked_tts inline edit -> new 1320Hz audio ingest, anchor remap, playback & MP4 export...')
    await callMcpTool('video_workspace', { action: 'create_project', projectId: 'e2e-flow3', title: 'Flow3 分句声纹改字' })
    const oldTts = await callMcpTool('video_media_facts', {
      action: 'ingest_plugin_media',
      projectId: 'e2e-flow3',
      fileName: 'tts-old-440hz.wav',
      role: 'spine',
      assetId: 'f3-old-wav',
    })
    const oldDur = oldTts.asset.durationUs
    const oldTtsFacts = await callMcpTool('video_media_facts', {
      action: 'build_dual_transcript',
      projectId: 'e2e-flow3',
      assetId: 'f3-old-wav',
      ttsSentences: [
        {
          sentenceId: 's1',
          text: '旧版低音台词',
          durationUs: oldDur,
          breathPauseUs: 0,
          wordTimings: [
            { wordId: '10:f3-old-wav:w1', text: '旧版', startUs: 0, endUs: Math.round(oldDur / 3) },
            { wordId: '10:f3-old-wav:w2', text: '低音', startUs: Math.round(oldDur / 3), endUs: Math.round((oldDur * 2) / 3) },
            { wordId: '10:f3-old-wav:w3', text: '台词', startUs: Math.round((oldDur * 2) / 3), endUs: oldDur },
          ],
        },
      ],
    })
    const anchorStill = await callMcpTool('video_media_facts', {
      action: 'ingest_plugin_media',
      projectId: 'e2e-flow3',
      fileName: 'anchor-still-card.png',
      role: 'still',
      assetId: 'f3-anchor-img',
    })
    const f3InitIntent = await callMcpTool('video_timeline_compile', { action: 'get_intent', projectId: 'e2e-flow3' })
    const oldWords = oldTtsFacts.transcript.verbatimWords
    await callMcpTool('video_timeline_compile', {
      action: 'commit_intent',
      projectId: 'e2e-flow3',
      summary: '初始化分句声纹项目',
      intent: {
        ...f3InitIntent,
        spineSource: {
          kind: 'chunked_tts',
          sentences: [
            {
              sentenceId: 's1',
              text: '旧版低音台词',
              voiceProfileId: 'vp-test',
              mediaAssetId: 'f3-old-wav',
              durationUs: oldDur,
              breathPauseUs: 0,
              wordTimings: oldWords.map(w => ({ wordId: w.wordId, text: w.text, startUs: w.startUs, endUs: w.endUs })),
            },
          ],
        },
        clips: [
          {
            clipId: 'clip-f3-s1',
            assetId: 'f3-old-wav',
            sourceStartUs: 0,
            sourceEndUs: oldDur,
            speed: 1,
            volumeDb: 0,
            muted: false,
            voiceDenoise: false,
            lutId: null,
            lutIntensity: 0,
            exposure: 0,
            contrast: 0,
            temperature: 0,
            cameraPreset: 'none',
            zoomScale: 1,
            status: 'ready',
          },
        ],
        overlays: [
          {
            overlayId: 'ov-f3-anchor',
            kind: 'image',
            anchorStartWordId: oldWords[0].wordId,
            anchorEndWordId: oldWords[oldWords.length - 1].wordId,
            fallbackStartUs: 0,
            fallbackEndUs: oldDur,
            assetId: anchorStill.asset.assetId,
            fitMode: 'trim',
            fadeInUs: 0,
            fadeOutUs: 0,
          },
        ],
      },
    })

    frame = await mountWorkbench('e2e-flow3')
    await waitUntil(() => frame.executeJavaScript(`Boolean(document.querySelector('.vs-sent-card[data-sentence-id="s1"]'))`), 15_000)

    // Double-click sentence card in real UI, type new text, press Enter
    await frame.executeJavaScript(`(() => {
      const card = document.querySelector('.vs-sent-card[data-sentence-id="s1"]');
      card.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    })()`)
    await waitUntil(() => frame.executeJavaScript(`Boolean(document.querySelector('.vs-sent-edit-input'))`), 5_000)
    await frame.executeJavaScript(`(() => {
      const input = document.querySelector('.vs-sent-edit-input');
      input.value = '新版高音改字';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    })()`)

    // Wait for resynthesis + commit + reload to complete
    const updatedF3Intent = await waitUntil(async () => {
      const intent = await callMcpTool('video_timeline_compile', { action: 'get_intent', projectId: 'e2e-flow3' })
      const sent = intent.spineSource?.sentences?.[0]
      return sent && sent.mediaAssetId !== 'f3-old-wav' && sent.text === '新版高音改字' ? intent : null
    }, 30_000, 200)

    const newAssetId = updatedF3Intent.spineSource.sentences[0].mediaAssetId
    assert.equal(ttsCalls.length, 1, 'Built-in voice TTS modality must be invoked once')
    assert.equal(ttsCalls[0].voiceProfileId, 'vp-test')
    assert.equal(ttsCalls[0].referenceMediaFile, undefined, 'Built-in voice must not attach referenceMediaFile')
    assert.equal(ttsCalls[0].referenceText, undefined, 'Built-in voice must not attach referenceText')
    assert.notEqual(newAssetId, 'f3-old-wav')
    assert.equal(updatedF3Intent.clips[0].assetId, newAssetId, 'Spine clip source must be swapped to newAssetId')
    const savedTimings = updatedF3Intent.spineSource.sentences[0].wordTimings
    assert.ok(Array.isArray(savedTimings) && savedTimings.length >= 3, 'Backend wordTimings must be persisted')
    for (const wt of savedTimings) {
      assert.equal(typeof wt.wordId, 'string')
      assert.equal(typeof wt.text, 'string')
      assert.equal(typeof wt.startUs, 'number')
      assert.equal(typeof wt.endUs, 'number')
      assert.equal('word' in wt, false, 'Must use backend { wordId, text, startUs, endUs } contract, not legacy { word }')
    }
    assert.ok(updatedF3Intent.overlays[0].anchorStartWordId.includes(newAssetId), 'Overlay anchor start must remap to new asset words')
    assert.ok(updatedF3Intent.overlays[0].anchorEndWordId.includes(newAssetId), 'Overlay anchor end must remap to new asset words')

    const f3Compiled = await callMcpTool('video_timeline_compile', { action: 'compile_timeline', projectId: 'e2e-flow3' })
    assert.equal(f3Compiled.audioSegments[0].assetId, newAssetId)
    assert.equal(f3Compiled.warnings.filter(w => w.code === 'overlay_anchor_removed').length, 0)

    // Play in real Monitor UI and confirm WebAudio schedules PCM audio buffers from the new audio clip
    await waitUntil(() => frame.executeJavaScript(`Boolean(document.querySelector('.vs-transport-bar button[aria-label="播放或暂停"]'))`), 10_000)
    await frame.executeJavaScript(`document.querySelector('.vs-transport-bar button[aria-label="播放或暂停"]').click()`)
    const scheduledBuffers = await waitUntil(
      () => frame.executeJavaScript(`window.__e2eAudioScheduled > 0 ? window.__e2eAudioScheduled : 0`),
      10_000,
      150,
    )
    await frame.executeJavaScript(`document.querySelector('.vs-transport-bar button[aria-label="播放或暂停"]').click()`)

    // Export the exact committed intent directly (with remapped overlay anchor + new 1320Hz TTS audio)
    const f3ExportJob = await callMcpTool('video_deliver', {
      action: 'start_mp4_export_job',
      projectId: 'e2e-flow3',
      title: 'e2e-flow3-tts-new',
    })
    const doneF3 = await waitForMcpJob('e2e-flow3', f3ExportJob.jobId, 60_000)
    const f3OutputMp4 = doneF3.result.artifact.path
    const f3Pcm = execFileSync(
      tools.ffmpegPath,
      ['-v', 'error', '-i', f3OutputMp4, '-ss', '0.2', '-t', '0.8', '-ac', '1', '-ar', '48000', '-f', 's16le', 'pipe:1'],
      { windowsHide: true },
    )
    const e440 = measureToneEnergyHz(f3Pcm, 48_000, 440)
    const e1320 = measureToneEnergyHz(f3Pcm, 48_000, 1320)
    assert.ok(e1320 > e440 * 8 && e1320 > 0.05, `Expected 1320Hz new TTS audio in exported MP4 (440Hz=${e440}, 1320Hz=${e1320})`)
    console.log(
      `[Flow 3a PASS - built-in voice] mediaAssetId=${newAssetId}, clips[0].assetId=${updatedF3Intent.clips[0].assetId}, timings=${savedTimings.length}, scheduledAudioBuffers=${scheduledBuffers}, exportedMP4(440Hz=${e440.toFixed(4)}, 1320Hz=${e1320.toFixed(4)})`,
    )

    // =========================================================================
    // FLOW 3b & 3c: Consented voice subject stages plugin media receipt;
    //               Explicitly unconsented voice subject is blocked from reference voice resynthesis
    // =========================================================================
    console.log('\n[Flow 3b/3c] Testing consented voice reference plugin-media staging & unconsented voice consent gate...')
    await callMcpTool('video_workspace', { action: 'create_project', projectId: 'e2e-flow3-mounted', title: 'Flow3 授权声纹校验' })
    const oldConsented = await callMcpTool('video_media_facts', {
      action: 'ingest_plugin_media',
      projectId: 'e2e-flow3-mounted',
      fileName: 'tts-old-440hz.wav',
      role: 'spine',
      assetId: 'f3m-old-consented',
    })
    const oldUnconsented = await callMcpTool('video_media_facts', {
      action: 'ingest_plugin_media',
      projectId: 'e2e-flow3-mounted',
      fileName: 'tts-old-440hz.wav',
      role: 'spine',
      assetId: 'f3m-old-unconsented',
    })
    const durC = oldConsented.asset.durationUs
    const durU = oldUnconsented.asset.durationUs
    const factsC = await callMcpTool('video_media_facts', {
      action: 'build_dual_transcript',
      projectId: 'e2e-flow3-mounted',
      assetId: 'f3m-old-consented',
      ttsSentences: [{ sentenceId: 's-consented', text: '旧已授权句', durationUs: durC, breathPauseUs: 0 }],
    })
    const factsU = await callMcpTool('video_media_facts', {
      action: 'build_dual_transcript',
      projectId: 'e2e-flow3-mounted',
      assetId: 'f3m-old-unconsented',
      ttsSentences: [{ sentenceId: 's-unconsented', text: '旧未授权句', durationUs: durU, breathPauseUs: 0 }],
    })
    const f3mInit = await callMcpTool('video_timeline_compile', { action: 'get_intent', projectId: 'e2e-flow3-mounted' })
    await callMcpTool('video_timeline_compile', {
      action: 'commit_intent',
      projectId: 'e2e-flow3-mounted',
      summary: '初始化含已授权与未授权声纹主体的分句项目',
      intent: {
        ...f3mInit,
        spineSource: {
          kind: 'chunked_tts',
          sentences: [
            {
              sentenceId: 's-consented',
              text: '旧已授权句',
              voiceProfileId: 'vp-consented',
              mediaAssetId: 'f3m-old-consented',
              durationUs: durC,
              breathPauseUs: 0,
              wordTimings: factsC.transcript.verbatimWords.map(w => ({ wordId: w.wordId, text: w.text, startUs: w.startUs, endUs: w.endUs })),
            },
            {
              sentenceId: 's-unconsented',
              text: '旧未授权句',
              voiceProfileId: 'vp-unconsented',
              mediaAssetId: 'f3m-old-unconsented',
              durationUs: durU,
              breathPauseUs: 0,
              wordTimings: factsU.transcript.verbatimWords.map(w => ({ wordId: w.wordId, text: w.text, startUs: w.startUs, endUs: w.endUs })),
            },
          ],
        },
        clips: [
          {
            clipId: 'clip-consented',
            assetId: 'f3m-old-consented',
            sourceStartUs: 0,
            sourceEndUs: durC,
            speed: 1,
            volumeDb: 0,
            muted: false,
            voiceDenoise: false,
            lutId: null,
            lutIntensity: 0,
            exposure: 0,
            contrast: 0,
            temperature: 0,
            cameraPreset: 'none',
            zoomScale: 1,
            status: 'ready',
          },
          {
            clipId: 'clip-unconsented',
            assetId: 'f3m-old-unconsented',
            sourceStartUs: 0,
            sourceEndUs: durU,
            speed: 1,
            volumeDb: 0,
            muted: false,
            voiceDenoise: false,
            lutId: null,
            lutIntensity: 0,
            exposure: 0,
            contrast: 0,
            temperature: 0,
            cameraPreset: 'none',
            zoomScale: 1,
            status: 'ready',
          },
        ],
      },
    })

    frame = await mountWorkbench('e2e-flow3-mounted')
    await waitUntil(
      () =>
        frame.executeJavaScript(
          `Boolean(document.querySelector('.vs-sent-card[data-sentence-id="s-consented"]') && document.querySelector('.vs-sent-card[data-sentence-id="s-unconsented"]'))`,
        ),
      15_000,
    )

    // 3b: Consented voice -> stages workspace ref WAV into plugin-service:store-media and passes ONLY receipt.fileName
    await frame.executeJavaScript(`(() => {
      document.querySelector('.vs-sent-card[data-sentence-id="s-consented"]').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    })()`)
    await waitUntil(() => frame.executeJavaScript(`Boolean(document.querySelector('.vs-sent-edit-input'))`), 5_000)
    await frame.executeJavaScript(`(() => {
      const input = document.querySelector('.vs-sent-edit-input');
      input.value = '新版高音改字';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    })()`)

    const f3mAfterConsented = await waitUntil(async () => {
      const intent = await callMcpTool('video_timeline_compile', { action: 'get_intent', projectId: 'e2e-flow3-mounted' })
      const sent = intent.spineSource?.sentences?.find(s => s.sentenceId === 's-consented')
      return sent && sent.mediaAssetId !== 'f3m-old-consented' ? intent : null
    }, 30_000, 200)

    assert.equal(ttsCalls.length, 2, 'Consented voice resynthesis must invoke host TTS once')
    const consentedCall = ttsCalls[1]
    assert.equal(consentedCall.voiceProfileId, 'vp-consented')
    assert.ok(
      typeof consentedCall.referenceMediaFile === 'string' && storedMediaReceipts.has(consentedCall.referenceMediaFile),
      `referenceMediaFile must be a host store-media receipt fileName, got: ${String(consentedCall.referenceMediaFile)}`,
    )
    assert.notEqual(
      consentedCall.referenceMediaFile,
      'voices/ref-consented.wav',
      'Workspace referenceMediaPath must never be passed raw to referenceMediaFile',
    )
    assert.equal(consentedCall.referenceText, '已授权声纹参考文本')
    const swappedConsentedId = f3mAfterConsented.spineSource.sentences[0].mediaAssetId
    assert.equal(f3mAfterConsented.clips[0].assetId, swappedConsentedId)

    // 3c: Explicitly unconsented voice -> blocked, ZERO host TTS invocation, asset unchanged
    const ttsCountBeforeUnconsented = ttsCalls.length
    await frame.executeJavaScript(`(() => {
      document.querySelector('.vs-sent-card[data-sentence-id="s-unconsented"]').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    })()`)
    await waitUntil(() => frame.executeJavaScript(`Boolean(document.querySelector('.vs-sent-edit-input'))`), 5_000)
    await frame.executeJavaScript(`(() => {
      const input = document.querySelector('.vs-sent-edit-input');
      input.value = '未授权改字尝试';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    })()`)

    const blockedToast = await waitUntil(
      () =>
        frame.executeJavaScript(`(() => {
          const text = document.querySelector('#status')?.textContent || '';
          return text.includes('尚未完成授权校验') ? text : null;
        })()`),
      10_000,
      150,
    )
    await new Promise(resolve => setTimeout(resolve, 600))
    assert.equal(ttsCalls.length, ttsCountBeforeUnconsented, 'Unconsented voice must NOT invoke modality:tts-synthesize')
    const f3mAfterUnconsented = await callMcpTool('video_timeline_compile', { action: 'get_intent', projectId: 'e2e-flow3-mounted' })
    assert.equal(f3mAfterUnconsented.spineSource.sentences[1].mediaAssetId, 'f3m-old-unconsented')
    assert.equal(f3mAfterUnconsented.clips[1].assetId, 'f3m-old-unconsented')
    console.log(
      `[Flow 3b/3c PASS] consented receipt=${consentedCall.referenceMediaFile} (swapped=${swappedConsentedId}), unconsented blocked ("${blockedToast}", ttsCalls unchanged=${ttsCalls.length})`,
    )

    // =========================================================================
    // FLOW 4: Browser "存图入素材池" -> durable reopen, timeline preview & export + annotation preserved
    // =========================================================================
    console.log('\n[Flow 4] Testing Browser "存图入素材池" -> durable reopen, timeline preview & MP4 export + annotation capsule...')
    await callMcpTool('video_workspace', { action: 'create_project', projectId: 'e2e-flow4', title: 'Flow4 浏览器存图' })
    frame = await mountWorkbench('e2e-flow4')

    // Click "浏览器" top-mode button in the real UI
    await waitUntil(
      () =>
        frame.executeJavaScript(`(() => {
          const btn = Array.from(document.querySelectorAll('.vs-island-seg')).find(b => (b.textContent || '').includes('浏览器'));
          if (!btn) return false;
          btn.click();
          return true;
        })()`),
      15_000,
    )
    // Wait for browser view and click "存图入素材池"
    await waitUntil(
      () =>
        frame.executeJavaScript(`(() => {
          const btn = Array.from(document.querySelectorAll('.vs-browser-bar button')).find(b => (b.textContent || '').includes('存图入素材池'));
          if (!btn || btn.disabled) return false;
          btn.click();
          return true;
        })()`),
      15_000,
    )

    // Wait for durable still asset AND preserved annotation capsule in SQLite
    const f4Detail = await waitUntil(async () => {
      const detail = await callMcpTool('video_workspace', { action: 'get_project', projectId: 'e2e-flow4' })
      return detail.assets.some(a => a.role === 'still') ? detail : null
    }, 20_000, 200)
    const f4StillAsset = f4Detail.assets.find(a => a.role === 'still')
    const f4Capsules = await callMcpTool('video_workspace', { action: 'list_capsules', projectId: 'e2e-flow4', status: 'draft' })
    assert.equal(f4StillAsset.width, 320)
    assert.equal(f4StillAsset.height, 180)
    assert.ok(f4Capsules.length >= 1, 'Original browser annotation capsule must be preserved')

    // Destroy iframe and mount a BRAND-NEW workbench instance to prove persistence across reopen
    frame = await mountWorkbench('e2e-flow4')
    const stillPoolState = await waitUntil(
      () =>
        frame.executeJavaScript(`(() => {
          const item = document.querySelector('.vs-pool-item[data-role="still"]');
          const img = item?.querySelector('img.vs-pool-thumb-img');
          const capsules = document.querySelectorAll('.vs-capsule-chip').length;
          if (!item || !img || !img.complete || img.naturalWidth === 0 || capsules < 1) return null;
          return { assetId: item.getAttribute('data-asset-id'), natW: img.naturalWidth, natH: img.naturalHeight, capsules };
        })()`),
      15_000,
      200,
    )
    assert.equal(stillPoolState.assetId, f4StillAsset.assetId)
    assert.equal(stillPoolState.natW, 320)
    assert.equal(stillPoolState.natH, 180)

    // Double-click the persisted still image in the pool to add it to the timeline
    await frame.executeJavaScript(`(() => {
      const item = document.querySelector('.vs-pool-item[data-role="still"]');
      item.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    })()`)

    // Wait for Monitor canvas to render vivid magenta pixels from the still image
    const monitorRgb = await waitUntil(
      () =>
        frame.executeJavaScript(`(() => {
          const canvas = document.querySelector('.vs-monitor-canvas-host canvas');
          if (!canvas || canvas.width < 10 || canvas.height < 10) return null;
          const ctx = canvas.getContext('2d');
          if (!ctx) return null;
          const data = ctx.getImageData(Math.floor(canvas.width / 2), Math.floor(canvas.height / 2), 1, 1).data;
          if (data[0] > 200 && data[1] < 50 && data[2] > 160) {
            return { r: data[0], g: data[1], b: data[2], a: data[3] };
          }
          return null;
        })()`),
      15_000,
      200,
    )

    // Export MP4 and verify vivid magenta frame in exported MP4
    const f4ExportJob = await callMcpTool('video_deliver', {
      action: 'start_mp4_export_job',
      projectId: 'e2e-flow4',
      title: 'e2e-flow4-still-export',
    })
    const doneF4 = await waitForMcpJob('e2e-flow4', f4ExportJob.jobId, 60_000)
    const f4OutputMp4 = doneF4.result.artifact.path
    const exportRgb = execFileSync(
      tools.ffmpegPath,
      ['-v', 'error', '-ss', '0.8', '-i', f4OutputMp4, '-vf', 'crop=16:16:64:32,scale=1:1', '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'],
      { windowsHide: true },
    )
    const [er, eg, eb] = [exportRgb[0], exportRgb[1], exportRgb[2]]
    assert.ok(er > 200 && eg < 50 && eb > 160, `Expected magenta frame in Flow 4 exported MP4, got RGB=(${er},${eg},${eb})`)
    console.log(
      `[Flow 4 PASS] stillAsset=${f4StillAsset.assetId} (${stillPoolState.natW}x${stillPoolState.natH}), capsules=${stillPoolState.capsules}, monitorRGB=(${monitorRgb.r},${monitorRgb.g},${monitorRgb.b}), exportedMp4RGB=(${er},${eg},${eb})`,
    )

    console.log('\nALL_4_WORKBENCH_FLOWS_VERIFIED_FROM_BUILT_ZIP')
  } finally {
    if (win && !win.isDestroyed()) win.destroy()
    if (mcpClient) await mcpClient.close().catch(() => undefined)
    if (!keepTmp) {
      await rm(tmpDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 }).catch(() => undefined)
      await rm(electronUserDataDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 }).catch(() => undefined)
    } else {
      console.log(`[keep-tmp] Preserved ${tmpDir}`)
    }
  }
}

app.on('window-all-closed', event => {
  event.preventDefault()
})

app.whenReady().then(async () => {
  try {
    await run()
    app.exit(0)
  } catch (error) {
    console.error('E2E_VERIFY_FAILED:', error)
    app.exit(1)
  }
})
