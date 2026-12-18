// SPDX-License-Identifier: MPL-2.0
import { record, required } from '../secretary/secretary-store'
import {
  googleUrl,
  graphUrl,
  jsonBody,
  readTextPrefix,
  readTime,
  rows,
  workspaceFetch,
  workspaceJson,
  type WorkspaceRest,
} from './workspace-rest'

type Interval = { start: string; end: string }
function freeSlots(start: string, end: string, busy: Interval[], duration: number) {
  let cursor = Date.parse(start)
  const stop = Date.parse(end),
    slots: Interval[] = []
  for (const period of busy.sort((a, b) => Date.parse(a.start) - Date.parse(b.start))) {
    const next = Math.min(stop, Date.parse(period.start))
    if (next - cursor >= duration)
      slots.push({ start: new Date(cursor).toISOString(), end: new Date(next).toISOString() })
    cursor = Math.max(cursor, Date.parse(period.end))
  }
  if (stop - cursor >= duration) slots.push({ start: new Date(cursor).toISOString(), end })
  return slots
}
function calendarTime(raw: unknown) {
  if (!record(raw)) throw new Error('日程时间不完整。')
  if (typeof raw.date === 'string' && /^\d{4}-\d\d-\d\d$/u.test(raw.date)) return raw.date
  const value = required(raw.dateTime)
  return readTime(raw.timeZone === 'UTC' && !/(?:Z|[+-]\d\d:\d\d)$/iu.test(value) ? value + 'Z' : value)
}
export function canReadCalendar(client: WorkspaceRest) {
  return client.grantedScopes.some(scope => [
    'https://www.googleapis.com/auth/calendar',
    'https://www.googleapis.com/auth/calendar.readonly',
    'https://www.googleapis.com/auth/calendar.events',
    'https://www.googleapis.com/auth/calendar.events.readonly',
    'calendars.read', 'calendars.readwrite',
  ].includes(scope.replace(/^https:\/\/graph\.microsoft\.com\//iu, '').toLowerCase()))
}

// Fetch the bound instance even if it moved outside the list/delta window.
// Neither a missing page nor a provider 404 establishes cancellation.
export async function readCalendarInstance(client: WorkspaceRest, id: string) {
  if (!canReadCalendar(client)) throw new Error('日历读取权限不可用。')
  if (!id.trim() || id === '.' || id === '..') throw new Error('缺少日程实例标识。')
  const key = encodeURIComponent(id)
  const url = client.provider === 'google' ? googleUrl('calendar/v3/calendars/primary/events/' + key) : graphUrl('events/' + key)
  const row = await workspaceJson(client, url, { headers: { Prefer: 'outlook.timezone="UTC"' } })
  if (row.id !== id) throw new Error('日程身份不一致。')
  const revision = String(row.etag ?? row.changeKey ?? row.updated ?? row.lastModifiedDateTime ?? '')
  const modified = Date.parse(String(row.updated ?? row.lastModifiedDateTime))
  const version = { revision, ...(Number.isFinite(modified) && { modified }) }
  if (row['@removed']) return { ...version, state: 'removed' as const }
  if (row.status === 'cancelled' || row.isCancelled === true) return { ...version, state: 'cancelled' as const }
  const start = calendarTime(row.start), end = calendarTime(row.end)
  if (start >= end) throw new Error('日程时间不完整。')
  return {
    ...version, state: 'verified' as const, start, end, title: String(row.summary ?? row.subject ?? ''),
    timeZone: String((record(row.start) && row.start.timeZone) || row.timeZone || ''),
    location: record(row.location) ? String(row.location.displayName ?? '') : typeof row.location === 'string' ? row.location : '',
  }
}
export async function readCalendar(
  client: WorkspaceRest | undefined,
  args: Record<string, unknown>,
  incremental?: { since?: string; delta?: string },
) {
  try {
    if (!client) throw new Error('尚未连接日历。')
    if (!canReadCalendar(client))
      throw new Error('尚未授予日历读取权限。')
    const timeMin = readTime(args.timeMin),
      timeMax = readTime(args.timeMax)
    if (timeMin >= timeMax) throw new Error('日历时间窗无效。')
    if (args.action !== 'list_events' && args.action !== 'find_free_slots') throw new Error('未知日历操作。')
    const free = args.action === 'find_free_slots',
      duration = Number(args.durationMinutes) * 60000
    if (free && (!Number.isSafeInteger(args.durationMinutes) || duration <= 0)) throw new Error('时长无效。')
    if (args.maxResults !== undefined && (!Number.isSafeInteger(args.maxResults) || Number(args.maxResults) < 1))
      throw new Error('日程数量无效。')
    const maxResults = free || incremental ? Infinity : Number(args.maxResults ?? 50),
      google = client.provider === 'google'
    if (free && google) {
      const data = await workspaceJson(
        client,
        googleUrl('calendar/v3/freeBusy'),
        jsonBody({ timeMin, timeMax, items: [{ id: 'primary' }] }),
      )
      const cal = record(data.calendars) && data.calendars.primary
      if (!record(cal) || (Array.isArray(cal.errors) && cal.errors.length)) throw new Error('日历未完成核验。')
      const busy = rows(cal.busy).map((row) => ({ start: readTime(row.start), end: readTime(row.end) }))
      return { status: 'verified' as const, slots: freeSlots(timeMin, timeMax, busy, duration) }
    }
    const checkedAt = new Date().toISOString()
    let deltaLink: string | undefined
    let url = google
      ? googleUrl('calendar/v3/calendars/primary/events', {
          timeMin,
          timeMax,
          singleEvents: 'true',
          orderBy: 'startTime',
          ...(incremental?.since && { updatedMin: readTime(incremental.since) }),
          ...(args.query !== undefined && { q: required(args.query) }),
        })
      : incremental?.delta
        ? new URL(incremental.delta)
        : graphUrl(incremental ? 'calendarView/delta' : 'calendarView', {
            startDateTime: timeMin,
            endDateTime: timeMax,
          })
    const events: {
      id: string
      version: string
      title: string
      start: string
      end: string
      timeZone: string
      status: string
      attendees: string[]
      meetingLink?: string
    }[] = []
    const busy: Interval[] = [],
      visited = new Set<string>()
    while (events.length < maxResults) {
      if (visited.has(url.href)) throw new Error('日历分页无效。')
      visited.add(url.href)
      const page = await workspaceJson(client, url, { headers: { Prefer: 'outlook.timezone="UTC"' } })
      for (const row of rows(google ? page.items : page.value)) {
        if (row['@removed'] || (row.status === 'cancelled' && !row.start)) continue
        const title = String(row.summary ?? row.subject ?? '')
        if (
          !free &&
          typeof args.query === 'string' &&
          !google &&
          !title.toLowerCase().includes(args.query.toLowerCase())
        )
          continue
        const start = calendarTime(row.start),
          end = calendarTime(row.end)
        const status = String(row.status ?? (row.isCancelled ? 'cancelled' : (row.showAs ?? 'busy')))
        if (status !== 'cancelled' && status !== 'free') busy.push({ start, end })
        const attendees = rows(row.attendees ?? []).map((a) =>
          String(
            a.displayName ??
              a.email ??
              (record(a.emailAddress) ? (a.emailAddress.name ?? a.emailAddress.address) : '') ??
              '',
          ),
        )
        const meeting = row.hangoutLink ?? (record(row.onlineMeeting) ? row.onlineMeeting.joinUrl : undefined)
        events.push({
          id: String(row.id ?? title),
          version: String(row.etag ?? row.changeKey ?? row.updated ?? ''),
          title,
          start,
          end,
          status,
          timeZone: String((record(row.start) && row.start.timeZone) || page.timeZone || 'UTC'),
          attendees,
          ...(typeof meeting === 'string' && { meetingLink: meeting }),
        })
        if (events.length >= maxResults) break
      }
      if (google && typeof page.nextPageToken === 'string') url.searchParams.set('pageToken', page.nextPageToken)
      else if (!google && typeof page['@odata.nextLink'] === 'string') url = new URL(page['@odata.nextLink'])
      else {
        if (typeof page['@odata.deltaLink'] === 'string') deltaLink = page['@odata.deltaLink']
        break
      }
    }
    return free
      ? { status: 'verified' as const, slots: freeSlots(timeMin, timeMax, busy, duration) }
      : {
          status: 'verified' as const,
          events,
          ...(incremental && { cursor: google ? { since: checkedAt } : { delta: deltaLink, until: timeMax } }),
        }
  } catch (error) {
    return { status: 'unavailable' as const, reason: error instanceof Error ? error.message : '无法读取日历。' }
  }
}

export async function readDrive(c: WorkspaceRest | undefined, args: Record<string, unknown>) {
  if (!c) throw new Error('尚未连接云盘。')
  if (
    !c.grantedScopes.some((s) =>
      [
        'https://www.googleapis.com/auth/drive',
        'https://www.googleapis.com/auth/drive.readonly',
        'files.read',
        'files.read.all',
        'files.readwrite',
        'files.readwrite.all',
      ].includes(s.replace(/^https:\/\/graph\.microsoft\.com\//iu, '').toLowerCase()),
    )
  )
    throw new Error('尚未授权云盘读取。')
  const google = c.provider === 'google'
  if (args.action === 'search_files') {
    const term = required(args.query)
    const url = google
      ? googleUrl('drive/v3/files', {
          q:
            "trashed = false and fullText contains '" + term.replaceAll('\\', '\\\\').replaceAll("'", "\\'") + "'",
          orderBy: 'modifiedTime desc',
          fields: 'files(id,name,webViewLink,mimeType,modifiedTime)',
          pageSize: '25',
        })
      : graphUrl("drive/root/search(q='" + encodeURIComponent(term.replaceAll("'", "''")) + "')", {
          $select: 'id,name,webUrl,file,lastModifiedDateTime',
          $top: '25',
        })
    const result = await workspaceJson(c, url)
    return {
      files: rows(google ? result.files : result.value).map((f) => ({
        id: required(f.id),
        name: required(f.name),
        url: f.webViewLink ?? f.webUrl,
        modifiedAt: f.modifiedTime ?? f.lastModifiedDateTime,
      })),
    }
  }
  if (args.action !== 'read_file_text') throw new Error('未知云盘操作。')
  const id = encodeURIComponent(required(args.fileId))
  const file = await workspaceJson(
    c,
    google ? googleUrl('drive/v3/files/' + id, { fields: 'id,mimeType' }) : graphUrl('drive/items/' + id),
  )
  const mime = String(file.mimeType ?? (record(file.file) ? file.file.mimeType : ''))
  const doc = google && mime === 'application/vnd.google-apps.document'
  if (!doc && !/^text\//u.test(mime) && mime !== 'application/json') throw new Error('该文件不支持纯文本读取。')
  if (!google && typeof file['@microsoft.graph.downloadUrl'] === 'string') {
    const url = new URL(file['@microsoft.graph.downloadUrl'])
    if (c.allowedDomains && !c.allowedDomains.some((d) => d.toLowerCase() === url.hostname.toLowerCase()))
      throw new Error('文档域名超出任务授权。')
    if (url.protocol !== 'https:' || url.username || url.password) throw new Error('云盘下载地址无效。')
    const { net } = await import('electron')
    const response = await net.fetch(url.href, { credentials: 'omit', redirect: 'error' })
    if (!response.ok) throw new Error('云盘下载失败。')
    return { text: await readTextPrefix(response, 8000) }
  }
  const url = google
    ? doc
      ? googleUrl('drive/v3/files/' + id + '/export', { mimeType: 'text/plain' })
      : googleUrl('drive/v3/files/' + id, { alt: 'media' })
    : graphUrl('drive/items/' + id + '/content')
  return { text: await readTextPrefix(await workspaceFetch(c, url), 8000) }
}
