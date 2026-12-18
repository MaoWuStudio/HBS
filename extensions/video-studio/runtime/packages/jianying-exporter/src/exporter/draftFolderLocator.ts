// SPDX-License-Identifier: MPL-2.0
import { stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

export async function locateDraftRoot(customRoot?: unknown): Promise<string> {
  if (customRoot !== undefined) {
    if (typeof customRoot !== 'string' || !customRoot.trim()) throw new TypeError('草稿根目录必须是路径')
    return resolve(customRoot)
  }
  const suffix = ['JianyingPro', 'User Data', 'Projects', 'com.lveditor.draft']
  const candidates: string[] = []
  if (process.platform === 'win32') {
    candidates.push(join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), ...suffix), 'D:\\JianyingPro Drafts')
  } else if (process.platform === 'darwin') {
    candidates.push(join(homedir(), 'Movies', ...suffix))
  }
  for (const path of candidates) {
    try {
      if ((await stat(path)).isDirectory()) return path
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
    }
  }
  if (candidates[0]) return candidates[0]
  throw new Error('此平台需要指定草稿根目录 outputRoot')
}
