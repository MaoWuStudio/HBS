// SPDX-License-Identifier: MPL-2.0
import type { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import util from 'node:util'

const DEFAULT_MAX_LOG_BYTES = 2 * 1024 * 1024
const MAX_ENTRY_CHARS = 16_384

type LogLevel = 'INFO' | 'WARN' | 'ERROR' | 'FATAL'

type ConsoleLike = Pick<Console, 'log' | 'info' | 'warn' | 'error'>

type ProcessErrorEmitter = Pick<EventEmitter, 'on' | 'off'>

export interface MainProcessLogger {
  readonly logPath: string | undefined
  write(level: LogLevel, message: string): void
  recordBootStage(stage: string, detail?: string): void
  getLastBootStage(): string
  markStartupReady(): void
  isStartupReady(): boolean
  startStartupWatchdog(delayMs?: number): () => void
  installConsoleMirror(target?: ConsoleLike): () => void
  handleFatalError(origin: string, error: unknown): void
  installFatalErrorHandlers(options: Readonly<{
    processEmitter?: ProcessErrorEmitter
    showErrorBox: (title: string, content: string) => void
    exitProcess: (code: number) => void
  }>): () => void
}

export function redactMainLogText(input: string): string {
  return input
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/giu, '$1 [REDACTED]')
    .replace(/\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{12,}\b/gu, '[REDACTED_API_KEY]')
    .replace(/\bAIza[0-9A-Za-z_-]{20,}\b/gu, '[REDACTED_API_KEY]')
    .replace(/\bgh[pousr]_[A-Za-z0-9]{20,}\b/gu, '[REDACTED_TOKEN]')
    .replace(/\bxox[baprs]-[A-Za-z0-9-]{12,}\b/gu, '[REDACTED_TOKEN]')
    .replace(
      /((?:api[_-]?key|access[_-]?token|refresh[_-]?token|authorization|password|client[_-]?secret)\s*[:=]\s*["']?)([^\s,&"']{6,})/giu,
      '$1[REDACTED]',
    )
}

function formatErrorWithCause(error: Error, depth = 0): string {
  const code = 'code' in error && (typeof error.code === 'string' || typeof error.code === 'number')
    ? ` [code=${String(error.code)}]`
    : ''
  const head = error.stack?.trim() || `${error.name}${code}: ${error.message}`
  const withCode = code && !head.includes(code) ? `${error.name}${code}: ${error.message}\n${head}` : head
  if (depth < 2 && 'cause' in error && error.cause !== undefined) {
    const causeText = error.cause instanceof Error
      ? formatErrorWithCause(error.cause, depth + 1)
      : util.inspect(error.cause, { depth: 2, breakLength: Infinity })
    return `${withCode}\nCaused by: ${causeText}`
  }
  return withCode
}

export function formatMainLogArgs(args: readonly unknown[]): string {
  return args.map((arg) => {
    if (arg instanceof Error) return formatErrorWithCause(arg)
    if (typeof arg === 'string') return arg
    return util.inspect(arg, { depth: 4, breakLength: Infinity })
  }).join(' ')
}

function summarizeErrorForDialog(error: unknown): string {
  if (error instanceof Error) {
    const code = 'code' in error && typeof error.code === 'string' && /^[A-Z][A-Z0-9_]+$/u.test(error.code)
      ? `${error.code}: `
      : ''
    const message = redactMainLogText(error.message || error.name)
      .replace(/\s+/gu, ' ')
      .trim()
      .slice(0, 260)
    return `${code}${message || error.name}`
  }
  return redactMainLogText(String(error)).replace(/\s+/gu, ' ').trim().slice(0, 260) || 'Unknown error'
}

function isIgnorablePipeError(error: unknown): boolean {
  return Boolean(
    error
    && typeof error === 'object'
    && 'code' in error
    && (error as NodeJS.ErrnoException).code === 'EPIPE',
  )
}

function rotateLogIfOversized(filePath: string, maxBytes: number): void {
  let stats: fs.Stats
  try {
    stats = fs.statSync(filePath)
  } catch {
    return
  }
  if (stats.size < maxBytes) return
  const ext = path.extname(filePath)
  const previousPath = ext
    ? `${filePath.slice(0, -ext.length)}.prev${ext}`
    : `${filePath}.prev`
  try {
    fs.rmSync(previousPath, { force: true })
    fs.renameSync(filePath, previousPath)
  } catch {
    // Best-effort rotation; continue appending to the active file.
  }
}

function tryPrepareLogFile(candidatePath: string, maxBytes: number): string | undefined {
  try {
    fs.mkdirSync(path.dirname(candidatePath), { recursive: true })
    rotateLogIfOversized(candidatePath, maxBytes)
    fs.appendFileSync(candidatePath, '', 'utf8')
    return candidatePath
  } catch {
    return undefined
  }
}

export function createMainProcessLogger(options: Readonly<{
  userDataDir?: string
  tempDir?: string
  maxBytes?: number
  pid?: number
  now?: () => Date
  onBootStage?: (stage: string) => void
}> = {}): MainProcessLogger {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_LOG_BYTES
  const pid = options.pid ?? process.pid
  const now = options.now ?? (() => new Date())

  const candidates: string[] = []
  if (options.userDataDir?.trim()) {
    candidates.push(path.join(options.userDataDir, 'logs', 'main.log'))
  }
  const tempDir = options.tempDir ?? os.tmpdir()
  if (tempDir) {
    candidates.push(path.join(tempDir, 'hongbaoshu-main.log'))
  }

  let logPath: string | undefined
  for (const candidate of candidates) {
    logPath = tryPrepareLogFile(candidate, maxBytes)
    if (logPath) break
  }

  let lastBootStage = 'process_init'
  let startupReady = false
  let fatalDialogShown = false
  let fatalCallbacks: Readonly<{
    showErrorBox: (title: string, content: string) => void
    exitProcess: (code: number) => void
  }> | undefined

  function write(level: LogLevel, message: string): void {
    if (!logPath) return
    try {
      const sanitized = redactMainLogText(message)
      const bounded = sanitized.length > MAX_ENTRY_CHARS
        ? `${sanitized.slice(0, MAX_ENTRY_CHARS)}... [truncated]`
        : sanitized
      const line = `${now().toISOString()} [pid:${pid}] [${level}] ${bounded}\n`
      fs.appendFileSync(logPath, line, 'utf8')
    } catch {
      // File logging must never throw into application startup or shutdown.
    }
  }

  function recordBootStage(stage: string, detail?: string): void {
    lastBootStage = stage
    try { options.onBootStage?.(stage) } catch { /* Boot must continue without diagnostics. */ }
    write('INFO', detail ? `[Boot] stage=${stage} ${detail}` : `[Boot] stage=${stage}`)
  }

  function markStartupReady(): void {
    startupReady = true
    recordBootStage('startup_ready')
  }

  function startStartupWatchdog(delayMs = 15_000): () => void {
    const timer = setTimeout(() => {
      if (!startupReady) {
        write('WARN', `[Boot] Startup still pending after ${delayMs}ms (lastStage=${lastBootStage})`)
      }
    }, delayMs)
    if (typeof timer.unref === 'function') timer.unref()
    return () => clearTimeout(timer)
  }

  function installConsoleMirror(target: ConsoleLike = console): () => void {
    const original = {
      log: target.log.bind(target),
      info: target.info.bind(target),
      warn: target.warn.bind(target),
      error: target.error.bind(target),
    }

    const wrap = (level: LogLevel, forward: (...args: unknown[]) => void) => (...args: unknown[]) => {
      write(level, formatMainLogArgs(args))
      try {
        forward(...args)
      } catch (error) {
        if (!isIgnorablePipeError(error)) throw error
      }
    }

    target.log = wrap('INFO', original.log)
    target.info = wrap('INFO', original.info)
    target.warn = wrap('WARN', original.warn)
    target.error = wrap('ERROR', original.error)

    return () => {
      target.log = original.log
      target.info = original.info
      target.warn = original.warn
      target.error = original.error
    }
  }

  function handleFatalError(origin: string, error: unknown): void {
    if (isIgnorablePipeError(error)) return
    write('FATAL', `[Fatal:${origin}] (stage=${lastBootStage}, ready=${startupReady}) ${formatMainLogArgs([error])}`)
    if (fatalDialogShown) return
    fatalDialogShown = true

    const summary = summarizeErrorForDialog(error)
    const headline = startupReady
      ? '鸿宝书发生意外错误，需要关闭。\nHongBaoShu encountered an unexpected error and needs to close.'
      : '鸿宝书启动失败。\nHongBaoShu failed to start.'
    const stageLine = startupReady ? '' : `启动阶段 / Boot stage: ${lastBootStage}`
    const logLine = logPath
      ? `本地日志可能含有私人信息。请勿直接分享。\nLocal logs may contain private information. Do not share them directly.\n${logPath}`
      : ''
    const content = [headline, summary, stageLine, logLine].filter(Boolean).join('\n\n')

    try {
      fatalCallbacks?.showErrorBox('鸿宝书 · HongBaoShu', content)
    } catch {
      // Ignore secondary UI errors while reporting a fatal crash.
    }
    fatalCallbacks?.exitProcess(1)
  }

  function installFatalErrorHandlers(handlerOptions: Readonly<{
    processEmitter?: ProcessErrorEmitter
    showErrorBox: (title: string, content: string) => void
    exitProcess: (code: number) => void
  }>): () => void {
    const emitter: ProcessErrorEmitter = handlerOptions.processEmitter ?? process
    fatalCallbacks = {
      showErrorBox: handlerOptions.showErrorBox,
      exitProcess: handlerOptions.exitProcess,
    }

    const onUncaughtException = (error: unknown, origin: unknown) => {
      handleFatalError(`uncaughtException:${String(origin ?? 'unknown')}`, error)
    }
    const onUnhandledRejection = (reason: unknown) => {
      if (isIgnorablePipeError(reason)) return
      if (startupReady) {
        write('ERROR', `[UnhandledRejection] ${formatMainLogArgs([reason])}`)
        return
      }
      handleFatalError('unhandledRejection', reason)
    }

    emitter.on('uncaughtException', onUncaughtException)
    emitter.on('unhandledRejection', onUnhandledRejection)

    return () => {
      emitter.off('uncaughtException', onUncaughtException)
      emitter.off('unhandledRejection', onUnhandledRejection)
    }
  }

  return Object.freeze({
    get logPath() {
      return logPath
    },
    write,
    recordBootStage,
    getLastBootStage: () => lastBootStage,
    markStartupReady,
    isStartupReady: () => startupReady,
    startStartupWatchdog,
    installConsoleMirror,
    handleFatalError,
    installFatalErrorHandlers,
  })
}
