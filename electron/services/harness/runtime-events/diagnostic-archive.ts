// SPDX-License-Identifier: MPL-2.0
import os from 'node:os'
import { setImmediate } from 'node:timers/promises'
import { strToU8, zip, zipSync } from 'fflate'
import type { AppBuildInfoDto } from '@shared/app/appBuildInfo'
import type { DiagnosticTarget } from '@shared/contracts/diagnostics'
import { createHbsHarnessCoreTurnId } from '../../chat/dispatch/chat-dispatch-transcript-lifecycle'
import { diagnosticKey, diagnosticTool, projectDiagnostic, statusFromCode, type DiagnosticEvent } from './diagnostic-events'
import type { createDiagnosticJournal } from './diagnostic-journal'
import type { listProcessDiagnostics } from './runtime-process-diagnostic-store'

type Environment = AppBuildInfoDto & { packaged: boolean }
type Journal = ReturnType<typeof createDiagnosticJournal>
const json = (object: unknown) => strToU8(JSON.stringify(object, null, 2))

function environment({ version, commit, buildDate, packaged }: Environment) {
  return json({ version, commit, buildDate, packaged, platform: process.platform, arch: process.arch,
    osRelease: os.release(), electron: process.versions.electron, memoryMiB: Math.round(os.totalmem() / 1048576) })
}

function select(events: DiagnosticEvent[], target: DiagnosticTarget) {
  if (target.kind === 'recent') return events
  if (!target.sessionId) return []
  const session = diagnosticKey(target.sessionId)
  if (target.kind === 'turn') {
    if (!target.messageId) return []
    const turn = diagnosticKey(target.sessionId, createHbsHarnessCoreTurnId(target.messageId))
    return events.filter(row => row.session === session && row.turn === turn)
  }
  const call = diagnosticKey(target.callId)
  const transcript = target.transcriptKey && diagnosticKey(target.transcriptKey)
  const matches = events.filter(row => row.session === session && row.call === call
    && (!transcript || row.transcript === transcript)
    && (target.modelTurn === undefined || row.modelTurn === target.modelTurn))
  const turns = new Set(matches.map(row => row.turn))
  // A reused provider call id is not sufficient evidence to include another turn.
  if (turns.size !== 1 || !matches[0].turn) return []
  return events.filter(row => row.session === session && row.turn === matches[0].turn)
}

const explanations: Record<string, string> = {
  selector_missing: '技能名称未匹配当前可见目录',
  selector_ambiguous: '多个技能匹配同一个名称，需要完整 ID',
  invalid_tool_arguments: '工具参数不符合要求',
  browser_action_target_unavailable: '未找到可用的浏览器操作目标',
  tool_execution_outcome_unknown: '工具执行结果未知',
  provider_not_configured: '当前渠道尚未配置或缺少认证信息',
  provider_stream_ended_without_terminal_chunk: '模型响应流提前结束',
  storage_write_failed: '会话记录保存失败',
  scope_mismatch: '在其他作用域找到了匹配的技能',
  skill_disabled: '技能已停用',
  skill_unavailable: '技能目前不可用',
  inventory_incomplete: '技能来源读取不完整',
  skill_discovery_failed: '技能发现或读取失败',
  provider_rate_limited: '模型服务请求受限',
  provider_auth_required: '模型服务需要身份验证',
  provider_quota_exceeded: '模型服务额度不足',
}

function describe(row: DiagnosticEvent) {
  return [new Date(row.time).toISOString(), row.kind, row.tool, row.selector, row.scope, row.boundary,
    row.protocol, row.transport,
    row.firstChunkMs !== undefined && '首批响应 ' + row.firstChunkMs + ' ms',
    row.streamMs !== undefined && '流式接收 ' + row.streamMs + ' ms',
    row.alias === true && '通过别名读取', row.state,
    row.httpStatus && 'HTTP ' + row.httpStatus, row.code, row.code && explanations[row.code],
    row.durationMs !== undefined ? row.durationMs + ' ms' : null].filter(Boolean).join(' · ')
}

function aliaser(prefix: string) {
  const ids = new Map<string, string>()
  return (key?: string) => {
    if (!key) return undefined
    if (!ids.has(key)) ids.set(key, prefix + (ids.size + 1))
    return ids.get(key)
  }
}

export async function buildDiagnosticArchive(
  target: DiagnosticTarget,
  build: Environment,
  journal: Journal | undefined,
  processes: typeof listProcessDiagnostics,
): Promise<Uint8Array> {
  const missing: string[] = []
  let rows: DiagnosticEvent[] = []
  try {
    const snapshot = await journal?.snapshot()
    if (snapshot) {
      rows = select(snapshot.events, target)
      if (snapshot.incomplete) missing.push('journal_partial')
    } else missing.push('journal_unavailable')
  } catch { missing.push('journal_unavailable') }
  if (!rows.length) missing.push('no_matching_events')
  const files: Record<string, Uint8Array> = { 'environment.json': environment(build) }
  if (target.kind === 'recent') {
    let data
    try { data = processes() } catch { /* The database can be unavailable during recovery. */ }
    if (data) files['process-diagnostics.json'] = json(data)
    else missing.push('process_diagnostics_unavailable')
  }

  const sessionId = aliaser('S'), turnId = aliaser('T'), callId = aliaser('C')
  const lines: string[] = []
  const selected = target.kind === 'tool' ? diagnosticKey(target.callId) : undefined
  const summary = ['HBS · 本地故障诊断', target.kind === 'recent' ? '范围 · 近期运行事件'
    : target.kind === 'tool' ? '范围 · 工具所在轮次 · ' + diagnosticTool(target.tool) : '范围 · 当前对话轮次']
  if (target.kind === 'turn' && statusFromCode(target.httpStatus)) summary.push('界面报告 HTTP ' + target.httpStatus)
  let highlighted = false
  let latest: DiagnosticEvent | undefined
  for (const [i, row] of rows.entries()) {
    if (row.kind === 'provider_timing' && target.kind !== 'recent') summary.push(describe(row))
    if (row.state === 'failed' || row.state === 'incomplete' || row.kind === 'renderer') latest = row
    const { session, turn, call, transcript: _transcript, ...fields } = row
    const focus = selected && target.kind === 'tool' && call === selected &&
      (target.modelTurn === undefined || row.modelTurn === target.modelTurn)
    lines.push(JSON.stringify({ ...fields, session: sessionId(session), turn: turnId(turn),
      call: call && callId(JSON.stringify([turn, row.modelTurn, call])), focus: focus || undefined }))
    if (focus || (target.kind === 'turn' && (row.state === 'failed' || row.state === 'incomplete'))) {
      summary.push(describe(row))
      highlighted = true
    }
    if ((i + 1) % 512 === 0) await setImmediate()
  }
  if (target.kind !== 'recent' && !highlighted && rows.length) missing.push('failure_not_recorded')
  if (target.kind === 'recent' && latest) summary.push('最近异常 · ' + describe(latest))
  const last = rows.at(-1)
  if (last) summary.push('最后记录 · ' + describe(last))
  summary.push('事件数 · ' + rows.length)
  if (missing.length) summary.push('部分信息不可用 · ' + missing.join(', '))
  files['summary.txt'] = strToU8(summary.join('\n'))
  files['events.jsonl'] = strToU8(lines.join('\n'))
  files['manifest.json'] = json({ schemaVersion: 1, generatedAt: new Date().toISOString(), scope: target.kind, eventCount: rows.length, missing })
  return new Promise((resolve, reject) => {
    zip(files, { level: 4 }, (error, data) => error ? reject(error) : resolve(data))
  })
}

// A fatal startup handler exits synchronously. No dependency on SQLite, the window, or a pending flush.
export function buildStartupArchive(build: Environment, stage: string, failure?: string) {
  const event = projectDiagnostic({ time: Date.now(), kind: 'startup_failed', code: stage, state: 'failed' })!
  const systemCode = failure && /^(?:SQLITE_(?:CORRUPT|NOTADB|BUSY|LOCKED|CANTOPEN|IOERR|READONLY|FULL)|EACCES|EPERM|EBUSY|ENOSPC|ENOENT)$/u.test(failure)
    ? failure : undefined
  return zipSync({
    'environment.json': environment(build),
    'manifest.json': json({ schemaVersion: 1, scope: 'startup', generatedAt: new Date().toISOString(), eventCount: 1 }),
    'summary.txt': strToU8(['HBS · 启动故障', describe(event), systemCode].filter(Boolean).join('\n')),
    'events.jsonl': strToU8(JSON.stringify({ ...event, systemCode })),
  })
}
