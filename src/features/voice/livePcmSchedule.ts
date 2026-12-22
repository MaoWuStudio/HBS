// SPDX-License-Identifier: MPL-2.0
/** Adapt the next startup reserve. A late packet must never pay the startup delay twice. */
export class LivePcmSchedule {
  private reserve = 0.095
  private stableSince = 0
  private end = -1

  start(now: number, queuedUntil = this.end): number {
    if (queuedUntil > now) {
      if (now - this.stableSince >= 2) {
        this.reserve = Math.max(0.095, this.reserve - 0.01)
        this.stableSince = now
      }
      return queuedUntil
    }
    this.stableSince = now
    if (this.end >= 0 && now - this.end < 0.4) {
      if (now > this.end) this.reserve = Math.min(0.2, this.reserve + Math.min(0.03, now - this.end))
      return now
    }
    return now + this.reserve
  }

  scheduled(end: number): void {
    this.end = end
  }

  reset(): void {
    this.end = -1
  }
}
