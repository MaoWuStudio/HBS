// SPDX-License-Identifier: MPL-2.0
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { rename, rm } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { StringDecoder } from 'node:string_decoder'

export interface MediaToolchain { readonly ffmpegPath: string; readonly ffprobePath: string }

export function record(input: unknown, field = '对象'): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('需要' + field)
  return input as Record<string, unknown>
}
export function textField(input: unknown, field: string): string {
  if (typeof input !== 'string' || !input.length) throw new TypeError('缺少' + field)
  return input
}
export function positive(input: unknown, field: string): number {
  if (typeof input !== 'number' || !Number.isSafeInteger(input) || input < 1) throw new RangeError(field)
  return input
}
export function localPath(input: unknown): string { return resolve(textField(input, '文件路径')) }
export function toolsFrom(input: unknown): MediaToolchain {
  const v = record(input)
  return { ffmpegPath: localPath(v.ffmpegPath), ffprobePath: localPath(v.ffprobePath) }
}

export async function* commandOutput(exe: string, args: string[], signal?: AbortSignal): AsyncGenerator<Buffer> {
  signal?.throwIfAborted()
  const child = spawn(exe, args, { shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], signal })
  let stderr = ''
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk })
  let error: Error | undefined
  child.on('error', e => { error = e })
  const done = new Promise<number | null>(accept => child.once('close', accept))
  try {
    for await (const chunk of child.stdout) yield chunk as Buffer
    const status = await done
    signal?.throwIfAborted()
    if (error) throw error
    if (status !== 0) throw new Error(basename(exe) + ' 退出码 ' + status + ' ' + stderr.trim())
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill()
    await done
  }
}
export async function commandText(exe: string, args: string[], signal?: AbortSignal) {
  const decoder = new StringDecoder('utf8')
  let output = ''
  for await (const chunk of commandOutput(exe, args, signal)) output += decoder.write(chunk)
  return output + decoder.end()
}
export async function* lines(chunks: AsyncIterable<Buffer>) {
  const decoder = new StringDecoder('utf8')
  let remainder = ''
  for await (const chunk of chunks) {
    const parts = (remainder + decoder.write(chunk)).split(/\r?\n/)
    remainder = parts.pop()!
    yield* parts
  }
  remainder += decoder.end()
  if (remainder) yield remainder
}
export async function atomicOutput(destination: unknown, generate: (temp: string) => Promise<void>) {
  const path = localPath(destination)
  const temp = join(dirname(path), '.' + randomUUID() + '-' + basename(path))
  try {
    await generate(temp)
    await rename(temp, path)
    return path
  } finally {
    await rm(temp, { force: true })
  }
}
