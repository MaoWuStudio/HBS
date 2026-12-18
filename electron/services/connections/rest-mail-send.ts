// SPDX-License-Identifier: MPL-2.0
import { graphUrl, jsonBody, workspaceJson, type WorkspaceRest } from './workspace-rest'

export async function sendRestMail(
  connection: WorkspaceRest,
  input: { to: string; cc?: string; subject: string; body: string; inReplyTo?: string; references?: string },
) {
  for (const value of [input.to, input.cc].filter(Boolean))
    if (!/^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/u.test(String(value))) throw new Error('收件人地址无效。')
  if (connection.provider === 'microsoft') {
    const recipient = (address: string) => ({ emailAddress: { address } })
    await workspaceJson(
      connection,
      graphUrl('sendMail'),
      jsonBody({
        message: {
          subject: input.subject,
          body: { contentType: 'Text', content: input.body },
          toRecipients: [recipient(input.to)],
          ccRecipients: input.cc ? [recipient(input.cc)] : [],
        },
      }),
    )
  } else {
    const mime = [
      'To: ' + input.to,
      ...(input.cc ? ['Cc: ' + input.cc] : []),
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
  return { to: input.to }
}
