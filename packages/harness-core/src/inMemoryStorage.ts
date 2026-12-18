// SPDX-License-Identifier: MPL-2.0
import { decodeHarnessSessionSnapshotBoundary } from './sessionCodec.js'
import {
  HarnessSessionImportConflictError,
  HarnessStorageImportUnsupportedError,
} from './runtimeErrors.js'
import type {
  HarnessSessionSnapshot,
  HarnessStorage,
  HarnessStorageImportInput,
} from './types.js'

export class HarnessStorageConflictError extends Error {
  constructor(readonly sessionId: string) {
    super(`Harness session revision conflict: ${sessionId}`)
    this.name = 'HarnessStorageConflictError'
  }
}

export class InMemoryHarnessStorage implements HarnessStorage {
  private readonly sessions = new Map<string, HarnessSessionSnapshot>()

  async load(sessionId: string): Promise<HarnessSessionSnapshot | null> {
    const snapshot = this.sessions.get(sessionId)
    return snapshot ? decodeHarnessSessionSnapshotBoundary(snapshot) : null
  }

  async save(
    snapshot: HarnessSessionSnapshot,
    expectedRevision: number | null,
  ): Promise<void> {
    const decoded = decodeHarnessSessionSnapshotBoundary(snapshot)
    const current = this.sessions.get(decoded.id)
    const currentRevision = current?.revision ?? null
    if (currentRevision !== expectedRevision) {
      throw new HarnessStorageConflictError(decoded.id)
    }
    this.sessions.set(decoded.id, decoded)
  }

  async importSession(input: Readonly<HarnessStorageImportInput>): Promise<void> {
    const decoded = decodeHarnessSessionSnapshotBoundary(input.snapshot)
    if (decoded.revision !== 0) {
      throw new TypeError('Imported Harness session snapshot revision must be zero.')
    }
    if (decoded.turns.some((turn) => turn.status === 'running')) {
      throw new TypeError('Imported Harness session snapshot cannot contain a running turn.')
    }
    if (input.expectedSource.kind !== 'absent') {
      throw new HarnessStorageImportUnsupportedError(
        decoded.id,
        input.expectedSource.kind,
      )
    }
    if (this.sessions.has(decoded.id)) {
      throw new HarnessSessionImportConflictError(decoded.id, 'target_exists')
    }
    this.sessions.set(decoded.id, decoded)
  }

  async delete(sessionId: string, expectedRevision: number): Promise<void> {
    const currentRevision = this.sessions.get(sessionId)?.revision ?? null
    if (currentRevision !== expectedRevision) {
      throw new HarnessStorageConflictError(sessionId)
    }
    this.sessions.delete(sessionId)
  }

  async list(): Promise<readonly HarnessSessionSnapshot[]> {
    return [...this.sessions.values()]
      .sort((left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id))
      .map((snapshot) => decodeHarnessSessionSnapshotBoundary(snapshot))
  }
}

export function createInMemoryHarnessStorage(): HarnessStorage {
  return new InMemoryHarnessStorage()
}
