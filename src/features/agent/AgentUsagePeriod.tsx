// SPDX-License-Identifier: MPL-2.0
import { CalendarDays, Check, ChevronDown } from 'lucide-react'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { AnchoredPopup } from '@/components/ui/AnchoredPopup'
import { enhanceDateField } from '@/components/ui/portable/calendar'
import type { UsageFormat } from './agentUsagePresentation'

interface Dates { start: string; end: string }
type Period = 7 | 30 | 364 | Dates

function calendarDate(date: Date) {
  return [String(date.getFullYear()).padStart(4, '0'), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')].join('-')
}

function localDay(value: string, offset = 0) {
  const date = new Date(value + 'T00:00:00')
  date.setDate(date.getDate() + offset)
  date.setHours(0, 0, 0, 0)
  return date
}

function windowFor({ start, end }: Dates) {
  return { since: localDay(start).getTime(), until: localDay(end, 1).getTime() }
}

export function useUsagePeriod(enabled: boolean) {
  const [period, choose] = useState<Period>(364)
  const [today, setToday] = useState(() => calendarDate(new Date()))
  useEffect(() => {
    if (!enabled) return
    let timer: number
    const update = () => {
      window.clearTimeout(timer)
      const now = new Date()
      const key = calendarDate(now)
      setToday(key)
      timer = window.setTimeout(update, localDay(key, 1).getTime() - now.getTime())
    }
    update()
    window.addEventListener('focus', update)
    document.addEventListener('visibilitychange', update)
    return () => {
      window.clearTimeout(timer)
      window.removeEventListener('focus', update)
      document.removeEventListener('visibilitychange', update)
    }
  }, [enabled])
  return useMemo(() => {
    const dates = typeof period === 'number' ? { start: calendarDate(localDay(today, 1 - period)), end: today } : period
    // The default workspace snapshot already covers 52 weeks.
    const bounds = period === 364 ? undefined : windowFor(dates)
    return { period, dates, bounds, choose }
  }, [period, today])
}

export function AgentUsagePeriod({ range, format, description }: {
  range: ReturnType<typeof useUsagePeriod>; format: UsageFormat; description?: string
}) {
  const { period, dates, choose } = range
  const { text, locale } = format
  const [open, setOpen] = useState(false)
  const [invalid, setInvalid] = useState(false)
  const button = useRef<HTMLButtonElement>(null)
  const start = useRef<HTMLInputElement>(null)
  const end = useRef<HTMLInputElement>(null)
  useLayoutEffect(() => {
    if (open && start.current && end.current) return enhanceDateField(start.current, { end: end.current, locale })
  }, [open, locale])
  const apply = (value: Period) => {
    choose(value)
    setOpen(false)
    button.current?.focus()
  }
  const label = (days: number) => text(days === 364 ? '近 52 周' : days === 30 ? '近 30 天' : '近 7 天')
  const value = typeof period === 'number' ? label(period)
    : new Intl.DateTimeFormat(locale, { month: 'numeric', day: 'numeric' }).formatRange(localDay(dates.start), localDay(dates.end))
  const hint = description ?? dates.start + ' — ' + dates.end
  return <div className="hbs-usage-dates">
    <button type="button" className="hbs-usage-btn hbs-usage-period" ref={button} aria-label={text('日期范围')}
      aria-expanded={open} aria-haspopup="dialog" aria-description={hint} data-hbs-tooltip={open ? undefined : hint}
      onClick={() => { setInvalid(false); setOpen(!open) }}>
      <CalendarDays size={14} /><span>{value}</span><ChevronDown size={13} />
    </button>
    {open && <AnchoredPopup className="hbs-usage-panel hbs-usage-date-panel" style={{ width: 328 }} align="end" role="dialog"
      aria-label={text('日期范围')} initialFocus="button[aria-pressed=true],input" onDismiss={() => setOpen(false)}>
      <div className="hbs-usage-bar">
        {([7, 30, 364] as const).map(days => <button className="hbs-usage-btn" key={days} type="button"
          aria-pressed={period === days} onClick={() => apply(days)}>{period === days && <Check size={13} />}{label(days)}</button>)}
      </div>
      <form onSubmit={event => {
        event.preventDefault()
        const selection = { start: start.current!.value, end: end.current!.value }
        const { since, until } = windowFor(selection)
        if (!(since < until) || calendarDate(localDay(selection.start)) !== selection.start || calendarDate(localDay(selection.end)) !== selection.end) {
          setInvalid(true)
          return
        }
        apply(selection)
      }}>
        <label>{text('开始日期')}<input type="date" ref={start} required defaultValue={dates.start} /></label>
        <label>{text('结束日期')}<input type="date" ref={end} required defaultValue={dates.end} /></label>
        {invalid && <span role="alert">{text('请选择有效的起止日期')}</span>}
        <div className="hbs-usage-bar">
          <button type="button" className="hbs-usage-btn" onClick={() => { setOpen(false); button.current?.focus() }}>{text('取消')}</button>
          <button type="submit" className="hbs-usage-btn" data-primary>{text('应用')}</button>
        </div>
      </form>
    </AnchoredPopup>}
  </div>
}
