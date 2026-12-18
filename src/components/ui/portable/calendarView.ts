// SPDX-License-Identifier: MPL-2.0
import AirDatepicker from 'air-datepicker'
import { mountClockInputs } from './clockInputs'

const phrases = {
  zh: ['选择日期或时间', '今天', '现在', '近 7 天', '清空', '取消', '确定', '上一个', '下一个', '小时', '分钟', '请检查选择范围'],
  'zh-TW': ['選擇日期或時間', '今天', '現在', '近 7 天', '清空', '取消', '確定', '上一個', '下一個', '小時', '分鐘', '請檢查選擇範圍'],
  en: ['Choose date or time', 'Today', 'Now', 'Last 7 days', 'Clear', 'Cancel', 'Apply', 'Previous', 'Next', 'Hours', 'Minutes', 'Check the selected range'],
  ja: ['日時を選択', '今日', '現在', '直近7日間', 'クリア', 'キャンセル', '適用', '前へ', '次へ', '時', '分', '範囲を確認してください'],
  ko: ['날짜 및 시간 선택', '오늘', '현재', '최근 7일', '지우기', '취소', '적용', '이전', '다음', '시', '분', '범위를 확인하세요'],
  fr: ['Date ou heure', 'Aujourd’hui', 'Maintenant', '7 derniers jours', 'Effacer', 'Annuler', 'Valider', 'Précédent', 'Suivant', 'Heures', 'Minutes', 'Vérifiez la plage'],
  de: ['Datum oder Zeit', 'Heute', 'Jetzt', 'Letzte 7 Tage', 'Leeren', 'Abbrechen', 'Übernehmen', 'Zurück', 'Weiter', 'Stunden', 'Minuten', 'Bereich prüfen'],
  es: ['Fecha u hora', 'Hoy', 'Ahora', 'Últimos 7 días', 'Borrar', 'Cancelar', 'Aplicar', 'Anterior', 'Siguiente', 'Horas', 'Minutos', 'Comprueba el intervalo'],
  it: ['Data o ora', 'Oggi', 'Ora', 'Ultimi 7 giorni', 'Cancella', 'Annulla', 'Applica', 'Precedente', 'Successivo', 'Ore', 'Minuti', 'Verifica l’intervallo'],
  ru: ['Дата или время', 'Сегодня', 'Сейчас', 'За 7 дней', 'Очистить', 'Отмена', 'Применить', 'Назад', 'Вперёд', 'Часы', 'Минуты', 'Проверьте интервал'],
  pt: ['Data ou hora', 'Hoje', 'Agora', 'Últimos 7 dias', 'Limpar', 'Cancelar', 'Aplicar', 'Anterior', 'Próximo', 'Horas', 'Minutos', 'Confira o intervalo'],
}

export function calendarLabels(language: string) {
  let locale: Intl.Locale
  try { locale = new Intl.Locale(language.replaceAll('_', '-'), { calendar: 'gregory' }) }
  catch { locale = new Intl.Locale('en') }
  const key = locale.language === 'zh' && locale.maximize().script === 'Hant' ? 'zh-TW' : locale.language
  const [picker, today, now, week, clear, cancel, apply, prev, next, hours, minutes, invalid] =
    Object.hasOwn(phrases, key) ? phrases[key as keyof typeof phrases] : phrases.en
  return { locale, picker, today, now, week, clear, cancel, apply, prev, next, hours, minutes, invalid }
}
export type CalendarLabels = ReturnType<typeof calendarLabels>

const pad = (n: number) => String(n).padStart(2, '0')
const dateString = (date: Date) => [String(date.getFullYear()).padStart(4, '0'), pad(date.getMonth() + 1), pad(date.getDate())].join('-')
const dateOf = (type: string, value: string) => !value ? false : new Date(
  type === 'date' ? value + 'T12:00' : type === 'time' ? '2000-01-01T' + value : value,
)

export function mountCalendar(
  panel: HTMLElement,
  field: HTMLInputElement,
  fields: HTMLInputElement[],
  text: CalendarLabels,
  write: (values: string[]) => void,
  cancel: () => void,
  timeZone?: () => string | undefined,
) {
  const { locale } = text
  const type = field.type, range = fields.length === 2
  const current = fields.indexOf(field)
  const values = fields.map(input => input.value)
  const selected = fields.flatMap(input => dateOf(type, input.value) || [])
  const now = new Date()
  const startDate = dateOf(type, field.value) || selected[0] || now
  const calendar = document.createElement('div')
  const status = document.createElement('div')
  status.setAttribute('role', 'alert')
  const footer = document.createElement('div')
  footer.className = 'hbs-date-actions'
  panel.append(calendar, status, footer)

  const format = (options: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat(locale, options).format
  const monthTitle = format({ year: 'numeric', month: 'long' }), dayLabel = format({ dateStyle: 'full' })
  const months = Array.from({ length: 12 }, (_, index) => new Date(2023, index, 1))
  const week = Array.from({ length: 7 }, (_, index) => new Date(2023, 0, 1 + index))
  const firstDay = (locale as Intl.Locale & { getWeekInfo?: () => { firstDay: number } }).getWeekInfo?.().firstDay
  const picker = new AirDatepicker<HTMLDivElement>(calendar, {
    inline: true, keyboardNav: false, fixedHeight: true, toggleSelected: false,
    range, dynamicRange: false, timepicker: type !== 'date', onlyTimepicker: type === 'time',
    startDate, selectedDates: range ? (selected.length === 2 ? selected : []) : selected.length ? selected : [now],
    minDate: dateOf(type, field.min), maxDate: dateOf(type, field.max),
    locale: {
      daysMin: week.map(format({ weekday: locale.language === 'en' ? 'short' : 'narrow' })),
      days: week.map(format({ weekday: 'long' })), daysShort: week.map(format({ weekday: 'short' })),
      months: months.map(format({ month: 'long' })), monthsShort: months.map(format({ month: 'short' })),
    },
    firstDay: firstDay ? firstDay % 7 : (locale.language === 'zh' ? 1 : 0),
    dateFormat: 'yyyy-MM-dd', timeFormat: 'HH:mm',
    prevHtml: '‹', nextHtml: '›',
    navTitles: { days: dp => monthTitle(dp.viewDate) },
    onRenderCell: ({date, cellType}) => ({ attrs: {
      role: 'button', tabindex: -1,
      'aria-label': cellType === 'day' ? dayLabel(date) : cellType === 'month' ? monthTitle(date) : String(date.getFullYear()),
    } }),
  })
  const sliders = [...calendar.querySelectorAll<HTMLInputElement>('input[type="range"]')]
  const digits = mountClockInputs(calendar, sliders, panel.id, text, status)
  const progress = () => {
    for (const slider of sliders) {
      const min = Number(slider.min)
      const percent = 100 * (slider.valueAsNumber - min) / Math.max(1, Number(slider.max) - min)
      slider.style.setProperty('--cal-progress', percent + '%')
    }
  }
  progress()
  calendar.addEventListener('click', event => {
    progress()
    if (event.target instanceof Element && event.target.closest('.air-datepicker-cell')) digits?.sync()
  })
  sliders.forEach((slider, index) => {
    slider.setAttribute('form', panel.id)
    slider.setAttribute('aria-label', index ? text.minutes : text.hours)
    slider.addEventListener('input', progress)
  })
  const apply = () => {
    if (digits && !digits.validate()) return
    const dates = picker.selectedDates
    if (range && dates.length === 0) { cancel(); return }
    const date = dates[0] || now
    const seconds = field.value.split('T').at(-1)?.slice(5) ?? ''
    const time = sliders.map(slider => pad(slider.valueAsNumber)).join(':') + seconds
    const next = [...values]
    if (range && dates.length === 2) {
      next[0] = dateString(dates[0])
      next[1] = dateString(dates[1])
    } else next[current] = type === 'time' ? time : dateString(date) + (type === 'datetime-local' ? 'T' + time : '')
    if (range && next[0] && next[1] && next[0] > next[1]) { status.textContent = text.invalid; return }
    write(next)
  }
  const action = (label: string, run: () => void, variant = '') => {
    const button = document.createElement('button')
    button.type = 'button'
    button.textContent = label
    button.className = variant
    button.addEventListener('click', run)
    footer.append(button)
  }
  action(type === 'time' ? text.now : text.today, () => {
    const target = new Date()
    if (type === 'time') {
      let clock: Intl.DateTimeFormat
      try { clock = new Intl.DateTimeFormat('en-GB', { timeZone: timeZone?.(), hourCycle: 'h23', hour: '2-digit', minute: '2-digit' }) }
      catch { status.textContent = text.invalid; return }
      const [hour, minute] = clock.format(target).split(':')
      sliders[0].value = hour
      sliders[0].dispatchEvent(new Event('input', { bubbles: true }))
      sliders[1].value = minute
      sliders[1].dispatchEvent(new Event('input', { bubbles: true }))
      digits?.sync()
      return
    }
    if (type === 'datetime-local') target.setHours(sliders[0].valueAsNumber, sliders[1].valueAsNumber)
    if (range) picker.clear()
    void picker.selectDate(range ? [target, target] : target, { updateTime: true })
    picker.setCurrentView('days')
    picker.setViewDate(target)
    digits?.sync()
    progress()
  })
  if (range) action(text.week, () => {
    const earlier = new Date(now)
    earlier.setDate(now.getDate() - 6)
    picker.clear()
    void picker.selectDate([earlier, now])
    picker.setCurrentView('days')
    picker.setViewDate(now)
  })
  if (!field.required) action(text.clear, () => write(values.map((value, i) => i === current ? '' : value)))
  action(text.cancel, cancel, 'hbs-date-cancel')
  action(text.apply, apply, 'hbs-date-apply')

  const focus = () => {
    const target = type === 'time' ? digits?.first ?? sliders[0] : calendar.querySelector<HTMLElement>('.air-datepicker-cell[tabindex="0"]') ?? footer.querySelector('button')
    target?.focus({ preventScroll: true })
  }
  const destroy = type === 'time' ? undefined : withCalendarKeyboard(calendar, picker, text, startDate)
  panel.addEventListener('keydown', event => {
    if (event.isComposing || event.keyCode === 229) return
    if (event.key === 'Enter' && event.target instanceof HTMLInputElement) { event.preventDefault(); apply() }
    if (event.key === 'Tab') {
      const controls = [...panel.querySelectorAll<HTMLElement>('button, input, [tabindex="0"]')].filter(item =>
        !item.closest('.-hidden-') && item.tabIndex >= 0 && !item.matches(':disabled'))
      if (event.target === (event.shiftKey ? controls[0] : controls.at(-1))) {
        event.preventDefault()
        const target = event.shiftKey ? controls.at(-1) : controls[0]
        target?.focus()
      }
    }
    event.stopPropagation()
  })
  return { focus, destroy: () => { destroy?.(); picker.destroy() }, error: (message: string) => { status.textContent = message } }
}


function withCalendarKeyboard(calendar: HTMLElement, picker: AirDatepicker<HTMLDivElement>, text: CalendarLabels, start: Date) {
  const nav = [...calendar.querySelectorAll<HTMLElement>('.air-datepicker-nav > div')]
  nav.forEach((button, index) => {
    button.setAttribute('role', 'button')
    if (index !== 1) button.setAttribute('aria-label', index === 0 ? text.prev : text.next)
    else button.setAttribute('aria-live', 'polite')
  })
  const cells = () => [...calendar.querySelectorAll<HTMLElement>('.air-datepicker-body:not(.-hidden-) .air-datepicker-cell')]
  const update = () => {
    const items = cells()
    const available = items.filter(cell => !cell.matches('.-disabled-'))
    const target = available.find(cell => cell.matches(':focus'))
      ?? available.find(cell => cell.matches('.-selected-') && cell.dataset.isoDate === dateString(start))
      ?? available.find(cell => cell.matches('.-selected-'))
      ?? available.find(cell => cell.matches('.-current-'))
      ?? available.find(cell => !cell.matches('.-other-month-, .-other-decade-'))
    for (const control of [...items, ...nav]) {
      const disabled = control.classList.contains('-disabled-')
      const tabIndex = !disabled && (control === target || nav.includes(control)) ? 0 : -1
      if (control.tabIndex !== tabIndex) control.tabIndex = tabIndex
      if (control.getAttribute('aria-disabled') !== String(disabled)) control.setAttribute('aria-disabled', String(disabled))
      const pressed = String(control.classList.contains('-selected-'))
      if (!nav.includes(control) && control.getAttribute('aria-pressed') !== pressed) control.setAttribute('aria-pressed', pressed)
    }
  }
  update()
  const observer = new MutationObserver(update)
  observer.observe(calendar, { subtree: true, childList: true, attributes: true, attributeFilter: ['class'] })
  calendar.addEventListener('click', event => {
    if (event.target instanceof Element && event.target.closest('[aria-disabled="true"]')) event.stopPropagation()
  }, true)
  calendar.addEventListener('keydown', event => {
    if (event.isComposing || event.keyCode === 229 || !(event.target instanceof HTMLElement)) return
    const item = event.target
    if (!item.matches('[role=button]')) return
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      if (item.getAttribute('aria-disabled') !== 'true') item.click()
      if (!item.isConnected || item.matches('.air-datepicker-nav--title') || item.closest('.-hidden-')) {
        update()
        cells().find(cell => cell.tabIndex === 0)?.focus()
      }
      return
    }
    const items = cells()
    const current = items.indexOf(item)
    if (current < 0) return
    const columns = picker.currentView === 'days' ? 7 : 4
    const row = Math.floor(current / columns) * columns
    const destinations: Record<string, number> = {
      ArrowUp: current - columns, ArrowDown: current + columns, ArrowLeft: current - 1, ArrowRight: current + 1,
      Home: row, End: row + columns - 1,
    }
    const next = destinations[event.key]
    if (next === undefined && event.key !== 'PageUp' && event.key !== 'PageDown') return
    event.preventDefault()
    if (event.key === 'PageUp' || event.key === 'PageDown' || !items[next]) {
      const before = event.key === 'PageUp' || next < 0
      const page = event.key.startsWith('Page')
      const day = picker.currentView === 'days'
      const focused = new Date(Number(item.dataset.year), Number(item.dataset.month), Number(item.dataset.date))
      if (!page && day) focused.setDate(focused.getDate() + next - current)
      if (nav[before ? 0 : 2].classList.contains('-disabled-')) return
      if (before) picker.prev()
      else picker.next()
      const all = cells().filter(cell => !cell.matches('.-disabled-'))
      const available = all.filter(cell => !cell.matches('.-other-month-, .-other-decade-'))
      const match = day ? 'date' : 'month'
      const neighbor = page ? available.find(cell => cell.dataset[match] === item.dataset[match])
        : day ? all.find(cell => cell.dataset.isoDate === dateString(focused)) : undefined
      const target = neighbor ?? (before || page ? available.at(-1) : available[0])
      target?.focus()
      update()
    } else if (!items[next].matches('.-disabled-')) {
      item.tabIndex = -1
      items[next].tabIndex = 0
      items[next].focus()
    }
  })
  return () => observer.disconnect()
}
