// SPDX-License-Identifier: MPL-2.0
import { livePerception, type LivePerceptionCoordinator } from './live-perception-coordinator'

/** Desktop clients can validate live evidence, but cannot authorize sources or manage calls. */
export type DesktopLiveAccess = Readonly<Pick<LivePerceptionCoordinator,
  | 'subscribe' | 'visualActive' | 'activeCall' | 'latest' | 'guideSource' | 'guideDelivery'
  | 'hasMonitor' | 'bindWindowInput' | 'followWindowAction' | 'bindDesktopDecision'
  | 'bindExecutionProgress' | 'reportExecutionProgress'
> & { stopDisplayWatch(root: string): void }>

export const desktopLiveAccess: DesktopLiveAccess = {
  get activeCall() { return livePerception.activeCall },
  get visualActive() { return livePerception.visualActive },
  get guideDelivery() { return livePerception.guideDelivery },
  subscribe: fn => livePerception.subscribe(fn),
  latest: (...args) => livePerception.latest(...args),
  guideSource: (...args) => livePerception.guideSource(...args),
  hasMonitor: (...args) => livePerception.hasMonitor(...args),
  bindWindowInput: (...args) => livePerception.bindWindowInput(...args),
  followWindowAction: (...args) => livePerception.followWindowAction(...args),
  bindDesktopDecision: (...args) => livePerception.bindDesktopDecision(...args),
  bindExecutionProgress: (...args) => livePerception.bindExecutionProgress(...args),
  reportExecutionProgress: (...args) => livePerception.reportExecutionProgress(...args),
  stopDisplayWatch(root) {
    const watch = livePerception.activeWatch
    if (watch?.targetScope === 'desktop' && !watch.reusedCallId && watch.owner.rootSessionId === root) {
      livePerception.stopWatch()
    }
  },
}
