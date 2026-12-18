// SPDX-License-Identifier: MPL-2.0
import { useEffect, useRef } from 'react'
import type { HbsBrowserActivity, HbsBrowserControlSession } from '@hongbaoshu/frontend-api/plugin'
import { renderBrowserControlActivity } from '../../shared/browser-activity'
import { useBrowserEnvironment } from './environment'
export function browserActivityText(activity: HbsBrowserActivity, translate: (text: string) => string): string {
  const status = { running: '正在操作', completed: '已完成', pending: '等待处理', unknown: '结果待确认', failed: '操作失败' }[activity.status]
  return `AI · ${activity.action}${activity.target ? ` · ${activity.target}` : ''} · ${translate(status)}`
}
export function BrowserControlActivityView({ session }: { session: HbsBrowserControlSession }) {
  const root = useRef<HTMLDivElement>(null)
  const { language } = useBrowserEnvironment()
  useEffect(() => { if (root.current) renderBrowserControlActivity(root.current, { session, locale: language }) }, [session, language])
  return <div ref={root} className="hbs-browser-control-activity" aria-live="polite" style={{ overflow: 'auto' }} />
}
