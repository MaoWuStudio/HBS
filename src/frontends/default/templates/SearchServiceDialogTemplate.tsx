// SPDX-License-Identifier: MPL-2.0
/** Hand-transcribed from 鸿宝书 设置与Agent面.dc.html「搜索服务设置」. Baseline SHA-256: 35e479b449d896416ed2ee3d076a0d2d402246fac1040baf89ea5179603b2e2c.
 *  与母版的出入：母版是多密钥列表（设为当前 / 复制 / 删除），真前端按 Host 只存一把密钥做成单密钥三态（C2 待母版跟）。 */
import { CircleAlert } from 'lucide-react'
import type { ChangeEvent, CSSProperties, ReactNode } from 'react'
import { WEB_SEARCH_MAX_RESULTS } from '@shared/tools/webSearchLimits'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { useI18n } from '@/i18n/I18nProvider'
import { usePrototypeModalFocus } from '@/components/ui/usePrototypeModalFocus'
import './SearchServiceDialogTemplate.css'

export interface SearchServiceDialogService { name: string; on: boolean; configured: boolean; statusText?: string; tooltip?: string; click: () => void }
export interface SearchServiceDialogCandidate { name: string; mark: string; desc: string; click: () => void }
/** 与「API 渠道设置」同一套版式：左列服务、右侧编辑 / 添加两个阶段；没有模型那一段。 */
export interface SearchServiceDialogValues {
  open: boolean
  close: () => void
  stage: 'edit' | 'add'
  services: readonly SearchServiceDialogService[]
  addService: () => void
  candidates: readonly SearchServiceDialogCandidate[]
  name: string
  endpoint: string
  canRemove: boolean
  remove: () => void
  /** Host 只保存一把密钥：kept = 已保存，clearing = 保存时删除，channel = 复用渠道密钥，none = 没有。 */
  savedKey: 'kept' | 'clearing' | 'channel' | 'none' | 'unavailable'
  clearSavedKey: () => void
  keepSavedKey: () => void
  keyField: ReactNode
  count: number
  countChange: (event: ChangeEvent<HTMLInputElement>) => void
  configured: boolean
  statusText?: string
  busy: boolean
  canTest: boolean
  testHint: string
  test: () => void
  save: () => void
}

const MONO = "'JetBrains Mono','Cascadia Code',Consolas,monospace"
const ROW: CSSProperties = { display: 'flex', alignItems: 'center', gap: '12px' }
const LABEL: CSSProperties = { flex: 'none', width: '64px', fontSize: '12px', color: 'var(--text-tertiary)' }
const KEY_ROW: CSSProperties = { display: 'flex', alignItems: 'center', gap: '9px', minHeight: '36px', padding: '5px 8px', borderRadius: '8px' }
const DOT: CSSProperties = { flex: 'none', width: '6px', height: '6px', borderRadius: '50%' }
const SMALL_BUTTON: CSSProperties = { flex: 'none', height: '28px', padding: '0 12px', borderRadius: '7px', display: 'flex', alignItems: 'center', cursor: 'pointer', fontSize: '12px', whiteSpace: 'nowrap' }
const ICON_BUTTON: CSSProperties = { flex: 'none', width: '22px', height: '22px', borderRadius: '6px', display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer', color: 'var(--text-tertiary)' }
const ELLIPSIS: CSSProperties = { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }

export function SearchServiceDialogTemplate({ values }: { values: SearchServiceDialogValues }) {
  const uiText = usePrototypeText()
  const modal = usePrototypeModalFocus(values.open)
  if (!values.open) return null
  return <>
    <div aria-hidden="true" onClick={values.close} style={{ position: 'fixed', inset: 0, zIndex: 124, background: 'rgba(0,0,0,0.30)' }} />
    <div ref={modal.rootRef} onKeyDownCapture={modal.onKeyDownCapture} onKeyDown={modal.onKeyDown} tabIndex={-1} aria-modal="true" data-hbs-modal="search-service" data-screen-label="搜索服务设置" role="dialog" aria-label={uiText('搜索服务设置')} style={{ position: 'fixed', left: '50%', top: '50%', transform: 'translate(-50%,-50%)', width: 'min(880px,92vw)', maxHeight: '86vh', display: 'flex', flexDirection: 'column', background: 'var(--surface-elevated)', borderRadius: '16px', border: '1px solid var(--border-subtle)', boxShadow: 'var(--shadow-pop)', zIndex: 125, overflow: 'hidden' }}>
      <div style={{ flex: 'none', display: 'flex', alignItems: 'center', gap: '10px', padding: '15px 18px 4px' }}>
        <span style={{ flex: 1, minWidth: 0, fontSize: '13px', fontWeight: 600, color: 'var(--text-primary)' }}>{uiText('搜索服务设置')}</span>
        <button ref={modal.closeRef} type="button" aria-label={uiText('关闭')} data-hbs-tooltip={uiText('关闭')} onClick={values.close} className="hbs-srch-close" style={{ ...ICON_BUTTON, width: '26px', height: '26px', borderRadius: '7px' }}>
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"><path d="M18 6 6 18" /><path d="m6 6 12 12" /></svg>
        </button>
      </div>
      <div style={{ flex: 'none', fontSize: '11.5px', lineHeight: 1.6, color: 'var(--text-tertiary)', padding: '0 18px 12px', textWrap: 'pretty' } as CSSProperties}>{uiText('配置外部搜索服务的密钥与返回条数。保存后可在「通道不提供原生搜索时，使用」里选到它。')}</div>
      <div className="hbs-srch-body">
        <div style={{ minWidth: 0, overflowY: 'auto', overflowX: 'hidden' }}>
          {values.services.map((service) => <button key={service.name} type="button" role="radio" aria-description={service.tooltip} data-hbs-tooltip={service.tooltip} data-hbs-tooltip-placement="top" aria-checked={service.on} onClick={service.click} className="hbs-srch-hover" style={{ width: '100%', display: 'flex', alignItems: 'center', gap: '8px', minHeight: '42px', padding: '5px 9px', marginBottom: '2px', borderRadius: '7px', cursor: 'pointer', background: service.on ? 'var(--selected)' : 'transparent' }}>
            <span style={{ ...DOT, background: service.configured ? 'var(--success)' : 'var(--text-faint)' }} />
            <span style={{ ...ELLIPSIS, flex: 1, textAlign: 'left', fontSize: '12.5px', color: 'var(--text-primary)' }}>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', maxWidth: '100%' }}>
                <span style={ELLIPSIS}>{service.name}</span>
                {service.tooltip && <CircleAlert size={12} aria-hidden="true" style={{ flex: 'none', color: 'var(--text-tertiary)' }} />}
              </span>
              {service.statusText && <span style={{ display: 'block', whiteSpace: 'normal', overflowWrap: 'anywhere', fontSize: '10px', color: 'var(--text-tertiary)' }}>{service.statusText}</span>}
            </span>
          </button>)}
          <button type="button" onClick={values.addService} aria-label={uiText('添加服务')} data-hbs-tooltip={uiText('添加服务')} className="hbs-srch-add" style={{ width: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center', height: '28px', marginTop: '4px', borderRadius: '7px', cursor: 'pointer', color: 'var(--text-tertiary)', border: '1px dashed var(--border-strong)', fontSize: '12px', background: values.stage === 'add' ? 'var(--selected)' : 'transparent' }}>＋</button>
        </div>
        <div style={{ minWidth: 0, overflowY: 'auto', overflowX: 'hidden', display: 'flex', flexDirection: 'column', gap: '14px', paddingRight: '2px' }}>
          {values.stage === 'edit' ? <EditStage values={values} /> : <AddStage values={values} />}
        </div>
      </div>
    </div>
  </>
}

function EditStage({ values }: { values: SearchServiceDialogValues }) {
  const uiText = usePrototypeText()
  const { t } = useI18n()
  return <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
    <div style={ROW}>
      <span style={LABEL}>{uiText('名称')}</span>
      <span style={{ flex: 1, minWidth: 0, fontSize: '12.5px', color: 'var(--text-primary)' }}>{values.name}</span>
      {values.canRemove && <button type="button" onClick={values.remove} className="hbs-srch-danger" style={{ ...SMALL_BUTTON, color: 'var(--danger)', border: '1px solid var(--border-strong)' }}>{uiText('移除')}</button>}
    </div>
    <div style={ROW}>
      <span style={LABEL}>{uiText('端点')}</span>
      <span style={{ ...ELLIPSIS, flex: 1, fontSize: '12px', color: 'var(--text-secondary)', fontFamily: MONO }}>{values.endpoint}</span>
    </div>
    <div>
      <div style={{ padding: '0 2px 5px', fontSize: '11px', fontWeight: 500, color: 'var(--text-tertiary)' }}>{uiText('API 密钥')}</div>
      {values.savedKey === 'kept' && <div className="hbs-block" style={KEY_ROW}>
        <span style={{ ...DOT, background: 'var(--success)' }} />
        <span style={{ flex: 'none', fontSize: '12px', color: 'var(--text-primary)' }}>{uiText('已保存的密钥')}</span>
        <span style={{ flex: 1, minWidth: 0, fontSize: '11.5px', color: 'var(--text-tertiary)', fontFamily: MONO }}>••••••••</span>
        <button type="button" onClick={values.clearSavedKey} aria-label={uiText('删除密钥')} data-hbs-tooltip={uiText('删除密钥')} className="hbs-srch-danger-icon" style={ICON_BUTTON}>
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M3 6h18" /><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" /></svg>
        </button>
      </div>}
      {values.savedKey === 'clearing' && <div style={KEY_ROW}>
        <span style={{ ...DOT, background: 'var(--warning-text)' }} />
        <span style={{ flex: 1, minWidth: 0, fontSize: '12px', color: 'var(--text-secondary)' }}>{uiText('保存时删除已保存的密钥')}</span>
        <button type="button" onClick={values.keepSavedKey} className="hbs-srch-link" style={{ flex: 'none', fontSize: '11.5px', color: 'var(--accent)', cursor: 'pointer' }}>{uiText('撤销')}</button>
      </div>}
      {values.savedKey === 'channel' && <div className="hbs-block" style={KEY_ROW}>
        <CircleAlert size={14} aria-hidden="true" style={{ flex: 'none', color: 'var(--text-tertiary)' }} />
        <span style={{ flex: 1, minWidth: 0, fontSize: '12px', color: 'var(--text-secondary)' }}>{uiText('已复用「模型与渠道 › DeepSeek」密钥（也可在下方单独填写搜索专用密钥）')}</span>
      </div>}
      {values.savedKey === 'none' && <div style={{ fontSize: '11.5px', color: 'var(--text-faint)', padding: '7px 2px' }}>{uiText('尚未配置密钥')}</div>}
      {values.savedKey === 'unavailable' && <div role="status" style={{ fontSize: '11.5px', color: 'var(--text-tertiary)', padding: '7px 2px' }}>{t('apiConfig.credentialStatusUnavailable')}</div>}
    </div>
    <div style={ROW}>
      <span style={LABEL}>{uiText('密钥内容')}</span>
      <div style={{ flex: 1, minWidth: 0 }}>{values.keyField}</div>
    </div>
    <div style={ROW}>
      <span style={LABEL}>{uiText('结果数量')}</span>
      <input type="number" min={1} max={WEB_SEARCH_MAX_RESULTS} value={values.count} onChange={values.countChange} aria-label={uiText('结果数量')} className="hbs-srch-input" style={{ flex: 'none', width: '88px', height: '30px', borderRadius: '7px', background: 'var(--surface-2)', border: '1px solid var(--border-subtle)', outline: 'none', padding: '0 10px', fontSize: '12px', color: 'var(--text-primary)', fontFamily: MONO }} />
    </div>
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: '8px' }}>
      {values.statusText && <span style={{ flex: 1, minWidth: 0, fontSize: '11.5px', color: values.configured ? 'var(--success)' : 'var(--text-faint)' }}>● {values.statusText}</span>}
      <button type="button" onClick={values.test} disabled={!values.canTest} className="hbs-srch-hover" style={{ ...SMALL_BUTTON, color: 'var(--text-secondary)', border: '1px solid var(--border-strong)', opacity: values.canTest ? 1 : 0.5, cursor: values.canTest ? 'pointer' : 'not-allowed' }}>{uiText('测试')}</button>
      <button type="button" onClick={values.save} disabled={values.busy} className="hbs-srch-primary" style={{ ...SMALL_BUTTON, fontWeight: 500, background: 'var(--accent)', color: 'var(--accent-contrast)', opacity: values.busy ? 0.6 : 1 }}>{uiText('保存')}</button>
    </div>
    {values.testHint && <div style={{ fontSize: '11.5px', lineHeight: 1.6, color: 'var(--text-faint)', textAlign: 'right' }}>{values.testHint}</div>}
  </div>
}

function AddStage({ values }: { values: SearchServiceDialogValues }) {
  const uiText = usePrototypeText()
  return <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
    <div style={{ fontSize: '12px', fontWeight: 500, color: 'var(--text-primary)', padding: '0 2px' }}>{uiText('添加搜索服务')}</div>
    {values.candidates.map((candidate) => <button key={candidate.name} type="button" onClick={candidate.click} className="hbs-srch-hover" style={{ width: '100%', display: 'flex', alignItems: 'center', gap: '10px', minHeight: '44px', padding: '6px 8px', borderRadius: '8px', cursor: 'pointer', textAlign: 'left' }}>
      <span style={{ flex: 'none', width: '22px', height: '22px', borderRadius: '6px', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '10.5px', fontFamily: MONO, background: 'var(--surface-2)', color: 'var(--text-secondary)' }}>{candidate.mark}</span>
      <span style={{ flex: 'none', fontSize: '12.5px', color: 'var(--text-primary)', whiteSpace: 'nowrap' }}>{candidate.name}</span>
      <span style={{ ...ELLIPSIS, flex: 1, fontSize: '11.5px', color: 'var(--text-tertiary)' }}>{candidate.desc}</span>
    </button>)}
    {values.candidates.length === 0 && <div style={{ padding: '10px 2px' }}>
      <div style={{ fontSize: '12px', color: 'var(--text-secondary)' }}>{uiText('已支持的搜索服务都已添加')}</div>
      <div style={{ fontSize: '11.5px', lineHeight: 1.6, color: 'var(--text-faint)', paddingTop: '4px' }}>{uiText('更多服务商随扩展提供')}</div>
    </div>}
  </div>
}
