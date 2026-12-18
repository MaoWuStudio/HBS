// SPDX-License-Identifier: MPL-2.0
/** Direct source conversion of the mother template's edAskOn branch (编辑确认, 鸿宝书 全功能母版.dc.html, W18). */
import { usePrototypeText } from '@/i18n/usePrototypeText'
import type { ReactNode, Ref } from 'react'
import './EditConfirmationTemplate.css'

const MONO = "'JetBrains Mono','Cascadia Code',Consolas,monospace"
const LIST_STYLE = { display: 'flex', flexDirection: 'column', padding: '3px 0', border: '1px solid var(--border-subtle)', borderRadius: '9px' } as const
const ROW_STYLE = { display: 'flex', alignItems: 'center', gap: '8px', minHeight: '26px', padding: '0 10px' } as const
const MONO_TEXT_STYLE = { flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontFamily: MONO, fontSize: '11.5px', color: 'var(--text-primary)' } as const

/**
 * 只在被替换的这一轮自己写过文件或执行过命令时出现（读 / 搜 / 列目录 / 联网不算）。
 * 外框沿用原来的回退确认：居中、380px，列表多时放宽到 440px。没有文件快照，改回去交给模型（改动说明）。
 */
export function EditConfirmationTemplate({ rootRef, files, moreFiles, commands, note, fileIcon, onToggleNote, onCancel, onConfirm }: {
  rootRef: Ref<HTMLDivElement>
  files: readonly { path: string; op: string }[]
  moreFiles: number
  commands: readonly string[]
  note: boolean
  fileIcon?: (path: string) => ReactNode
  onToggleNote: () => void
  onCancel: () => void
  onConfirm: () => void
}) {
  const uiText = usePrototypeText()
  const wide = files.length + commands.length > 3
  return <><div aria-hidden="true" onClick={onCancel} style={{ position: 'fixed', inset: 0, zIndex: 132, background: 'rgba(0,0,0,0.30)' }} />
    <div ref={rootRef} data-screen-label="编辑确认" role="dialog" aria-modal="true" aria-label={uiText('编辑这条消息？')} style={{ position: 'fixed', left: '50%', top: '50%', transform: 'translate(-50%,-50%)', width: `min(${wide ? 440 : 380}px,92vw)`, maxHeight: '84vh', overflowY: 'auto', background: 'var(--surface-elevated)', borderRadius: '13px', border: '1px solid var(--border-subtle)', boxShadow: 'var(--shadow-float)', padding: '16px 18px 14px', zIndex: 133, display: 'flex', flexDirection: 'column', gap: '10px' }}>
      <span style={{ fontSize: '14px', fontWeight: 600, color: 'var(--text-primary)' }}>{uiText('编辑这条消息？')}</span>
      <span style={{ fontSize: '12.5px', lineHeight: 1.7, color: 'var(--text-secondary)', textWrap: 'pretty' }}>{files.length
        ? uiText('这一轮改过下面这些文件。发送修改后，这一轮会被替换，但文件不会自动改回去。')
        : uiText('这一轮执行过下面这些命令。发送修改后，这一轮会被替换，但命令造成的改动不会自动撤回。')}</span>
      {files.length > 0 && <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
        <span style={{ fontSize: '11.5px', color: 'var(--text-tertiary)' }}>{uiText('改过的文件')}</span>
        <div style={LIST_STYLE}>
          {files.map((file) => <div key={file.path} style={ROW_STYLE}>
            {fileIcon?.(file.path)}
            <span style={MONO_TEXT_STYLE}>{file.path}</span>
            <span style={{ flex: 'none', fontSize: '11.5px', color: 'var(--text-tertiary)' }}>{file.op}</span>
          </div>)}
          {moreFiles > 0 && <div style={{ padding: '2px 10px 4px', fontSize: '11.5px', color: 'var(--text-faint)' }}>{uiText('还有 {{count}} 个', { count: moreFiles })}</div>}
        </div>
      </div>}
      {commands.length > 0 && <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
        <div style={{ display: 'flex', alignItems: 'baseline', gap: '8px' }}>
          <span style={{ flex: 'none', fontSize: '11.5px', color: 'var(--text-tertiary)' }}>{uiText('执行过的命令')}</span>
          <span style={{ flex: 1, minWidth: 0, fontSize: '11px', color: 'var(--text-faint)' }}>{uiText('命令改了什么无法确定')}</span>
        </div>
        <div style={LIST_STYLE}>
          {commands.map((command) => <div key={command} style={ROW_STYLE}>
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="var(--text-tertiary)" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" style={{ flex: 'none' }}><path d="m4 17 6-6-6-6" /><path d="M12 19h8" /></svg>
            <span style={MONO_TEXT_STYLE}>{command}</span>
          </div>)}
        </div>
      </div>}
      <button type="button" role="checkbox" aria-checked={note} onClick={onToggleNote} style={{ display: 'flex', alignItems: 'center', gap: '9px', marginTop: '2px', cursor: 'pointer', textAlign: 'left' }}>
        <span style={{ flex: 'none', width: '15px', height: '15px', borderRadius: '4px', border: `1.5px solid ${note ? 'var(--accent)' : 'var(--border-strong)'}`, background: note ? 'var(--accent)' : 'transparent', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
          {note && <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="var(--accent-contrast)" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round"><path d="M20 6 9 17l-5-5" /></svg>}
        </span>
        <span style={{ flex: 1, minWidth: 0, fontSize: '12.5px', color: 'var(--text-primary)' }}>{uiText('把改动说明发给模型，让它先改回去')}</span>
      </button>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: '8px', marginTop: '3px' }}>
        <button type="button" className="prototype-edit-cancel" onClick={onCancel} style={{ flex: 'none', height: '30px', padding: '0 14px', borderRadius: '8px', cursor: 'pointer', fontSize: '12.5px', color: 'var(--text-secondary)' }}>{uiText('取消')}</button>
        <button type="button" className="prototype-edit-confirm" onClick={onConfirm} style={{ flex: 'none', height: '30px', padding: '0 16px', borderRadius: '8px', cursor: 'pointer', fontSize: '12.5px', fontWeight: 500, background: 'var(--accent)', color: 'var(--accent-contrast)' }}>{uiText('编辑')}</button>
      </div>
    </div></>
}
