// SPDX-License-Identifier: MPL-2.0
import { usePrototypeText, useTerminalEnvironment } from './environment'
import { useState } from 'react'
import { WorkbenchSurfaceTemplate, type WorkbenchSurfaceTemplateValues } from './TerminalSurfaceTemplate'
import { WorkbenchTerminalInstance } from './WorkbenchTerminalInstance'
import { useWorkbenchTerminalController } from './useWorkbenchTerminalController'
import type { HbsTerminalSession } from '@hongbaoshu/frontend-api/plugin'

function TerminalStatusNote({ session }: { session: HbsTerminalSession }) {
  const uiText = usePrototypeText()
  const shellLabel = uiText(session.status === 'running' ? '运行中' : session.status === 'exited' ? '已退出' : session.status === 'starting' ? '正在启动' : session.status === 'closing' ? '正在关闭' : '发生错误')
  const priority = { blocked: 5, error: 4, working: 3, done: 2, idle: 1 }
  const records = [...session.programStatuses ?? []].sort((left, right) => priority[right.state] - priority[left.state])
  const label = (record: NonNullable<HbsTerminalSession['programStatuses']>[number]) => uiText(record.state === 'blocked'
    ? record.kind === 'permission' ? '等待授权' : record.kind === 'auth' ? '等待登录' : record.kind === 'question' ? '等待回答' : '等待操作'
    : record.state === 'working' ? '工作中' : record.state === 'done' ? '已完成' : record.state === 'error' ? '程序失败' : '等待指令')
  const current = records[0]
  if (!current || session.status === 'error' || session.status === 'closing' || session.status === 'starting') return <>{shellLabel}</>
  const detail = [session.title, shellLabel, ...records.map(record => [record.app, record.title, label(record), record.progress === undefined ? '' : `${record.progress}%`, record.msg].filter(Boolean).join(' · '))].join('\n')
  return <span title={detail} data-program-state={current.state} style={{ color: current.state === 'error' ? 'var(--danger, #b42318)' : current.state === 'blocked' ? 'var(--accent)' : undefined }}>
    {label(current)}{current.progress === undefined ? '' : ` ${current.progress}%`}{records.length > 1 ? ` +${records.length - 1}` : ''}
  </span>
}

export function WorkbenchTerminalSurface({ visible, narrow }: { visible: boolean; narrow: boolean }) {
  const uiText = usePrototypeText()
  const controller = useWorkbenchTerminalController({ visible })
  const [menuOpen, setMenuOpen] = useState(false)
  const [actionsOpen, setActionsOpen] = useState(false)
  const { openSettings, pinnedSessionId } = useTerminalEnvironment()
  const singleTabMode = Boolean(pinnedSessionId)
  const { current, client } = controller
  const renderedSessions = singleTabMode
    ? (current ? [current] : [])
    : controller.state.sessions
  const busy = Boolean(current && controller.busyIds.has(current.id))
  const canCreate = controller.available && controller.state.enabled && !controller.creating
  const removeLabel = uiText(current?.status === 'exited' || (current?.status === 'error' && !current.canClose) ? '移除终端实例' : '关闭并移除终端')
  const remove = () => { if (current && !busy) { setActionsOpen(false); void controller.action(() => client.request('remove', { id: current.id }), current.id) } }
  const instances: NonNullable<WorkbenchSurfaceTemplateValues['instances']> = [
    ...controller.state.sessions.map((session) => ({ name: session.title, note: <TerminalStatusNote session={session} />, bg: session.id === controller.selected ? 'var(--selected)' : 'transparent', click: () => { controller.setSelected(session.id); setMenuOpen(false) } })),
  ]
  const actions: NonNullable<WorkbenchSurfaceTemplateValues['actions']> = [
    ...(current ? [
      { name: uiText(current.execution || current.lastCommand ? '交给 AI · 最近一次输出' : '交给 AI · 终端输出'), note: '', bg: 'transparent', disabled: busy || !current.outputBytes, click: () => { setMenuOpen(false); controller.quote(true) } },
      { name: uiText('停止终端'), note: current.status === 'exited' ? uiText('已退出') : '', bg: 'transparent', disabled: !current.canClose || controller.busyIds.has(`close:${current.id}`), click: () => { setMenuOpen(false); void controller.action(() => client.request('close', { id: current.id }), `close:${current.id}`) } },
      { name: removeLabel, note: '', bg: 'transparent', disabled: busy || current.status === 'closing', click: remove },
      { name: uiText("导出完整终端输出"), note: '', bg: 'transparent', disabled: busy, click: () => { setMenuOpen(false); void controller.action(() => client.request('exportOutput', { id: current.id }), current.id) } },
    ] : []),
    { name: uiText("打开终端日志目录"), note: '', bg: 'transparent', disabled: !controller.available, click: () => { setMenuOpen(false); void controller.action(() => client.request('openOutputDirectory', {})) } },
  ]
  const shellRows = controller.launchOptions?.shells.map(shell => ({
    name: `${uiText(shell.name)} ${shell.version ?? uiText('版本未知')}`, title: shell.versionError,
    note: [shell.id === controller.launchOptions?.resolvedDefaultShellId ? uiText('默认') : '', shell.id === current?.shellId ? uiText('当前实例') : ''].filter(Boolean).join(' · '),
    disabled: !canCreate, click: () => { setMenuOpen(false); setActionsOpen(false); void controller.create(shell.id) },
  }))
  const error = controller.error || current?.error
  return <WorkbenchSurfaceTemplate values={{
    singleTabMode,
    statusBadge: current && (current.status !== 'running' || (current.programStatuses?.length ?? 0) > 0)
      ? <span className="hbs-terminal-status-badge"><TerminalStatusNote session={current} /></span>
      : null,
    instances, shellRows, instName: <>{current?.title ?? uiText("终端")}{current?.status === 'exited' && <span className="hbs-terminal-status">{uiText('已退出')}</span>}</>, instMenuOpen: menuOpen,
    toggleInstMenu: () => { setActionsOpen(false); setMenuOpen(value => !value); void controller.loadOptions() }, closeInstMenu: () => setMenuOpen(false),
    actions: actions.map(action => ({ ...action, click: () => { setActionsOpen(false); action.click?.() } })), actionsOpen,
    toggleActions: () => { setMenuOpen(false); setActionsOpen(value => !value); if (singleTabMode) void controller.loadOptions() }, closeActions: () => setActionsOpen(false),
    openSettings: () => { setMenuOpen(false); setActionsOpen(false); void controller.action(async () => { await openSettings?.() }) },
    quoteOutput: () => controller.quote(false), quoteDisabled: !current || busy || !current.outputBytes,
    newInst: () => { setMenuOpen(false); setActionsOpen(false); void controller.create() }, newInstDisabled: !canCreate,
    showShellInfo: Boolean(current), shellTitle: current ? [current.shellName ?? current.shell, current.shellVersion ?? uiText('版本未知')].join(' ') : '',
    shellLabel: current ? <><span className="hbs-terminal-shell-name">{current.shellName ?? current.shell}</span>{current.shellVersion && <span className="hbs-terminal-shell-version">{current.shellVersion}</span>}</> : '', cwdLabel: narrow ? '' : current?.cwdKnown === false && current.inputState === 'idle' ? uiText('当前目录未知') : current?.cwd ?? controller.cwd ?? '',
    interrupt: () => { if (current) void controller.action(() => client.request('input', { id: current.id, data: '\x03' }), `interrupt:${current.id}`) },
    interruptDisabled: !current || controller.busyIds.has(`interrupt:${current.id}`) || !controller.state.enabled || current.status !== 'running' || current.inputState === 'idle',
    clear: () => { if (current) controller.clears.current.get(current.id)?.() }, clearDisabled: !current || busy,
  }} slots={{
    TerminalOutput: <div className="hbs-terminal-content">
      {error && <details className="hbs-terminal-error" role="alert"><summary>{uiText(error.includes('terminal_exit_unknown') ? '终端退出状态尚未确认，实例和输出已保留。'
        : error.includes('terminal_output_not_persisted') ? '终端输出尚未写入日志，实例已保留，可导出输出。' : '终端操作未完成，查看详情。')}</summary><pre>{error}</pre></details>}
      {!controller.available && <div role="status" style={{ color: 'var(--text-faint)', fontSize: 12 }}>{uiText("交互式终端需要 Windows 桌面 Host。")}</div>}
      {!current && controller.available && <div style={{ height: '100%', minHeight: 160, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 9, textAlign: 'center', padding: 22 }}>
        <span role="status" style={{ fontSize: 13, color: 'var(--text-secondary)' }}>{uiText(controller.creating ? '正在启动终端…' : '还没有终端实例')}</span>
        <span style={{ fontSize: 11.5, color: 'var(--text-faint)', lineHeight: 1.6 }}>{uiText('新建终端后，直接在终端中输入。')}</span>
        <button type="button" className="hbs-terminal-new" disabled={!canCreate} onClick={() => void controller.create()}>{uiText(controller.creating ? '正在启动终端…' : '新建终端')}</button>
      </div>}
      {current && <div className="hbs-terminal-canvases">{renderedSessions.map((session) => <WorkbenchTerminalInstance key={session.id} session={session} enabled={controller.state.enabled} visible={visible && controller.selected === session.id} selected={controller.selected === session.id} onError={controller.setError}
        directories={controller.launchOptions?.directories} directoryBusy={controller.busyIds.has(session.id)} onDirectoryChange={controller.changeDirectory}
        registerSelection={(read) => { if (read) controller.selections.current.set(session.id, read); else controller.selections.current.delete(session.id) }} registerClear={(clear) => { if (clear) controller.clears.current.set(session.id, clear); else controller.clears.current.delete(session.id) }} />)}</div>}
      {current?.status === 'exited' && <div className="hbs-terminal-exited" role="status"><span>{uiText('已退出')}{current.exitCode !== null ? ` · ${uiText('退出码 {{code}}', { code: current.exitCode })}` : ''} · {uiText('输出仍可选中复制')}</span>
        <button type="button" className="hbs-terminal-new" disabled={!canCreate} onClick={() => void controller.create()}>{uiText('新建终端')}</button>
      </div>}
      {current?.status === 'closing' && <div className="hbs-terminal-exited" role="status">{uiText('正在关闭终端…')}</div>}
    </div>,
  }} />
}
