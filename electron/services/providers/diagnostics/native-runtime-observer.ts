// SPDX-License-Identifier: MPL-2.0
/** Host-local diagnostics only. Observers cannot change requests or outcomes. */
export interface NativeRuntimeObserver {
  record(observation: Readonly<Record<string, unknown>>): void
  failed(error: unknown): void
}
const observers = new Map<string, NativeRuntimeObserver>()

export function cacheCounterEvidence(counter: unknown) {
  const cacheCounterReported = typeof counter === 'number' && Number.isSafeInteger(counter) && counter >= 0
  return { cacheCounterReported, cacheCounterStatus: cacheCounterReported ? 'reported' : counter === undefined ? 'missing' : 'invalid' }
}

export function installNativeRuntimeObserver(sessionId: string, observer: NativeRuntimeObserver): () => void {
  if (observers.has(sessionId)) throw new Error('native_runtime_observer_already_installed')
  observers.set(sessionId, observer)
  return () => { if (observers.get(sessionId) === observer) observers.delete(sessionId) }
}

export function emitNativeRuntimeObservation(sessionId: string, observation: Readonly<Record<string, unknown>>): void {
  // A headless process owns exactly one evaluation and may observe its native
  // child sessions as well. Desktop consumers use an exact session scope.
  const observer = observers.get(sessionId) ?? observers.get('*')
  if (!observer) return
  try { observer.record({ sessionId, ...observation }) }
  catch (error) { try { observer.failed(error) } catch { /* Diagnostic failures never mutate execution. */ } }
}
