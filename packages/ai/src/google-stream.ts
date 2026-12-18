// SPDX-License-Identifier: MPL-2.0
export interface GeminiPartialArg {
  readonly nullValue?: 'NULL_VALUE' | null
  readonly numberValue?: number
  readonly stringValue?: string
  readonly boolValue?: boolean
  readonly jsonPath?: string
  readonly willContinue?: boolean
}

export interface GeminiFunctionCall {
  readonly id?: string
  readonly name?: string
  readonly partialArgs?: readonly GeminiPartialArg[]
  readonly willContinue?: boolean
  readonly args?: Record<string, unknown>
}

interface GeminiPart {
  readonly functionCall?: GeminiFunctionCall
  readonly thoughtSignature?: string
}

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue }
type Serialize = (value: Record<string, JsonValue>) => string

// JSON.stringify would silently insert nulls for array indices that have not arrived yet.
function serializeDense(value: Record<string, JsonValue>): string {
  return JSON.stringify(value, (_key, part: unknown) => {
    if (Array.isArray(part) && Object.keys(part).length !== part.length) throw new TypeError('Sparse PartialArg array.')
    return part
  })
}

type PathKey = string | number
type Container = Record<string, unknown> | unknown[]

function pathKeys(path: string): PathKey[] {
  // A streamed location is a singular member/index path (RFC 9535).
  const member = /\.([_\p{L}\p{N}\u0080-\u{10ffff}]+)|\[(0|[1-9]\d*)\]|\[("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')\]/guy
  if (!path.startsWith('$')) throw new TypeError('Invalid PartialArg jsonPath.')
  const keys: PathKey[] = []
  member.lastIndex = 1
  while (member.lastIndex < path.length) {
    const match = member.exec(path)
    if (!match) throw new TypeError('Invalid PartialArg member or array index.')
    if (match[1] !== undefined) keys.push(match[1])
    else if (match[2] !== undefined) {
      const index = Number(match[2])
      if (index >= 0xffffffff) throw new TypeError('Invalid JSON array index.')
      keys.push(index)
    } else {
      const quoted = match[3]!
      const inner = quoted.slice(1, -1)
      keys.push(JSON.parse(quoted.startsWith('"') ? quoted : '"' + inner.replace(/\\.|"/gu,
        item => item === "\\'" ? "'" : item === '"' ? '\\"' : item) + '"') as string)
    }
  }
  if (!keys.length || typeof keys[0] !== 'string') throw new TypeError('Expected a named PartialArg.')
  return keys
}

class PartialArguments {
  readonly value: Record<string, JsonValue> = Object.create(null)
  private readonly unfinished = new Set<string>()
  private openStringPath: string | undefined

  constructor(private readonly serialize: Serialize) {}

  get incomplete(): boolean { return this.unfinished.size > 0 }

  deltaSince(previous: string, batch: readonly GeminiPartialArg[]): string {
    const fragment = batch.length === 1 ? batch[0] : undefined
    const openPath = this.openStringPath
    this.openStringPath = undefined
    // A continuation of the exposed string can be escaped on its own. This keeps
    // a long file write from serializing the entire file on every fragment.
    if (openPath && fragment?.jsonPath === openPath && typeof fragment.stringValue === 'string'
        && !/[\uD800-\uDBFF]$/u.test(fragment.stringValue)) {
      const encoded = JSON.stringify(fragment.stringValue)
      if (!fragment.willContinue) return encoded.slice(1)
      this.openStringPath = openPath
      return encoded.slice(1, -1)
    }
    // Leave the rightmost containers open for later members and array elements.
    const keys: PathKey[] = []
    let leaf: unknown = this.value
    let suffixLength = 0
    while (leaf !== null && typeof leaf === 'object') {
      suffixLength += 1
      const key = Array.isArray(leaf) ? leaf.length - 1 : Object.keys(leaf).at(-1)
      if (key === undefined || key === -1) break
      keys.push(key)
      leaf = Reflect.get(leaf, key)
    }
    if (this.unfinished.size) {
      if (this.unfinished.size !== 1 || !this.unfinished.has(JSON.stringify(keys)) || typeof leaf !== 'string') return ''
      suffixLength += 1
      // A following low surrogate changes the JSON escape into a single code point.
      if (/[\uD800-\uDBFF]$/u.test(leaf)) suffixLength += 6
    }
    try {
      const prefix = this.serialize(this.value).slice(0, -suffixLength)
      if (!prefix.startsWith(previous)) return ''
      if (fragment?.willContinue && typeof fragment.stringValue === 'string'
          && typeof leaf === 'string' && !/[\uD800-\uDBFF]$/u.test(leaf)) {
        this.openStringPath = fragment.jsonPath
      }
      return prefix.slice(previous.length)
    } catch {
      // Array locations may arrive out of order. Wait for a dense prefix.
      return ''
    }
  }

  apply(arg: GeminiPartialArg) {
    const keys = pathKeys(arg.jsonPath ?? '')
    const path = JSON.stringify(keys)
    let target: Container = this.value
    for (const [i, key] of keys.entries()) {
      if (Array.isArray(target) !== (typeof key === 'number')) throw new TypeError('Conflicting PartialArg containers.')
      const previous: unknown = Object.hasOwn(target, key) ? Reflect.get(target, key) : undefined
      let value: unknown
      if (i + 1 === keys.length) {
        if (typeof arg.stringValue === 'string') {
          value = this.unfinished.has(path) ? String(previous) + arg.stringValue : arg.stringValue
        } else if (typeof arg.numberValue === 'number' && Number.isFinite(arg.numberValue)) value = arg.numberValue
        else if (typeof arg.boolValue === 'boolean') value = arg.boolValue
        else if (arg.nullValue === null || arg.nullValue === 'NULL_VALUE') value = null
        else if (
          this.unfinished.has(path)
          && arg.stringValue === undefined
          && arg.numberValue === undefined
          && arg.boolValue === undefined
          && arg.nullValue === undefined
        ) {
          // Value-less closing/continuation PartialArg (e.g. `{ jsonPath, willContinue: false }`)
          // terminates an already-open streamed string without changing its accumulated value.
          value = previous
        } else throw new TypeError('Missing PartialArg value.')
        if (arg.willContinue) this.unfinished.add(path)
        else this.unfinished.delete(path)
      } else {
        value = previous ?? (typeof keys[i + 1] === 'number' ? [] : Object.create(null))
        if (!value || typeof value !== 'object') throw new TypeError('Conflicting PartialArg path.')
      }
      Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true })
      target = value as Container
    }
  }
}

type CallPart = { part: GeminiPart; callId?: string; emittedArgsJson?: string }
  | { callId: string; name: string; delta: string }

export class GoogleFunctionCallStream {
  // A fragmented call can acquire its wire ID after the Host has allocated a local ID.
  private readonly completedIds = new Set<string>()
  private abandoned = false
  private pending: undefined | { callId: string; wireId: string | undefined; name: string; signature?: string; args: PartialArguments; emittedArgsJson: string }
  constructor(private readonly allocate: (wireId?: string) => string, private readonly serialize: Serialize = serializeDense) {}

  get hasUnsettledCalls(): boolean { return this.abandoned || this.pending !== undefined }

  private *close(authoritative?: Record<string, unknown>): Generator<CallPart> {
    const p = this.pending
    if (!p) return
    this.pending = undefined
    // A call boundary cannot complete a still-open JSON string. Only a full
    // authoritative args object may replace the accumulated fragments.
    if (!authoritative && p.args.incomplete) {
      this.abandoned = true
      return
    }
    if (!authoritative) this.serialize(p.args.value)
    if (p.wireId) this.completedIds.add(p.wireId)
    yield { callId: p.callId, emittedArgsJson: p.emittedArgsJson, part: {
      functionCall: { ...(p.wireId ? { id: p.wireId } : {}), name: p.name, args: authoritative ?? p.args.value },
      ...(p.signature ? { thoughtSignature: p.signature } : {}),
    } }
  }

  *consume<T extends GeminiPart>(parts: readonly T[]): Generator<CallPart> {
    for (const part of parts) {
      const fc = part.functionCall
      const name = fc?.name?.trim()
      const wireId = fc?.id?.trim()
      if (wireId && this.completedIds.has(wireId)) throw new Error('Duplicate Gemini function call ID.')
      if (this.pending && (!fc || (wireId && this.pending.wireId && wireId !== this.pending.wireId)
        || (name && name !== this.pending.name))) {
        this.abandoned = true
        this.pending = undefined
      }
      if (!fc || (!this.pending && !fc.partialArgs && fc.willContinue === undefined)) {
        if (wireId) this.completedIds.add(wireId)
        yield { part }
        continue
      }
      if (!this.pending) {
        if (!name) throw new TypeError('Vertex streamed a function call without its initial name.')
        this.pending = { callId: this.allocate(wireId), wireId, name, args: new PartialArguments(this.serialize), emittedArgsJson: '' }
        yield { callId: this.pending.callId, name, delta: '' }
      }
      // The first fragment may carry only a name. Keep the emitted call ID stable.
      if (wireId) this.pending.wireId = wireId
      if (part.thoughtSignature) this.pending.signature = part.thoughtSignature
      if (!fc.args) for (const arg of fc.partialArgs ?? []) this.pending.args.apply(arg)
      if (fc.willContinue !== true) {
        yield* this.close(fc.args)
      } else if (!fc.args && fc.partialArgs?.length) {
        const delta = this.pending.args.deltaSince(this.pending.emittedArgsJson, fc.partialArgs)
        if (delta) {
          this.pending.emittedArgsJson += delta
          yield { callId: this.pending.callId, name: this.pending.name, delta }
        }
      }
    }
  }
}
