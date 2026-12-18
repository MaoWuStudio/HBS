// SPDX-License-Identifier: MPL-2.0
export function securityMail(from: string, subject: string) {
  return (
    /验证码|动态口令|一次性.{0,6}(码|密码)|安全码|登录.{0,3}(码|口令)|verification code|verify your|one[- ]time|sign[- ]in code|login code|security code|passcode|\botp\b/iu.test(
      subject,
    ) || /(?:^|[<._-])(?:account-security|security-noreply|verification|otp)(?:[.@_-]|$)/iu.test(from)
  )
}
export function skipMail(from: string, subject: string) {
  return (
    securityMail(from, subject) ||
    (/no[._-]?reply|newsletter|marketing/iu.test(from) &&
      /unsubscribe|优惠|促销|退订|newsletter|sale|deal|折扣/iu.test(subject))
  )
}
export function safeMailSubject(from: string, subject: string) {
  return securityMail(from, subject) ? '登录或安全验证邮件' : subject
}
export function mailSearch(raw: Record<string, unknown>) {
  const string = (key: string) => {
    const value = raw[key]
    if (value === undefined) return undefined
    if (typeof value !== 'string' || /[\r\n\0]/u.test(value)) throw new Error('无效的邮件搜索条件。')
    return value
  }
  const date = (key: string) => {
    const value = string(key)
    if (value === undefined) return
    const parsed = Date.parse(value)
    if (!Number.isFinite(parsed)) throw new Error('无效的邮件搜索日期。')
    return new Date(parsed)
  }
  for (const key of ['unseenOnly', 'includeVerificationMail'])
    if (raw[key] !== undefined && typeof raw[key] !== 'boolean') throw new Error('邮件搜索选项须为布尔值。')
  if (
    raw.limit !== undefined &&
    (typeof raw.limit !== 'number' || !Number.isSafeInteger(raw.limit) || raw.limit < 1)
  )
    throw new Error('无效的邮件数量。')
  return {
    query: string('query'),
    from: string('from'),
    since: date('since'),
    before: date('before'),
    unseenOnly: raw.unseenOnly === true,
    limit: Math.min(25, Number(raw.limit ?? 10)),
  }
}
