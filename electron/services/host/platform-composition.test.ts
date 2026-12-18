// SPDX-License-Identifier: MPL-2.0
import { describe, expect, it, vi } from 'vitest'
import { composeHostPlatform } from './platform-composition'
import { detectHostEnvironment } from './platform-environment'

function desktop(platform: NodeJS.Platform, env: NodeJS.ProcessEnv = {}) {
  return composeHostPlatform(detectHostEnvironment('desktop', platform, 'x64', env))
}

describe('Host platform composition', () => {
  it('selects Windows adapters without retaining the ambient environment', () => {
    const env = { DISPLAY: ':3', XDG_SESSION_TYPE: 'wayland', LOCALAPPDATA: 'test-local', TOKEN: 'private' }
    const facts = detectHostEnvironment('desktop', 'win32', 'arm64', env)
    expect(facts).toEqual({ host: 'desktop', platform: 'win32', arch: 'arm64', display: 'native' })
    const result = composeHostPlatform(facts)
    expect(result).toMatchObject({
      terminalPlatform: { pty: 'conpty' },
      commandPlatform: { launcher: 'windows', tty: 'conpty', restricted: 'windows' },
      desktopPlatform: { kind: 'windows', initialEnabled: true },
      credentialPlatform: { fileProtection: 'windows-acl' },
      browserPlatform: { consent: 'windows-hello', defaultOsAuthForAutofill: true },
      documentPlatform: { runtime: 'managed', preview: 'broker' },
    })
    expect(result.browserPlatform.importRoot(env)).toBe('test-local')
    expect(Object.isFrozen(facts)).toBe(true)
    expect(Object.values(result).every(Object.isFrozen)).toBe(true)
  })

  it.each([
    [{ DISPLAY: ':1' }, 'x11', undefined],
    [{ DISPLAY: ':1', XDG_SESSION_TYPE: 'X11', WAYLAND_DISPLAY: 'wayland-0' }, 'x11', undefined],
    [{ DISPLAY: ':1', WAYLAND_DISPLAY: 'wayland-0' }, 'wayland', undefined],
    [{ DISPLAY: ':1', XDG_SESSION_TYPE: 'wayland' }, 'wayland', undefined],
    [{ WAYLAND_DISPLAY: 'wayland-1' }, 'wayland', undefined],
    [{ XDG_SESSION_TYPE: 'x11' }, 'none', 'no-display'],
    [{}, 'none', 'no-display'],
  ] as const)('selects only available Linux desktop adapters for %j', (env, kind, reason) => {
    const result = desktop('linux', env)
    expect(result.desktopPlatform).toEqual({ kind, initialEnabled: false, ...(reason && { reason }) })
    expect(result).toMatchObject({
      terminalPlatform: { pty: 'posix-pty' },
      commandPlatform: { launcher: 'posix', tty: 'posix-pty', restricted: 'bubblewrap' },
      credentialPlatform: { fileProtection: 'posix-mode' },
      browserPlatform: { consent: 'none', defaultOsAuthForAutofill: false },
      documentPlatform: { runtime: 'bundled', preview: 'bubblewrap', target: 'linux-x64' },
    })
    expect(result.browserPlatform.importRoot({ LOCALAPPDATA: 'irrelevant' })).toBeUndefined()
  })

  it('does not grant a desktop to the headless entry when DISPLAY is inherited', () => {
    const facts = detectHostEnvironment('headless', 'linux', 'x64', { DISPLAY: ':1', XDG_SESSION_TYPE: 'x11' })
    const { desktopPlatform, commandPlatform } = composeHostPlatform(facts)
    expect(facts.display).toBe('none')
    expect(desktopPlatform).toMatchObject({ kind: 'none', reason: 'headless' })
    expect(commandPlatform.restricted).toBe('bubblewrap')
  })

  it('keeps the macOS PTY independent of missing desktop control and sandbox support', () => {
    const result = composeHostPlatform(detectHostEnvironment('desktop', 'darwin', 'arm64', { DISPLAY: ':1' }))
    expect(result).toMatchObject({
      terminalPlatform: { pty: 'posix-pty' },
      commandPlatform: { launcher: 'posix', tty: 'posix-pty', restricted: 'none' },
      desktopPlatform: { kind: 'none', reason: 'unsupported' },
      documentPlatform: { runtime: 'bundled', target: 'darwin-arm64', preview: 'posix' },
      browserPlatform: { consent: 'touch-id' },
    })
    expect(result.terminalPlatform.shellChoices('')[0].id).toBe('zsh')
  })

  it('never assumes a Windows backend for unknown operating systems', () => {
    expect(desktop('freebsd')).toMatchObject({
      terminalPlatform: { pty: 'unsupported' },
      commandPlatform: { launcher: 'none', restricted: 'none' },
      desktopPlatform: { kind: 'none' },
      documentPlatform: { runtime: 'unsupported' },
    })
  })

  it('preserves native shell paths and maps drive letters only for Git Bash', () => {
    const windows = desktop('win32').terminalPlatform
    const linux = desktop('linux').terminalPlatform
    expect(windows.toPosixShellPath('C:\\资料\\a')).toBe('/c/资料/a')
    expect(windows.fromShellDirectory('/c/资料/a')).toBe('C:\\资料\\a')
    expect(windows.pathKey('C:\\a')).toBe(windows.pathKey('c:/A'))
    expect(linux.fromShellDirectory('/c/资料/a')).toBe('/c/资料/a')
    expect(linux.toPosixShellPath('/tmp/资料\\a')).toBe('/tmp/资料\\a')
    expect(linux.pathKey('/tmp/A')).not.toBe(linux.pathKey('/tmp/a'))
  })

  it('uses the same path keys in the workspace registry and Git controllers', () => {
    const windows = desktop('win32').workspacePlatform
    const linux = desktop('linux').workspacePlatform
    expect(windows.absoluteKey('C:\\项目\\A')).toBe(windows.absoluteKey('c:/项目/a'))
    expect(windows.gitPath('C:\\项目\\A')).toBe('C:/项目/A')
    expect(windows.disabledHooks).toBe('core.hooksPath=NUL')
    expect(linux.disabledHooks).toBe('core.hooksPath=/dev/null')
    expect(linux.gitPath('/home/a\\b')).toBe('/home/a\\b')
    expect(linux.absoluteKey('/home/a\\b')).not.toBe(linux.absoluteKey('/home/a/b'))
    expect(linux.contains('/home/A', '/home/a/document')).toBe(false)
    expect(linux.contains('/home/A', '/home/A/file\\name')).toBe(true)
    expect(linux.contains('/home/A', '/home/A-other')).toBe(false)
    expect(linux.contains('/', '/data')).toBe(true)
    expect(windows.contains('C:\\Project', 'c:/project/content')).toBe(true)
    expect(windows.contains('C:\\Project', 'D:/project/content')).toBe(false)
  })

  it('probes the keyring on demand without caching an unavailable service', () => {
    const getSelectedStorageBackend = vi.fn()
      .mockImplementationOnce(() => { throw new Error('service starting') })
      .mockReturnValueOnce('basic_text')
      .mockReturnValueOnce('gnome_libsecret')
    const probe = { getSelectedStorageBackend }
    const linux = desktop('linux').credentialPlatform
    expect(desktop('win32').credentialPlatform.linuxStorage(probe)).toBeUndefined()
    expect(getSelectedStorageBackend).not.toHaveBeenCalled()
    expect(linux.linuxStorage(probe)).toBe('unknown')
    expect(linux.linuxStorage(probe)).toBe('basic_text')
    expect(linux.linuxStorage(probe)).toBe('gnome_libsecret')
  })
})
