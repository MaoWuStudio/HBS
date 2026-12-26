// SPDX-License-Identifier: MPL-2.0
/** Ordered shared/exclusive admission. A submitted exclusive call fences all later work. */
export class HarnessToolScheduler {
  private exclusive = Promise.resolve()
  private readonly readers = new Set<Promise<unknown>>()

  run<T>(parallelSafe: boolean, execute: (releaseReadLock?: () => void) => Promise<T>): Promise<T> {
    const before = parallelSafe ? this.exclusive : Promise.allSettled([this.exclusive, ...this.readers])
    if (parallelSafe) {
      // A host reader may finish snapshotting long before its result settles.
      // Queue the lock itself so even an already queued writer sees its release.
      let release!: () => void
      const lock = new Promise<void>(resolve => { release = resolve })
      this.readers.add(lock)
      const unlock = () => { if (this.readers.delete(lock)) release() }
      return before.then(() => execute(unlock)).finally(unlock)
    }
    const result = before.then(() => execute())
    this.exclusive = result.then(() => {}, () => {})
    return result
  }
}
