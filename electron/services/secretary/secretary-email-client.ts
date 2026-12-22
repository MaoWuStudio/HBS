// SPDX-License-Identifier: MPL-2.0
import net from 'node:net'
import tls from 'node:tls'
import { randomUUID } from 'node:crypto'
import type { Duplex } from 'node:stream'
import iconv from 'iconv-lite'
import { sendRestMail } from '../connections/rest-mail-send'

const SOCKET_TIMEOUT_MS = 20_000
const IDLE_REFRESH_MS = 12 * 60_000
const MAX_EMAIL_BODY_CHARS = 8_000

export interface EmailEndpointConfig {
  rest?: import('../connections/workspace-rest').WorkspaceRest
  emailAddress: string
  displayName?: string
  username?: string
  password: string
  oauthToken?: (rejected?:string) => Promise<string>
  imapHost: string
  imapPort: number
  imapTls: boolean
  smtpHost: string
  smtpPort: number
  smtpTls: boolean
  connectSocket?: EmailSocketConnector
}

export type EmailSocketConnector = (options: {
  host: string
  port: number
  tls: boolean
  protocol: 'imap' | 'smtp'
}) => Promise<Duplex>

export interface ParsedEmailMessage {
  uid: number
  flags: string[]
  messageId: string
  inReplyTo: string
  references: string
  from: string
  replyTo: string
  to: string
  subject: string
  date: string
  bodyText: string
  bodyTruncated?: boolean
}

const defaultSocketConnector: EmailSocketConnector = ({ host, port, tls: useTls }) => new Promise((resolve, reject) => {
  let settled = false
  const finish = (fn: () => void) => {
    if (settled) return
    settled = true
    fn()
  }
  const socket = useTls
    ? tls.connect({ host, port, servername: host, rejectUnauthorized: true }, () => finish(() => resolve(socket)))
    : net.createConnection({ host, port }, () => finish(() => resolve(socket)))
  socket.setTimeout(SOCKET_TIMEOUT_MS)
  socket.once('timeout', () => {
    socket.destroy()
    finish(() => reject(new Error(`连接邮件服务器 ${host}:${port} 超时。`)))
  })
  socket.once('error', (err) => finish(() => reject(err)))
})

function upgradeSocketToTls(socket: Duplex, host: string): Promise<tls.TLSSocket> {
  return new Promise((resolve, reject) => {
    if (!(socket instanceof net.Socket)) {
      reject(new Error('自定义流不支持 STARTTLS 升级。'))
      return
    }
    const secure = tls.connect({ socket, servername: host, rejectUnauthorized: true }, () => resolve(secure))
    secure.setTimeout(SOCKET_TIMEOUT_MS)
    secure.once('error', reject)
  })
}

function decodeCharsetBuffer(bytes: Buffer, charsetRaw = 'utf-8'): string {
  const charset = charsetRaw.trim().toLowerCase().replace(/^["']|["']$/gu, '')
  if (!charset || charset === 'utf-8' || charset === 'utf8' || charset === 'us-ascii') {
    return bytes.toString('utf8')
  }
  if (iconv.encodingExists(charset)) {
    return iconv.decode(bytes, charset)
  }
  return bytes.toString('utf8')
}

function decodeQuotedPrintableBytes(input: string): Buffer {
  const unfolded = input.replace(/=\r?\n/gu, '')
  const out: number[] = []
  for (let i = 0; i < unfolded.length; i++) {
    if (unfolded[i] === '=' && /^[0-9A-Fa-f]{2}$/u.test(unfolded.slice(i + 1, i + 3))) {
      out.push(Number.parseInt(unfolded.slice(i + 1, i + 3), 16))
      i += 2
    } else {
      out.push(unfolded.charCodeAt(i) & 0xff)
    }
  }
  return Buffer.from(out)
}

export function decodeMimeHeader(raw: string): string {
  if (!raw) return ''
  const unfolded = raw.replace(/\r?\n[ \t]+/gu, ' ').trim()
  const collapsed = unfolded.replace(/\?=[\t ]+=\?/gu, '?==?')
  return collapsed.replace(/=\?([^?]+)\?([BbQq])\?([^?]*)\?=/gu, (_match, charset: string, encoding: string, payload: string) => {
    try {
      const bytes = encoding.toUpperCase() === 'B'
        ? Buffer.from(payload, 'base64')
        : decodeQuotedPrintableBytes(payload.replaceAll('_', ' '))
      return decodeCharsetBuffer(bytes, charset)
    } catch {
      return payload
    }
  })
}

export function extractEmailAddress(headerValue: string): string {
  const decoded = decodeMimeHeader(headerValue).trim()
  const bracket = decoded.match(/<([^<>\s@]+@[^<>\s@]+)>/u)
  if (bracket?.[1]) return bracket[1].toLowerCase()
  const bare = decoded.match(/([^\s<>",;]+@[^\s<>",;]+)/u)
  return bare?.[1]?.toLowerCase() ?? ''
}

function splitEmailAddressTokens(raw: string): string[] {
  const tokens: string[] = []
  let current = ''
  let inQuotes = false
  let inAngles = false
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!
    if (ch === '"' && raw[i - 1] !== '\\') inQuotes = !inQuotes
    else if (!inQuotes && ch === '<') inAngles = true
    else if (!inQuotes && ch === '>') inAngles = false
    if (!inQuotes && !inAngles && (ch === ',' || ch === ';')) {
      if (current.trim()) tokens.push(current.trim())
      current = ''
    } else {
      current += ch
    }
  }
  if (current.trim()) tokens.push(current.trim())
  return tokens
}

export function parseEmailRecipients(raw: string, options?: { allowEmpty?: boolean }): string[] {
  const trimmed = raw.trim()
  if (!trimmed) {
    if (options?.allowEmpty) return []
    throw new Error('无效的收件人地址（不能为空）。')
  }
  const seen = new Set<string>()
  const out: string[] = []
  for (const token of splitEmailAddressTokens(trimmed)) {
    const extracted = extractEmailAddress(token)
    if (!extracted || /[\r\n\0<>]/u.test(extracted) || !/^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/u.test(extracted)) {
      throw new Error(`无效的收件人地址：${token}`)
    }
    if (!seen.has(extracted)) {
      seen.add(extracted)
      out.push(extracted)
    }
  }
  if (!out.length && !options?.allowEmpty) {
    throw new Error('无效的收件人地址（不能为空）。')
  }
  return out
}

const HTML_TEXT_ENTITIES: Readonly<Record<string, string>> = {
  nbsp: ' ',
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  '#39': "'",
}

function stripPairedHtmlElement(source: string, tagName: string): string {
  const openToken = `<${tagName}`
  const closeToken = `</${tagName}`
  let cursor = 0
  let out = ''
  const lower = source.toLowerCase()
  while (cursor < source.length) {
    const start = lower.indexOf(openToken, cursor)
    if (start === -1) {
      out += source.slice(cursor)
      break
    }
    const afterName = lower[start + openToken.length] ?? ''
    if (afterName && afterName !== '>' && afterName !== '/' && !/\s/u.test(afterName)) {
      out += source.slice(cursor, start + openToken.length)
      cursor = start + openToken.length
      continue
    }
    out += source.slice(cursor, start)
    const openEnd = lower.indexOf('>', start + openToken.length)
    if (openEnd === -1) break
    let searchFrom = openEnd + 1
    let closedAt = -1
    while (searchFrom < source.length) {
      const closeStart = lower.indexOf(closeToken, searchFrom)
      if (closeStart === -1) break
      const closeEnd = lower.indexOf('>', closeStart + closeToken.length)
      if (closeEnd === -1) break
      const tail = lower.slice(closeStart + closeToken.length, closeEnd)
      if (/^\s*$/u.test(tail)) {
        closedAt = closeEnd + 1
        break
      }
      searchFrom = closeStart + closeToken.length
    }
    if (closedAt === -1) break
    cursor = closedAt
  }
  return out
}

function stripRemainingHtmlTags(source: string): string {
  let out = ''
  let inTag = false
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i]!
    if (!inTag) {
      if (ch === '<' && i + 1 < source.length && source.indexOf('>', i + 1) !== -1) {
        inTag = true
      } else {
        out += ch
      }
    } else if (ch === '>') {
      inTag = false
    }
  }
  return out
}

function stripHtmlToText(html: string): string {
  const withoutBlocks = stripPairedHtmlElement(stripPairedHtmlElement(html, 'style'), 'script')
    .replace(/<br\s*\/?>/giu, '\n')
    .replace(/<\/(?:p|div|li|tr|h[1-6]|blockquote)\s*>/giu, '\n')
  return stripRemainingHtmlTags(withoutBlocks)
    .replace(/&(nbsp|amp|lt|gt|quot|#39);/giu, (_match, entity: string) => HTML_TEXT_ENTITIES[entity.toLowerCase()] ?? _match)
    .replace(/\n{3,}/gu, '\n\n')
    .trim()
}

function parseHeadersAndBody(raw: Buffer): { headers: Map<string, string>; bodyBytes: Buffer } {
  const crlfIdx = raw.indexOf('\r\n\r\n')
  const lfIdx = raw.indexOf('\n\n')
  let splitAt = -1
  let sepLen = 4
  if (crlfIdx >= 0 && (lfIdx < 0 || crlfIdx < lfIdx)) {
    splitAt = crlfIdx
    sepLen = 4
  } else if (lfIdx >= 0) {
    splitAt = lfIdx
    sepLen = 2
  }
  const headerText = (splitAt >= 0 ? raw.subarray(0, splitAt) : raw).toString('latin1')
  const bodyBytes = splitAt >= 0 ? raw.subarray(splitAt + sepLen) : Buffer.alloc(0)
  const headers = new Map<string, string>()
  const unfoldedLines = headerText.replace(/\r?\n[ \t]+/gu, ' ').split(/\r?\n/u)
  for (const line of unfoldedLines) {
    const colon = line.indexOf(':')
    if (colon <= 0) continue
    const key = line.slice(0, colon).trim().toLowerCase()
    const value = line.slice(colon + 1).trim()
    if (!headers.has(key)) headers.set(key, value)
  }
  return { headers, bodyBytes }
}

function extractMimeText(headers: Map<string, string>, bodyBytes: Buffer, depth = 0): { plain?: string; html?: string } {
  if (depth > 5) return {}
  const contentType = headers.get('content-type') ?? 'text/plain; charset=utf-8'
  const transferEncoding = (headers.get('content-transfer-encoding') ?? '').toLowerCase().trim()
  const boundaryMatch = contentType.match(/boundary=(?:"([^"]+)"|([^;\s]+))/iu)
  const boundary = boundaryMatch?.[1] ?? boundaryMatch?.[2]

  if (/^multipart\//iu.test(contentType) && boundary) {
    const rawStr = bodyBytes.toString('latin1')
    const delimiter = `--${boundary}`
    const parts = rawStr.split(delimiter).slice(1)
    let plain = ''
    let html = ''
    for (const part of parts) {
      if (part.startsWith('--')) break
      const trimmedPart = part.replace(/^\r?\n/u, '').replace(/\r?\n$/u, '')
      const sub = parseHeadersAndBody(Buffer.from(trimmedPart, 'latin1'))
      const extracted = extractMimeText(sub.headers, sub.bodyBytes, depth + 1)
      if (extracted.plain) plain += (plain ? '\n\n' : '') + extracted.plain
      if (extracted.html) html += (html ? '\n\n' : '') + extracted.html
    }
    return { ...(plain ? { plain } : {}), ...(html ? { html } : {}) }
  }

  const disposition = (headers.get('content-disposition') ?? '').toLowerCase()
  if (disposition.startsWith('attachment')) return {}

  const charsetMatch = contentType.match(/charset=(?:"([^"]+)"|([^;\s]+))/iu)
  const charset = charsetMatch?.[1] ?? charsetMatch?.[2] ?? 'utf-8'
  let decodedBytes = bodyBytes
  if (transferEncoding === 'base64') {
    decodedBytes = Buffer.from(bodyBytes.toString('ascii').replace(/\s+/gu, ''), 'base64')
  } else if (transferEncoding === 'quoted-printable') {
    decodedBytes = decodeQuotedPrintableBytes(bodyBytes.toString('latin1'))
  }
  const text = decodeCharsetBuffer(decodedBytes, charset).trim()
  if (/^text\/html/iu.test(contentType)) return { html: text }
  if (/^text\//iu.test(contentType) || !contentType.includes('/')) return { plain: text }
  return {}
}

export function parseRawRfc822Message(uid: number, flags: string[], raw: Buffer, rawTruncated = false): ParsedEmailMessage {
  const { headers, bodyBytes } = parseHeadersAndBody(raw)
  const extracted = extractMimeText(headers, bodyBytes)
  const fullText = extracted.plain || (extracted.html ? stripHtmlToText(extracted.html) : '')
  const bodyTruncated = rawTruncated || fullText.length > MAX_EMAIL_BODY_CHARS
  const body = fullText.slice(0, MAX_EMAIL_BODY_CHARS)
  const from = decodeMimeHeader(headers.get('from') ?? '')
  const replyTo = decodeMimeHeader(headers.get('reply-to') ?? '') || from
  return {
    uid,
    flags,
    messageId: (headers.get('message-id') ?? '').trim(),
    inReplyTo: (headers.get('in-reply-to') ?? '').trim(),
    references: (headers.get('references') ?? '').trim(),
    from,
    replyTo,
    to: decodeMimeHeader(headers.get('to') ?? ''),
    subject: decodeMimeHeader(headers.get('subject') ?? '') || '(无主题)',
    date: (headers.get('date') ?? '').trim(),
    bodyText: body,
    ...(bodyTruncated ? { bodyTruncated: true } : {}),
  }
}

function quoteImapString(value: string): string {
  if (/[\r\n\0]/u.test(value)) throw new Error('IMAP 参数包含非法控制字符。')
  return `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`
}

interface ImapRecord {
  line: string
  literals: Buffer[]
}

class ImapConnection {
  private buffer = Buffer.alloc(0)
  private pendingLiteralBytes = 0
  private currentLine = ''
  private currentLiterals: Buffer[] = []
  private queue: ImapRecord[] = []
  private waiters: ((record: ImapRecord) => void)[] = []
  private untaggedListeners = new Set<(line: string) => void>()
  private tagCounter = 0
  private closedError: Error | null = null

  constructor(private socket: Duplex) {
    this.attach(socket)
  }

  private attach(socket: Duplex) {
    socket.on('data', (chunk: Buffer) => this.onData(chunk))
    socket.on('error', (err) => this.failAll(err))
    socket.on('close', () => this.failAll(new Error('IMAP 连接已关闭。')))
  }

  replaceSocket(nextSocket: Duplex) {
    this.socket.removeAllListeners('data')
    this.socket.removeAllListeners('error')
    this.socket.removeAllListeners('close')
    this.socket = nextSocket
    this.attach(nextSocket)
  }

  onUntagged(listener: (line: string) => void): () => void {
    this.untaggedListeners.add(listener)
    return () => { this.untaggedListeners.delete(listener) }
  }

  private failAll(error: Error) {
    if (this.closedError) return
    this.closedError = error
    const pending = this.waiters.splice(0)
    for (const waiter of pending) {
      try { waiter({ line: `* BYE ${error.message}`, literals: [] }) } catch { /* ignore */ }
    }
  }

  private emitRecord(rec: ImapRecord) {
    if (rec.line.startsWith('* ')) {
      for (const listener of this.untaggedListeners) listener(rec.line)
    }
    const waiter = this.waiters.shift()
    if (waiter) waiter(rec)
    else this.queue.push(rec)
  }

  private onData(chunk: Buffer) {
    this.buffer = Buffer.concat([this.buffer, chunk])
    while (this.buffer.length > 0) {
      if (this.pendingLiteralBytes > 0) {
        if (this.buffer.length < this.pendingLiteralBytes) return
        const literal = this.buffer.subarray(0, this.pendingLiteralBytes)
        this.buffer = this.buffer.subarray(this.pendingLiteralBytes)
        this.currentLiterals.push(Buffer.from(literal))
        this.pendingLiteralBytes = 0
        continue
      }
      const lf = this.buffer.indexOf(0x0a)
      if (lf < 0) return
      const lineBuf = this.buffer.subarray(0, lf)
      this.buffer = this.buffer.subarray(lf + 1)
      const segment = lineBuf.toString('latin1').replace(/\r$/u, '')
      this.currentLine = this.currentLine ? `${this.currentLine}\n${segment}` : segment
      const literalMatch = segment.match(/\{(\d+)\}$/u)
      if (literalMatch) {
        const count = Number(literalMatch[1])
        if (count === 0) {
          this.currentLiterals.push(Buffer.alloc(0))
        } else {
          this.pendingLiteralBytes = count
        }
        continue
      }
      const completed: ImapRecord = { line: this.currentLine, literals: this.currentLiterals }
      this.currentLine = ''
      this.currentLiterals = []
      this.emitRecord(completed)
    }
  }

  nextRecord(): Promise<ImapRecord> {
    if (this.queue.length) return Promise.resolve(this.queue.shift()!)
    if (this.closedError) return Promise.reject(this.closedError)
    return new Promise((resolve) => {
      this.waiters.push(resolve)
    })
  }

  writeRaw(text: string): void {
    this.socket.write(text)
  }

  async command(cmd: string, continuation?: () => string): Promise<{ tagged: string; records: ImapRecord[] }> {
    const tag = `A${String(++this.tagCounter).padStart(4, '0')}`
    this.writeRaw(`${tag} ${cmd}\r\n`)
    const records: ImapRecord[] = []
    for (;;) {
      const rec = await this.nextRecord()
      if (rec.line.startsWith(`${tag} `)) {
        const status = rec.line.slice(tag.length + 1).trim()
        if (!/^OK\b/iu.test(status)) {
          throw new Error(`IMAP 命令失败：${status}`)
        }
        return { tagged: rec.line, records }
      }
      if (/^\* BYE\b/iu.test(rec.line) && this.closedError) {
        throw this.closedError
      }
      if (continuation && rec.line.startsWith('+')) this.writeRaw(continuation()+'\r\n')
      records.push(rec)
    }
  }

  close() {
    try { this.socket.destroy() } catch { /* ignore */ }
  }
}

async function openAuthenticatedImap(config: EmailEndpointConfig, rejected?:string): Promise<{
  conn: ImapConnection
  capabilities: Set<string>
  utf8Accepted: boolean
  uidValidity: number
  uidNext: number
  exists: number
}> {
  const connect = config.connectSocket ?? defaultSocketConnector
  const socket = await connect({ host: config.imapHost, port: config.imapPort, tls: config.imapTls, protocol: 'imap' })
  const conn = new ImapConnection(socket)
  try {
    const greeting = await conn.nextRecord()
    if (!/^\* (?:OK|PREAUTH)\b/iu.test(greeting.line)) {
      throw new Error(`IMAP 握手异常：${greeting.line}`)
    }
    const capRes = await conn.command('CAPABILITY')
    const capabilities = new Set<string>()
    for (const r of [greeting, ...capRes.records]) {
      const m = r.line.match(/CAPABILITY\s+([^\r\n]+)/iu)
      if (m?.[1]) for (const token of m[1].trim().split(/\s+/u)) capabilities.add(token.toUpperCase())
    }
    if (!config.imapTls && capabilities.has('STARTTLS') && !config.connectSocket) {
      await conn.command('STARTTLS')
      const upgraded = await upgradeSocketToTls(socket, config.imapHost)
      conn.replaceSocket(upgraded)
    }
    const user = config.username?.trim() || config.emailAddress.trim()
    if (config.oauthToken) {
      if (!config.imapTls && !capabilities.has('STARTTLS')) throw new Error('XOAUTH2 需要 TLS。')
      const token = await config.oauthToken(rejected)
      const payload = Buffer.from('user='+user+'\x01auth=Bearer '+token+'\x01\x01').toString('base64')
      let sent = capabilities.has('SASL-IR')
      try {
        await conn.command('AUTHENTICATE XOAUTH2'+(sent ? ' '+payload : ''), () => {
          if (sent) return ''
          sent = true
          return payload
        })
      } catch {
        conn.close()
        if (rejected !== undefined) throw new Error('IMAP OAuth 认证失败。')
        return openAuthenticatedImap(config,token)
      }
    } else await conn.command(`LOGIN ${quoteImapString(user)} ${quoteImapString(config.password)}`)
    if (capabilities.has('ID')) {
      await conn.command('ID ("name" "HongBaoShu" "version" "0.1")').catch(() => {})
    }
    const utf8Accepted = capabilities.has('UTF8=ACCEPT') && capabilities.has('ENABLE')
      ? await conn.command('ENABLE UTF8=ACCEPT').then(() => true, () => false)
      : false
    const sel = await conn.command('SELECT INBOX')
    let uidValidity = 1
    let uidNext = 1
    let exists = 0
    for (const r of sel.records) {
      const ex = r.line.match(/^\*\s+(\d+)\s+EXISTS\b/iu)
      if (ex) exists = Number(ex[1])
      const uv = r.line.match(/UIDVALIDITY\s+(\d+)/iu)
      if (uv) uidValidity = Number(uv[1])
      const un = r.line.match(/UIDNEXT\s+(\d+)/iu)
      if (un) uidNext = Number(un[1])
    }
    return { conn, capabilities, utf8Accepted, uidValidity, uidNext, exists }
  } catch (error) {
    conn.close()
    throw error
  }
}

async function fetchUids(conn: ImapConnection, uids: readonly number[], headersOnly = true): Promise<ParsedEmailMessage[]> {
  if (!uids.length) return []
  const setSpec = uids.join(',')
  const part = headersOnly ? 'BODY.PEEK[HEADER.FIELDS (FROM TO SUBJECT DATE REPLY-TO MESSAGE-ID REFERENCES)]' : 'BODY.PEEK[]<0.262144>'
  const res = await conn.command(`UID FETCH ${setSpec} (UID FLAGS ${part})`)
  const messages: ParsedEmailMessage[] = []
  for (const rec of res.records) {
    if (!/^\*\s+\d+\s+FETCH\b/iu.test(rec.line)) continue
    const uidMatch = rec.line.match(/\bUID\s+(\d+)/iu)
    const flagsMatch = rec.line.match(/\bFLAGS\s*\(([^)]*)\)/iu)
    const uid = uidMatch ? Number(uidMatch[1]) : 0
    const flags = flagsMatch?.[1] ? flagsMatch[1].trim().split(/\s+/u).filter(Boolean) : []
    const raw = rec.literals[0]
    if (uid > 0 && raw !== undefined) {
      const end=headersOnly ? raw.indexOf('\r\n\r\n') : -1
      const rawTruncated = !headersOnly && raw.length >= 262_144
      messages.push(parseRawRfc822Message(uid, flags, end>=0?raw.subarray(0,end+4):raw, rawTruncated))
    }
  }
  return messages.sort((a, b) => a.uid - b.uid)
}

export async function verifyEmailAccount(
  config: EmailEndpointConfig,
  options?: { imapOnly?: boolean },
): Promise<{
  imapOk: boolean
  smtpOk: boolean
  uidValidity: number
  uidNext: number
  exists: number
}> {
  const imap = await openAuthenticatedImap(config)
  try {
    await imap.conn.command('LOGOUT').catch(() => {})
  } finally {
    imap.conn.close()
  }
  if (options?.imapOnly) {
    return {
      imapOk: true,
      smtpOk: false,
      uidValidity: imap.uidValidity,
      uidNext: imap.uidNext,
      exists: imap.exists,
    }
  }
  await verifySmtpConnection(config)
  return {
    imapOk: true,
    smtpOk: true,
    uidValidity: imap.uidValidity,
    uidNext: imap.uidNext,
    exists: imap.exists,
  }
}

export async function syncInboxMessages(
  config: EmailEndpointConfig,
  cursor: { uidValidity?: number; lastUid?: number } | null,
  options?: { maxFetch?: number; includeExistingOnFirstSync?: boolean },
): Promise<{
  uidValidity: number
  lastUid: number
  messages: ParsedEmailMessage[]
}> {
  const { conn, uidValidity, uidNext } = await openAuthenticatedImap(config)
  try {
    const maxFetch = options?.maxFetch ?? 10
    if (!cursor || cursor.uidValidity !== uidValidity || typeof cursor.lastUid !== 'number') {
      const baselineLastUid = Math.max(0, uidNext - 1)
      if (!options?.includeExistingOnFirstSync) {
        await conn.command('LOGOUT').catch(() => {})
        return { uidValidity, lastUid: baselineLastUid, messages: [] }
      }
      const searchRes = await conn.command('UID SEARCH UNSEEN')
      const unseen = parseSearchUids(searchRes.records).slice(-maxFetch)
      const fetched = await fetchUids(conn, unseen)
      await conn.command('LOGOUT').catch(() => {})
      const highest = fetched.reduce((acc, m) => Math.max(acc, m.uid), baselineLastUid)
      return { uidValidity, lastUid: highest, messages: fetched }
    }

    const startUid = cursor.lastUid + 1
    if (uidNext > 1 && startUid >= uidNext) {
      await conn.command('LOGOUT').catch(() => {})
      return { uidValidity, lastUid: cursor.lastUid, messages: [] }
    }
    const searchRes = await conn.command(`UID SEARCH UID ${startUid}:*`)
    const uids = parseSearchUids(searchRes.records).filter(uid => uid > cursor.lastUid!).slice(-maxFetch)
    const fetched = await fetchUids(conn, uids)
    const nextLastUid = uids.reduce((acc, id) => Math.max(acc, id), cursor.lastUid)
    await conn.command('LOGOUT').catch(() => {})
    return { uidValidity, lastUid: nextLastUid, messages: fetched }
  } finally {
    conn.close()
  }
}

export async function listRecentInboxMessages(
  config: EmailEndpointConfig,
  options?: { limit?: number; unseenOnly?: boolean; query?:string; from?:string; since?:Date; before?:Date },
): Promise<ParsedEmailMessage[]> {
  const { conn, utf8Accepted } = await openAuthenticatedImap(config)
  try {
    const limit = Math.min(Math.max(1, options?.limit ?? 10), 25)
    const imapDate = (date:Date) => date.getUTCDate()+'-'+['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'][date.getUTCMonth()]+'-'+date.getUTCFullYear()
    const baseCriteria = [
      options?.unseenOnly ? 'UNSEEN' : 'ALL',
      options?.since && 'SINCE '+imapDate(options.since),
      options?.before && 'BEFORE '+imapDate(options.before),
    ].filter(Boolean) as string[]
    const isAscii = (value?: string) => !value || /^[\x20-\x7E]*$/u.test(value)
    const nonAsciiSearch = !isAscii(options?.query) || !isAscii(options?.from)

    if (!nonAsciiSearch || utf8Accepted) {
      const criteria = [
        options?.unseenOnly ? 'UNSEEN' : 'ALL',
        options?.query && 'TEXT '+quoteImapString(options.query),
        options?.from && 'FROM '+quoteImapString(options.from),
        options?.since && 'SINCE '+imapDate(options.since),
        options?.before && 'BEFORE '+imapDate(options.before),
      ].filter(Boolean).join(' ')
      const searchRes = await conn.command(`UID SEARCH ${criteria}`)
      const uids = parseSearchUids(searchRes.records).slice(-limit)
      const fetched = await fetchUids(conn, uids)
      await conn.command('LOGOUT').catch(() => {})
      return fetched.reverse()
    }

    // Build RFC 3501 CHARSET UTF-8 synchronizing literal command segments; fall back to decoded MIME match if server rejects CHARSET UTF-8.
    const segments: string[] = []
    let current = `UID SEARCH CHARSET UTF-8 ${baseCriteria.join(' ')}`
    for (const [keyword, rawVal] of [['TEXT', options?.query], ['FROM', options?.from]] as const) {
      if (!rawVal) continue
      if (/[\r\n\0]/u.test(rawVal)) throw new Error('IMAP 参数包含非法控制字符。')
      if (isAscii(rawVal)) {
        current += ` ${keyword} ${quoteImapString(rawVal)}`
      } else {
        const byteLen = Buffer.byteLength(rawVal, 'utf8')
        segments.push(`${current} ${keyword} {${byteLen}}`)
        current = rawVal
      }
    }
    segments.push(current)
    try {
      let idx = 1
      const searchRes = await conn.command(segments[0]!, () => segments[idx++] ?? '')
      const uids = parseSearchUids(searchRes.records).slice(-limit)
      const fetched = await fetchUids(conn, uids)
      await conn.command('LOGOUT').catch(() => {})
      return fetched.reverse()
    } catch {
      const fallbackRes = await conn.command(`UID SEARCH ${baseCriteria.join(' ')}`)
      const candidateUids = parseSearchUids(fallbackRes.records).slice(-Math.max(limit * 3, 25))
      const needBodies = Boolean(options?.query)
      const fetched = await fetchUids(conn, candidateUids, !needBodies)
      const qLower = options?.query?.toLowerCase()
      const fLower = options?.from?.toLowerCase()
      const matched = fetched.filter(msg => {
        if (fLower && !msg.from.toLowerCase().includes(fLower)) return false
        if (qLower && !`${msg.subject}\n${msg.from}\n${msg.bodyText}`.toLowerCase().includes(qLower)) return false
        return true
      }).slice(-limit)
      await conn.command('LOGOUT').catch(() => {})
      return matched.reverse()
    }
  } finally {
    conn.close()
  }
}

export async function readInboxMessageByUid(config: EmailEndpointConfig, uid: number, headersOnly = false): Promise<ParsedEmailMessage | null> {
  if (!Number.isInteger(uid) || uid <= 0) throw new Error('邮件 UID 无效。')
  const { conn } = await openAuthenticatedImap(config)
  try {
    const fetched = await fetchUids(conn, [uid], headersOnly)
    await conn.command('LOGOUT').catch(() => {})
    return fetched[0] ?? null
  } finally {
    conn.close()
  }
}

export async function mutateInboxMessage(
  config: EmailEndpointConfig,
  uid: number,
  action: 'mark_read' | 'archive' | 'delete',
): Promise<{ ok: true; uid: number; action: string }> {
  if (!Number.isInteger(uid) || uid <= 0) throw new Error('邮件 UID 无效。')
  const { conn, capabilities } = await openAuthenticatedImap(config)
  try {
    await conn.command(`UID STORE ${uid} +FLAGS.SILENT (\\Seen)`)
    if (action === 'archive') {
      for (const box of ['Archive', '[Gmail]/All Mail']) {
        try {
          if (capabilities.has('MOVE')) {
            await conn.command(`UID MOVE ${uid} ${quoteImapString(box)}`)
          } else {
            await conn.command(`UID COPY ${uid} ${quoteImapString(box)}`)
            await conn.command(`UID STORE ${uid} +FLAGS.SILENT (\\Deleted)`)
            await conn.command('EXPUNGE')
          }
          break
        } catch {
          // Keep \Seen in INBOX when Archive folder is absent on this provider.
        }
      }
    } else if (action === 'delete') {
      let moved = false
      for (const trash of ['Trash', 'Deleted Messages', '[Gmail]/Trash']) {
        try {
          if (capabilities.has('MOVE')) await conn.command(`UID MOVE ${uid} ${quoteImapString(trash)}`)
          else await conn.command(`UID COPY ${uid} ${quoteImapString(trash)}`)
          moved = true
          break
        } catch { /* try next */ }
      }
      if (!moved || !capabilities.has('MOVE')) {
        await conn.command(`UID STORE ${uid} +FLAGS.SILENT (\\Deleted)`)
        await conn.command('EXPUNGE').catch(() => {})
      }
    }
    await conn.command('LOGOUT').catch(() => {})
    return { ok: true, uid, action }
  } finally {
    conn.close()
  }
}

function parseSearchUids(records: readonly ImapRecord[]): number[] {
  const out: number[] = []
  for (const r of records) {
    const m = r.line.match(/^\*\s+SEARCH(?:\s+(.*))?$/iu)
    if (!m?.[1]) continue
    for (const token of m[1].trim().split(/\s+/u)) {
      const id = Number(token)
      if (Number.isSafeInteger(id) && id > 0) out.push(id)
    }
  }
  return out
}

export interface ImapIdleHandle {
  stop(): void
  isConnected(): boolean
}

export function startImapIdleSession(
  config: EmailEndpointConfig,
  callbacks: {
    onNewMail: () => void
    onStatusChange?: (connected: boolean, error?: string) => void
  },
): ImapIdleHandle {
  let stopped = false
  let connected = false
  let activeConn: ImapConnection | null = null
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined
  let refreshTimer: ReturnType<typeof setTimeout> | undefined

  const setStatus = (next: boolean, error?: string) => {
    connected = next
    callbacks.onStatusChange?.(next, error)
  }

  const loop = async () => {
    let attempt = 0
    while (!stopped) {
      try {
        const session = await openAuthenticatedImap(config)
        if (stopped) {
          session.conn.close()
          return
        }
        activeConn = session.conn
        attempt = 0
        if (!session.capabilities.has('IDLE')) {
          // Provider does not support IMAP IDLE; rely on fallback timer cleanly.
          setStatus(false)
          await session.conn.command('LOGOUT').catch(() => {})
          session.conn.close()
          activeConn = null
          return
        }
        setStatus(true)
        while (!stopped) {
          let wakeUp!: () => void
          let mailArrived = false
          const waitSignal = new Promise<void>((resolve) => { wakeUp = resolve })
          const unsub = session.conn.onUntagged((line) => {
            if (/^\*\s+\d+\s+(?:EXISTS|RECENT)\b/iu.test(line)) {
              mailArrived = true
              wakeUp()
            }
          })
          session.conn.writeRaw('IDLE01 IDLE\r\n')
          const idlePrompt = await session.conn.nextRecord()
          if (!idlePrompt.line.startsWith('+')) {
            unsub()
            throw new Error(`IMAP IDLE 未就绪：${idlePrompt.line}`)
          }
          refreshTimer = setTimeout(wakeUp, IDLE_REFRESH_MS)
          refreshTimer.unref?.()
          await waitSignal
          clearTimeout(refreshTimer)
          unsub()
          if (stopped) break
          session.conn.writeRaw('DONE\r\n')
          for (;;) {
            const doneRec = await session.conn.nextRecord()
            if (doneRec.line.startsWith('IDLE01 ')) break
          }
          if (mailArrived && !stopped) callbacks.onNewMail()
        }
      } catch (error) {
        setStatus(false, error instanceof Error ? error.message : String(error))
      } finally {
        clearTimeout(refreshTimer)
        activeConn?.close()
        activeConn = null
      }
      if (stopped) break
      attempt++
      const delayMs = Math.min(60_000, 3_000 * 2 ** Math.min(attempt, 4))
      await new Promise<void>((resolve) => {
        reconnectTimer = setTimeout(resolve, delayMs)
        reconnectTimer.unref?.()
      })
    }
  }

  void loop()

  return {
    stop() {
      stopped = true
      clearTimeout(reconnectTimer)
      clearTimeout(refreshTimer)
      activeConn?.close()
      activeConn = null
      setStatus(false)
    },
    isConnected: () => connected,
  }
}

class SmtpLineReader {
  private buffer = ''
  private lines: string[] = []
  private waiters: ((line: string) => void)[] = []
  private closedError: Error | null = null

  constructor(private socket: Duplex) {
    this.attach(socket)
  }

  private attach(socket: Duplex) {
    socket.on('data', (chunk: Buffer) => {
      this.buffer += chunk.toString('utf8')
      let idx: number
      while ((idx = this.buffer.indexOf('\n')) >= 0) {
        const line = this.buffer.slice(0, idx).replace(/\r$/u, '')
        this.buffer = this.buffer.slice(idx + 1)
        const waiter = this.waiters.shift()
        if (waiter) waiter(line)
        else this.lines.push(line)
      }
    })
    socket.on('error', (err) => this.fail(err))
    socket.on('close', () => this.fail(new Error('SMTP 连接已关闭。')))
  }

  replaceSocket(nextSocket: Duplex) {
    this.socket.removeAllListeners('data')
    this.socket.removeAllListeners('error')
    this.socket.removeAllListeners('close')
    this.socket = nextSocket
    this.attach(nextSocket)
  }

  private fail(err: Error) {
    if (this.closedError) return
    this.closedError = err
    for (const waiter of this.waiters.splice(0)) waiter(`421 ${err.message}`)
  }

  private nextLine(): Promise<string> {
    if (this.lines.length) return Promise.resolve(this.lines.shift()!)
    if (this.closedError) return Promise.reject(this.closedError)
    return new Promise((resolve) => this.waiters.push(resolve))
  }

  async readReply(): Promise<{ code: number; lines: string[] }> {
    const lines: string[] = []
    for (;;) {
      const line = await this.nextLine()
      lines.push(line)
      if (/^\d{3}(?: |$)/u.test(line)) {
        return { code: Number(line.slice(0, 3)), lines }
      }
    }
  }

  async command(cmd: string, expectedCodes: readonly number[]): Promise<{ code: number; lines: string[] }> {
    this.socket.write(`${cmd}\r\n`)
    const reply = await this.readReply()
    if (!expectedCodes.includes(reply.code)) {
      throw new Error(`SMTP 错误（${reply.code}）：${reply.lines.join(' ')}`)
    }
    return reply
  }

  close() {
    try { this.socket.destroy() } catch { /* ignore */ }
  }
}

function encodeHeaderUtf8(text: string): string {
  const clean = text.replace(/[\r\n]+/gu, ' ').trim()
  if (/^[\x20-\x7E]*$/u.test(clean)) return clean
  return `=?UTF-8?B?${Buffer.from(clean, 'utf8').toString('base64')}?=`
}

function sanitizeAddress(address: string): string {
  const email = extractEmailAddress(address)
  if (!email || /[\r\n<>]/u.test(email)) throw new Error(`收发件地址无效：${address}`)
  return email
}

async function openAuthenticatedSmtp(config: EmailEndpointConfig, rejected?:string): Promise<SmtpLineReader> {
  const connect = config.connectSocket ?? defaultSocketConnector
  const socket = await connect({ host: config.smtpHost, port: config.smtpPort, tls: config.smtpTls, protocol: 'smtp' })
  const smtp = new SmtpLineReader(socket)
  try {
    const greeting = await smtp.readReply()
    if (greeting.code !== 220) throw new Error(`SMTP 握手失败：${greeting.lines.join(' ')}`)
    let ehlo = await smtp.command('EHLO hbs.local', [250])
    const supportsStartTls = ehlo.lines.some(line => /\bSTARTTLS\b/iu.test(line))
    if (!config.smtpTls && supportsStartTls && !config.connectSocket) {
      await smtp.command('STARTTLS', [220])
      const upgraded = await upgradeSocketToTls(socket, config.smtpHost)
      smtp.replaceSocket(upgraded)
      ehlo = await smtp.command('EHLO hbs.local', [250])
    }
    const user = config.username?.trim() || config.emailAddress.trim()
    const authLine = ehlo.lines.find(line => /\bAUTH\b/iu.test(line)) ?? ''
    if (config.oauthToken) {
      if (!config.smtpTls && !supportsStartTls) throw new Error('XOAUTH2 需要 TLS。')
      const token = await config.oauthToken(rejected)
      const payload = Buffer.from('user='+user+'\x01auth=Bearer '+token+'\x01\x01').toString('base64')
      try {
        const reply = await smtp.command('AUTH XOAUTH2 '+payload,[235,334])
        if (reply.code===334) await smtp.command('',[235])
      } catch {
        smtp.close()
        if (rejected !== undefined) throw new Error('SMTP OAuth 认证失败。')
        return openAuthenticatedSmtp(config,token)
      }
    } else if (/\bPLAIN\b/iu.test(authLine) || !/\bLOGIN\b/iu.test(authLine)) {
      const token = Buffer.from(`\0${user}\0${config.password}`, 'utf8').toString('base64')
      await smtp.command(`AUTH PLAIN ${token}`, [235])
    } else {
      await smtp.command('AUTH LOGIN', [334])
      await smtp.command(Buffer.from(user, 'utf8').toString('base64'), [334])
      await smtp.command(Buffer.from(config.password, 'utf8').toString('base64'), [235])
    }
    return smtp
  } catch (error) {
    smtp.close()
    throw error
  }
}

export async function verifySmtpConnection(config: EmailEndpointConfig): Promise<void> {
  const smtp = await openAuthenticatedSmtp(config)
  try {
    await smtp.command('QUIT', [221]).catch(() => {})
  } finally {
    smtp.close()
  }
}

export async function sendSmtpEmail(
  config: EmailEndpointConfig,
  input: {
    to: string
    cc?: string
    subject: string
    body: string
    inReplyTo?: string
    references?: string
  },
): Promise<{ messageId: string; to: string }> {
  const toList = parseEmailRecipients(input.to)
  const ccList = input.cc ? parseEmailRecipients(input.cc, { allowEmpty: true }) : []
  if (config.rest) {
    return {
      ...await sendRestMail(config.rest, {
        ...input,
        to: toList.join(', '),
        ...(ccList.length ? { cc: ccList.join(', ') } : { cc: undefined }),
      }),
      messageId: '',
    }
  }
  const fromAddr = sanitizeAddress(config.emailAddress)
  const domain = fromAddr.split('@')[1] || 'hbs.local'
  const messageId = `<${randomUUID()}@${domain}>`
  const fromHeader = config.displayName?.trim()
    ? `${encodeHeaderUtf8(config.displayName.trim())} <${fromAddr}>`
    : `<${fromAddr}>`
  const base64Body = Buffer.from(input.body, 'utf8').toString('base64').replace(/(.{76})/gu, '$1\r\n').trim()
  const headers = [
    `From: ${fromHeader}`,
    `To: ${toList.map(addr => `<${addr}>`).join(', ')}`,
    ...(ccList.length ? [`Cc: ${ccList.map(addr => `<${addr}>`).join(', ')}`] : []),
    `Subject: ${encodeHeaderUtf8(input.subject || '(无主题)')}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: ${messageId}`,
    ...(input.inReplyTo?.trim() ? [`In-Reply-To: ${input.inReplyTo.trim().replace(/[\r\n]/gu, '')}`] : []),
    ...(input.references?.trim() ? [`References: ${input.references.trim().replace(/[\r\n]/gu, '')}`] : []),
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
  ]
  const rawMessage = `${headers.join('\r\n')}\r\n\r\n${base64Body}\r\n.`

  const smtp = await openAuthenticatedSmtp(config)
  try {
    await smtp.command(`MAIL FROM:<${fromAddr}>`, [250])
    const delivered = new Set<string>()
    for (const addr of [...toList, ...ccList]) {
      if (delivered.has(addr)) continue
      delivered.add(addr)
      await smtp.command(`RCPT TO:<${addr}>`, [250, 251])
    }
    await smtp.command('DATA', [354])
    await smtp.command(rawMessage, [250])
    await smtp.command('QUIT', [221]).catch(() => {})
    return { messageId, to: toList.join(', ') }
  } finally {
    smtp.close()
  }
}
