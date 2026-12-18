// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import type { InstalledExtension } from '@shared/extensions/extensionContracts'
import type { ExtensionManager } from './extension-manager'
import { hasDirectPluginManifest } from './plugin-package-source'

interface ActiveWatchEntry {
  readonly extensionId: string
  readonly sourceDirectory: string
  watcher: fs.FSWatcher | null
  debounceTimer: ReturnType<typeof setTimeout> | null
  inFlight: boolean
  rerunPending: boolean
  disposed: boolean
}

const DEFAULT_DEBOUNCE_MS = 400

function resolveLocalSourceDirectory(extension: InstalledExtension): string | null {
  if (extension.bundledPackage) return null
  if (extension.pluginOrigin?.source.kind === 'local' && extension.pluginOrigin.source.path) {
    return extension.pluginOrigin.source.path
  }
  if (extension.source === 'local' && extension.sourceDirectory) {
    return extension.sourceDirectory
  }
  return null
}

/**
 * Fault-isolated file watcher for local-source extensions with `devAutoReload: true`.
 * Reuses `ExtensionManager.updateDirectory(..., { onlyIfChanged: true })` so unchanged bytes
 * never tear down live iframes or MCP servers, and partial mid-build writes are ignored cleanly.
 */
export class ExtensionDevWatcher {
  private readonly entries = new Map<string, ActiveWatchEntry>()
  private readonly debounceMs: number

  constructor(
    private readonly ports: {
      manager: () => ExtensionManager
      onReloaded: (extension: InstalledExtension) => void | Promise<void>
      debounceMs?: number
    },
  ) {
    this.debounceMs = ports.debounceMs ?? DEFAULT_DEBOUNCE_MS
  }

  reconcile(extensions: readonly InstalledExtension[]): void {
    const desired = new Map<string, string>()
    for (const extension of extensions) {
      if (!extension.devAutoReload) continue
      const sourceDir = resolveLocalSourceDirectory(extension)
      if (sourceDir) desired.set(extension.id, sourceDir)
    }

    for (const [id, entry] of [...this.entries]) {
      const nextDir = desired.get(id)
      if (!nextDir || nextDir !== entry.sourceDirectory) {
        this.disposeEntry(id, entry)
      }
    }

    for (const [id, sourceDir] of desired) {
      if (this.entries.has(id)) continue
      this.startWatching(id, sourceDir)
    }
  }

  get watchedExtensionIds(): string[] {
    return [...this.entries.keys()]
  }

  dispose(): void {
    for (const [id, entry] of [...this.entries]) {
      this.disposeEntry(id, entry)
    }
  }

  private startWatching(extensionId: string, sourceDirectory: string): void {
    const entry: ActiveWatchEntry = {
      extensionId,
      sourceDirectory,
      watcher: null,
      debounceTimer: null,
      inFlight: false,
      rerunPending: false,
      disposed: false,
    }
    this.entries.set(extensionId, entry)
    try {
      const watcher = fs.watch(sourceDirectory, { recursive: true }, () => {
        if (entry.disposed) return
        this.scheduleReload(entry)
      })
      watcher.on('error', () => {
        // Fault isolation: ignore transient OS watch errors without affecting other plugins.
      })
      entry.watcher = watcher
    } catch {
      // Source directory may temporarily be absent or unsupported for recursive watch; ignore cleanly.
    }
    // Reconcile offline changes built before startup or before watching was enabled.
    queueMicrotask(() => {
      if (!entry.disposed) void this.runReload(entry)
    })
  }

  private scheduleReload(entry: ActiveWatchEntry): void {
    if (entry.disposed) return
    if (entry.debounceTimer) clearTimeout(entry.debounceTimer)
    entry.debounceTimer = setTimeout(() => {
      entry.debounceTimer = null
      void this.runReload(entry)
    }, this.debounceMs)
  }

  private async runReload(entry: ActiveWatchEntry): Promise<void> {
    if (entry.disposed) return
    if (entry.inFlight) {
      entry.rerunPending = true
      return
    }
    entry.inFlight = true
    try {
      const manager = this.ports.manager()
      const snapshot = await manager.list()
      if (entry.disposed) return
      const current = snapshot.extensions.find((item) => item.id === entry.extensionId)
      if (!current || !current.devAutoReload) {
        this.disposeEntry(entry.extensionId, entry)
        return
      }
      if (!(await hasDirectPluginManifest(entry.sourceDirectory))) {
        return
      }
      const beforeGeneration = current.generation ?? 0
      const updated = await manager.updateDirectory(entry.extensionId, entry.sourceDirectory, {
        onlyIfChanged: true,
      })
      if (!entry.disposed && (updated.generation ?? 0) > beforeGeneration) {
        await this.ports.onReloaded(updated)
      }
    } catch {
      // Mid-build partial files or transient lock failures are isolated; next watch event retries.
    } finally {
      entry.inFlight = false
      if (entry.rerunPending && !entry.disposed) {
        entry.rerunPending = false
        this.scheduleReload(entry)
      }
    }
  }

  private disposeEntry(id: string, entry: ActiveWatchEntry): void {
    entry.disposed = true
    if (entry.debounceTimer) {
      clearTimeout(entry.debounceTimer)
      entry.debounceTimer = null
    }
    try {
      entry.watcher?.close()
    } catch {
      // Ignore close errors.
    }
    entry.watcher = null
    this.entries.delete(id)
  }
}
