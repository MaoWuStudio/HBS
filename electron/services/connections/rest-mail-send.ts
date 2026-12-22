// SPDX-License-Identifier: MPL-2.0
import { graphUrl, jsonBody, workspaceJson, type WorkspaceRest } from './workspace-rest'

function splitRecipientTokens(raw: string): string[] {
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

function parseRestRecipients(raw: string | undefined, allowEmpty: boolean): string[] {
  const trimmed = (raw ?? '').trim()
  if (!trimmed) {
    if (allowEmpty) return []
    throw new Error('收件人地址无效。')
  }
  const seen = new Set<string>()
  const out: string[] = []
  for (const token of splitRecipientTokens(trimmed)) {
    const bracket = token.match(/<([^<>\s@]+@[^<>\s@]+)>/u)
    const candidate = (bracket?.[1] ?? token.trim()).toLowerCase()
    if (!/^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/u.test(candidate) || /[\r\n\0<>]/u.test(candidate)) {
      throw new Error('收件人地址无效。')
    }
    if (!seen.has(candidate)) {
      seen.add(candidate)
      out.push(candidate)
    }
  }
  if (!out.length && !allowEmpty) throw new Error('收件人地址无效。')
  return out
}

export async function sendRestMail(
  connection: WorkspaceRest,
  input: { to: string; cc?: string; subject: string; body: string; inReplyTo?: string; references?: string },
) {
  const toList = parseRestRecipients(input.to, false)
  const ccList = parseRestRecipients(input.cc, true)
  if (connection.provider === 'microsoft') {
    const recipient = (address: string) => ({ emailAddress: { address } })
    await workspaceJson(
      connection,
      graphUrl('sendMail'),
      jsonBody({
        message: {
          subject: input.subject,
          body: { contentType: 'Text', content: input.body },
          toRecipients: toList.map(recipient),
          ccRecipients: ccList.map(recipient),
        },
      }),
    )
  } else {
    const mime = [
      'To: ' + toList.join(', '),
      ...(ccList.length ? ['Cc: ' + ccList.join(', ')] : []),
      'Subject: =?UTF-8?B?' + Buffer.from(input.subject).toString('base64') + '?=',
      ...(input.inReplyTo ? ['In-Reply-To: ' + input.inReplyTo.replace(/[\r\n]/gu, '')] : []),
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=UTF-8',
      'Content-Transfer-Encoding: base64',
      '',
      Buffer.from(input.body).toString('base64'),
    ].join('\r\n')
    const url = new URL('https://gmail.googleapis.com/gmail/v1/users/me/messages/send')
    await workspaceJson(connection, url, jsonBody({ raw: Buffer.from(mime).toString('base64url') }))
  }
  return { to: toList.join(', ') }
}
