// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs/promises'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import lockfile from 'proper-lockfile'

const sharingErrors = new Set(['EPERM', 'EACCES', 'EBUSY'])
const cleanupOptions = { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }

async function renameDirectory(from, to) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fs.rename(from, to)
    } catch (error) {
      if (process.platform !== 'win32' || !sharingErrors.has(error.code) || attempt >= 6) throw error
      await delay((attempt + 1) * 100)
    }
  }
}

async function hasDirectory(directory) {
  try {
    const stat = await fs.lstat(directory)
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`Expected a regular plugin output directory: ${directory}`)
    return true
  } catch (error) {
    if (error.code === 'ENOENT') return false
    throw error
  }
}

// Compare actual resources, including their names and types. An old integrity
// manifest alone cannot establish that the installed bytes are still intact.
async function samePackage(staged, current) {
  const expected = await fs.readdir(staged, { withFileTypes: true })
  const actual = new Map((await fs.readdir(current, { withFileTypes: true })).map(entry => [entry.name, entry]))
  if (expected.length !== actual.size) return false
  for (const entry of expected) {
    const other = actual.get(entry.name)
    const source = path.join(staged, entry.name)
    const target = path.join(current, entry.name)
    if (entry.isDirectory() && other?.isDirectory()) {
      if (!await samePackage(source, target)) return false
    } else if (entry.isFile() && other?.isFile()) {
      const [left, right] = await Promise.all([fs.readFile(source), fs.readFile(target)])
      if (!left.equals(right)) return false
    } else return false
  }
  return true
}

export async function cleanPluginBuildDirectory(directory) {
  try {
    await fs.rm(directory, cleanupOptions)
  } catch (error) {
    // Only disposable staging or a superseded backup reaches this function.
    // Both live outside build/plugins and cannot enter the shipped package.
    if (process.platform !== 'win32' || !sharingErrors.has(error.code)) throw error
    console.warn(`Plugin build cleanup deferred for ${directory}: ${error.code}`)
  }
}

export async function publishPluginDirectory(staged, output, { checking, staleMessage }) {
  const buildRoot = path.dirname(path.dirname(output))
  const prefix = path.join(buildRoot, `.hbs-${path.basename(output)}`)
  const previous = `${prefix}.previous`
  const release = await lockfile.lock(output, {
    realpath: false, lockfilePath: `${prefix}.lock`,
    retries: { retries: 15, minTimeout: 100, maxTimeout: 2000 },
  })
  try {
    let exists = await hasDirectory(output)
    let saved = await hasDirectory(previous)
    if (saved && !exists) {
      // Recover an interrupted replacement before deciding what to publish.
      await renameDirectory(previous, output)
      exists = true
      saved = false
    }
    if (exists && await samePackage(staged, output)) {
      if (saved) await cleanPluginBuildDirectory(previous)
      return
    }
    if (exists && checking) throw new Error(staleMessage)
    if (saved) await fs.rm(previous, cleanupOptions)
    if (exists) await renameDirectory(output, previous)
    try {
      await renameDirectory(staged, output)
    } catch (publishError) {
      if (exists) {
        try {
          await renameDirectory(previous, output)
        } catch (restoreError) {
          throw new AggregateError([publishError, restoreError], `Plugin publication failed. Previous package retained at ${previous}`)
        }
      }
      throw publishError
    }
    if (exists) await cleanPluginBuildDirectory(previous)
  } finally {
    await release()
  }
}
