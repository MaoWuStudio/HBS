// SPDX-License-Identifier: MPL-2.0
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { diagnosticKey, projectDiagnostic, type DiagnosticEvent, type DiagnosticInput } from './diagnostic-events'

const SEGMENT_BYTES = 2 * 1024 * 1024
const BATCH_BYTES = 64 * 1024

/** One writer per desktop profile. No filesystem work on the chat/stream path. */
export function createDiagnosticJournal(directory: string) {
  const files = Array.from({ length: 4 }, (_, i) => path.join(directory, 'events-' + i + '.jsonl'))
  let active = -1
  let size = 0
  let pending = ''
  let bytes = 0
  let lost = 0
  let timer: NodeJS.Timeout | undefined
  let writing: Promise<void> | undefined
  let urgent = false

  async function segments() {
    const result: { index: number; modified: number; size: number }[] = []
    let incomplete = false
    for (const [index, file] of files.entries()) {
      const stat = await fs.lstat(file).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') incomplete = true
      })
      if (!stat) continue
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > SEGMENT_BYTES) {
        incomplete = true
        continue
      }
      result.push({ index, modified: stat.mtimeMs, size: stat.size })
    }
    return { files: result.sort((a, b) => a.modified - b.modified || a.index - b.index), incomplete }
  }

  async function append(batch: string, length: number) {
    if (active < 0) {
      await fs.mkdir(directory, { recursive: true, mode: 0o700 })
      const root = await fs.lstat(directory)
      if (!root.isDirectory()) throw new Error('Invalid diagnostic directory')
      const latest = (await segments()).files.at(-1)
      active = latest?.index ?? 0
      size = latest?.size ?? 0
    }
    if (size + length > SEGMENT_BYTES) {
      active = (active + 1) % files.length
      size = 0
    }
    const file = files[active]
    const stat = await fs.lstat(file).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
    })
    if (stat && (!stat.isFile() || stat.nlink !== 1 || stat.size > SEGMENT_BYTES || (size && size !== stat.size))) {
      throw new Error('Invalid diagnostic segment')
    }
    if (!stat) size = 0
    if (!size && stat) await fs.unlink(file)
    await fs.writeFile(file, batch, { flag: size ? 'a' : 'wx', mode: 0o600 })
    size += length
  }

  function schedule() {
    if (timer || writing) return
    timer = setTimeout(start, 1000)
    timer.unref()
  }

  function start() {
    if (writing || !pending) return
    clearTimeout(timer)
    timer = undefined
    const batch = pending
    const length = bytes
    pending = ''
    bytes = 0
    urgent = false
    writing = append(batch, length).catch(() => {
      active = -1
      lost += batch.split('\n').length - 1
    }).finally(() => {
      writing = undefined
      if (pending) {
        if (urgent) start()
        else schedule()
      }
    })
  }

  function record(input: DiagnosticInput) {
    try {
      const event = projectDiagnostic({ ...input, time: Date.now() })
      if (!event) return
      const gap = lost ? JSON.stringify({ kind: 'records_lost', time: event.time, lost }) + '\n' : ''
      // Keep the opaque support ID only in the local journal. projectDiagnostic
      // drops it on readback, so snapshots and archives only see the reference.
      const id = input.vertexSupportId
      const local = event.kind === 'vertex_request_id' && event.protocol === 'google-generate-content'
        && event.vertexIdSource && typeof id === 'string' && id
        ? { ...event, vertexSupportId: id, response: diagnosticKey(id) } : event
      const line = gap + JSON.stringify(local) + '\n'
      const length = Buffer.byteLength(line)
      // Leave space for the failure itself during bursts while the previous batch is in flight.
      const priority = event.state === 'failed' || event.state === 'incomplete' || event.kind === 'boot'
      const capacity = priority ? BATCH_BYTES : BATCH_BYTES - 4096
      if (bytes + length > capacity) start()
      if (bytes + length > capacity) {
        lost++
        return
      }
      lost = 0
      pending += line
      bytes += length
      urgent ||= priority
      if (urgent) start()
      else schedule()
    } catch { lost++ }
  }

  async function flush() {
    // Only wait for work already queued. New requests must not keep an export waiting indefinitely.
    if (writing) await writing
    start()
    await writing
  }

  async function snapshot() {
    await flush()
    const events: DiagnosticEvent[] = []
    const list = await segments()
    let incomplete = lost > 0 || list.incomplete
    for (const { index, size: length } of list.files) {
      try {
        const data = await fs.readFile(files[index], 'utf8')
        if (Buffer.byteLength(data) !== length) incomplete = true
        let processed = 0
        for (const line of data.split('\n')) {
          if (!line) continue
          try {
            const event = projectDiagnostic(JSON.parse(line))
            if (event) events.push(event)
            if (!event || event.kind === 'records_lost') incomplete = true
          } catch { incomplete = true }
          if (++processed % 512 === 0) await setImmediate()
        }
      } catch { incomplete = true }
    }
    return { events, incomplete }
  }
  return { record, flush, snapshot }
}

let journal: ReturnType<typeof createDiagnosticJournal> | undefined

export function startDiagnosticJournal(userData: string) {
  journal = createDiagnosticJournal(path.join(userData, 'logs', 'diagnostics'))
  return journal
}

export function recordDiagnostic(input: DiagnosticInput) {
  journal?.record(input)
}
