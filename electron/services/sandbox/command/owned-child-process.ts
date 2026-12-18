// SPDX-License-Identifier: MPL-2.0
import { execFile, type ChildProcess } from 'child_process'
import path from 'node:path'

/** Terminate a process launched by this Host. POSIX callers own a detached group. */
export async function terminateOwnedChildProcessTree(child: ChildProcess): Promise<void> {
  const pid = child.pid
  if (pid && process.platform !== 'win32') {
    try { process.kill(-pid, 'SIGKILL'); return } catch { /* The group may already have exited. */ }
  }
  if (child.exitCode != null || child.signalCode != null) return
  if (pid && process.platform === 'win32') {
    const systemRoot = process.env.SystemRoot ?? 'C:\\Windows'
    if (path.isAbsolute(systemRoot)) {
      const killedTree = await new Promise<boolean>(resolve => {
        const executable = path.join(systemRoot, 'System32', 'taskkill.exe')
        execFile(executable, ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 5_000 }, error => resolve(!error))
      })
      if (killedTree || child.exitCode != null || child.signalCode != null) return
    }
  }
  try { child.kill() } catch { /* The close event still owns cleanup. */ }
}
