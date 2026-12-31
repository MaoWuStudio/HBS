// SPDX-License-Identifier: MPL-2.0
type Args = Readonly<Record<string, unknown>>

const activeIntermediateLineStreams = new Set<string>()

function intermediateStreamKey(sessionId: string, turnId: string, parentCallId: string): string {
  return `${sessionId}\0${turnId}\0${parentCallId}`
}

export async function runIntermediateDesktopLineChunk<T>(
  sessionId: string,
  turnId: string,
  parentCallId: string,
  run: () => Promise<T>,
): Promise<T> {
  const key = intermediateStreamKey(sessionId, turnId, parentCallId)
  activeIntermediateLineStreams.add(key)
  try {
    return await run()
  } finally {
    activeIntermediateLineStreams.delete(key)
  }
}

export function isIntermediateDesktopLineStream(
  sessionId: string,
  turnId: string,
  callId: string | undefined,
): boolean {
  if (!callId) return false
  const part = callId.lastIndexOf('/part/')
  if (part <= 0) return false
  return activeIntermediateLineStreams.has(intermediateStreamKey(sessionId, turnId, callId.slice(0, part)))
}

function parseLine(value: unknown) {
  if (typeof value !== 'string' || /[\r\n]/u.test(value)) return
  const [action, ...words] = value.trim().split(/[ \t]+/u)
  if ((action !== 'click' && action !== 'drag') || words.length !== (action === 'click' ? 2 : 4)
    || !words.every(word => /^\d+(?:\.\d+)?$/u.test(word) && Number(word) <= 1000)) return
  const point = words.slice(0, 2).map(Number)
  return action === 'drag' ? { action, point, to_point: words.slice(2).map(Number) } : { action, point }
}

// Expand before classification and approval. Only the host supplies native
// fields. A malformed command must never drop out of the middle of a list.
export function expandDesktopLines(args: Args) {
  const { window_id, live_frame, snapshot_id, title, lines, ...other } = args
  if (Object.keys(other).length || typeof window_id !== 'string' || !window_id.startsWith('hwnd:')
    || (title !== undefined && typeof title !== 'string') || !Array.isArray(lines) || !lines.length
    || (live_frame === undefined) === (snapshot_id === undefined)
    || typeof (live_frame ?? snapshot_id) !== 'string' || !(live_frame ?? snapshot_id)) return
  const batch = []
  for (const line of lines) {
    const step = parseLine(line)
    if (!step) return
    batch.push(step)
  }
  return { window_id, ...(typeof live_frame === 'string' ? { live_frame } : { snapshot_id }),
    ...(typeof title === 'string' ? { title } : {}), batch }
}

export type DesktopLineHeader =
  | { window_id: string; live_frame: string; title?: string }
  | { window_id: string; snapshot_id: string; title?: string }

// Only a comma after a complete string commits an independent command. The
// final item waits for the validated envelope. Other JSON orders, escapes and
// ordinary batches have no prefix semantics and use normal tool execution.
export class DesktopLineDecoder {
  private buffer = ''
  private opened = false
  private inList = false
  private readonly seen = new Set<string>()
  private readonly fields: Record<string, string> = {}
  private ended = false
  private disabled = false
  readonly lines: string[] = []
  header?: DesktopLineHeader

  append(delta: string) {
    if (this.disabled) return
    this.buffer += delta
    if (!this.opened) {
      if (!this.buffer.trimStart().startsWith('{')) return
      this.buffer = this.buffer.trimStart().slice(1)
      this.opened = true
    }
    while (!this.inList) {
      const key = /^\s*"([^"]*)"\s*:\s*/u.exec(this.buffer)
      if (!key) return
      const name = key[1]!
      if (name === 'lines') {
        if (this.buffer[key[0].length] !== '[') return
        const { window_id, live_frame, snapshot_id, title } = this.fields
        const hasLiveFrame = Boolean(live_frame)
        const hasSnapshotId = Boolean(snapshot_id)
        if (!window_id?.startsWith('hwnd:') || hasLiveFrame === hasSnapshotId) { this.disabled = true; return }
        this.header = hasLiveFrame
          ? { window_id, live_frame: live_frame!, ...(title !== undefined && { title }) }
          : { window_id, snapshot_id: snapshot_id!, ...(title !== undefined && { title }) }
        this.buffer = this.buffer.slice(key[0].length + 1)
        this.inList = true
        break
      }
      if (!['window_id', 'live_frame', 'snapshot_id', 'title'].includes(name) || this.seen.has(name)) { this.disabled = true; return }
      const value = /^"([^"\\\u0000-\u001f]*)"\s*,/u.exec(this.buffer.slice(key[0].length))
      if (!value) return
      this.seen.add(name)
      this.fields[name] = value[1]!
      this.buffer = this.buffer.slice(key[0].length + value[0].length)
    }
    while (!this.ended) {
      const item = /^\s*"([^"\\\u0000-\u001f]*)"\s*([,\]])/u.exec(this.buffer)
      if (!item) return
      if (!parseLine(item[1])) { this.disabled = true; return }
      this.lines.push(item[1]!)
      this.buffer = this.buffer.slice(item[0].length)
      this.ended = item[2] === ']'
    }
  }

  get invalid() {
    if (!this.ended || this.disabled) return this.disabled
    const tail = this.buffer.trimStart()
    if (!tail || tail.trim() === '}') return false
    if (this.header?.title !== undefined || !tail.startsWith(',')) return true
    const key = tail.slice(1).trimStart()
    return !'"title"'.startsWith(key) && !key.startsWith('"title"')
  }

  get isListEnded() { return this.ended }

  get committed() { return this.lines.length - (this.ended ? 1 : 0) }

  matches(args: Args) {
    if (!this.header || this.invalid || !this.ended || !expandDesktopLines(args)
      || args.window_id !== this.header.window_id
      || ('live_frame' in this.header
        ? args.live_frame !== this.header.live_frame || args.snapshot_id !== undefined
        : args.snapshot_id !== this.header.snapshot_id || args.live_frame !== undefined)
      || JSON.stringify(args.lines) !== JSON.stringify(this.lines)) return false
    if (this.buffer.trim() === '}') return args.title === this.header.title
    // The title is presentational. Allow one trailing JSON string, never a
    // second target, extra action, conflicting field or duplicate title.
    const tail = /^\s*,\s*"title"\s*:\s*("(?:[^"\\]|\\.)*")\s*\}\s*$/u.exec(this.buffer)
    if (!tail || this.header.title !== undefined || typeof args.title !== 'string') return false
    try { return JSON.parse(tail[1]!) === args.title } catch { return false }
  }
}
