// SPDX-License-Identifier: MPL-2.0
import type { HbsDreamPolicy } from '@hongbaoshu/frontend-api/plugin'

const defaults: HbsDreamPolicy = {
  schedule:'daily', minimum:5, time:'03:00', timeZone:'', model:'', prompt:'', localOnly:false,
  chat:true, prediction:false, facts:true, preferences:true, modules:true, mountNew:false, skills:true,
}
export function dreamPolicy(value: unknown): HbsDreamPolicy {
  if (value === undefined) return { ...defaults }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('整理设置无效。')
  const entries = Object.entries(value)
  if (entries.length !== Object.keys(defaults).length || entries.some(([key,v]) =>
    !Object.hasOwn(defaults,key) || typeof v !== typeof defaults[key as keyof HbsDreamPolicy])) throw new Error('整理设置字段无效。')
  const policy = value as HbsDreamPolicy
  if (!['daily','clock','idle','threshold','manual'].includes(policy.schedule)
    || !Number.isSafeInteger(policy.minimum) || policy.minimum < 1 || !/^(?:[01]\d|2[0-3]):[0-5]\d$/u.test(policy.time)) {
    throw new Error('整理时间或素材数量无效。')
  }
  if (policy.timeZone) new Intl.DateTimeFormat('en',{ timeZone:policy.timeZone })
  return { ...policy, prompt:policy.prompt.trim(), model:policy.model.trim() }
}

// Find the first matching local day after the last run. Spring gaps use
// the first later minute, and the second occurrence in a fall fold is skipped.
function clockDue(policy: HbsDreamPolicy, now: number, last: number, first: number) {
  const formatter = new Intl.DateTimeFormat('sv-SE',{ timeZone:policy.timeZone || undefined,
    year:'numeric', month:'2-digit', day:'2-digit',hour:'2-digit', minute:'2-digit',hourCycle:'h23' })
  const today = formatter.format(now).slice(0,10)
  const previous = last ? formatter.format(last).slice(0,10) : ''
  const start = formatter.format(first)
  const startDay = start.slice(0,10)
  const missed = previous < today && startDay < today && (startDay > previous && start.slice(-5) <= policy.time
    || Date.parse(today) - Date.parse(previous > startDay ? previous : startDay) > 86_400_000)
  if (missed) return now
  let time = Math.floor(now / 60000) * 60000
  for (;;) {
    const stamp = formatter.format(time)
    if (stamp.slice(0,10) > previous && stamp.slice(-5) >= policy.time
      && (stamp.slice(0,10) > startDay || start.slice(-5) <= policy.time)) return time
    time += 60000
  }
}

export function dreamDue(policy: HbsDreamPolicy, timing: {
  now: number; lastAt: number; firstAt: number; idleAt: number; count: number
}) {
  const { now, lastAt, firstAt, idleAt, count } = timing
  if (!count || policy.schedule === 'manual' || policy.schedule === 'threshold' && count < policy.minimum) return
  const due = policy.schedule === 'daily' ? lastAt + 86_400_000
    : policy.schedule === 'clock' ? clockDue(policy,now,lastAt,firstAt) : 0
  return Math.max(idleAt,due)
}

export function meaningfulInput(text: string) {
  const cleaned = text.trim().toLowerCase().replace(/[\s\p{P}\p{S}]/gu,'')
  return !!cleaned && !/^(?:嗯+|啊+|哦+|哈哈+|好[的呀吧啊啦]?|行|收到|知道了|明白了?|对[的]?|谢谢你?|多谢|再见|早安?|晚上好|晚安|你?好[呀啊]?|嗨|在吗|hi|hey|yes|no|ok(?:ay)?|hello|bye|thanks?|thankyou)$/u.test(cleaned)
}
