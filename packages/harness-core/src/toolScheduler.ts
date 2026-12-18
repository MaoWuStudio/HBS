// SPDX-License-Identifier: MPL-2.0
/** Ordered shared/exclusive admission. A submitted exclusive call fences all later work. */
export class HarnessToolScheduler {
  private exclusive = Promise.resolve()
  private readonly readers = new Set<Promise<unknown>>()

  run<T>(parallelSafe: boolean, execute: () => Promise<T>): Promise<T> {
    const before = parallelSafe ? this.exclusive : Promise.allSettled([this.exclusive, ...this.readers])
    const result = before.then(execute)
    if (parallelSafe) {
      this.readers.add(result)
      void result.then(() => this.readers.delete(result), () => this.readers.delete(result))
    } else this.exclusive = result.then(() => {}, () => {})
    return result
  }
}
