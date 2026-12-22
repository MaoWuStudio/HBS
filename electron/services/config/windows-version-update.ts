// SPDX-License-Identifier: MPL-2.0
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, readFile, realpath } from 'node:fs/promises'
import path from 'node:path'
import type { UpdateDownloadedEvent } from 'electron-updater'

export interface PreparedWindowsUpdate {
  verify(): Promise<void>
  activate(restart: boolean): boolean
}

function startWorker(worker: string, args: string[]) {
  const child = spawn(worker, args, { windowsHide: true, detached: true, stdio: 'ignore' })
  child.on('error', (error) => console.error('[AppUpdate] Worker launch failed:', error))
  child.on('exit', code => {
    if (code !== 0) console.warn('[AppUpdate] Worker failed:', args[0], code)
  })
  child.unref()
  return child.pid !== undefined
}

async function installerDigest(file: string) {
  const hash = createHash('sha512')
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return hash.digest('base64')
}

async function requireFile(filename: string) {
  const stat = await lstat(filename)
  if (!stat.isFile() || path.relative(await realpath(filename), filename)) throw new Error('更新文件路径已发生变化。')
  return stat
}

function stageError(code: number | null) {
  if (code === 112) return new Error('磁盘可用空间不足，请释放空间后重试更新。')
  if (code === 32 || code === 5) return new Error('更新文件被占用或无法写入，请检查安装目录后重试。')
  return new Error('新版本解压或校验失败，当前版本已保留。' + (code === null ? '' : ' (' + code + ')'))
}

async function runChecked(file: string, args: string[], cwd: string, env = process.env) {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(file, args, { windowsHide: true, stdio: 'ignore', cwd, env })
    child.once('error', reject)
    child.once('exit', code => code === 0 ? resolve() : reject(stageError(code)))
  })
}

// Only the versioned Windows layout enters this flow. The first transition
// from a flat client is handled by the *new* installer, not by the old app.
export function windowsVersionInstallation(executable: string) {
  const dir = path.dirname(executable)
  const from = path.basename(dir)
  const versions = path.dirname(dir)
  if (!/^[a-f0-9]{32}$/u.test(from) || path.basename(versions) !== 'versions') return undefined
  const root = path.dirname(versions)
  const launcher = path.join(root, path.basename(executable))
  const worker = path.join(dir, 'HbsUpdate.exe')
  const pointer = path.join(root, 'current.json')
  const checkCurrent = async () => {
    await Promise.all([requireFile(launcher), requireFile(worker), requireFile(pointer)])
    const state: unknown = JSON.parse(await readFile(pointer, 'utf8'))
    if (!state || typeof state !== 'object' || !('current' in state) || state.current !== from) {
      throw new Error('安装版本已切换，请重新启动鸿宝书。')
    }
  }
  let confirmed = false
  return {
    launcher,
    confirm() {
      if (confirmed) return
      confirmed = true
      void checkCurrent().then(() => startWorker(worker, ['confirm', String(process.pid)]))
        .catch(error => console.warn('[AppUpdate] Startup confirmation failed:', error))
    },
    async prepare(event: UpdateDownloadedEvent, userDataDir?: string): Promise<PreparedWindowsUpdate> {
      const file = event.downloadedFile
      const [info] = event.files
      await checkCurrent()
      if (!info || !file || !path.isAbsolute(file) || (await requireFile(file)).size !== info.size
        || await installerDigest(file) !== info.sha512) {
        throw new Error('更新安装包校验失败，当前版本已保留。')
      }
      const id = randomUUID().replaceAll('-', '')
      const target = path.join(versions, id)
      const inventory = path.join(target, '.hbs-files')
      // An older installer that does not speak the staging protocol must
      // fail its existing ticket/target check before touching the live app.
      await runChecked(file, ['/S', '--updated'], root, {
        ...process.env,
        HBS_SETUP_TICKET: 'hbs-stage', HBS_SETUP_TARGET: 'invalid-stage-target',
        HBS_SETUP_STAGE: id, HBS_SETUP_EXPECTED_ROOT: root, HBS_SETUP_FROM: from,
      })
      await requireFile(inventory)
      const contents = await readFile(inventory, 'utf8')
      if (!contents.startsWith(event.version + '\n')) throw stageError(null)
      const digest = createHash('sha256').update(contents).digest('hex')
      console.info('[AppUpdate] Version prepared:', event.version, id)
      return {
        async verify() {
          await checkCurrent()
          await runChecked(worker, ['verify', id, digest], root)
        },
        activate(restart) {
          // Preserve an explicit profile without replaying file-open or protocol arguments.
          const args = ['activate', id, String(process.pid), digest, file, restart ? 'restart' : 'quit']
          if (restart && userDataDir) args.push(userDataDir)
          return startWorker(worker, args)
        },
      }
    },
  }
}
