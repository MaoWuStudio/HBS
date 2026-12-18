// SPDX-License-Identifier: MPL-2.0
/** Direct conversion of the mother template's rwMark row (状态B 长会话, 鸿宝书 全功能母版.dc.html). Baseline SHA-256: fe648dcbdf2cfb905e32d52e1ce277d62a6115afd92ce5cf36b945cca90ede41. */
import { usePrototypeText } from '@/i18n/usePrototypeText';
import type { ReactNode } from 'react'
import './HistoryBoundaryTemplate.css'

export function HistoryBoundaryTemplate({ id, label, onOpen, onUndo, pending }: { id: string; label: ReactNode; onOpen?: () => void; onUndo?: () => void; pending?: boolean }) {
  const uiText = usePrototypeText();
  return <div data-hbs-rewind={id} style={{ display: 'flex', alignItems: 'center', gap: '6px', margin: '0 0 26px' }}>
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="var(--text-faint)" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" style={{ flex: 'none' }}><path d="M9 14 4 9l5-5" /><path d="M4 9h10.5a5.5 5.5 0 0 1 5.5 5.5 5.5 5.5 0 0 1-5.5 5.5H11" /></svg>
    {onOpen ? <button type="button" className="prototype-history-boundary-action" onClick={onOpen} style={{ fontSize: '12px', color: 'var(--text-faint)', textAlign: 'left', cursor: 'pointer' }}>{label}</button> : <span style={{ fontSize: '12px', color: 'var(--text-faint)' }}>{label}</span>}
    {onUndo && <button type="button" className="prototype-history-boundary-action" onClick={onUndo} disabled={pending} style={{ display: 'inline-block', flex: 'none', fontSize: '12px', color: 'var(--accent)', cursor: 'pointer' }}>{uiText("撤销")}</button>}
  </div>
}
