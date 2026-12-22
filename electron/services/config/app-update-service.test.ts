// SPDX-License-Identifier: MPL-2.0

import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { EventEmitter } from 'node:events'
import type { UpdateCheckResult, UpdateInfo } from 'electron-updater'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AppShutdownCoordinator } from './app-shutdown-coordinator'
import { AppUpdateService, type AppUpdaterDriver, type AppUpdateServiceOptions } from './app-update-service'
import { windowsUpdatePayload } from './windows-update-manifest.mts'

class FakeUpdaterDriver extends EventEmitter implements AppUpdaterDriver {
  isUpdateSupported: AppUpdaterDriver['isUpdateSupported'] = () => true
  autoDownload = false
  autoInstallOnAppQuit = true
  autoRunAppAfterInstall = false
  allowPrerelease = false
  disableWebInstaller = false
  forceDevUpdateConfig = false
  logger: AppUpdaterDriver['logger'] = null

  readonly setFeedURL = vi.fn()
  readonly checkForUpdates = vi.fn(async (): Promise<UpdateCheckResult | null> => null)
  readonly downloadUpdate = vi.fn(async () => [] as string[])
  readonly install = vi.fn(() => true)
  readonly quitAndInstall = vi.fn()

  offer(info: UpdateInfo, available = true) {
    this.checkForUpdates.mockImplementationOnce(async () => {
      expect(this.autoDownload).toBe(false)
      this.emit('checking-for-update')
      if (available) await this.isUpdateSupported(info)
      this.emit(available ? 'update-available' : 'update-not-available', info)
      return { isUpdateAvailable: available, versionInfo: info, updateInfo: info }
    })
  }
}

function releaseInfo(version: string): UpdateInfo {
  const path = 'HongBaoShu-Setup-' + version + '.exe'
  const sha512 = createHash('sha512').update(version).digest('base64')
  return { version, path, sha512, files: [{ url: path, sha512, size: 9 }], releaseDate: '2026-12-16T00:00:00.000Z' }
}

describe('AppShutdownCoordinator', () => {
  const release: Array<() => void> = []
  afterEach(() => {
    for (const dispose of release.splice(0)) dispose()
    vi.useRealTimers()
  })

  function fixture() {
    vi.useFakeTimers()
    const state = { ids: ['A', 'B'], approvals: 0, version: 'v2' as string | null }
    const ports = {
      activity: vi.fn(() => state), downloadedVersion: () => state.version,
      recheckUpdate: vi.fn(async () => true),
      updateError: (reason: string) => reason,
      changed: vi.fn(), commit: vi.fn(() => true), resumeEditing: vi.fn(), saveDrafts: vi.fn(async () => {}),
    }
    const shutdown = new AppShutdownCoordinator(ports)
    release.push(() => shutdown.dispose())
    const act = (action: Parameters<typeof shutdown.action>[0]) => shutdown.action(action, shutdown.getState().revision)
    return { shutdown, state, act, ...ports }
  }

  it('keeps a single revocable plan across entry points, including approval and new work', async () => {
    const { shutdown, state, act, commit, saveDrafts } = fixture()
    state.approvals = 1
    expect(shutdown.request('update')).toMatchObject({ phase: 'confirm', taskCount: 2, approvals: 1 })
    const queued = act('after-tasks')
    state.ids.push('C')
    await vi.advanceTimersByTimeAsync(1000)
    expect(shutdown.getState()).toMatchObject({ phase: 'waiting', taskCount: 3 })
    expect(shutdown.action('cancel', queued.revision).phase).toBe('idle')
    shutdown.request('update')
    act('after-tasks')
    expect(shutdown.request('quit')).toMatchObject({ phase: 'confirm', intent: 'update' })
    act('after-tasks')
    expect(act('change').phase).toBe('confirm')
    expect(shutdown.action('cancel', queued.revision).phase).toBe('confirm')
    expect(saveDrafts).not.toHaveBeenCalled()
    act('after-tasks')
    state.ids = []
    state.approvals = 0
    await vi.advanceTimersByTimeAsync(2000)
    expect(commit).toHaveBeenCalledExactlyOnceWith('update', true)
    expect(shutdown.getState().phase).toBe('preparing')
    expect(vi.getTimerCount()).toBe(0)
  })

  it('rejects stale consent even when the count is unchanged and prevents double installation', async () => {
    const { state, shutdown, act, commit, saveDrafts } = fixture()
    const first = shutdown.request('update')
    state.ids = ['B', 'C']
    const changed = act('now')
    expect(changed.phase).toBe('confirm')
    expect(changed.revision).not.toBe(first.revision)
    shutdown.action('now', first.revision)
    expect(saveDrafts).not.toHaveBeenCalled()
    state.ids.reverse()
    expect(act('now').phase).toBe('checking')
    shutdown.action('now', changed.revision)
    shutdown.request('quit')
    await vi.advanceTimersByTimeAsync(0)
    expect(saveDrafts).toHaveBeenCalledOnce()
    expect(commit).toHaveBeenCalledExactlyOnceWith('update', true)
  })

  it.each(['now', 'after-tasks'] as const)('checks again after draft I/O for %s', async mode => {
    const { state, shutdown, act, commit, saveDrafts, resumeEditing } = fixture()
    shutdown.request('quit')
    let finish!: () => void
    saveDrafts.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve }))
    act(mode)
    if (mode === 'after-tasks') { state.ids = []; await vi.advanceTimersByTimeAsync(1000) }
    else await vi.advanceTimersByTimeAsync(0)
    expect(shutdown.getState().phase).toBe('saving')
    state.ids = ['new']
    finish()
    await vi.advanceTimersByTimeAsync(0)
    expect(resumeEditing).toHaveBeenCalledOnce()
    expect(shutdown.getState().phase).toBe(mode === 'now' ? 'confirm' : 'waiting')
    expect(commit).not.toHaveBeenCalled()
  })

  it('preserves drafts and requires a fresh decision on retry if work changed', async () => {
    const { shutdown, state, act, saveDrafts, resumeEditing, commit } = fixture()
    state.ids = []
    saveDrafts.mockRejectedValueOnce(new Error('write failed'))
    shutdown.request('update')
    act('now')
    await vi.advanceTimersByTimeAsync(0)
    expect(resumeEditing).toHaveBeenCalledOnce()
    expect(act('discard')).toMatchObject({ phase: 'failed', draftFailed: true, error: 'write failed' })
    state.ids.push('C')
    expect(act('retry')).toMatchObject({ phase: 'confirm', taskCount: 1 })
    expect(commit).not.toHaveBeenCalled()
    act('now')
    await vi.advanceTimersByTimeAsync(0)
    expect(commit).toHaveBeenCalledExactlyOnceWith('update', true)
  })

  it.each(['quit', 'update'] as const)('rechecks only when scheduled work finishes for %s', async intent => {
    const { shutdown, state, act, commit, recheckUpdate, saveDrafts } = fixture()
    shutdown.request(intent)
    act('after-tasks')
    await vi.advanceTimersByTimeAsync(1000)
    expect(recheckUpdate).not.toHaveBeenCalled()
    recheckUpdate.mockImplementationOnce(async () => {
      state.version = intent === 'update' ? 'v5' : null
      return false
    })
    state.ids = []
    await vi.advanceTimersByTimeAsync(1000)
    expect(recheckUpdate).toHaveBeenCalledExactlyOnceWith(intent)
    if (intent === 'quit') {
      expect(commit).toHaveBeenCalledExactlyOnceWith('quit', false)
    } else {
      expect(shutdown.getState().phase).toBe('confirm')
      expect(saveDrafts).not.toHaveBeenCalled()
      expect(commit).not.toHaveBeenCalled()
      act('now')
      await vi.advanceTimersByTimeAsync(0)
      expect(recheckUpdate).toHaveBeenCalledTimes(2)
      expect(commit).toHaveBeenCalledExactlyOnceWith('update', true)
    }
  })

  it.each(['quit', 'update'] as const)('does not install on a failed recheck for %s', async intent => {
    const { shutdown, act, commit, recheckUpdate, saveDrafts } = fixture()
    const log = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      recheckUpdate.mockRejectedValueOnce(new Error('offline'))
      shutdown.request(intent)
      act('now')
      await vi.advanceTimersByTimeAsync(0)
      if (intent === 'quit') {
        expect(commit).toHaveBeenCalledExactlyOnceWith('quit', false)
      } else {
        expect(shutdown.getState()).toMatchObject({ phase: 'failed', draftFailed: false })
        expect(saveDrafts).not.toHaveBeenCalled()
        expect(commit).not.toHaveBeenCalled()
      }
    } finally { log.mockRestore() }
  })

  it.each(['cancel', 'now'] as const)('ignores a late response after %s during a slow quit check', async action => {
    const { shutdown, act, commit, recheckUpdate, saveDrafts } = fixture()
    let resolve!: (ready: boolean) => void
    recheckUpdate.mockReturnValueOnce(new Promise<boolean>(done => { resolve = done }))
    shutdown.request('quit')
    const checking = act('now')
    expect(checking.phase).toBe('checking')
    act(action)
    await vi.advanceTimersByTimeAsync(0)
    if (action === 'now') expect(commit).toHaveBeenCalledExactlyOnceWith('quit', false)
    else expect(saveDrafts).not.toHaveBeenCalled()
    resolve(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(commit).toHaveBeenCalledTimes(action === 'now' ? 1 : 0)
  })

  it('does not interrupt work that arrived during the feed check', async () => {
    const { shutdown, state, act, commit, saveDrafts } = fixture()
    shutdown.request('update')
    act('now')
    state.ids = ['A', 'C']
    await vi.advanceTimersByTimeAsync(0)
    expect(shutdown.getState().phase).toBe('confirm')
    expect(saveDrafts).not.toHaveBeenCalled()
    expect(commit).not.toHaveBeenCalled()
  })

  it('allows explicit discard only on failed ordinary quit, and otherwise exits directly when idle', async () => {
    const { shutdown, state, act, saveDrafts, commit } = fixture()
    state.version = null
    state.ids = []
    saveDrafts.mockRejectedValueOnce(new Error('write failed'))
    expect(shutdown.request('update').phase).toBe('idle')
    expect(shutdown.request('quit').phase).toBe('saving')
    await vi.advanceTimersByTimeAsync(0)
    expect(commit).not.toHaveBeenCalled()
    expect(act('discard').phase).toBe('preparing')
    expect(commit).toHaveBeenCalledExactlyOnceWith('quit', false)
  })

  it('requires a new decision if a package arrives during quit or changes while waiting', async () => {
    const { state, shutdown, act, commit } = fixture()
    state.ids = []
    state.version = null
    shutdown.request('quit')
    state.version = 'v2'
    await vi.advanceTimersByTimeAsync(0)
    expect(shutdown.getState()).toMatchObject({ phase: 'confirm', intent: 'quit', updateReady: true })
    act('cancel')
    state.ids = ['A']
    shutdown.request('update')
    act('after-tasks')
    state.version = 'v3'
    state.ids = []
    await vi.advanceTimersByTimeAsync(1000)
    expect(shutdown.getState().phase).toBe('confirm')
    expect(commit).not.toHaveBeenCalled()
  })

  it('does not treat missing task information as idle and releases the editor on handoff failure', async () => {
    const { shutdown, act, activity, commit, resumeEditing } = fixture()
    activity.mockImplementationOnce(() => { throw new Error('unavailable') })
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      expect(shutdown.request('update')).toMatchObject({ phase: 'failed', intent: 'update' })
    } finally { log.mockRestore() }
    expect(act('discard').phase).toBe('failed')
    expect(act('retry').phase).toBe('confirm')
    commit.mockReturnValueOnce(false)
    act('now')
    await vi.advanceTimersByTimeAsync(0)
    expect(shutdown.getState()).toMatchObject({ phase: 'failed', draftFailed: false })
    expect(resumeEditing).toHaveBeenCalledOnce()
  })
})

describe('AppUpdateService', () => {
  const github = { provider: 'github', owner: 'example', repo: 'releases' }
  const keys = generateKeyPairSync('ed25519')
  const hbsUpdatePublicKey = keys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
  const sha512 = createHash('sha512').update('installer').digest('base64')
  const path = 'HongBaoShu-Setup-1.1.0.exe'
  const info = {
    version: '1.1.0', sha512, path, releaseDate: '2026-12-16T00:00:00.000Z',
    files: [{ url: path, sha512, size: 9 }],
  }
  const signed = { ...info, hbsSignature: sign(null, windowsUpdatePayload(info), keys.privateKey).toString('base64') }

  function updateFixture(prepareWindowsUpdate?: AppUpdateServiceOptions['prepareWindowsUpdate']) {
    const driver = new FakeUpdaterDriver()
    const requestApplicationQuit = vi.fn()
    const service = new AppUpdateService({
      currentVersion: '1.0.0', isPackaged: true, platform: 'win32', env: {},
      prepareWindowsUpdate,
      readUpdateConfig: () => ({ ...github, hbsUpdatePublicKey }), loadUpdater: async () => driver, requestApplicationQuit,
    })
    return { service, driver, requestApplicationQuit }
  }

  async function downloaded() {
    const { service, driver, requestApplicationQuit } = updateFixture()
    await service.checkForUpdates()
    driver.emit('update-downloaded', signed)
    return { service, driver, requestApplicationQuit }
  }

  it.each(['quit', 'update'] as const)('stages while running and switches only on final %s', async intent => {
    const prepared = { verify: vi.fn(async () => {}), activate: vi.fn(() => true) }
    let finish!: (result: typeof prepared) => void
    const { driver, service, requestApplicationQuit } = updateFixture(() => new Promise(resolve => { finish = resolve }))
    try {
      await service.checkForUpdates()
      driver.emit('update-available', signed)
      driver.emit('download-progress', { percent: 100, total: 3, transferred: 3 })
      driver.emit('update-downloaded', signed)
      expect(service.getState()).toMatchObject({ status: 'downloading', preparing: true, transfer: 'differential' })
      expect(await service.recheckForInstall(intent)).toBe(false)
      expect(service.handleAppQuit(0)).toBe(false)
      expect(requestApplicationQuit).not.toHaveBeenCalled()
      finish(prepared)
      await vi.waitFor(() => expect(service.getState().status).toBe('downloaded'))
      expect(service.getState().progress?.transferredBytes).toBe(3)
      driver.offer(signed)
      expect(await service.recheckForInstall(intent)).toBe(true)
      expect(prepared.verify).toHaveBeenCalledOnce()
      if (intent === 'update') service.restartAndInstall()
      expect(prepared.activate).not.toHaveBeenCalled()
      expect(service.handleAppQuit(0)).toBe(true)
      expect(service.handleAppQuit(0)).toBe(false)
      expect(prepared.activate).toHaveBeenCalledExactlyOnceWith(intent === 'update')
      expect(driver.install).not.toHaveBeenCalled()
    } finally { service.dispose() }
  })

  it('does not run the staging executable when its download event differs from the signed release', async () => {
    const prepare = vi.fn()
    const { driver, service } = updateFixture(prepare)
    try {
      await service.checkForUpdates()
      driver.emit('update-available', signed)
      driver.emit('update-downloaded', { ...signed, hbsSignature: '' })
      expect(service.getState().status).toBe('error')
      expect(prepare).not.toHaveBeenCalled()
    } finally { service.dispose() }
  })

  it('reports a full-download fallback and never installs an unprepared candidate', async () => {
    const { driver, service } = updateFixture(async () => { throw new Error('disk full') })
    try {
      await service.checkForUpdates()
      driver.emit('update-available', signed)
      driver.emit('download-progress', { percent: 50, total: 4, transferred: 2 })
      driver.logger?.error('Cannot download differentially, fallback to full download: 404')
      expect(service.getState().progress).toBeUndefined()
      driver.emit('download-progress', { percent: 100, total: 9, transferred: 9 })
      expect(service.getState()).toMatchObject({ transfer: 'fallback', progress: { totalBytes: 9 } })
      driver.emit('update-downloaded', signed)
      await vi.waitFor(() => expect(service.getState()).toMatchObject({ status: 'error', errorMessage: 'disk full' }))
      expect(service.handleAppQuit(0)).toBe(false)
      expect(driver.install).not.toHaveBeenCalled()
    } finally { service.dispose() }
  })

  it('rejects a changed staged inventory even when the release is still current', async () => {
    const activate = vi.fn()
    const { driver, service } = updateFixture(async () => ({
      verify: async () => { throw new Error('stage changed') }, activate,
    }))
    try {
      await service.checkForUpdates()
      driver.emit('update-downloaded', signed)
      await vi.waitFor(() => expect(service.getState()).toMatchObject({ status: 'downloaded', transfer: 'cached' }))
      driver.offer(signed)
      await expect(service.recheckForInstall('update')).rejects.toThrow('stage changed')
      expect(service.getState().status).toBe('error')
      expect(service.handleAppQuit(0)).toBe(false)
      expect(activate).not.toHaveBeenCalled()
      expect(driver.install).not.toHaveBeenCalled()
    } finally { service.dispose() }
  })

  it.each(['1.2.0', '1.1.0'])('replaces the pending binary with the latest signed installer (%s)', async version => {
    const { service, driver, requestApplicationQuit } = await downloaded()
    const replacement = releaseInfo(version)
    const next = { ...replacement, hbsSignature: sign(null, windowsUpdatePayload(replacement), keys.privateKey).toString('base64') }
    try {
      driver.offer(next)
      driver.downloadUpdate.mockImplementationOnce(async () => {
        expect(service.getState()).toMatchObject({ status: 'downloading', availableVersion: version })
        service.restartAndInstall()
        expect(requestApplicationQuit).not.toHaveBeenCalled()
        expect(service.handleAppQuit(0)).toBe(false)
        driver.emit('update-downloaded', next)
        return [next.path]
      })
      expect(await Promise.all([service.recheckForInstall('update'), service.recheckForInstall('update')])).toEqual([false, false])
      expect(driver.checkForUpdates).toHaveBeenCalledTimes(2)
      expect(driver.autoDownload).toBe(true)
      expect(driver.downloadUpdate).toHaveBeenCalledOnce()
      expect(service.handleAppQuit(0)).toBe(false)
      driver.offer({ ...next, releaseNotes: 'edited' })
      expect(await service.recheckForInstall('update')).toBe(true)
      expect(service.restartAndInstall().status).toBe('installing')
      expect(service.handleAppQuit(0)).toBe(true)
      expect(driver.install).toHaveBeenCalledExactlyOnceWith(true, true)
    } finally { service.dispose() }
  })

  it.each(['automatic', 'manual'] as const)('waits for %s download cleanup before replacing a pending installer', async mode => {
    const { service, driver } = updateFixture()
    let finish!: () => void
    const previous = new Promise<string[]>(resolve => { finish = () => resolve([signed.path]) })
    const replacement = releaseInfo('1.3.0')
    const next = { ...replacement, hbsSignature: sign(null, windowsUpdatePayload(replacement), keys.privateKey).toString('base64') }
    driver.checkForUpdates.mockImplementationOnce(async () => {
      driver.emit('update-available', signed)
      return { isUpdateAvailable: true, updateInfo: signed, versionInfo: signed, downloadPromise: mode === 'automatic' ? previous : null }
    })
    try {
      await service.checkForUpdates()
      if (mode === 'manual') {
        driver.downloadUpdate.mockReturnValueOnce(previous)
        void service.downloadUpdate()
        await new Promise<void>(resolve => setImmediate(resolve))
      }
      driver.emit('update-downloaded', signed)
      driver.offer(next)
      driver.downloadUpdate.mockImplementationOnce(async () => {
        driver.emit('update-downloaded', next)
        return [next.path]
      })
      const recheck = service.recheckForInstall('update')
      expect(service.recheckForInstall('update')).toBe(recheck)
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(driver.checkForUpdates).toHaveBeenCalledOnce()
      expect(service.getState()).toMatchObject({ status: 'downloaded', availableVersion: signed.version })
      finish()
      expect(await recheck).toBe(false)
      expect(driver.downloadUpdate).toHaveBeenCalledTimes(mode === 'automatic' ? 1 : 2)
      expect(service.getState()).toMatchObject({ status: 'downloaded', availableVersion: next.version })
      expect(service.handleAppQuit(0)).toBe(false)
      expect(driver.install).not.toHaveBeenCalled()
    } finally { finish(); service.dispose() }
  })

  it('waits for a cached download reported inside a check and abandons a stale quit decision', async () => {
    const { service, driver } = updateFixture()
    let finish!: () => void
    const downloadPromise = new Promise<string[]>(resolve => { finish = () => resolve([signed.path]) })
    let recheck: Promise<boolean> | undefined
    driver.checkForUpdates.mockImplementationOnce(async () => {
      driver.emit('update-downloaded', signed)
      recheck = service.recheckForInstall('quit')
      return { isUpdateAvailable: true, updateInfo: signed, versionInfo: signed, downloadPromise }
    })
    try {
      await service.checkForUpdates()
      await service.setAllowPrerelease(true)
      finish()
      expect(await recheck).toBe(false)
      expect(driver.checkForUpdates).toHaveBeenCalledOnce()
      expect(service.handleAppQuit(0)).toBe(false)
    } finally { finish(); service.dispose() }
  })

  it('skips a superseded package on ordinary quit without downloading the replacement', async () => {
    const { service, driver } = await downloaded()
    try {
      const replacement = releaseInfo('1.2.0')
      const next = { ...replacement, hbsSignature: sign(null, windowsUpdatePayload(replacement), keys.privateKey).toString('base64') }
      driver.offer(next)
      expect(await service.recheckForInstall('quit')).toBe(false)
      expect(service.getState().status).toBe('idle')
      expect(driver.downloadUpdate).not.toHaveBeenCalled()
      expect(service.handleAppQuit(0)).toBe(false)
    } finally { service.dispose() }
  })

  it('does not install a withdrawn release or offer it for a download retry', async () => {
    const { service, driver } = await downloaded()
    try {
      driver.offer(releaseInfo('1.0.0'), false)
      expect(await service.recheckForInstall('update')).toBe(false)
      expect(service.getState().status).toBe('up_to_date')
      expect(service.getState().availableVersion).toBeUndefined()
      expect(service.handleAppQuit(0)).toBe(false)
      expect(driver.install).not.toHaveBeenCalled()
    } finally { service.dispose() }
  })

  it('rejects a bad signature even after a previous successful check, then permits a fresh retry', async () => {
    const { service, driver } = await downloaded()
    try {
      driver.offer(signed)
      expect(await service.recheckForInstall('quit')).toBe(true)
      driver.offer(info)
      await expect(service.recheckForInstall('quit')).rejects.toThrow('签名')
      expect(driver.autoDownload).toBe(true)
      expect(driver.downloadUpdate).not.toHaveBeenCalled()
      expect(service.handleAppQuit(0)).toBe(false)
      driver.offer(signed)
      expect(await service.recheckForInstall('quit')).toBe(true)
      expect(service.handleAppQuit(0)).toBe(true)
    } finally { service.dispose() }
  })

  it.each([undefined, {}, { publisherName: [] }, { publisherName: ' ' }, { publisherName: ['Name', null] },
    github, { hbsUpdatePublicKey }, { ...github, hbsUpdatePublicKey: 'broken', publisherName: ['Test'] },
    { ...github, hbsUpdatePublicKey, publisherName: [] },
    { ...github, hbsUpdatePublicKey: generateKeyPairSync('x25519').publicKey.export({ type: 'spki', format: 'der' }).toString('base64') },
  ])(
    'keeps packaged Windows builds offline without a signing identity (%j), even with a feed override',
    async config => {
      const loadUpdater = vi.fn(async () => new FakeUpdaterDriver())
      const service = new AppUpdateService({
        currentVersion: '1.0.0',
        isPackaged: true,
        platform: 'win32',
        readUpdateConfig: () => {
          if (config === undefined) throw new Error('Missing app-update.yml')
          return config
        },
        env: { HBS_UPDATE_FEED_URL: 'https://updates.example.com/' },
        loadUpdater,
        requestApplicationQuit: vi.fn(),
      })
      expect((await service.checkForUpdates()).status).toBe('unsupported')
      await service.setAllowPrerelease(true)
      expect(loadUpdater).not.toHaveBeenCalled()
      service.dispose()
    },
  )

  it.each([false, true])('verifies the installed Ed25519 key before the normal OS check and auto-download (dual %s)', async dual => {
    const driver = new FakeUpdaterDriver()
    const supports = vi.fn(() => true)
    driver.isUpdateSupported = supports
    const service = new AppUpdateService({
      currentVersion: '1.0.0', isPackaged: true, platform: 'win32',
      readUpdateConfig: () => ({ ...github, hbsUpdatePublicKey, ...(dual ? { publisherName: ['Test'] } : {}) }),
      env: { HBS_UPDATE_GITHUB_REPO: 'example/mirror' }, loadUpdater: async () => driver, requestApplicationQuit: vi.fn(),
    })
    const candidate = { ...signed, tag: 'v1.1.0', releaseNotes: 'GitHub adds notes' }
    driver.checkForUpdates.mockImplementationOnce(async () => {
      if (await driver.isUpdateSupported(candidate)) driver.emit('update-available', candidate)
      return null
    })
    try {
      expect((await service.checkForUpdates()).status).toBe('available')
      expect(supports).toHaveBeenCalledWith(candidate)
      expect(driver.autoDownload).toBe(true)
      supports.mockReturnValue(false)
      expect(await driver.isUpdateSupported(signed)).toBe(false)
      const swapped = createHash('sha512').update('other').digest('base64')
      const invalid: Array<UpdateInfo & Record<string, unknown>> = [
        info, { ...signed, hbsSignature: 'invalid' }, { ...candidate, tag: 'v1.2.0' },
        { ...signed, hbsSignature: sign(null, windowsUpdatePayload(info), generateKeyPairSync('ed25519').privateKey).toString('base64') },
        { ...signed, sha512: swapped, files: [{ ...info.files[0], sha512: swapped }] },
        { ...signed, files: [...info.files, ...info.files] }, { ...signed, packages: {} },
        { ...signed, files: [{ ...info.files[0], isAdminRightsRequired: true }] },
        { ...signed, files: [{ ...info.files[0], url: 'other.exe' }] },
      ]
      for (const update of invalid) expect(() => driver.isUpdateSupported(update)).toThrow()
      expect(supports).toHaveBeenCalledTimes(2)
    } finally {
      service.dispose()
    }
  })

  it('reports a rejected manifest as an error and rechecks instead of retrying an unverified file', async () => {
    const driver = new FakeUpdaterDriver()
    const service = new AppUpdateService({
      currentVersion: '1.0.0', isPackaged: true, platform: 'win32', env: {},
      readUpdateConfig: () => ({ ...github, hbsUpdatePublicKey }), loadUpdater: async () => driver, requestApplicationQuit: vi.fn(),
    })
    driver.checkForUpdates.mockImplementation(async () => {
      if (await driver.isUpdateSupported(info)) driver.emit('update-available', info)
      return null
    })
    try {
      expect(await service.checkForUpdates()).toMatchObject({ status: 'error', errorMessage: expect.stringContaining('签名') })
      await service.downloadUpdate()
      expect(driver.checkForUpdates).toHaveBeenCalledTimes(2)
      expect(driver.downloadUpdate).not.toHaveBeenCalled()
    } finally {
      service.dispose()
    }
  })

  it.each([true, false])('handles the automatic download rejection once (error event %s)', async emitError => {
    const driver = new FakeUpdaterDriver()
    const service = new AppUpdateService({
      currentVersion: '1.0.0', isPackaged: true, platform: 'win32', env: {},
      readUpdateConfig: () => ({ ...github, hbsUpdatePublicKey }), loadUpdater: async () => driver, requestApplicationQuit: vi.fn(),
    })
    const errors: string[] = []
    service.subscribe(state => {
      if (state.status === 'error') errors.push(state.errorMessage ?? '')
    })
    driver.checkForUpdates.mockImplementationOnce(async () => {
      driver.emit('update-available', signed)
      const error = new Error('checksum mismatch')
      if (emitError) driver.emit('error', error)
      return { isUpdateAvailable: true, updateInfo: signed, versionInfo: signed, downloadPromise: Promise.reject(error) }
    })
    try {
      await service.checkForUpdates()
      expect(errors).toEqual(['checksum mismatch'])
    } finally {
      service.dispose()
    }
  })

  it.each(['linux', 'darwin'] as const)('does not contact an absent update feed in an internal %s package', async platform => {
    const loadUpdater = vi.fn(async () => new FakeUpdaterDriver())
    const options = {
      currentVersion: '1.0.0', isPackaged: true, platform, env: {}, loadUpdater,
      requestApplicationQuit: vi.fn(),
    }
    const internal = new AppUpdateService({ ...options, readUpdateConfig: () => { throw new Error('Missing app-update.yml') } })
    expect((await internal.checkForUpdates()).status).toBe('unsupported')
    expect(loadUpdater).not.toHaveBeenCalled()
    internal.dispose()
    const configured = new AppUpdateService({ ...options, readUpdateConfig: () => ({ provider: 'generic', url: 'https://updates.example.com/' }) })
    expect(configured.getState().status).toBe('idle')
    configured.dispose()
  })

  it('loads the updater from the CommonJS default export in a packaged app', async () => {
    const driver = new FakeUpdaterDriver()
    vi.doMock('electron-updater', () => ({ default: { autoUpdater: driver } }))
    const service = new AppUpdateService({
      currentVersion: '0.1.0',
      isPackaged: true,
      readUpdateConfig: () => ({ publisherName: ['Test Publisher'] }),
      platform: 'win32',
      env: {},
      requestApplicationQuit: vi.fn(),
    })
    try {
      await service.checkForUpdates()
      expect(driver.checkForUpdates).toHaveBeenCalledOnce()
    } finally {
      service.dispose()
      vi.doUnmock('electron-updater')
    }
  })

  it('reports unpackaged unsupported state without loading electron-updater in dev mode', async () => {
    const loadUpdater = vi.fn(async () => new FakeUpdaterDriver())
    const service = new AppUpdateService({
      currentVersion: '0.1.0',
      isPackaged: false,
      platform: 'win32',
      env: {},
      loadUpdater,
      requestApplicationQuit: vi.fn(),
    })

    expect(service.getState()).toEqual({
      currentVersion: '0.1.0',
      status: 'unsupported',
      allowPrerelease: false,
      unsupportedReason: 'unpackaged',
    })
    await service.checkForUpdates()
    expect(loadUpdater).not.toHaveBeenCalled()
  })

  it('tracks check -> download progress -> downloaded -> restartAndInstall and installs on quit', async () => {
    const driver = new FakeUpdaterDriver()
    const requestApplicationQuit = vi.fn()
    const snapshots: string[] = []
    const service = new AppUpdateService({
      currentVersion: '0.1.0',
      isPackaged: true,
      readUpdateConfig: () => ({ publisherName: ['Test Publisher'] }),
      platform: 'win32',
      env: {},
      now: () => 1_700_000_000_000,
      loadUpdater: async () => driver,
      requestApplicationQuit,
    })

    service.subscribe((state) => snapshots.push(state.status))

    driver.checkForUpdates.mockImplementationOnce(async () => {
      driver.emit('checking-for-update')
      driver.emit('update-available', { version: '0.2.0', releaseDate: '2026-11-19T00:00:00.000Z' })
      return null
    })

    await service.checkForUpdates()
    expect(driver.autoDownload).toBe(true)
    expect(driver.autoInstallOnAppQuit).toBe(false)
    expect(driver.disableWebInstaller).toBe(true)
    expect(service.getState()).toMatchObject({
      currentVersion: '0.1.0',
      status: 'available',
      availableVersion: '0.2.0',
      checkedAt: 1_700_000_000_000,
    })

    driver.emit('download-progress', {
      percent: 84.3,
      transferred: 42_000_000,
      total: 50_000_000,
      bytesPerSecond: 5_000_000,
      delta: 1_000_000,
    })
    expect(service.getState()).toMatchObject({
      status: 'downloading',
      availableVersion: '0.2.0',
      progress: {
        percent: 84,
        transferredBytes: 42_000_000,
        totalBytes: 50_000_000,
        bytesPerSecond: 5_000_000,
      },
    })

    driver.emit('update-downloaded', releaseInfo('0.2.0'))
    expect(service.getState()).toMatchObject({
      status: 'downloaded',
      availableVersion: '0.2.0',
      progress: { percent: 100 },
    })

    expect(service.restartAndInstall().status).toBe('downloaded')
    expect(requestApplicationQuit).not.toHaveBeenCalled()
    driver.offer(releaseInfo('0.2.0'))
    expect(await service.recheckForInstall('update')).toBe(true)
    service.restartAndInstall()
    expect(service.getState().status).toBe('installing')
    expect(requestApplicationQuit).toHaveBeenCalledOnce()

    expect(service.handleAppQuit(0)).toBe(true)
    expect(driver.install).toHaveBeenCalledWith(true, true)
    expect(snapshots).toEqual(['checking', 'checking', 'available', 'downloading', 'downloaded', 'installing'])
  })

  it('rolls back an aborted handoff and installs at most once without relaunch on normal quit', async () => {
    const driver = new FakeUpdaterDriver()
    const service = new AppUpdateService({
      currentVersion: '0.1.0',
      isPackaged: true,
      readUpdateConfig: () => ({ publisherName: ['Test Publisher'] }),
      platform: 'win32',
      env: {},
      loadUpdater: async () => driver,
      requestApplicationQuit: () => { throw new Error('handoff failed') },
    })

    await service.checkForUpdates()
    driver.emit('update-available', { version: '0.2.0' })
    driver.emit('update-downloaded', releaseInfo('0.2.0'))
    driver.offer(releaseInfo('0.2.0'))
    await service.recheckForInstall('update')

    expect(() => service.restartAndInstall()).toThrow('handoff failed')
    expect(service.getState().status).toBe('downloaded')

    expect(service.handleAppQuit(0, false)).toBe(false)
    expect(driver.install).not.toHaveBeenCalled()
    // Subsequent ordinary quit installs silently without forcing relaunch.
    driver.offer(releaseInfo('0.2.0'))
    await service.recheckForInstall('quit')
    expect(service.handleAppQuit(0)).toBe(true)
    expect(service.handleAppQuit(0)).toBe(false)
    expect(driver.install).toHaveBeenCalledExactlyOnceWith(true, false)
  })

  it('does not retry automatically when the installer cannot start', async () => {
    const driver = new FakeUpdaterDriver()
    driver.install.mockReturnValue(false)
    const service = new AppUpdateService({
      currentVersion: '1.0', isPackaged: true, platform: 'win32', env: {},
      readUpdateConfig: () => ({ publisherName: ['Test Publisher'] }), loadUpdater: async () => driver,
      requestApplicationQuit: vi.fn(),
    })
    await service.checkForUpdates()
    driver.emit('update-downloaded', releaseInfo('1.1.0'))
    driver.offer(releaseInfo('1.1.0'))
    await service.recheckForInstall('quit')
    expect(service.handleAppQuit(0)).toBe(false)
    expect(service.handleAppQuit(0)).toBe(false)
    expect(driver.install).toHaveBeenCalledOnce()
    expect(driver.quitAndInstall).not.toHaveBeenCalled()
    service.dispose()
  })

  it('supports HBS_UPDATE_FEED_URL in unpackaged mode and HBS_UPDATE_GITHUB_REPO overrides', async () => {
    const genericDriver = new FakeUpdaterDriver()
    const genericService = new AppUpdateService({
      currentVersion: '0.1.0',
      isPackaged: false,
      platform: 'win32',
      env: { HBS_UPDATE_FEED_URL: 'https://updates.example.com/hbs/' },
      loadUpdater: async () => genericDriver,
      requestApplicationQuit: vi.fn(),
    })

    expect(genericService.getState().status).toBe('idle')
    await genericService.checkForUpdates()
    expect(genericDriver.forceDevUpdateConfig).toBe(true)
    expect(genericDriver.setFeedURL).toHaveBeenCalledWith({
      provider: 'generic',
      url: 'https://updates.example.com/hbs/',
    })

    const githubDriver = new FakeUpdaterDriver()
    const githubService = new AppUpdateService({
      currentVersion: '0.1.0',
      isPackaged: true,
      readUpdateConfig: () => ({ publisherName: ['Test Publisher'] }),
      platform: 'win32',
      env: { HBS_UPDATE_GITHUB_REPO: 'example-org/sample-releases' },
      loadUpdater: async () => githubDriver,
      requestApplicationQuit: vi.fn(),
    })

    await githubService.checkForUpdates()
    expect(githubDriver.setFeedURL).toHaveBeenCalledWith({
      provider: 'github',
      owner: 'example-org',
      repo: 'sample-releases',
      releaseType: 'release',
    })
  })

  it('retains availableVersion on download failure and retries via downloadUpdate', async () => {
    const driver = new FakeUpdaterDriver()
    const service = new AppUpdateService({
      currentVersion: '0.1.0',
      isPackaged: true,
      readUpdateConfig: () => ({ publisherName: ['Test Publisher'] }),
      platform: 'win32',
      env: {},
      loadUpdater: async () => driver,
      requestApplicationQuit: vi.fn(),
    })

    await service.checkForUpdates()
    driver.emit('update-available', { version: '0.3.0' })
    driver.emit('error', new Error('net::ERR_CONNECTION_RESET\nHeaders: {"x":"y"}'))

    expect(service.getState()).toMatchObject({
      status: 'error',
      availableVersion: '0.3.0',
      errorMessage: 'net::ERR_CONNECTION_RESET',
    })

    await service.downloadUpdate()
    expect(driver.downloadUpdate).toHaveBeenCalledOnce()
  })

  it('schedules active/background intervals and honors cooldown for wake, unlock, and window focus triggers', async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date('2026-12-09T00:00:00.000Z'))
      const driver = new FakeUpdaterDriver()
      driver.checkForUpdates.mockImplementation(async () => {
        driver.emit('update-not-available', { version: '0.1.0' })
        return null
      })

      const service = new AppUpdateService({
        currentVersion: '0.1.0',
        isPackaged: true,
        readUpdateConfig: () => ({ publisherName: ['Test Publisher'] }),
        platform: 'win32',
        env: {},
        now: () => Date.now(),
        random: () => 0.5,
        jitterRatio: 0,
        loadUpdater: async () => driver,
        requestApplicationQuit: vi.fn(),
        startupCheckDelayMs: 8_000,
        activeCheckIntervalMs: 30 * 60_000,
        backgroundCheckIntervalMs: 2 * 60 * 60_000,
        triggerCooldownMs: 15 * 60_000,
      })

      service.startAutomaticChecks()
      // Initial window focus during startup delay should not race with startup check.
      service.setWindowActive(true)
      expect(driver.checkForUpdates).not.toHaveBeenCalled()

      await vi.advanceTimersByTimeAsync(8_000)
      expect(driver.checkForUpdates).toHaveBeenCalledTimes(1)

      // Within 15 min cooldown: focus/resume/unlock should be ignored.
      await vi.advanceTimersByTimeAsync(10 * 60_000)
      service.notifyTrigger('window_active')
      service.notifyTrigger('system_resume')
      service.notifyTrigger('screen_unlock')
      expect(driver.checkForUpdates).toHaveBeenCalledTimes(1)

      // Past 15 min cooldown: system_resume triggers immediately.
      await vi.advanceTimersByTimeAsync(5 * 60_000)
      service.notifyTrigger('system_resume')
      await vi.advanceTimersByTimeAsync(0)
      expect(driver.checkForUpdates).toHaveBeenCalledTimes(2)

      // Switching to background stretches periodic interval to 2 hours.
      service.setWindowActive(false)
      await vi.advanceTimersByTimeAsync(30 * 60_000)
      expect(driver.checkForUpdates).toHaveBeenCalledTimes(2)

      // Returning to active window after 30 min triggers immediate check.
      service.setWindowActive(true)
      await vi.advanceTimersByTimeAsync(0)
      expect(driver.checkForUpdates).toHaveBeenCalledTimes(3)

      // Staying active triggers the next periodic check after 30 min.
      await vi.advanceTimersByTimeAsync(30 * 60_000)
      expect(driver.checkForUpdates).toHaveBeenCalledTimes(4)

      service.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('backs off on consecutive failures and recovers promptly on network_online', async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date('2026-12-09T00:00:00.000Z'))
      const driver = new FakeUpdaterDriver()
      let shouldFail = true
      driver.checkForUpdates.mockImplementation(async () => {
        if (shouldFail) {
          throw new Error('net::ERR_INTERNET_DISCONNECTED')
        }
        driver.emit('update-not-available', { version: '0.1.0' })
        return null
      })

      const service = new AppUpdateService({
        currentVersion: '0.1.0',
        isPackaged: true,
        readUpdateConfig: () => ({ publisherName: ['Test Publisher'] }),
        platform: 'win32',
        env: {},
        now: () => Date.now(),
        random: () => 0.5,
        jitterRatio: 0,
        loadUpdater: async () => driver,
        requestApplicationQuit: vi.fn(),
        startupCheckDelayMs: 8_000,
        activeCheckIntervalMs: 30 * 60_000,
        triggerCooldownMs: 15 * 60_000,
        networkOnlineSettleDelayMs: 2_000,
        errorRetryDelaysMs: [60_000, 5 * 60_000, 15 * 60_000],
      })

      service.startAutomaticChecks()
      await vi.advanceTimersByTimeAsync(8_000)
      expect(driver.checkForUpdates).toHaveBeenCalledTimes(1)
      expect(service.getState().status).toBe('error')

      // 1st backoff retry at 1 minute.
      await vi.advanceTimersByTimeAsync(60_000)
      expect(driver.checkForUpdates).toHaveBeenCalledTimes(2)
      expect(service.getState().status).toBe('error')

      // Network reconnects 10s later: bypasses 5-min backoff and retries after 2s settle delay.
      shouldFail = false
      await vi.advanceTimersByTimeAsync(10_000)
      service.notifyTrigger('network_online')
      await vi.advanceTimersByTimeAsync(1_999)
      expect(driver.checkForUpdates).toHaveBeenCalledTimes(2)

      await vi.advanceTimersByTimeAsync(1)
      expect(driver.checkForUpdates).toHaveBeenCalledTimes(3)
      expect(service.getState().status).toBe('up_to_date')

      // Healthy network_online within cooldown does not hammer the feed.
      service.notifyTrigger('network_online')
      await vi.advanceTimersByTimeAsync(5_000)
      expect(driver.checkForUpdates).toHaveBeenCalledTimes(3)

      service.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('retries downloadUpdate first when a download fails and stops scheduling after update-downloaded', async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date('2026-12-09T00:00:00.000Z'))
      const driver = new FakeUpdaterDriver()
      driver.checkForUpdates.mockImplementationOnce(async () => {
        driver.emit('update-available', { version: '0.4.0' })
        driver.emit('error', new Error('net::ERR_CONNECTION_RESET'))
        return null
      })
      driver.downloadUpdate.mockImplementationOnce(async () => {
        driver.emit('update-downloaded', { version: '0.4.0' })
        return ['hbs-0.4.0.exe']
      })

      const service = new AppUpdateService({
        currentVersion: '0.1.0',
        isPackaged: true,
        readUpdateConfig: () => ({ publisherName: ['Test Publisher'] }),
        platform: 'win32',
        env: {},
        now: () => Date.now(),
        random: () => 0.5,
        jitterRatio: 0,
        loadUpdater: async () => driver,
        requestApplicationQuit: vi.fn(),
        startupCheckDelayMs: 1_000,
        activeCheckIntervalMs: 30 * 60_000,
        errorRetryDelaysMs: [60_000],
      })

      service.startAutomaticChecks()
      await vi.advanceTimersByTimeAsync(1_000)
      expect(service.getState()).toMatchObject({ status: 'error', availableVersion: '0.4.0' })

      await vi.advanceTimersByTimeAsync(60_000)
      expect(driver.downloadUpdate).toHaveBeenCalledTimes(1)
      expect(service.getState()).toMatchObject({ status: 'downloaded', availableVersion: '0.4.0' })

      // Further periodic ticks or triggers must not re-check after download completed.
      await vi.advanceTimersByTimeAsync(60 * 60_000)
      service.notifyTrigger('window_active')
      expect(driver.checkForUpdates).toHaveBeenCalledTimes(1)

      service.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('persists allowPrerelease toggles, updates the updater driver, and checks immediately when opting into beta', async () => {
    const driver = new FakeUpdaterDriver()
    driver.checkForUpdates.mockImplementation(async () => {
      driver.emit('checking-for-update')
      driver.emit('update-not-available')
      return null
    })
    const onAllowPrereleaseChanged = vi.fn()

    const service = new AppUpdateService({
      currentVersion: '0.1.0',
      isPackaged: true,
      readUpdateConfig: () => ({ publisherName: ['Test Publisher'] }),
      platform: 'win32',
      env: {},
      initialAllowPrerelease: false,
      onAllowPrereleaseChanged,
      loadUpdater: async () => driver,
      requestApplicationQuit: vi.fn(),
    })

    expect(service.getState().allowPrerelease).toBe(false)

    const enabled = await service.setAllowPrerelease(true)
    expect(onAllowPrereleaseChanged).toHaveBeenCalledWith(true)
    expect(driver.allowPrerelease).toBe(true)
    expect(driver.checkForUpdates).toHaveBeenCalledTimes(1)
    expect(enabled).toMatchObject({ status: 'up_to_date', allowPrerelease: true })

    const disabled = await service.setAllowPrerelease(false)
    expect(onAllowPrereleaseChanged).toHaveBeenLastCalledWith(false)
    expect(driver.allowPrerelease).toBe(false)
    // Opting out must not force an immediate check or downgrade.
    expect(driver.checkForUpdates).toHaveBeenCalledTimes(1)
    expect(disabled).toMatchObject({ status: 'up_to_date', allowPrerelease: false })

    service.dispose()
  })
})
