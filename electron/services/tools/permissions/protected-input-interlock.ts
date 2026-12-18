// SPDX-License-Identifier: MPL-2.0
import { registerAppShutdownActivity } from '../../config/app-shutdown-activity'
// Keep newly arriving human decision cards off screen until native input has finished.
let completion: Promise<void> | undefined
const pending = new Map<string, string | undefined>()
registerAppShutdownActivity(sink => {
  for (const [requestId, sessionId] of pending) sink.approval(requestId, sessionId)
})
export function hasPendingDesktopApproval() { return pending.size > 0 }
export function finishHumanDecision(id:string) { pending.delete(id) }
export function presentHumanDecision(id:string, show:()=>void, sessionId?: string) {
  pending.set(id, sessionId)
  const project = () => {
    if (!pending.has(id)) return
    if (completion) void completion.then(project)
    else show()
  }
  project()
}
export function beginProtectedInput() {
  if (completion) throw new Error('宿主窗口正在接收输入。')
  let finish!: () => void
  completion = new Promise<void>(resolve => { finish = resolve })
  return () => { completion = undefined; finish() }
}
