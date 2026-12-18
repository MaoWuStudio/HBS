// SPDX-License-Identifier: MPL-2.0
import {
  CliDetector,
  type CliDetectionResult,
} from './cli-detector'

interface CliDetectionBackend {
  detectAll(): Promise<CliDetectionResult[]>
  detectOne(cliId: string): Promise<CliDetectionResult>
}

interface CachedCliDetection {
  readonly expiresAt: number
  readonly results: CliDetectionResult[]
}

const DEFAULT_CLI_DETECTION_CACHE_TTL_MS = 5_000

/**
 * Shares expensive CLI probes across startup status projection and model
 * discovery. Explicit refreshes bypass a settled cache, but still join an
 * already-running probe so repeated UI actions cannot fan out child processes.
 */
export class CliDetectionCoordinator {
  private readonly detector: CliDetectionBackend
  private readonly cacheTtlMs: number
  private readonly now: () => number
  private cached: CachedCliDetection | null = null
  private inflight: Promise<CliDetectionResult[]> | null = null
  private readonly inflightOne = new Map<string, Promise<CliDetectionResult>>()
  private cacheRevision = 0

  constructor(
    detector: CliDetectionBackend = new CliDetector(),
    options: {
      cacheTtlMs?: number
      now?: () => number
    } = {},
  ) {
    this.detector = detector
    this.cacheTtlMs = Math.max(0, options.cacheTtlMs ?? DEFAULT_CLI_DETECTION_CACHE_TTL_MS)
    this.now = options.now ?? Date.now
  }

  detectAll(options: { force?: boolean } = {}): Promise<CliDetectionResult[]> {
    if (this.inflight) {
      return this.inflight
    }

    const cached = this.readFreshCache()
    if (options.force !== true && cached) {
      return Promise.resolve(cached.results)
    }

    const startedAtRevision = this.cacheRevision
    let request!: Promise<CliDetectionResult[]>
    request = this.detector.detectAll()
      .then((results) => {
        if (startedAtRevision === this.cacheRevision) {
          this.cached = {
            expiresAt: this.now() + this.cacheTtlMs,
            results,
          }
        }
        return results
      })
      .finally(() => {
        if (this.inflight === request) {
          this.inflight = null
        }
      })
    this.inflight = request
    return request
  }

  detectOne(cliId: string): Promise<CliDetectionResult> {
    if (this.inflight) {
      return this.inflight.then((results) => {
        const result = results.find((entry) => entry.id === cliId)
        return result ?? this.detectOne(cliId)
      })
    }

    const existing = this.inflightOne.get(cliId)
    if (existing) {
      return existing
    }

    let request!: Promise<CliDetectionResult>
    request = this.detector.detectOne(cliId)
      .then((result) => {
        this.rememberSingleResult(result)
        return result
      })
      .finally(() => {
        if (this.inflightOne.get(cliId) === request) {
          this.inflightOne.delete(cliId)
        }
      })
    this.inflightOne.set(cliId, request)
    return request
  }

  private rememberSingleResult(result: CliDetectionResult): void {
    this.cacheRevision += 1

    const cached = this.readFreshCache()
    if (cached) {
      const nextResults = [...cached.results]
      const index = nextResults.findIndex((entry) => entry.id === result.id)
      if (index >= 0) {
        nextResults[index] = result
      } else {
        nextResults.push(result)
      }
      this.cached = {
        expiresAt: this.now() + this.cacheTtlMs,
        results: nextResults,
      }
    }
  }

  private readFreshCache(): CachedCliDetection | null {
    if (!this.cached) {
      return null
    }
    if (this.cached.expiresAt <= this.now()) {
      this.cached = null
      return null
    }
    return this.cached
  }
}

export const sharedCliDetectionCoordinator = new CliDetectionCoordinator()
