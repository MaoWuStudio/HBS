// SPDX-License-Identifier: MPL-2.0
import { mailSearch } from '../secretary/mail-search'
import { record, required } from '../secretary/secretary-store'
import { parseRawRfc822Message } from '../secretary/secretary-email-client'
import { graphUrl, jsonBody, rows, workspaceJson, type WorkspaceRest } from './workspace-rest'

const gmail = (path: string) => new URL('https://gmail.googleapis.com/gmail/v1/users/me/' + path)
const headers = ['From', 'Subject', 'Reply-To', 'Date', 'Message-ID', 'References']
function header(data: Record<string, unknown>, key: string) {
  if (!record(data.payload)) throw new Error('邮件头无效。')
  const row = rows(data.payload.headers ?? []).find(
    (h) => typeof h.name === 'string' && h.name.toLowerCase() === key.toLowerCase(),
  )
  return typeof row?.value === 'string' ? row.value : ''
}
function address(raw: unknown) {
  return record(raw) && record(raw.emailAddress) && typeof raw.emailAddress.address === 'string'
    ? raw.emailAddress.address
    : ''
}
function graphMessage(raw: Record<string, unknown>, id: string, body = false) {
  return {
    uid: id,
    from: address(raw.from),
    replyTo: Array.isArray(raw.replyTo) ? address(raw.replyTo[0]) : '',
    subject: String(raw.subject ?? ''),
    date: String(raw.receivedDateTime ?? ''),
    messageId: String(raw.internetMessageId ?? ''),
    references: '',
    flags: raw.isRead === true ? ['Seen'] : [],
    bodyText: body && record(raw.body) ? String(raw.body.content ?? '').slice(0, 8000) : '',
  }
}
const graphFields = 'id,subject,from,replyTo,receivedDateTime,isRead,internetMessageId'
export async function restMessage(c: WorkspaceRest, id: string, body = false) {
  const escaped = encodeURIComponent(required(id))
  if (c.provider === 'google') {
    const url = gmail('messages/' + escaped)
    url.searchParams.set('format', body ? 'raw' : 'metadata')
    if (!body) for (const name of headers) url.searchParams.append('metadataHeaders', name)
    const raw = await workspaceJson(c, url)
    if (body) return { ...parseRawRfc822Message(0, [], Buffer.from(required(raw.raw), 'base64url')), uid: id }
    return {
      uid: id,
      from: header(raw, 'From'),
      replyTo: header(raw, 'Reply-To'),
      subject: header(raw, 'Subject'),
      date: header(raw, 'Date'),
      messageId: header(raw, 'Message-ID'),
      references: header(raw, 'References'),
      flags: Array.isArray(raw.labelIds) && raw.labelIds.includes('UNREAD') ? [] : ['Seen'],
      bodyText: '',
    }
  }
  const raw = await workspaceJson(
    c,
    graphUrl('messages/' + escaped, { $select: graphFields + (body ? ',body' : '') }),
    { headers: { Prefer: 'outlook.body-content-type="text"' } },
  )
  return graphMessage(raw, id, body)
}
export async function searchRestMail(c: WorkspaceRest, raw: Record<string, unknown>) {
  const s = mailSearch(raw)
  let ids: string[]
  if (c.provider === 'google') {
    const url = gmail('messages')
    url.search = new URLSearchParams({
      labelIds: 'INBOX',
      maxResults: String(s.limit),
      q: [
        s.query,
        s.from && 'from:' + s.from,
        s.unseenOnly && 'is:unread',
        s.since && 'after:' + Math.floor(+s.since / 1000),
        s.before && 'before:' + Math.ceil(+s.before / 1000),
      ]
        .filter(Boolean)
        .join(' '),
    }).toString()
    const data = await workspaceJson(c, url)
    ids = rows(data.messages ?? []).map((row) => required(row.id))
  } else {
    const filter = [
      s.unseenOnly && 'isRead eq false',
      s.from && "from/emailAddress/address eq '" + s.from.replaceAll("'", "''") + "'",
      s.since && 'receivedDateTime ge ' + s.since.toISOString(),
      s.before && 'receivedDateTime lt ' + s.before.toISOString(),
    ]
      .filter(Boolean)
      .join(' and ')
    let url = graphUrl('mailFolders/inbox/messages', {
      $select: graphFields,
      $top: String(s.limit),
      ...(s.query ? { $search: JSON.stringify(s.query) } : filter ? { $filter: filter } : {}),
    })
    const result: ReturnType<typeof graphMessage>[] = []
    const visited = new Set<string>()
    while (result.length < s.limit) {
      if (visited.has(url.href)) throw new Error('邮箱分页无效。')
      visited.add(url.href)
      const page = await workspaceJson(c, url)
      for (const row of rows(page.value)) {
        const m = graphMessage(row, required(row.id)),
          date = Date.parse(m.date)
        if (
          (s.unseenOnly && row.isRead !== false) ||
          (s.from && m.from.toLowerCase() !== s.from.toLowerCase()) ||
          (s.since && !(date >= +s.since)) ||
          (s.before && !(date < +s.before))
        )
          continue
        result.push(m)
        if (result.length === s.limit) break
      }
      if (typeof page['@odata.nextLink'] !== 'string') break
      url = new URL(page['@odata.nextLink'])
    }
    return result
  }
  return Promise.all(ids.map((id) => restMessage(c, id)))
}
export async function mutateRestMail(c: WorkspaceRest, id: string, action: 'archive' | 'mark_read') {
  const key = encodeURIComponent(id)
  if (c.provider === 'google')
    await workspaceJson(
      c,
      gmail('messages/' + key + '/modify'),
      jsonBody({ removeLabelIds: action === 'archive' ? ['INBOX', 'UNREAD'] : ['UNREAD'] }),
    )
  else {
    await workspaceJson(c, graphUrl('messages/' + key), jsonBody({ isRead: true }, 'PATCH'))
    if (action === 'archive')
      await workspaceJson(c, graphUrl('messages/' + key + '/move'), jsonBody({ destinationId: 'archive' }))
  }
}

export async function syncRestMail(c: WorkspaceRest, cursor: string | null, manual: boolean) {
  const ids = new Set<string>()
  let next: string
  if (c.provider === 'google') {
    if (!cursor) {
      const profile = await workspaceJson(c, gmail('profile'))
      return {
        cursor: required(profile.historyId),
        messages: manual ? await searchRestMail(c, { limit: 5, unseenOnly: true }) : [],
      }
    }
    const url = gmail('history')
    url.search = new URLSearchParams({
      startHistoryId: cursor,
      historyTypes: 'messageAdded',
      labelId: 'INBOX',
    }).toString()
    next = cursor
    do {
      const page = await workspaceJson(c, url)
      for (const h of rows(page.history ?? []))
        for (const item of rows(h.messagesAdded ?? []))
          if (record(item.message)) ids.add(required(item.message.id))
      next = required(page.historyId)
      if (typeof page.nextPageToken !== 'string') break
      url.searchParams.set('pageToken', page.nextPageToken)
    } while (true)
  } else {
    let url = cursor
      ? new URL(cursor)
      : graphUrl('mailFolders/inbox/messages/delta', { $select: 'id,isRead', changeType: 'created' })
    for (;;) {
      const page = await workspaceJson(c, url)
      for (const item of rows(page.value))
        if (!item['@removed'] && (cursor || (manual && !item.isRead))) ids.add(required(item.id))
      if (typeof page['@odata.nextLink'] === 'string') url = new URL(page['@odata.nextLink'])
      else {
        next = required(page['@odata.deltaLink'])
        break
      }
    }
  }
  const messages = []
  for (const id of ids) messages.push(await restMessage(c, id))
  return { cursor: next, messages }
}
