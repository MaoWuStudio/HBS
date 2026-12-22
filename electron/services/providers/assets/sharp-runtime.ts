// SPDX-License-Identifier: MPL-2.0
import { spawn, type ChildProcessByStdio } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import type { Readable, Writable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import type { Sharp } from 'sharp'

const currentModulePath = typeof __filename === 'string'
  ? __filename
  : fileURLToPath(import.meta.url)
const currentModuleDir = path.dirname(currentModulePath)
const moduleRequire = createRequire(currentModulePath)

const EMPTY_BUFFER = Buffer.alloc(0)
const MAX_HEADER_BYTES = 1024 * 1024

export class SharpOperationFailedError extends Error {
  constructor(message = 'sharp_operation_failed', options?: ErrorOptions) {
    super(message, options)
    this.name = 'SharpOperationFailedError'
  }
}

export interface SharpImageMetadata {
  readonly orientation?: number
  readonly pages?: number
  readonly width?: number
  readonly height?: number
  readonly format?: string
  readonly hasAlpha?: boolean
}

export type SharpOutputFormatSpec =
  | Readonly<{ kind: 'jpeg'; quality: number; chromaSubsampling: string }>
  | Readonly<{ kind: 'webp'; lossless: boolean; effort?: number; quality?: number }>
  | Readonly<{ kind: 'png'; compressionLevel: number }>

export interface SharpImageTransformInput {
  readonly buffer: Buffer
  readonly autoOrient?: boolean
  readonly extract?: Readonly<{
    left: number
    top: number
    width: number
    height: number
  }>
  readonly resize?: Readonly<{
    width: number
    height: number
    fit: 'inside'
    withoutEnlargement: boolean
  }>
  readonly format: SharpOutputFormatSpec
}

export interface IsolatedSharpLaunchSpec {
  readonly command: string
  readonly argsPrefix: readonly string[]
  readonly env?: Readonly<Record<string, string | undefined>>
}

export interface IsolatedSharpClientOptions {
  readonly resolveLaunchSpec?: () => IsolatedSharpLaunchSpec
  readonly resolveSharpModulePath?: () => string
  readonly allowElectronWorkerForTesting?: boolean
}

export interface IsolatedSharpClient {
  verifyPixelsDecodable(buffer: Buffer, signal?: AbortSignal, strict?: boolean): Promise<void>
  readMetadata(buffer: Buffer, signal?: AbortSignal): Promise<SharpImageMetadata>
  transformImage(input: SharpImageTransformInput, signal: AbortSignal): Promise<Buffer>
  dispose(): void
}

const sharpWorkerScript = (allowElectronForTesting: boolean) => `'use strict';
(() => {
  const EMPTY = Buffer.alloc(0);
  const active = new Map();
  let writeChain = Promise.resolve();

  function writeChunk(chunk) {
    return new Promise((resolve, reject) => {
      process.stdout.write(chunk, (err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }

  function sendFrame(header, payload, wipePayloadAfterWrite) {
    const headerBuf = Buffer.from(JSON.stringify(header), 'utf8');
    const prefix = Buffer.allocUnsafe(8);
    prefix.writeUInt32BE(headerBuf.byteLength, 0);
    prefix.writeUInt32BE(payload.byteLength, 4);
    writeChain = writeChain.then(async () => {
      await writeChunk(prefix);
      await writeChunk(headerBuf);
      if (payload.byteLength > 0) {
        await writeChunk(payload);
      }
      if (wipePayloadAfterWrite && payload.byteLength > 0) {
        payload.fill(0);
      }
    }).catch(() => {
      if (wipePayloadAfterWrite && payload.byteLength > 0) {
        payload.fill(0);
      }
      process.exit(1);
    });
    return writeChain;
  }

  // An Electron executable can masquerade as node. Refuse it before libvips
  // is loaded, since even requiring the native module can crash the process.
  if (process.versions.electron && !${allowElectronForTesting}) {
    sendFrame({ type: 'boot_error', code: 'electron_worker' }, EMPTY, false).finally(() => process.exit(2));
    return;
  }

  let sharp;
  try {
    const mod = require(process.env.HBS_SHARP_MODULE_PATH || 'sharp');
    sharp = mod && mod.default ? mod.default : mod;
    if (typeof sharp !== 'function') {
      throw new Error('sharp_export_not_callable');
    }
  } catch (err) {
    sendFrame({
      type: 'boot_error',
      message: err && err.message ? String(err.message) : 'sharp_load_failed',
      code: err && err.code ? String(err.code) : undefined,
    }, EMPTY, false).finally(() => process.exit(2));
    return;
  }

  sendFrame({
    type: 'ready',
    electron: Boolean(process.versions && process.versions.electron),
    node: process.version,
  }, EMPTY, false);

  async function handleMessage(header, payload) {
    if (!header || typeof header !== 'object') return;
    if (header.op === 'cancel') {
      const target = active.get(header.id);
      if (target) {
        try { target.destroy(); } catch {}
      }
      return;
    }
    const id = header.id;
    try {
      if (header.op === 'verify_pixels') {
        const pipeline = sharp(payload, { failOn: header.strict ? 'warning' : 'error', limitInputPixels: false })
          .resize(1, 1, { fit: 'fill' })
          .raw();
        active.set(id, pipeline);
        try {
          const pixels = await pipeline.toBuffer();
          pixels.fill(0);
          await sendFrame({ type: 'response', id, ok: true }, EMPTY, false);
        } finally {
          active.delete(id);
        }
        return;
      }
      if (header.op === 'metadata') {
        const pipeline = sharp(payload, { failOn: 'error', limitInputPixels: false });
        active.set(id, pipeline);
        try {
          const meta = await pipeline.metadata();
          await sendFrame({
            type: 'response',
            id,
            ok: true,
            metadata: {
              orientation: meta.orientation,
              pages: meta.pages,
              width: meta.width,
              height: meta.height,
              format: meta.format,
              hasAlpha: meta.hasAlpha,
            },
          }, EMPTY, false);
        } finally {
          active.delete(id);
        }
        return;
      }
      if (header.op === 'transform') {
        let pipeline = sharp(payload, { failOn: 'error', limitInputPixels: false });
        if (header.autoOrient) pipeline = pipeline.autoOrient();
        if (header.extract) pipeline = pipeline.extract(header.extract);
        if (header.resize) pipeline = pipeline.resize(header.resize);
        const fmt = header.format;
        if (fmt && fmt.kind === 'jpeg') {
          pipeline = pipeline.jpeg({ quality: fmt.quality, chromaSubsampling: fmt.chromaSubsampling });
        } else if (fmt && fmt.kind === 'webp') {
          pipeline = pipeline.webp({ lossless: fmt.lossless, effort: fmt.effort, quality: fmt.quality });
        } else {
          pipeline = pipeline.png({ compressionLevel: fmt ? fmt.compressionLevel : 9 });
        }
        active.set(id, pipeline);
        try {
          const out = await pipeline.toBuffer();
          await sendFrame({ type: 'response', id, ok: true }, out, true);
        } finally {
          active.delete(id);
        }
        return;
      }
      await sendFrame({
        type: 'response',
        id,
        ok: false,
        errorKind: 'protocol_error',
        message: 'unknown_sharp_worker_op',
      }, EMPTY, false);
    } catch (err) {
      await sendFrame({
        type: 'response',
        id,
        ok: false,
        errorKind: 'sharp_operation_failed',
        message: err && err.message ? String(err.message) : 'sharp_operation_failed',
      }, EMPTY, false);
    } finally {
      if (payload.byteLength > 0) {
        payload.fill(0);
      }
    }
  }

  const chunks = [];
  let buffered = 0;

  function consumeBytes(length) {
    if (length === 0) return EMPTY;
    if (chunks.length === 1 && chunks[0].byteLength === length) {
      buffered = 0;
      return chunks.shift();
    }
    const out = Buffer.allocUnsafe(length);
    let offset = 0;
    while (offset < length) {
      const head = chunks[0];
      const take = Math.min(head.byteLength, length - offset);
      head.copy(out, offset, 0, take);
      offset += take;
      if (take === head.byteLength) {
        chunks.shift();
      } else {
        chunks[0] = head.subarray(take);
      }
    }
    buffered -= length;
    return out;
  }

  function drainFrames() {
    while (buffered >= 8) {
      const prefix = buffered >= 8 && chunks[0].byteLength >= 8
        ? chunks[0]
        : Buffer.concat(chunks, 8);
      const headerLen = prefix.readUInt32BE(0);
      const payloadLen = prefix.readUInt32BE(4);
      if (headerLen === 0 || headerLen > ${MAX_HEADER_BYTES}) {
        process.exit(3);
        return;
      }
      const total = 8 + headerLen + payloadLen;
      if (buffered < total) return;
      consumeBytes(8);
      const headerBytes = consumeBytes(headerLen);
      const payloadBytes = consumeBytes(payloadLen);
      let header;
      try {
        header = JSON.parse(headerBytes.toString('utf8'));
      } catch {
        if (payloadBytes.byteLength > 0) payloadBytes.fill(0);
        process.exit(3);
        return;
      }
      void handleMessage(header, payloadBytes);
    }
  }

  process.stdin.on('data', (chunk) => {
    chunks.push(chunk);
    buffered += chunk.byteLength;
    drainFrames();
  });
  process.stdin.on('end', () => {
    writeChain.finally(() => process.exit(0));
  });
})();`

class BinaryFrameReader {
  readonly #chunks: Buffer[] = []
  #buffered = 0

  push(chunk: Buffer, onFrame: (header: Record<string, unknown>, payload: Buffer) => void): void {
    this.#chunks.push(chunk)
    this.#buffered += chunk.byteLength
    while (this.#buffered >= 8) {
      const prefix = this.#chunks[0]!.byteLength >= 8
        ? this.#chunks[0]!
        : Buffer.concat(this.#chunks, 8)
      const headerLen = prefix.readUInt32BE(0)
      const payloadLen = prefix.readUInt32BE(4)
      if (headerLen === 0 || headerLen > MAX_HEADER_BYTES) {
        throw new Error('sharp_isolated_worker_invalid_frame')
      }
      const total = 8 + headerLen + payloadLen
      if (this.#buffered < total) return
      this.#consume(8)
      const headerBytes = this.#consume(headerLen)
      const payloadBytes = this.#consume(payloadLen)
      const parsed: unknown = JSON.parse(headerBytes.toString('utf8'))
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        if (payloadBytes.byteLength > 0) payloadBytes.fill(0)
        throw new Error('sharp_isolated_worker_invalid_header')
      }
      onFrame(parsed as Record<string, unknown>, payloadBytes)
    }
  }

  clear(): void {
    for (const chunk of this.#chunks) chunk.fill(0)
    this.#chunks.length = 0
    this.#buffered = 0
  }

  #consume(length: number): Buffer {
    if (length === 0) return EMPTY_BUFFER
    if (this.#chunks.length === 1 && this.#chunks[0]!.byteLength === length) {
      this.#buffered = 0
      return this.#chunks.shift()!
    }
    const out = Buffer.allocUnsafe(length)
    let offset = 0
    while (offset < length) {
      const head = this.#chunks[0]!
      const take = Math.min(head.byteLength, length - offset)
      head.copy(out, offset, 0, take)
      offset += take
      if (take === head.byteLength) {
        this.#chunks.shift()
      } else {
        this.#chunks[0] = head.subarray(take)
      }
    }
    this.#buffered -= length
    return out
  }
}

function defaultResolveSharpModulePath(): string {
  const explicitSharp = process.env.HBS_SHARP_MODULE_PATH?.trim()
  if (explicitSharp) return explicitSharp
  try {
    const resolved = moduleRequire.resolve('sharp')
    return resolved.replace(/([\\/])app\.asar([\\/])/u, '$1app.asar.unpacked$2')
  } catch (primaryError) {
    const fallbackAnchors: string[] = ['/opt/hbs/app/package.json']
    try {
      const execDir = path.dirname(fs.realpathSync(process.execPath))
      fallbackAnchors.unshift(path.resolve(execDir, '../../../package.json'))
    } catch {
      // Ignore realpath failure and continue with static packaged anchor.
    }
    for (const anchor of fallbackAnchors) {
      try {
        if (!fs.existsSync(anchor)) continue
        const resolved = createRequire(anchor).resolve('sharp')
        return resolved.replace(/([\\/])app\.asar([\\/])/u, '$1app.asar.unpacked$2')
      } catch {
        // Try next anchor.
      }
    }
    throw primaryError
  }
}

function isAcceptableVanillaNodeExecutable(candidatePath: string, currentExecRealPath: string | null): boolean {
  try {
    const stat = fs.statSync(candidatePath)
    if (!stat.isFile()) return false
    if (process.platform !== 'win32' && (stat.mode & 0o111) === 0) return false
    const real = fs.realpathSync(candidatePath)
    if (currentExecRealPath && real === currentExecRealPath) return false
    if (path.basename(real).toLowerCase().includes('electron')) return false
    const fd = fs.openSync(candidatePath, 'r')
    try {
      const probe = Buffer.alloc(Math.min(4096, Math.max(16, stat.size)))
      const bytesRead = fs.readSync(fd, probe, 0, probe.byteLength, 0)
      if (bytesRead >= 4 && probe[0] === 0x7f && probe[1] === 0x45 && probe[2] === 0x4c && probe[3] === 0x46) {
        return true
      }
      if (bytesRead >= 2 && probe[0] === 0x23 && probe[1] === 0x21) {
        const script = probe.subarray(0, bytesRead).toString('utf8')
        if (script.includes('ELECTRON_RUN_AS_NODE') || script.includes('/runtime/electron')) {
          return false
        }
        return true
      }
    } finally {
      fs.closeSync(fd)
    }
    return false
  } catch {
    return false
  }
}

export function resolveLinuxVanillaNodeLaunchSpec(
  env: Readonly<Record<string, string | undefined>> = process.env,
): IsolatedSharpLaunchSpec {
  const explicitNode = env.HBS_SHARP_NODE_BINARY?.trim()
  if (explicitNode) {
    if (!fs.existsSync(explicitNode)) {
      throw new Error('sharp_linux_isolated_node_configured_missing')
    }
    const stageLoader = env.HBS_SHARP_STAGE_LOADER?.trim()
    const stageLibDir = env.HBS_SHARP_STAGE_LIB_DIR?.trim()
    if (stageLoader) {
      return {
        command: stageLoader,
        argsPrefix: [
          '--inhibit-cache',
          ...(stageLibDir ? ['--library-path', stageLibDir] : []),
          explicitNode,
        ],
      }
    }
    return { command: explicitNode, argsPrefix: [] }
  }

  let currentExecRealPath: string | null = null
  try {
    currentExecRealPath = fs.realpathSync(process.execPath)
  } catch {
    currentExecRealPath = null
  }

  const execRelativeCandidates = currentExecRealPath
    ? [
        path.resolve(path.dirname(currentExecRealPath), '../../../../bin/hbs-node'),
        path.resolve(path.dirname(currentExecRealPath), '../../../../node/bin/node'),
      ]
    : []
  const packagedCandidates = [
    ...(path.basename(path.dirname(currentModuleDir)) === 'app.asar'
      ? [path.resolve(currentModuleDir, '../../bin/hbs-node')]
      : []),
    path.resolve(currentModuleDir, '../bin/hbs-node'),
    path.resolve(currentModuleDir, '../node/bin/node'),
    ...execRelativeCandidates,
    '/opt/hbs/bin/hbs-node',
    '/opt/hbs/node/bin/node',
  ]
  for (const candidate of packagedCandidates) {
    if (isAcceptableVanillaNodeExecutable(candidate, currentExecRealPath)) {
      return { command: candidate, argsPrefix: [] }
    }
  }

  const pathDirs = (env.PATH ?? '')
    .split(path.delimiter)
    .map(entry => entry.trim())
    .filter(Boolean)
  for (const dir of [...pathDirs, '/usr/local/bin', '/usr/bin']) {
    const candidate = path.join(dir, 'node')
    if (isAcceptableVanillaNodeExecutable(candidate, currentExecRealPath)) {
      return { command: candidate, argsPrefix: [] }
    }
  }

  throw new Error('sharp_linux_isolated_node_unavailable')
}

interface PendingIsolatedRequest {
  readonly id: number
  readonly resolve: (value: { header: Record<string, unknown>; payload: Buffer }) => void
  readonly reject: (error: unknown) => void
  cancelled: boolean
}

type IsolatedChild = ChildProcessByStdio<Writable, Readable, Readable>

export function createIsolatedSharpClient(options: IsolatedSharpClientOptions = {}): IsolatedSharpClient {
  const resolveLaunchSpec = options.resolveLaunchSpec ?? (() => resolveLinuxVanillaNodeLaunchSpec())
  const resolveSharpPath = options.resolveSharpModulePath ?? defaultResolveSharpModulePath
  let activeSessionPromise: Promise<WorkerSession> | null = null
  let nextRequestId = 1
  let disposed = false

  interface WorkerSession {
    readonly child: IsolatedChild
    writeFrame(header: Record<string, unknown>, payload: Buffer): Promise<void>
    sendRequest(
      header: Record<string, unknown>,
      payload: Buffer,
      signal?: AbortSignal,
    ): Promise<{ header: Record<string, unknown>; payload: Buffer }>
    close(): void
  }

  function updateRefState(child: IsolatedChild, shouldRef: boolean): void {
    if (shouldRef) {
      child.ref()
      ;(child.stdout as unknown as { ref?: () => void }).ref?.()
    } else {
      child.unref()
      ;(child.stdin as unknown as { unref?: () => void }).unref?.()
      ;(child.stdout as unknown as { unref?: () => void }).unref?.()
      ;(child.stderr as unknown as { unref?: () => void }).unref?.()
    }
  }

  function startSession(): Promise<WorkerSession> {
    if (disposed) {
      return Promise.reject(new Error('sharp_isolated_client_disposed'))
    }
    if (activeSessionPromise) return activeSessionPromise

    const sessionPromise = new Promise<WorkerSession>((resolveReady, rejectReady) => {
      let launch: IsolatedSharpLaunchSpec
      let sharpModulePath: string
      try {
        launch = resolveLaunchSpec()
        sharpModulePath = resolveSharpPath()
      } catch (error) {
        rejectReady(error)
        return
      }

      const childEnv: NodeJS.ProcessEnv = {
        ...process.env,
        HBS_SHARP_MODULE_PATH: sharpModulePath,
      }
      delete childEnv.ELECTRON_RUN_AS_NODE
      delete childEnv.NODE_OPTIONS
      if (launch.env) {
        for (const [key, value] of Object.entries(launch.env)) {
          if (value === undefined) delete childEnv[key]
          else childEnv[key] = value
        }
      }

      const child = spawn(
        launch.command,
        [...launch.argsPrefix, '--no-warnings', '-e', sharpWorkerScript(options.allowElectronWorkerForTesting === true)],
        {
          env: childEnv,
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        },
      )

      const pending = new Map<number, PendingIsolatedRequest>()
      const reader = new BinaryFrameReader()
      let readySettled = false
      let closed = false
      let stderrTail = ''
      let writeChain = Promise.resolve()

      const onProcessExit = () => {
        try { child.kill() } catch { /* best-effort teardown */ }
      }
      process.once('exit', onProcessExit)

      const writeChunk = (chunk: Buffer): Promise<void> => new Promise((resolve, reject) => {
        child.stdin.write(chunk, (err) => {
          if (err) reject(err)
          else resolve()
        })
      })

      const writeFrame = (header: Record<string, unknown>, payload: Buffer): Promise<void> => {
        const headerBytes = Buffer.from(JSON.stringify(header), 'utf8')
        const prefix = Buffer.allocUnsafe(8)
        prefix.writeUInt32BE(headerBytes.byteLength, 0)
        prefix.writeUInt32BE(payload.byteLength, 4)
        const next = writeChain.then(async () => {
          if (closed) throw new Error('sharp_isolated_worker_closed')
          await writeChunk(prefix)
          await writeChunk(headerBytes)
          if (payload.byteLength > 0) {
            await writeChunk(payload)
          }
        })
        writeChain = next.catch(() => undefined)
        return next
      }

      const failSession = (reason: Error) => {
        if (closed) return
        closed = true
        process.removeListener('exit', onProcessExit)
        if (activeSessionPromise === sessionPromise) {
          activeSessionPromise = null
        }
        reader.clear()
        try { child.kill() } catch { /* already dead */ }
        if (!readySettled) {
          readySettled = true
          rejectReady(reason)
        }
        for (const item of pending.values()) {
          if (!item.cancelled) {
            item.reject(reason)
          }
        }
        pending.clear()
      }

      const session: WorkerSession = {
        child,
        writeFrame,
        sendRequest(header, payload, signal) {
          signal?.throwIfAborted()
          if (closed) {
            return Promise.reject(new Error('sharp_isolated_worker_closed'))
          }
          const id = nextRequestId++
          return new Promise((resolve, reject) => {
            const entry: PendingIsolatedRequest = {
              id,
              cancelled: false,
              resolve: (result) => {
                cleanupAbort()
                resolve(result)
              },
              reject: (err) => {
                cleanupAbort()
                reject(err)
              },
            }
            const onAbort = () => {
              if (!pending.has(id)) return
              entry.cancelled = true
              pending.delete(id)
              if (pending.size === 0) updateRefState(child, false)
              void writeFrame({ op: 'cancel', id }, EMPTY_BUFFER).catch(() => undefined)
              reject(signal!.reason ?? Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' }))
            }
            const cleanupAbort = () => {
              signal?.removeEventListener('abort', onAbort)
            }
            signal?.addEventListener('abort', onAbort, { once: true })
            pending.set(id, entry)
            updateRefState(child, true)
            void writeFrame({ ...header, id }, payload).catch((err) => {
              if (!pending.has(id)) return
              pending.delete(id)
              if (pending.size === 0) updateRefState(child, false)
              cleanupAbort()
              reject(err)
            })
          })
        },
        close() {
          failSession(new Error('sharp_isolated_worker_disposed'))
        },
      }

      child.stderr.on('data', (chunk: Buffer) => {
        stderrTail = (stderrTail + chunk.toString('utf8')).slice(-2048)
      })

      child.stdout.on('data', (chunk: Buffer) => {
        try {
          reader.push(chunk, (header, payload) => {
            if (header.type === 'boot_error') {
              if (payload.byteLength > 0) payload.fill(0)
              const code = typeof header.code === 'string' ? `:${header.code}` : ''
              failSession(new Error(header.code === 'electron_worker'
                ? 'sharp_isolated_worker_must_not_be_electron' : `sharp_isolated_worker_boot_failed${code}`))
              return
            }
            if (header.type === 'ready') {
              if (payload.byteLength > 0) payload.fill(0)
              if (header.electron === true && !options.allowElectronWorkerForTesting) {
                failSession(new Error('sharp_isolated_worker_must_not_be_electron'))
                return
              }
              if (!readySettled) {
                readySettled = true
                updateRefState(child, pending.size > 0)
                resolveReady(session)
              }
              return
            }
            if (header.type === 'response' && typeof header.id === 'number') {
              const entry = pending.get(header.id)
              pending.delete(header.id)
              if (pending.size === 0 && readySettled && !closed) {
                updateRefState(child, false)
              }
              if (!entry || entry.cancelled) {
                if (payload.byteLength > 0) payload.fill(0)
                return
              }
              entry.resolve({ header, payload })
              return
            }
            if (payload.byteLength > 0) payload.fill(0)
          })
        } catch (error) {
          failSession(error instanceof Error ? error : new Error(String(error)))
        }
      })

      child.once('error', (error) => {
        failSession(error)
      })

      child.once('close', (code, signalName) => {
        const detail = signalName ? `signal:${signalName}` : `code:${String(code ?? 'unknown')}`
        const suffix = stderrTail.includes('SharpElectronLinux') ? ':sharp_electron_linux' : ''
        failSession(new Error(`sharp_isolated_worker_exited:${detail}${suffix}`))
      })
    })

    activeSessionPromise = sessionPromise
    return sessionPromise
  }

  return {
    async verifyPixelsDecodable(buffer, signal, strict = false) {
      signal?.throwIfAborted()
      const session = await startSession()
      const { header, payload } = await session.sendRequest({ op: 'verify_pixels', strict }, buffer, signal)
      if (payload.byteLength > 0) payload.fill(0)
      signal?.throwIfAborted()
      if (header.ok !== true) {
        if (header.errorKind === 'sharp_operation_failed') {
          throw new SharpOperationFailedError(typeof header.message === 'string' ? header.message : 'sharp_decode_failed')
        }
        throw new Error(typeof header.message === 'string' ? header.message : 'sharp_worker_protocol_error')
      }
    },

    async readMetadata(buffer, signal) {
      signal?.throwIfAborted()
      const session = await startSession()
      const { header, payload } = await session.sendRequest({ op: 'metadata' }, buffer, signal)
      if (payload.byteLength > 0) payload.fill(0)
      signal?.throwIfAborted()
      if (header.ok !== true) {
        if (header.errorKind === 'sharp_operation_failed') {
          throw new SharpOperationFailedError(typeof header.message === 'string' ? header.message : 'sharp_metadata_failed')
        }
        throw new Error(typeof header.message === 'string' ? header.message : 'sharp_worker_protocol_error')
      }
      const meta = (header.metadata && typeof header.metadata === 'object' ? header.metadata : {}) as Record<string, unknown>
      return {
        ...(typeof meta.orientation === 'number' ? { orientation: meta.orientation } : {}),
        ...(typeof meta.pages === 'number' ? { pages: meta.pages } : {}),
        ...(typeof meta.width === 'number' ? { width: meta.width } : {}),
        ...(typeof meta.height === 'number' ? { height: meta.height } : {}),
        ...(typeof meta.format === 'string' ? { format: meta.format } : {}),
        ...(typeof meta.hasAlpha === 'boolean' ? { hasAlpha: meta.hasAlpha } : {}),
      }
    },

    async transformImage(input, signal) {
      signal.throwIfAborted()
      const session = await startSession()
      const { header, payload } = await session.sendRequest(
        {
          op: 'transform',
          autoOrient: Boolean(input.autoOrient),
          ...(input.extract ? { extract: input.extract } : {}),
          ...(input.resize ? { resize: input.resize } : {}),
          format: input.format,
        },
        input.buffer,
        signal,
      )
      if (signal.aborted) {
        if (payload.byteLength > 0) payload.fill(0)
        signal.throwIfAborted()
      }
      if (header.ok !== true) {
        if (payload.byteLength > 0) payload.fill(0)
        if (header.errorKind === 'sharp_operation_failed') {
          throw new SharpOperationFailedError(typeof header.message === 'string' ? header.message : 'sharp_transform_failed')
        }
        throw new Error(typeof header.message === 'string' ? header.message : 'sharp_worker_protocol_error')
      }
      return payload
    },

    dispose() {
      disposed = true
      const current = activeSessionPromise
      activeSessionPromise = null
      if (current) {
        void current.then(session => session.close(), () => undefined)
      }
    },
  }
}

let linuxElectronSharpClient: IsolatedSharpClient | undefined

function shouldIsolateSharpFromElectron(): boolean {
  return process.platform === 'linux' && Boolean(process.versions.electron)
}

function getLinuxElectronSharpClient(): IsolatedSharpClient {
  if (!linuxElectronSharpClient) {
    linuxElectronSharpClient = createIsolatedSharpClient()
  }
  return linuxElectronSharpClient
}

async function runSharpPipelineWithSignal(pipeline: Sharp, signal: AbortSignal): Promise<Buffer> {
  signal.throwIfAborted()
  const abort = () => { pipeline.destroy() }
  signal.addEventListener('abort', abort, { once: true })
  try {
    const bytes = await pipeline.toBuffer()
    if (signal.aborted) {
      bytes.fill(0)
      signal.throwIfAborted()
    }
    return bytes
  } catch (error) {
    signal.throwIfAborted()
    throw new SharpOperationFailedError(
      error instanceof Error ? error.message : 'sharp_transform_failed',
      { cause: error },
    )
  } finally {
    signal.removeEventListener('abort', abort)
  }
}

export async function verifyImagePixelsDecodable(buffer: Buffer, signal?: AbortSignal, strict = false): Promise<void> {
  signal?.throwIfAborted()
  if (shouldIsolateSharpFromElectron()) {
    await getLinuxElectronSharpClient().verifyPixelsDecodable(buffer, signal, strict)
    return
  }
  const { default: sharp } = await import('sharp')
  signal?.throwIfAborted()
  try {
    const pixels = await sharp(buffer, { failOn: strict ? 'warning' : 'error', limitInputPixels: false })
      .resize(1, 1, { fit: 'fill' })
      .raw()
      .toBuffer()
    pixels.fill(0)
  } catch (error) {
    signal?.throwIfAborted()
    throw new SharpOperationFailedError(
      error instanceof Error ? error.message : 'sharp_decode_failed',
      { cause: error },
    )
  }
  signal?.throwIfAborted()
}

export async function readImageSharpMetadata(buffer: Buffer, signal?: AbortSignal): Promise<SharpImageMetadata> {
  signal?.throwIfAborted()
  if (shouldIsolateSharpFromElectron()) {
    return await getLinuxElectronSharpClient().readMetadata(buffer, signal)
  }
  const { default: sharp } = await import('sharp')
  signal?.throwIfAborted()
  let meta
  try {
    meta = await sharp(buffer, { failOn: 'error', limitInputPixels: false }).metadata()
  } catch (error) {
    signal?.throwIfAborted()
    throw new SharpOperationFailedError(
      error instanceof Error ? error.message : 'sharp_metadata_failed',
      { cause: error },
    )
  }
  signal?.throwIfAborted()
  return {
    ...(meta.orientation !== undefined ? { orientation: meta.orientation } : {}),
    ...(meta.pages !== undefined ? { pages: meta.pages } : {}),
    ...(meta.width !== undefined ? { width: meta.width } : {}),
    ...(meta.height !== undefined ? { height: meta.height } : {}),
    ...(meta.format !== undefined ? { format: meta.format } : {}),
    ...(meta.hasAlpha !== undefined ? { hasAlpha: meta.hasAlpha } : {}),
  }
}

export async function transformImageWithSharp(
  input: SharpImageTransformInput,
  signal: AbortSignal,
): Promise<Buffer> {
  signal.throwIfAborted()
  if (shouldIsolateSharpFromElectron()) {
    return await getLinuxElectronSharpClient().transformImage(input, signal)
  }
  const { default: sharp } = await import('sharp')
  signal.throwIfAborted()
  let pipeline = sharp(input.buffer, { failOn: 'error', limitInputPixels: false })
  if (input.autoOrient) pipeline = pipeline.autoOrient()
  if (input.extract) pipeline = pipeline.extract(input.extract)
  if (input.resize) pipeline = pipeline.resize(input.resize)
  if (input.format.kind === 'jpeg') {
    pipeline = pipeline.jpeg({
      quality: input.format.quality,
      chromaSubsampling: input.format.chromaSubsampling,
    })
  } else if (input.format.kind === 'webp') {
    pipeline = pipeline.webp({ lossless: input.format.lossless, effort: input.format.effort, quality: input.format.quality })
  } else {
    pipeline = pipeline.png({ compressionLevel: input.format.compressionLevel })
  }
  return await runSharpPipelineWithSignal(pipeline, signal)
}
