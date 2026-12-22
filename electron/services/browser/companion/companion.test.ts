// SPDX-License-Identifier: MPL-2.0
import { spawn, spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { browserPageKey, readBrowserPageTarget } from '@shared/browser/browserPresentation'
import { readCredentialBrowserTarget } from '@shared/contracts/credentialImport'
import { MessageAssembler, splitMessage, maxFrameBytes, maxMessageBytes } from '../../../../plugins/browser-control/companion-extension/chunks.mjs'
import { MessageAssembler as HostMessageAssembler, splitMessage as hostSplitMessage } from './companion-chunks'
import { COMPANION_PUBLIC_KEY_BASE64, deriveCompanionExtensionId, extensionId, frameBytes, frameDecoder, handshakeProof, nativeHostName, record, tokenMatches, validateOrigin } from './companion-protocol'
import { CompanionBridge, type CompanionPeer } from './companion-bridge'
import { localPath, secureDirectory } from './companion-paths'
import { readProfile } from './companion-profile'
import { CompanionRegistry } from './companion-registry'
import { CompanionService } from './companion-service'
import { CompanionTabTransport } from './companion-tab-transport'

describe('companion protocol, packaging and chunk framing', () => {
  const bundle = path.resolve('build/plugins/browser-control')

  it('ships an unpackable MV3 package with the same public identity and hashed resources', () => {
    const source = JSON.parse(fs.readFileSync('plugins/browser-control/companion-extension/manifest.json', 'utf8'))
    const extension = path.join(bundle, 'companion-extension')
    const manifest = JSON.parse(fs.readFileSync(path.join(extension, 'manifest.json'), 'utf8'))
    expect(manifest).toEqual(source)
    expect(manifest).toMatchObject({ manifest_version: 3, permissions: ['nativeMessaging', 'tabs', 'debugger', 'storage'], background: { service_worker: 'worker.js', type: 'module' }, action: { default_popup: 'popup.html' } })
    expect(manifest.content_scripts).toBeUndefined()
    expect(manifest.key).toBe(COMPANION_PUBLIC_KEY_BASE64)
    expect(deriveCompanionExtensionId(manifest.key)).toBe(extensionId)
    expect(extensionId).toBe('jojboemgiaciopjhfckcifdkmlbifpac')
    expect(extensionId).toMatch(/^[a-p]{32}$/u)
    const hashes = JSON.parse(fs.readFileSync(path.join(bundle, '.hbs/integrity.json'), 'utf8')).files
    for (const size of [16, 48, 128]) {
      const bytes = fs.readFileSync(path.join(extension, manifest.icons[size]))
      expect(bytes.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a')
      expect([bytes.readUInt32BE(16), bytes.readUInt32BE(20)]).toEqual([size, size])
      expect(manifest.action.default_icon[size]).toBe(manifest.icons[size])
    }
    for (const file of ['manifest.json', 'icons/icon-16.png', 'icons/icon-48.png', 'icons/icon-128.png', 'popup.html', 'popup.js', 'popup.css', 'worker.js', 'chunks.mjs']) {
      const bytes = fs.readFileSync(path.join(extension, file))
      expect(hashes['companion-extension/' + file]).toBe(createHash('sha256').update(bytes).digest('hex'))
      if (file.endsWith('js')) expect(bytes.toString()).not.toMatch(/\beval\s*\(|new\s+Function\s*\(/u)
    }
    expect(fs.readFileSync(path.join(extension, 'popup.html'), 'utf8')).not.toMatch(/<script(?![^>]*\bsrc=)|\son\w+=/iu)
  })

  it('round-trips large UTF-8 messages over fragmented and coalesced little-endian frames', () => {
    const message = { kind: 'result', data: '页面📷"'.repeat(240000) }
    const packets = [...splitMessage(message)].map(frameBytes)
    expect(packets.length).toBeGreaterThan(3)
    expect(packets.every(frame => frame.readUInt32LE(0) === frame.length - 4 && frame.length < maxFrameBytes)).toBe(true)
    const assembler = new HostMessageAssembler(), complete: unknown[] = []
    const decode = frameDecoder(frame => { const value = assembler.accept(frame); if (value !== undefined) complete.push(value) })
    const bytes = Buffer.concat(packets)
    decode(bytes.subarray(0, 1)); decode(bytes.subarray(1, 3)); decode(bytes.subarray(3, 4100)); decode(bytes.subarray(4100))
    expect(complete).toEqual([message])
    assembler.close()

    const hostPackets = [...hostSplitMessage(message)].map(frameBytes)
    const extAssembler = new MessageAssembler(), extComplete: unknown[] = []
    const extDecode = frameDecoder(frame => { const value = extAssembler.accept(frame); if (value !== undefined) extComplete.push(value) })
    extDecode(Buffer.concat(hostPackets))
    expect(extComplete).toEqual([message])
    extAssembler.close()
  })

  it('rejects bad lengths, oversized messages, duplicate parts and expired assemblies', () => {
    expect(() => frameDecoder(() => {})(Buffer.from([0xff, 0xff, 0xff, 0xff]))).toThrow('frame_size')
    expect(() => [...splitMessage({ text: 'a'.repeat(maxMessageBytes) })]).toThrow('too_large')
    expect(() => [...hostSplitMessage({ text: 'a'.repeat(maxMessageBytes) })]).toThrow('too_large')
    const parts = [...splitMessage({ text: 'x'.repeat(maxFrameBytes) })]
    vi.useFakeTimers()
    try {
      for (const assembler of [new MessageAssembler(), new HostMessageAssembler()]) {
        assembler.accept(parts[0])
        expect(() => assembler.accept(parts[0])).toThrow('chunk_order')
        assembler.accept(parts[0]); vi.advanceTimersByTime(30001)
        expect(() => assembler.accept(parts[1])).toThrow('chunk_order')
        expect(() => assembler.accept({ ...parts[0], total: 9999999 })).toThrow('chunk_invalid')
        assembler.close()
      }
    } finally { vi.useRealTimers() }
  })

  it('pins complete origins and compares exactly 256-bit tokens', () => {
    const extra = 'a'.repeat(32), token = '12'.repeat(32)
    expect(() => validateOrigin('chrome-extension://' + extra + '/', [])).toThrow()
    expect(() => validateOrigin('chrome-extension://' + extra + '/', [extra])).not.toThrow()
    expect(() => validateOrigin('chrome-extension://' + extensionId + '/path', [])).toThrow()
    expect(tokenMatches(token, token)).toBe(true)
    expect(tokenMatches('00'.repeat(32), token)).toBe(false)
    expect(tokenMatches(token + 'ff', token)).toBe(false)
  })

  it('keeps page identities distinct and rejects mixed and invalid targets at both boundaries', () => {
    const t = { engine: 'companion', tabId: '2', profileId: 'p' } as const
    expect(readBrowserPageTarget(t)).toEqual(t)
    expect(readCredentialBrowserTarget(t)).toEqual(t)
    expect(browserPageKey(t)).not.toBe(browserPageKey({ ...t, profileId: 'other' }))
    for (const raw of [{ ...t, tabId: '' }, { ...t, profileId: 'bad\0' }, { ...t, sessionId: 's' }, { ...t, engine: 'embedded' }]) {
      expect(() => readBrowserPageTarget(raw)).toThrow()
      expect(() => readCredentialBrowserTarget(raw)).toThrow()
    }
  })
})

describe('CompanionRegistry, native host bridge and security hardening', () => {
  const parent = path.resolve('.tmp/test-artifacts')
  let root: string

  beforeEach(() => {
    fs.mkdirSync(parent, { recursive: true })
    root = fs.mkdtempSync(path.join(parent, 'companion-test-'))
  })

  afterEach(() => {
    if (path.dirname(root) === parent) fs.rmSync(root, { recursive: true, force: true })
  })

  function fixture(platform: NodeJS.Platform) {
    const keys = new Map<string, string>([['sibling', 'third-party']])
    const reg = vi.fn((op: 'get' | 'set' | 'delete', key: string, file: string) => {
      if (op === 'set') keys.set(key, file)
      if (op === 'delete') keys.delete(key)
      return keys.get(key)
    })
    const registry = new CompanionRegistry({
      platform, base: path.join(root, 'base'), home: path.join(root, 'home'), bundle: path.resolve('build/plugins/browser-control'),
      executable: process.execPath, browserLocations: {}, secure: dir => fs.mkdirSync(dir, { recursive: true }), registry: reg,
    })
    return { registry, reg, keys }
  }

  it.each(['win32', 'darwin', 'linux'] as const)('installs, diagnoses, repairs and removes only selected user entries on %s', platform => {
    const { registry, keys, reg } = fixture(platform)
    expect(registry.status('chrome')).toBe('missing')
    registry.install(['chrome', 'edge'])
    for (const b of ['chrome', 'edge'] as const) expect(registry.status(b)).toBe('registered')
    const file = path.join(registry.extensionDir, 'manifest.json')
    const modified = fs.statSync(file).mtimeMs
    registry.exportExtension()
    expect(fs.statSync(file).mtimeMs).toBe(modified)
    fs.unlinkSync(path.join(registry.root, 'companion-native-host.cjs'))
    expect(registry.status('edge')).toBe('broken')
    registry.install(['edge'])
    expect(registry.status('chrome')).toBe('registered')
    if (platform === 'win32') expect([...keys.keys()].filter(k => k !== 'sibling')).toEqual([
      'HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\' + nativeHostName,
      'HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\' + nativeHostName,
    ])
    else expect(reg).not.toHaveBeenCalled()
    registry.uninstall(['chrome'])
    expect(registry.status('edge')).toBe('registered')
    registry.uninstall(['edge']); registry.cleanRuntime()
    expect(keys.get('sibling')).toBe('third-party')
    expect(fs.existsSync(registry.root)).toBe(false)
  })

  it('rejects UNC and redirected ancestors before accessing native configuration', () => {
    expect(() => localPath('\\\\server\\share\\endpoint')).toThrow()
    const link = path.join(root, 'link')
    const target = path.join(root, 'actual'); fs.mkdirSync(target)
    fs.symlinkSync(target, link, 'junction')
    try { expect(() => localPath(path.join(link, 'endpoint'))).toThrow('redirected') }
    finally { fs.unlinkSync(link) }
  })

  it('hardens directory permissions idempotently without elevated privileges', () => {
    const dir = path.join(root, 'real-secured-dir')
    expect(() => secureDirectory(dir)).not.toThrow()
    expect(() => secureDirectory(dir)).not.toThrow()
    expect(fs.statSync(dir).isDirectory()).toBe(true)
    if (process.platform === 'win32') {
      const check = spawnSync(path.join(process.env.SystemRoot!, 'System32/cacls.exe'), [dir, '/S'], { encoding: 'utf8', windowsHide: true })
      expect(check.status).toBe(0)
      expect(check.stdout).toContain('D:P')
    }
  })

  it('runs the independent stdio entry with no GUI and emits host_offline on a missing endpoint', () => {
    const { registry } = fixture('linux'); registry.install(['chrome'])
    const launch = (id: string, extraArgs: string[] = []) => spawnSync(process.execPath, [path.join(registry.root, 'companion-native-host.cjs'), ...extraArgs, 'chrome-extension://' + id + '/'], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true })
    expect(launch('b'.repeat(32)).status).not.toBe(0)
    const result = launch(extensionId)
    expect(result.status).toBe(0)
    const frames: unknown[] = []
    frameDecoder(frame => frames.push(frame))(result.stdout)
    expect(frames).toEqual([{ kind: 'host_offline' }])
    const withSwitchFirst = launch(extensionId, ['--parent-window=0'])
    expect(withSwitchFirst.status).toBe(0)
    const switchFrames: unknown[] = []
    frameDecoder(frame => switchFrames.push(frame))(withSwitchFirst.stdout)
    expect(switchFrames).toEqual([{ kind: 'host_offline' }])
    fs.unlinkSync(path.join(registry.root, 'trusted.json'))
    expect(launch(extensionId).stdout).toEqual(result.stdout)
    expect(launch('b'.repeat(32)).status).not.toBe(0)
  })

  it('relays a multi-frame request and response through the packaged stdio process', async () => {
    const { registry } = fixture('linux'); registry.install(['edge'])
    let accept!: (peer: CompanionPeer) => void
    const connected = new Promise<CompanionPeer>(resolve => { accept = resolve })
    const bridge = new CompanionBridge(registry, (peer, message) => { if (message.kind === 'profile') accept(peer) }, () => {})
    await bridge.start()
    const child = spawn(process.execPath, [path.join(registry.root, 'companion-native-host.cjs'), 'chrome-extension://' + extensionId + '/'], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] })
    const exited = once(child, 'exit')
    const assembly = new MessageAssembler(), payload = '模拟画面'.repeat(160000)
    const decode = frameDecoder(frame => {
      const message = assembly.accept(frame)
      if (!message) return
      const row = message as Record<string, unknown>
      if (row.kind === 'ready') child.stdin.write(frameBytes({ kind: 'profile' }))
      else if (row.kind === 'request') {
        for (const part of splitMessage({ kind: 'result', id: row.id, value: { image: row.image } })) child.stdin.write(frameBytes(part))
      }
    })
    child.stdout.on('data', decode)
    try {
      const peer = await connected
      expect(await peer.request('echo', { image: payload })).toEqual({ image: payload })
      child.stdin.end()
      expect((await exited)[0]).toBe(0)
    } finally { assembly.close(); child.kill(); bridge.stop() }
  })

  it('withholds browser input when another process responds on a stale loopback port', async () => {
    const { registry } = fixture('linux'); registry.install(['edge'])
    const frames: unknown[] = []
    const impostor = net.createServer(socket => {
      socket.on('data', frameDecoder(frame => { frames.push(frame); socket.end(frameBytes({ kind: 'authenticated', proof: '00'.repeat(32) })) }))
      socket.write(frameBytes({ kind: 'challenge', challenge: '55'.repeat(32), protocolVersion: 1 }))
    })
    impostor.listen(0, '127.0.0.1')
    await once(impostor, 'listening')
    const token = '11'.repeat(32)
    registry.writeEndpoint({ transport: 'loopback', endpoint: (impostor.address() as net.AddressInfo).port, token, protocolVersion: 1 })
    try {
      const native = spawn(process.execPath, [path.join(registry.root, 'companion-native-host.cjs'), 'chrome-extension://' + extensionId + '/'], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true })
      const messages: unknown[] = []
      native.stdout.on('data', frameDecoder(msg => messages.push(msg)))
      native.stdin.write(frameBytes({ kind: 'profile', title: 'private page' }))
      expect((await once(native, 'close'))[0]).toBe(0)
      expect(messages).toEqual([{ kind: 'host_offline' }])
      expect(frames).toHaveLength(1)
      expect(JSON.stringify(frames)).not.toContain(token)
      expect(JSON.stringify(frames)).not.toContain('private page')
    } finally { impostor.close() }
  })

  it('authenticates a live loopback socket before accepting an extension profile', async () => {
    const { registry } = fixture('linux'); registry.install(['chrome'])
    const message = vi.fn(), bridge = new CompanionBridge(registry, message, () => {})
    await bridge.start()
    try {
      const endpoint = JSON.parse(fs.readFileSync(path.join(registry.root, 'bridge-endpoint.json'), 'utf8'))
      for (const [id, token, valid] of [[extensionId, 'ff'.repeat(32), false], ['b'.repeat(32), endpoint.token, false], [extensionId, endpoint.token, true]] as const) {
        const socket = net.createConnection(endpoint.endpoint, '127.0.0.1')
        const done = once(socket, 'close')
        const received: unknown[] = []
        socket.on('data', frameDecoder(frame => {
          const row = record(frame)
          if (row.kind === 'challenge') {
            const origin = 'chrome-extension://' + id + '/', nonce = 'aa'.repeat(32)
            const proof = handshakeProof(token, 'native', origin, row.challenge, nonce)
            socket.write(Buffer.concat([frameBytes({ kind: 'authenticate', protocolVersion: 1, origin, nonce, proof }), frameBytes({ kind: 'profile' })]))
          } else { received.push(row); socket.end() }
        }))
        await done
        expect(received).toEqual(valid ? [{ kind: 'authenticated', proof: expect.stringMatching(/^[0-9a-f]{64}$/u) }] : [])
      }
      expect(message).toHaveBeenCalledTimes(1)
    } finally { bridge.stop() }
    expect(fs.existsSync(path.join(registry.root, 'bridge-endpoint.json'))).toBe(false)
  })

  it('replaces the installed Electron launcher with a validated external Node on development startup', async () => {
    const { registry: packaged } = fixture(process.platform)
    packaged.install(['chrome'])
    const launcher = path.join(packaged.root, process.platform === 'win32' ? 'launch.cmd' : 'launch.sh')
    expect(fs.readFileSync(launcher, 'utf8')).toContain('ELECTRON_RUN_AS_NODE=1')
    const development = new CompanionRegistry({ ...packaged.env, developmentAppPath: root })
    expect(development.status('chrome')).toBe('broken')
    const service = new CompanionService(development, () => {}, async () => {})
    try {
      await service.start()
      expect(development.status('chrome')).toBe('registered')
      expect(fs.readFileSync(launcher, 'utf8')).not.toContain('ELECTRON_RUN_AS_NODE')
      expect(fs.readFileSync(launcher, 'utf8')).toContain('companion-native-host.cjs')
    } finally { service.close() }
  })

  it('falls back to the Electron launcher when the only Node candidate resolves into node_modules', () => {
    const { registry } = fixture(process.platform)
    const modules = path.join(root, 'node_modules/runtime')
    const link = path.join(root, 'linked-runtime')
    fs.mkdirSync(modules, { recursive: true })
    const name = process.platform === 'win32' ? 'node.exe' : 'node'
    fs.writeFileSync(path.join(modules, name), '')
    fs.symlinkSync(modules, link, 'junction')
    vi.stubEnv('npm_node_execpath', path.join(link, name))
    vi.stubEnv('PATH', link)
    try {
      const development = new CompanionRegistry({ ...registry.env, developmentAppPath: root })
      development.install(['chrome'])
      const file = path.join(registry.root, process.platform === 'win32' ? 'launch.cmd' : 'launch.sh')
      expect(fs.readFileSync(file, 'utf8')).toContain('ELECTRON_RUN_AS_NODE=1')
    } finally { vi.unstubAllEnvs() }
  })
})

describe('CompanionService, tab transport and MV3 extension worker', () => {
  it('reuses only the owning turn and document, revokes idle input, and drains release before a new attach', async () => {
    const base = path.resolve('.tmp/test-artifacts', randomUUID())
    const registry = new CompanionRegistry({ base, home: base, bundle: base, platform: process.platform, executable: process.execPath })
    vi.spyOn(registry, 'statusAsync').mockResolvedValue('registered')
    vi.spyOn(registry, 'detected').mockReturnValue(true)
    const target = { engine: 'companion', tabId: '7', profileId: 'profile' } as const
    const events: string[] = []
    const peer = { close: vi.fn(), async request(action: string) {
      events.push(action)
      if (action === 'release') {
        await Promise.resolve()
        events.push('detached')
      }
      return action === 'attach' ? { targetId: 'page' } : {}
    } } as unknown as CompanionPeer
    let current!: () => void
    let started = 0
    const service = new CompanionService(registry, () => {}, async () => {}, host => {
      const transport = host.createTransport(host.assertCurrent)
      current = host.assertCurrent
      let attached = false
      return {
        async run(input) {
          host.assertCurrent()
          if (!attached) { await transport.start(); attached = true }
          await transport.focus(true)
          started++
          return { action: input.action, ok: true, executed: true, outcome: 'completed', currentUrl: host.publicUrl() }
        },
        close: () => transport.close(), isBusy: () => false, isClosed: () => transport.isClosed(), documentChanged: () => {},
      }
    })
    const profile = (documentRevision: number) => service.receive(peer, {
      kind: 'profile', profileId: target.profileId, profileName: 'Default', browser: 'chrome', allowNewTabs: false,
      tabs: [{ tabId: target.tabId, active: true, managed: true, windowId: 1, url: 'https://example.test/', title: 'Page', phase: 'waiting', documentRevision }],
    })
    const run = (turnId: string, assertCurrent = () => {}) => service.perform(target, { action: 'snapshot' }, assertCurrent,
      async () => {}, { sessionId: 's', turnId, callId: randomUUID() })
    try {
      await service.start()
      profile(1)
      let expired = false
      await run('one', () => { if (expired) throw new Error('old grant reused') })
      expired = true
      expect(() => current()).toThrow('browser_control_ended')
      await run('one')
      expect(events).toEqual(['attach', 'cdp', 'cdp'])
      await run('two')
      expect(events.slice(-4)).toEqual(['release', 'detached', 'attach', 'cdp'])
      service.finishTurn('s', 'one')
      expect(events.at(-1)).toBe('cdp')
      const abort = new AbortController()
      const navigation = service.navigate(target, 'reload', undefined, () => abort.signal.throwIfAborted())
      abort.abort(new Error('expired while detaching'))
      await expect(navigation).rejects.toThrow('expired while detaching')
      expect(events).not.toContain('navigate')
      await run('two')
      profile(2)
      await run('two')
      expect(events.slice(-4)).toEqual(['release', 'detached', 'attach', 'cdp'])
      service.receive(peer, { kind: 'tab_detached', tabId: '7', phase: 'human' })
      await expect(run('two')).rejects.toThrow('browser_user_takeover')
      expect(started).toBe(5)
      expect(events.filter(e => e === 'release')).toHaveLength(4)
    } finally { service.close() }
  })

  it.each(['chrome', 'edge'])('borrows only the running %s operation for a chat thumbnail without attaching a second debugger', async browser => {
    const base = path.resolve('.tmp/test-artifacts', randomUUID())
    const registry = new CompanionRegistry({ base, home: base, bundle: base, platform: process.platform, executable: process.execPath })
    vi.spyOn(registry, 'statusAsync').mockResolvedValue('registered')
    vi.spyOn(registry, 'detected').mockReturnValue(true)
    const target = { engine: 'companion', tabId: '7', profileId: 'profile' } as const
    const owner = { sessionId: 'session', turnId: 'turn', callId: 'call' }
    const data = Buffer.from('89504e470d0a1a0a0000000d494844520000032000000258', 'hex').toString('base64')
    const request = vi.fn<CompanionPeer['request']>(async action =>
      action === 'attach' ? { targetId: 'page' } : action === 'cdp' ? { data } : {})
    const peer = { request, close: vi.fn() }
    const service = new CompanionService(registry, () => {}, async () => {}, host => {
      const transport = host.createTransport(host.assertCurrent)
      return {
        async run(input) {
          await transport.start()
          const preview = await service.activityFrame(target)
          expect(preview).toMatchObject({ target, width: 800, height: 600, documentRevision: 1 })
          return { action: input.action, ok: true, executed: true, currentUrl: host.publicUrl() }
        },
        close: () => transport.close(),
        isBusy: () => true,
        isClosed: () => false,
        documentChanged: () => {},
      }
    })
    try {
      await service.start()
      service.receive(peer, {
        kind: 'profile', profileId: target.profileId, profileName: 'Default', browser, allowNewTabs: false,
        tabs: [{ tabId: target.tabId, active: true, managed: true, windowId: 1, url: 'https://example.test', title: 'Page', phase: 'waiting', documentRevision: 1 }],
      })
      expect(await service.activityFrame(target)).toBeNull()
      await service.perform(target, { action: 'snapshot' }, () => {}, async () => {}, owner)
      expect(await service.activityFrame(target)).toBeNull()
      expect(request.mock.calls.map(([action]) => action)).toEqual(['attach', 'cdp', 'release'])
      expect(request.mock.calls[1]![1]).toMatchObject({ method: 'Page.captureScreenshot', leaseId: request.mock.calls[0]![1]!.leaseId })
    } finally { service.close() }
  })

  it('denies foreign sessions, storage, raw browser operations and non-web navigation before forwarding', async () => {
    const request = vi.fn(async () => ({ targetId: 'current-target' }))
    const profile = readProfile({ profileId: 'p', profileName: 'Test', browser: 'edge', allowNewTabs: false, tabs: [{ tabId: '1', url: 'https://example.org', title: 'Test', documentRevision: 0, managed: false, active: true, phase: 'waiting', windowId: 1 }] })
    const transport = new CompanionTabTransport(() => profile.tabs[0], { request, subscribe: () => () => {} }, () => {})
    await transport.start()
    const call = (method: string, sessionId?: string, params: object = {}) => new Promise<Record<string, unknown>>(resolve => {
      transport.onmessage = msg => { if ('id' in msg) resolve(msg as Record<string, unknown>) }
      transport.send({ id: 1, method, sessionId, params })
    })
    expect(await call('Browser.getVersion')).toHaveProperty('result.protocolVersion', '1.3')
    for (const method of ['Storage.getCookies', 'Network.getAllCookies', 'Network.getCookies', 'Page.setDownloadBehavior', 'Page.close', 'Browser.close', 'Target.attachToTarget']) {
      expect(await call(method, '1')).toHaveProperty('error')
    }
    expect(await call('DOM.enable', 'other')).toHaveProperty('error')
    for (const url of ['chrome://settings', 'edge://settings', 'file:///test', 'javascript:void(0)', 'data:text/plain,x', 'chrome-extension://other/']) expect(await call('Page.navigate', '1', { url })).toHaveProperty('error')
    expect(request).toHaveBeenCalledTimes(1)
    expect(await call('DOM.enable', '1')).toHaveProperty('result')
    await transport.close()
    expect(request).toHaveBeenLastCalledWith('release')
  })

  it('reports only explicitly granted web tabs, restores session grants and releases the debugger on native takeover', async () => {
    function event<T extends unknown[]>() {
      const listeners: ((...args: T) => unknown)[] = []
      return { addListener: (fn: (...args: T) => unknown) => listeners.push(fn), emit: (...args: T) => listeners.forEach(fn => fn(...args)) }
    }
    const built = await build({ entryPoints: ['plugins/browser-control/companion-extension/worker.js'], write: false, bundle: true, format: 'iife', platform: 'browser' })
    const session: Record<string, unknown> = {}, local: Record<string, unknown> = {}
    const storage = (bag: Record<string, unknown>) => ({ get: async () => structuredClone(bag), set: async (value: object) => Object.assign(bag, structuredClone(value)) })
    const metadata = { id: 7, url: 'https://example.org/', title: 'Granted', windowId: 2, active: true }
    async function wake() {
      const post = vi.fn(), attach = vi.fn(), detach = vi.fn()
      const link = { onDisconnect: event(), onMessage: event<[unknown]>(), postMessage: post, disconnect: vi.fn() }
      const messages = event<[unknown, object, (state: Record<string, unknown>) => void]>()
      const onDetach = event<[object]>(), onRemoved = event<[number]>()
      const runtime = { onInstalled: event(), onMessage: messages, id: 'self', getURL: () => 'self/popup.html', connectNative: vi.fn(() => link) }
      const chrome = {
        runtime, storage: { session: storage(session), local: storage(local) },
        tabs: { query: async () => [metadata], get: async (id: number) => ({ ...metadata, id }), create: async () => ({ ...metadata, id: 9 }), onRemoved, onUpdated: event(), onActivated: event() },
        debugger: { onDetach, onEvent: event(), attach, detach, sendCommand: async () => ({ targetInfo: { targetId: 't' } }) },
      }
      runInNewContext(built.outputFiles[0].text, { chrome, URL, TextEncoder, TextDecoder, crypto, atob, btoa, setTimeout, clearTimeout, navigator: { userAgent: 'Edg/100' } })
      await vi.waitFor(() => expect(runtime.connectNative).toHaveBeenCalledOnce())
      const popup = (action: string, value?: boolean, explicitTabId = 7) => new Promise<Record<string, unknown>>(resolve => messages.emit({ action, value, tabId: explicitTabId }, { id: 'self', url: 'self/popup.html' }, resolve))
      link.onMessage.emit({ kind: 'ready' })
      await popup('status')
      const profiles = () => post.mock.calls.map(args => args[0]).filter(msg => msg.kind === 'profile')
      return { link, post, profiles, popup, attach, detach, onRemoved, onDetach, runtime }
    }
    const first = await wake()
    expect(first.profiles().at(-1).tabs).toEqual([])
    expect(first.attach).not.toHaveBeenCalled()
    const grantedReply = await first.popup('grant', true)
    expect(grantedReply).toMatchObject({ activeUrl: 'https://example.org/', activeTitle: 'Granted', count: 1 })
    expect(grantedReply.grantedTabs).toEqual([expect.objectContaining({ tabId: 7, title: 'Granted', url: 'https://example.org/', active: true })])
    expect(first.profiles().at(-1).tabs).toMatchObject([{ tabId: '7', title: 'Granted', managed: false }])
    const next = await wake()
    expect(next.profiles().at(-1).tabs).toHaveLength(1)
    const command = async (id: string, action: string, rest = {}) => {
      next.link.onMessage.emit({ kind: 'request', id, action, leaseId: 'lease', tabId: '7', documentRevision: 0, ...rest })
      await vi.waitFor(() => expect(next.post.mock.calls.some(args => args[0].id === id)).toBe(true))
      return next.post.mock.calls.find(args => args[0].id === id)![0]
    }
    expect((await command('bad', 'attach', { tabId: '8' })).error).toMatch(/not_authorized/u)
    await command('attach', 'attach')
    expect(next.attach).toHaveBeenCalledWith({ tabId: 7 }, '1.3')
    next.onDetach.emit({ tabId: 7 })
    expect((await command('denied', 'attach')).error).toBe('browser_user_takeover')
    expect(next.post.mock.calls).toContainEqual([{ kind: 'tab_detached', phase: 'human', tabId: '7' }])
    expect((await command('no-create', 'create', { url: metadata.url })).error).toBe('companion_new_tab_denied')
    await next.popup('allow_new', true)
    expect(local.allowNewTabs).toBe(true)
    expect((await command('create', 'create', { url: metadata.url })).value).toEqual({ tabId: '9' })
    expect(next.profiles().at(-1).tabs).toContainEqual(expect.objectContaining({ tabId: '9', managed: true }))
    const revokedOther = await next.popup('grant', false, 9)
    expect(revokedOther.count).toBe(1)
    expect(revokedOther.grantedTabs).toEqual([expect.objectContaining({ tabId: 7 })])
    next.onRemoved.emit(7)
    expect((await next.popup('status')).count).toBe(0)
    expect(next.profiles().at(-1).tabs).toEqual([])
    next.link.onDisconnect.emit()
    await next.popup('status')
    expect(next.runtime.connectNative).toHaveBeenCalledTimes(2)
    await next.popup('disconnect')
    expect(local).toMatchObject({ enabled: false, allowNewTabs: false })
  })
})
