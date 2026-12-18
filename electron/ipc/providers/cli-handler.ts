// SPDX-License-Identifier: MPL-2.0
import { spawn } from 'node:child_process'
import {
  ipcMain,
  type BrowserWindow,
  type IpcMainInvokeEvent,
} from 'electron'

import { sharedCliDetectionCoordinator } from '../../services/providers/cli/cli-detection-coordinator'
import {
  formatWindowsCommandLine,
  resolveCliSpawnCommand,
  resolveWindowsCmdExecutable,
} from '../../services/providers/cli/process-utils'
import {
  assertHostPinnedMainFrame,
  type HostPinnedAppLocation,
} from '../runtime/host-pinned-app-trust'

const detector = sharedCliDetectionCoordinator
const CLI_IDS = new Set(['claude_code', 'codex', 'grok_build'])

function normalizeCliId(value: unknown): string {
  if (typeof value !== 'string' || !CLI_IDS.has(value)) throw new Error('cli_id_invalid')
  return value
}

export function registerCliHandlers(
  windowGetter: () => BrowserWindow | null,
  hostPinnedAppLocation: HostPinnedAppLocation,
) {
  const assertTrusted = (event: IpcMainInvokeEvent) => {
    assertHostPinnedMainFrame(event, windowGetter, hostPinnedAppLocation)
  }

  ipcMain.handle('cli:detect', async (event) => {
    assertTrusted(event)
    return await detector.detectAll({ force: true })
  })

  ipcMain.handle('cli:detect-one', async (event, rawCliId: unknown) => {
    assertTrusted(event)
    return await detector.detectOne(normalizeCliId(rawCliId))
  })

  ipcMain.handle('cli:login', async (event, rawCliId: unknown) => {
    assertTrusted(event)
    const cliId = normalizeCliId(rawCliId)
    const commandDefinitions = {
      claude_code: { command: 'claude', args: [] as string[] },
      codex: { command: 'codex', args: ['login'] },
      grok_build: { command: 'grok', args: ['login'] },
    } as const
    const definition = commandDefinitions[cliId as keyof typeof commandDefinitions]
    try {
      const invocation = resolveCliSpawnCommand(definition.command, [...definition.args])
      const loginCommand = process.platform === 'win32'
        ? formatWindowsCommandLine(invocation.command, invocation.args)
        : [invocation.command, ...invocation.args].join(' ')
      if (process.platform === 'win32') {
        const cmdExecutable = resolveWindowsCmdExecutable()
        if (!cmdExecutable) return { success: false, message: '未找到可用的 Windows cmd.exe 绝对路径' }
        spawn(cmdExecutable, ['/k', loginCommand], {
          detached: true,
          stdio: 'ignore',
          windowsHide: false,
          shell: false,
        }).unref()
      } else if (process.platform === 'darwin') {
        spawn('open', ['-a', 'Terminal', '--args', '-e', loginCommand], {
          detached: true,
          stdio: 'ignore',
          shell: false,
        }).unref()
      } else {
        return { success: false, message: '当前平台尚未配置受控登录终端' }
      }
      setTimeout(() => {
        void (async () => {
          try {
            const result = await detector.detectOne(cliId)
            const window = windowGetter()
            if (window && !window.isDestroyed()) window.webContents.send('cli:status-update', [result])
          } catch {
            // A delayed status refresh is advisory only.
          }
        })()
      }, 10_000).unref?.()
      return { success: true, message: '已打开终端，请在终端中完成登录' }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return { success: false, message: `打开终端失败: ${message}` }
    }
  })
}

export function triggerStartupDetection(windowGetter: () => BrowserWindow | null) {
  setTimeout(() => {
    void (async () => {
      try {
        const results = await detector.detectAll()
        const window = windowGetter()
        if (window && !window.isDestroyed()) window.webContents.send('cli:status-update', results)
      } catch (error) {
        console.error('[CliHandler] 启动检测失败:', error)
      }
    })()
  }, 3_500).unref?.()
}
