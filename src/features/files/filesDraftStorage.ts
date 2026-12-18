// SPDX-License-Identifier: MPL-2.0
import { useEffect, useSyncExternalStore } from 'react'
import { loadPersistedFilesDrafts, type FilesDraftRecords } from './filesDraftLifecycle'

type DraftChanges = ReadonlyMap<string, string | undefined>
interface DraftStorage {
  read(): Promise<FilesDraftRecords>
  write(changes: DraftChanges): Promise<void>
}

function workspaceDraftStorage(): DraftStorage {
  let database: Promise<IDBDatabase> | undefined
  const open = () => database ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('hongbaoshu-workspace-drafts', 1)
    request.onupgradeneeded = () => { request.result.createObjectStore('files') }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
    request.onblocked = () => reject(new Error('Workspace draft storage is blocked'))
  }).catch(error => { database = undefined; throw error })
  const transaction = async <T>(apply: (store: IDBObjectStore) => () => T): Promise<T> => {
    const db = await open()
    return new Promise<T>((resolve, reject) => {
      const tx = db.transaction('files', 'readwrite', { durability: 'strict' })
      tx.onabort = () => reject(tx.error)
      try {
        const result = apply(tx.objectStore('files'))
        tx.oncomplete = () => {
          try { resolve(result()) } catch (error) { reject(error) }
        }
      } catch (error) {
        tx.abort()
        reject(error)
      }
    })
  }
  return {
    read: () => transaction(store => {
      const migration = store.get('legacy-imported')
      let keys: IDBRequest<IDBValidKey[]>, values: IDBRequest<unknown[]>
      const read = () => { keys = store.getAllKeys(); values = store.getAll() }
      migration.onsuccess = () => {
        if (migration.result) { read(); return }
        let legacy: FilesDraftRecords
        try { legacy = loadPersistedFilesDrafts(window.localStorage) }
        catch { read(); return }
        // The marker and imported records commit together. A previous startup
        // might have written newer drafts while legacy storage was unavailable.
        const existing = store.getAllKeys()
        existing.onsuccess = () => {
          const known = new Set(existing.result)
          for (const [key, content] of Object.entries(legacy)) if (!known.has(key)) store.add(content, key)
          store.put(true, 'legacy-imported')
          read()
        }
      }
      return () => Object.fromEntries(keys.result.flatMap((key, index) => {
        const content = values.result[index]
        return typeof key === 'string' && key.startsWith('files-draft-v1:') && typeof content === 'string' ? [[key, content]] : []
      }))
    }),
    write: changes => transaction(store => {
      const migration = store.get('legacy-imported')
      migration.onsuccess = () => {
        for (const [key, content] of changes) {
          if (content === undefined && migration.result) store.delete(key)
          else store.put(content ?? null, key)
        }
      }
      return () => undefined
    }),
  }
}

/** A shared owner for workbench surfaces. One edit writes only the affected files. */
export class FilesDraftStorage {
  private state = { drafts: {} as FilesDraftRecords, unavailable: false }
  private readonly listeners = new Set<() => void>()
  private readonly pending = new Map<string, string | undefined>()
  private readonly pendingWrites = new Map<string, Promise<void>>()
  private readonly failed = new Set<string>()
  private loading: Promise<void> | undefined
  private writes = Promise.resolve()
  constructor(private readonly storage: DraftStorage) {}

  snapshot = () => this.state
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => this.listeners.delete(listener) }
  hasUnpersistedDrafts(): boolean { return this.pending.size > 0 }
  canLeaveDraft = async (key: string): Promise<boolean> => {
    while (Object.hasOwn(this.state.drafts, key) && this.pending.has(key)) {
      const write = this.pendingWrites.get(key)
      if (!write) return false
      await write
    }
    return true
  }
  private publish(drafts: FilesDraftRecords, unavailable: boolean): void {
    this.state = { drafts, unavailable }
    for (const listener of this.listeners) listener()
  }

  load(): Promise<void> {
    return this.loading ??= this.storage.read().then(restored => {
      for (const [key, content] of this.pending) {
        if (content === undefined) delete restored[key]
        else restored[key] = content
      }
      this.publish(restored, this.failed.size > 0)
    }).catch(error => {
      this.loading = undefined
      this.publish(this.state.drafts, true)
      throw error
    })
  }

  update = (updater: (drafts: FilesDraftRecords) => FilesDraftRecords): Promise<void> => {
    const previous = this.state.drafts, drafts = updater(previous)
    const changes = new Map<string, string | undefined>()
    for (const key of new Set([...Object.keys(previous), ...Object.keys(drafts)])) {
      if (previous[key] === drafts[key]) continue
      changes.set(key, drafts[key]); this.pending.set(key, drafts[key])
    }
    if (changes.size === 0) return this.writes
    const write = this.writes.then(async () => {
      try {
        await this.load()
        await this.storage.write(changes)
        for (const key of changes.keys()) {
          if (this.pendingWrites.get(key) !== write) continue
          this.pending.delete(key)
          this.failed.delete(key)
        }
      } catch {
        for (const key of changes.keys()) {
          if (this.pendingWrites.get(key) === write) this.failed.add(key)
        }
      } finally {
        for (const key of changes.keys()) {
          if (this.pendingWrites.get(key) === write) this.pendingWrites.delete(key)
        }
      }
      this.publish(this.state.drafts, this.failed.size > 0)
    })
    this.writes = write
    for (const key of changes.keys()) this.pendingWrites.set(key, write)
    this.publish(drafts, this.state.unavailable)
    return write
  }
}

const filesDrafts = new FilesDraftStorage(workspaceDraftStorage())
export function useFilesDraftStorage() {
  const snapshot = useSyncExternalStore(filesDrafts.subscribe, filesDrafts.snapshot)
  useEffect(() => {
    void filesDrafts.load().catch(() => {})
    const protectPendingDrafts = (event: BeforeUnloadEvent) => {
      if (!filesDrafts.hasUnpersistedDrafts()) return
      event.preventDefault()
      event.returnValue = ''
    }
    window.addEventListener('beforeunload', protectPendingDrafts)
    return () => window.removeEventListener('beforeunload', protectPendingDrafts)
  }, [])
  return { ...snapshot, update: filesDrafts.update, canLeaveDraft: filesDrafts.canLeaveDraft }
}
