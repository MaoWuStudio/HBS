// SPDX-License-Identifier: MPL-2.0
import path from 'node:path'
import { app } from 'electron'
import { resolveAppStorageBaseDir } from '../../persistence/app-storage-paths'
import { createDocumentRuntimeBackend } from './document-runtime-backends'

export interface DocumentRuntimeReady {
  status: 'ready'
  python: string
  root: string
  helpersDirectory: string
  pythonVersion: string
  reused: boolean
  renderer?: DocumentRendererReady | { status: 'failed'; message: string }
}

export interface DocumentRendererReady { status: 'ready'; root: string; executable: string; version: string; fingerprint: string }

const documentSkills = new Map(['word', 'excel', 'powerpoint', 'pdf'].map(name => [`extension:hbs.office:${name}`, name]))
export function isManagedDocumentSkill(id: string, scope: string): boolean {
  return scope === 'system' && documentSkills.has(id)
}

/** First-party component preparation only. No caller-supplied scripts, URLs or
 * interpreter binaries are executed; workspace caches contribute verified bytes. */
export class DocumentRuntimeService {
  private flight: Promise<DocumentRuntimeReady> | undefined
  private rendererFlight: Promise<DocumentRendererReady> | undefined
  private readonly backend: ReturnType<typeof createDocumentRuntimeBackend>
  constructor(root: string, private readonly skillsDirectory: string, components: string) {
    this.backend = createDocumentRuntimeBackend(root, path.join(skillsDirectory, 'word', 'scripts'), components)
  }

  prepare(workspacePath?: string): Promise<DocumentRuntimeReady> {
    if (this.flight) return this.flight
    // Disk readiness is checked on each use: clearing/replacing a cache must not
    // leave the model with a permanently stale "ready" interpreter path.
    this.flight = this.backend.ensure(workspacePath).finally(() => { this.flight = undefined })
    return this.flight
  }

  async prepareForSkill(id: string, workspacePath?: string): Promise<DocumentRuntimeReady> {
    const skill = documentSkills.get(id)
    if (!skill) throw new Error('未知的文档技能。')
    const runtime = { ...await this.prepare(workspacePath), helpersDirectory: path.join(this.skillsDirectory, skill, 'scripts') }
    if (skill === 'pdf') return runtime
    try { return { ...runtime, renderer: await this.prepareRenderer() } }
    catch (error) { return { ...runtime, renderer: { status: 'failed', message: error instanceof Error ? error.message : String(error) } } }
  }

  prepareRenderer(): Promise<DocumentRendererReady> {
    this.rendererFlight ??= this.backend.ensureRenderer().finally(() => { this.rendererFlight = undefined })
    return this.rendererFlight
  }
}

let current: { root: string; skillsDirectory: string; components: string; service: DocumentRuntimeService } | undefined
export function getDocumentRuntimeService(): DocumentRuntimeService {
  const root = path.join(resolveAppStorageBaseDir(), '.cache', 'document-runtime')
  const bundled = app.isPackaged ? process.resourcesPath : path.join(app.getAppPath(), 'build')
  const skillsDirectory = path.join(bundled, 'plugins', 'office', 'skills')
  const components = path.join(bundled, 'document-components')
  if (!current || current.root !== root || current.skillsDirectory !== skillsDirectory || current.components !== components) {
    current = { root, skillsDirectory, components, service: new DocumentRuntimeService(root, skillsDirectory, components) }
  }
  return current.service
}
