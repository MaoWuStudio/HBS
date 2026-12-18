// SPDX-License-Identifier: MPL-2.0
import { ThemedSelect } from '@/components/ui/ThemedSelect'
import { CalendarDays, Check, ChevronDown, Coins, Copy, Download, History, Package } from 'lucide-react'
import { useState } from 'react'
import type { AccountCreditGrant } from '@shared/app/productBootstrap'
import { useI18n } from '@/i18n/I18nProvider'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { useCopyFeedback } from '@/hooks/useCopyFeedback'
import { downloadCreditFile, downloadStatement } from './creditStatement'
import './AccountCredits.css'

const sources = { subscription: '订阅积分', rollover: '往期结转', pack: '积分包' }
const statuses = { available: '可用', exhausted: '已用完', expired: '已过期' }
const icons = { subscription: CalendarDays, rollover: History, pack: Package }

function downloadCredits(rows: (string | number)[][]) {
  const csv = rows.map(row => row.map(value => {
    const text = String(value)
    const safe = typeof value === 'string' && /^\s*[=+@-]/u.test(text) ? `'${text}` : text
    return `"${safe.replaceAll('"', '""')}"`
  }).join(',')).join('\r\n')
  downloadCreditFile(new Blob(['\ufeff', csv], { type: 'text/csv;charset=utf-8' }), 'hbs-credits.csv')
}

function TransactionId({ id }: { id?: string }) {
  const text = usePrototypeText()
  const { copy, copied } = useCopyFeedback(id ?? '')
  const [failed, setFailed] = useState(false)
  const label = copied ? text('已复制') : text('复制交易 ID')
  return <div className="hbs-credit-transaction">
    <span>{text('交易 ID')}</span>
    <bdi>{id || text('未提供')}</bdi>
    {id && <button type="button" aria-label={label} data-hbs-tooltip={label} onClick={() => {
      setFailed(false)
      void copy(() => navigator.clipboard.writeText(id)).catch(() => setFailed(true))
    }}>{copied ? <Check size={13} /> : <Copy size={13} />}</button>}
    {failed && <small role="alert">{text('复制失败，请手动选中复制')}</small>}
  </div>
}

function CreditFilter({ label, options, value, change }: {
  label: string
  options: Record<string, string>
  value: string
  change: (value: string) => void
}) {
  const text = usePrototypeText()
  return <label className="hbs-credit-filter">
    <ThemedSelect aria-label={label} value={value} onChange={event => change(event.currentTarget.value)}>
      <option value="">{label}</option>
      {Object.entries(options).map(([key, name]) => <option key={key} value={key}>{text(name)}</option>)}
    </ThemedSelect>
    <ChevronDown size={12} aria-hidden="true" />
  </label>
}

export function AccountCredits({ grants }: { grants?: readonly AccountCreditGrant[] }) {
  const text = usePrototypeText()
  const { locale } = useI18n()
  const [source, setSource] = useState('')
  const [status, setStatus] = useState('')
  const format = new Intl.NumberFormat(locale).format
  const date = new Intl.DateTimeFormat(locale, { year: 'numeric', month: 'short', day: 'numeric' }).format
  const timestamp = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'long' }).format
  const rows = grants ?? []
  const visible = rows.filter(row => (!source || row.source === source) && (!status || row.status === status))
  const balances = { subscription: 0, rollover: 0, pack: 0 }
  for (const row of rows) {
    if (row.status === 'available') balances[row.source] += row.remaining
  }
  const subscription = balances.subscription + balances.rollover
  const total = subscription + balances.pack
  const amount = (value: number) => grants ? format(value) : '—'
  const percent = (row: AccountCreditGrant) => row.original ? Math.round(row.remaining / row.original * 100) : 0
  const expiry = (row: AccountCreditGrant) => row.expiresAt == null ? '—' : date(row.expiresAt)
  const transactionTime = (row: AccountCreditGrant) => row.transactionAt == null ? '' : timestamp(row.transactionAt)
  const exportStatement = (row: AccountCreditGrant) => downloadStatement({
    id: row.transactionId || row.id,
    name: row.name,
    balance: format(row.remaining),
    issued: format(row.original),
    fields: [
      [text('交易 ID'), row.transactionId || text('未提供')],
      [text('交易时间'), transactionTime(row) || text('未提供')],
      [text('实付金额'), row.paidAmount || text('未提供')],
      [text('积分 ID'), row.id],
      [text('积分来源'), text(sources[row.source])],
      [text('状态'), text(statuses[row.status])],
      [text('发放日期'), date(row.issuedAt)],
      [text('到期日期'), expiry(row)],
      [text('使用范围'), row.scope || '—'],
    ],
    exportedAt: timestamp(Date.now()),
  }, locale, text)
  const exportVisible = () => downloadCredits([
    ['名称', '积分来源', '状态', '剩余积分', '初始积分', '剩余比例', '发放日期', '到期日期', '使用范围', '积分 ID', '交易 ID', '交易时间', '实付金额'].map(label => text(label)),
    ...visible.map(row => [
      row.name, text(sources[row.source]), text(statuses[row.status]), row.remaining, row.original,
      row.status === 'expired' ? '—' : `${percent(row)}%`, date(row.issuedAt), expiry(row), row.scope ?? '', row.id,
      row.transactionId ?? '', transactionTime(row), row.paidAmount ?? '',
    ]),
  ])

  return <section className="hbs-credits" data-setting-key="account.credits" tabIndex={-1} aria-label={text('可用积分')}>
    <div className="hbs-credit-summary">
      <div className="hbs-credit-total">
        <span className="hbs-credit-ring" aria-hidden="true">
          <svg viewBox="0 0 64 64">
            <circle cx="32" cy="32" r="28" stroke={total ? 'var(--pack-color)' : 'var(--border-subtle)'} />
            {subscription > 0 && <circle cx="32" cy="32" r="28" stroke="var(--accent)" pathLength="100"
              strokeDasharray={`${subscription / total * 100} 100`} transform="rotate(-90 32 32)" />}
          </svg>
          <Coins size={24} strokeWidth={1.6} />
        </span>
        <div>
          <span>{text('可用积分')}</span>
          <strong>{amount(total)}</strong>
          {!grants && <small>{text('未连接 HBS 账号')}</small>}
          {balances.rollover > 0 && <small>{text('含往期结转 {{amount}} 积分', { amount: format(balances.rollover) })}</small>}
        </div>
      </div>
      <div className="hbs-credit-split">
        <div><i />{text('订阅积分')}<span className="hbs-credit-rollover">{text('月结转')}</span><b>{amount(subscription)}</b></div>
        <div><i />{text('积分包')}<b>{amount(balances.pack)}</b></div>
      </div>
    </div>
    <div className="hbs-credit-toolbar">
      <h3>{text('积分明细')}</h3>
      {rows.length > 0 ? <div className="hbs-credit-actions">
        <CreditFilter label={text('全部来源')} options={sources} value={source} change={setSource} />
        <CreditFilter label={text('全部状态')} options={statuses} value={status} change={setStatus} />
        <button type="button" aria-label={text('下载 CSV')} data-hbs-tooltip={text('下载 CSV')} disabled={!visible.length} onClick={exportVisible}><Download size={14} /></button>
      </div> : <span>{text('暂无积分记录')}</span>}
    </div>
    {rows.length > 0 && !visible.length && <p className="hbs-credit-empty" role="status">{text('没有符合筛选条件的积分记录')}</p>}
    {visible.length > 0 && <>
      <div className="hbs-credit-grid hbs-credit-head" aria-hidden="true">
        <span>{text('积分来源')}</span><span>{text('剩余积分')}</span><span>{text('状态')}</span><span>{text('到期日期')}</span>
      </div>
      {visible.map(row => {
        const Icon = icons[row.source]
        const expired = row.status === 'expired'
        return <details key={row.id} className="hbs-credit-entry" data-source={row.source} data-status={row.status}>
          <summary className="hbs-credit-grid">
            <span className="hbs-credit-title">
              <span className="hbs-credit-icon"><Icon size={16} strokeWidth={1.7} /></span>
              <span><b title={row.name}>{row.name}</b><small>{text(sources[row.source])}</small></span>
            </span>
            <span className="hbs-credit-remaining">
              <span><b>{format(row.remaining)}</b> / {format(row.original)}</span>
              {!expired && <span className="hbs-credit-meter">
                <progress aria-label={text('剩余比例')} max={row.original || 1} value={row.remaining} />
                {percent(row)}%
              </span>}
            </span>
            <span className="hbs-credit-status">{text(statuses[row.status])}</span>
            <span className="hbs-credit-end"><span>{text('到期日期')} </span>{expiry(row)}</span>
            <ChevronDown className="hbs-credit-arrow" size={14} aria-hidden="true" />
          </summary>
          <div className="hbs-credit-details">
            <dl>
              <div><dt>{text('发放日期')}</dt><dd>{date(row.issuedAt)}</dd></div>
              <div><dt>{text('初始积分')}</dt><dd>{format(row.original)}</dd></div>
              {row.scope && <div><dt>{text('使用范围')}</dt><dd>{row.scope}</dd></div>}
              <div><dt>{text('积分 ID')}</dt><dd>{row.id}</dd></div>
            </dl>
            <div className="hbs-credit-bill">
              <div>
                <TransactionId key={row.transactionId} id={row.transactionId} />
                {(row.transactionAt != null || row.paidAmount) && <small className="hbs-credit-payment">
                  {row.transactionAt != null && <span>{text('交易时间')} {transactionTime(row)}</span>}
                  {row.paidAmount && <span>{text('实付金额')} {row.paidAmount}</span>}
                </small>}
              </div>
              <button type="button" data-hbs-tooltip={text('下载 HTML 账单，可打印或另存为 PDF')} onClick={() => exportStatement(row)}>
                <Download size={13} aria-hidden="true" />{text('下载账单')}
              </button>
            </div>
          </div>
        </details>
      })}
    </>}
  </section>
}
