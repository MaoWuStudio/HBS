// SPDX-License-Identifier: MPL-2.0
import type { LiveVideoFrame, LiveVideoTarget } from '@shared/live/liveIslandState'
import { namedButtonRefs } from '../computer-use/desktop-control-evidence'
import { isValidJpegBase64 } from './live-wire-utils'

const PNG_BASE64_RE = /^iVBORw0KGgo[A-Za-z0-9+/]+=*$/u

type Args = Record<string, unknown>
type Buttons = { names: string[] }

// Preserve the spelling of each requested name. Never extract actions from UI text.
export function spokenButtons(words: string): Buttons | undefined {
  const text = words.normalize('NFC').trim().replace(/^(?:请|帮我)\s*/u, '').replace(/[。.!！]$/u, '').trim()
  const click = /^(依次|按顺序)?(?:点击|点一下)\s*(.+?)\s*按钮$/u.exec(text)
  if (!click) return
  const labels = click[2]!.split(/[、，,]/u)
  if ((!click[1] && labels.length !== 1) || (click[1] && labels.length < 2)) return
  const names: string[] = []
  for (const label of labels) {
    const name = label.trim().replace(/^(?:“([^”]+)”|「([^」]+)」|"([^"]+)")$/u, '$1$2$3').trim()
    if (!/^[\p{L}\p{N}][\p{L}\p{N} +_./():&%-]*$/u.test(name)
      || /然后|接着|等等|等一下|不要|改成|如果|还是|或者|点击|再点|取消点击/u.test(name)) return
    names.push(name)
  }
  if (new Set(names).size === names.length) return { names }
}

export async function clickNamedButtons(buttons: Buttons, windowId: string, hooks: {
  execute: (name: 'observe' | 'act', args: Args) => Promise<Args>
  current: () => boolean
  waitForSpeech?: (() => Promise<void> | undefined) | undefined
  beforeInput: () => void
}) {
  const read = () => hooks.execute('observe', { window_id: windowId, mode: 'skeleton', title: '定位按钮' })
  let view = await read()
  const total = buttons.names.length
  let sent = 0
  const stopped = () => ({ sent, complete: false })
  let refs = namedButtonRefs(view, windowId)
  const current = hooks.current
  for (let i = 0; i < total; i++) {
    if (!current()) return stopped()
    const name = buttons.names[i]!
    let ref = refs.get(name)
    const wait = hooks.waitForSpeech?.()
    if (wait) {
      await wait
      if (!current()) return stopped()
      view = await read()
      ref = namedButtonRefs(view, windowId).get(name)
    }
    if (!current()) return stopped()
    if (!ref) return sent ? stopped() : undefined
    const snapshot = view.snapshot_id
    hooks.beforeInput()
    const result = await hooks.execute('act', {
      action: 'click', window_id: windowId, snapshot_id: snapshot, target_ref: ref,
      auto_observe: 'skeleton', title: '点击按钮 ' + name,
    })
    if (result.delivery === 'not_delivered' || result.status === 'error') return stopped()
    sent++
    if (sent === total) break
    const after = result.post_observation
    if (!current() || !after || typeof after !== 'object' || Array.isArray(after)) return stopped()
    view = after as Args
    if (view.snapshot_id === snapshot) return stopped()
    refs = namedButtonRefs(view, windowId)
  }
  return { sent, complete: true }
}

type Scope = { session: string; callId: string; epoch: symbol; grant: LiveVideoTarget; frame: LiveVideoFrame }

export interface WindowGesture {
  kind: 'buttons'
  window: string
  geometry?: string
  buttons: Buttons
  current: () => boolean
}

/** Read-only preparation scoped to a shared window and a microphone turn.
 * Actual button references always come from a fresh native observation. */
export class LiveWindowPreparation {
  prepareWindow?: (id: string) => Promise<string | undefined>
  private pending?: { scope: Scope; ready: Promise<{ geometry?: string } | undefined> }

  constructor(private readonly scope: () => Scope | undefined) {}

  reset() { this.pending = undefined }

  private current(scope: Scope) {
    const next = this.scope()
    return !!next && next.session === scope.session && next.callId === scope.callId
      && next.epoch === scope.epoch && next.grant === scope.grant
      && next.frame.windowId === scope.frame.windowId
      && next.frame.width === scope.frame.width && next.frame.height === scope.frame.height
  }

  private async check(frame: LiveVideoFrame) {
    const validImage = Number.isFinite(frame.width) && frame.width > 0
      && Number.isFinite(frame.height) && frame.height > 0
      && typeof frame.data === 'string'
      && (isValidJpegBase64(frame.data) || PNG_BASE64_RE.test(frame.data))
    if (!validImage) return
    const geometry = await this.prepareWindow?.(frame.windowId!)
    return geometry ? { geometry } : {}
  }

  private start() {
    const scope = this.scope()
    if (!scope || !scope.frame.windowId) return
    if (this.pending?.scope.frame.data === scope.frame.data && this.current(this.pending.scope)) return this.pending
    const ready = this.check(scope.frame).catch(() => undefined)
    this.pending = { scope, ready }
    return this.pending
  }

  prepare(words: string) {
    if (!spokenButtons(words)) return
    const previous = this.pending
    const pending = this.start()
    if (pending && pending !== previous) {
      return pending.ready.then(result => !!result && this.pending === pending && this.current(pending.scope))
    }
  }

  async select(words: string): Promise<WindowGesture | undefined> {
    const buttons = spokenButtons(words)
    if (!buttons) return
    const pending = this.start()
    if (!pending) return
    const result = await pending.ready
    const current = () => this.pending === pending && this.current(pending.scope)
    if (result && current()) return { kind: 'buttons', buttons, window: pending.scope.frame.windowId!, current, ...result }
  }
}
