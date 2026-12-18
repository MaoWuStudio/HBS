// SPDX-License-Identifier: MPL-2.0
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, realpathSync } from 'node:fs'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { isAbsolute, join, relative } from 'node:path'
import { z } from 'zod'
import { transaction } from '../../../contracts-store/src/store/database.ts'
import {
  AsyncJobQueue,
  DirectEditsStack,
  IntentCapsuleRepo,
  openDatabase,
  ProjectRepo,
  TurnSnapshotRepo,
} from '../../../contracts-store/src/index.ts'
import { resolveMediaToolchain, probeVideoEncoders } from '../../../media-facts/src/index.ts'
import { below } from './leaseAndSlotResolver.ts'
import type { Grants } from './leaseAndSlotResolver.ts'

export const id = z.string().min(1)
export const field = (v: unknown, k: string) => id.parse(z.record(z.string(), z.unknown()).parse(v)[k])
const digest = (s: string) => createHash('sha256').update(s).digest('hex')
export type Params = Record<string, unknown>
export interface ProjectAccess {
  id: string
  root: string
  mount: string | null
  rootIndex: number
}
export function slotFile(project: ProjectAccess, path: string) {
  if (!project.mount) return null
  const rel = relative(project.mount, path)
  if (isAbsolute(rel) || rel.split(/[\\/]/u).includes('..')) throw Error('文件不在当前项目中')
  return {
    id: project.id,
    slotId: 'video.studio',
    rootIndex: project.rootIndex,
    relativePath: rel.replaceAll('\\', '/'),
  }
}
export interface Work {
  signal: AbortSignal
  progress: (percent: number, stage: string) => void
}
export class Engine {
  readonly root: string
  readonly db
  readonly projects
  readonly edits
  readonly capsules
  readonly turns
  readonly jobs
  private readonly active = new Map<string, { controller: AbortController; done: Promise<void> }>()
  private resolving: ReturnType<typeof resolveMediaToolchain> | undefined

  constructor(root: string) {
    if (!isAbsolute(root)) throw Error('服务需要宿主提供绝对 PLUGIN_DATA')
    mkdirSync(root, { recursive: true })
    this.root = realpathSync(root)
    this.db = openDatabase(join(this.root, 'video-studio.db'))
    this.projects = new ProjectRepo(this.db)
    this.edits = new DirectEditsStack(this.db)
    this.capsules = new IntentCapsuleRepo(this.db)
    this.turns = new TurnSnapshotRepo(this.db)
    this.jobs = new AsyncJobQueue(this.db)
    this.db.exec(`CREATE TABLE IF NOT EXISTS studio_state(
      projectId TEXT PRIMARY KEY REFERENCES projects ON DELETE CASCADE, mount TEXT, eventRevision INTEGER NOT NULL DEFAULT 0
    ) STRICT;
    CREATE TABLE IF NOT EXISTS studio_cards(projectId TEXT NOT NULL REFERENCES projects ON DELETE CASCADE, cardId TEXT NOT NULL,
      html TEXT NOT NULL, htmlPath TEXT NOT NULL, templateId TEXT NOT NULL, subjectId TEXT, overrides TEXT NOT NULL, initialParams TEXT NOT NULL,
      PRIMARY KEY(projectId,cardId)) STRICT;
    CREATE TABLE IF NOT EXISTS studio_events(projectId TEXT NOT NULL REFERENCES projects ON DELETE CASCADE,
      revision INTEGER NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(projectId,revision)) STRICT;
    CREATE TABLE IF NOT EXISTS studio_bootstraps(projectId TEXT NOT NULL REFERENCES projects ON DELETE CASCADE,
      scopeKey TEXT NOT NULL, createdAt INTEGER NOT NULL, PRIMARY KEY(projectId,scopeKey)) STRICT;
    CREATE TABLE IF NOT EXISTS studio_asset_media(projectId TEXT NOT NULL REFERENCES projects ON DELETE CASCADE,
      assetId TEXT NOT NULL, pluginMediaFileName TEXT NOT NULL, PRIMARY KEY(projectId,assetId)) STRICT;`)
    this.jobs.recoverOrphanRunningJobs()
  }
  tools() {
    this.resolving ??= resolveMediaToolchain({ pluginDataDir: this.root }).catch((error) => {
      this.resolving = undefined
      throw error
    })
    return this.resolving
  }
  async encoding(signal: AbortSignal) {
    const tools = await this.tools()
    const [encoder] = await probeVideoEncoders(tools.ffmpegPath, signal)
    if (!encoder) throw Error('没有可用的 H.264 编码器')
    return { ...tools, encoder }
  }
  create(grants: Grants, input: Params) {
    const projectId = input.projectId === undefined ? randomUUID() : id.parse(input.projectId)
    const mount = grants.projects.find((p) => p.id === projectId)?.roots[0] ?? null
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.projects.createProject({ projectId, title: z.string().parse(input.title) })
      this.db.prepare('INSERT INTO studio_state(projectId,mount) VALUES (?,?)').run(projectId, mount)
      this.changed(projectId, { action: 'create_project' })
      this.db.exec('COMMIT')
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    }
    return this.projects.getProject(projectId)!
  }
  access(grants: Grants, projectId: string): ProjectAccess {
    const row = this.db.prepare('SELECT mount FROM studio_state WHERE projectId=?').get(projectId)
    if (!row) throw Error('项目不存在')
    const mount = z.string().nullable().parse(row.mount)
    const rootIndex =
      mount === null ? -1 : (grants.projects.find((p) => p.id === projectId)?.roots.indexOf(mount) ?? -1)
    if (mount !== null && rootIndex < 0) throw Error('工作区已解除挂载')
    return { id: projectId, root: mount ?? this.root, mount, rootIndex }
  }
  async folder(project: ProjectAccess) {
    if (project.mount && relative(project.mount, await realpath(project.mount)) !== '')
      throw Error('工作区根目录已变更')
    return below(project.root, ['video-studio', digest(project.id)], true)
  }
  async output(project: ProjectAccess, prefix: string) {
    return mkdtemp(join(await this.folder(project), prefix + '-'))
  }
  async withOutput<T>(project: ProjectAccess, prefix: string, run: (dir: string) => Promise<T>) {
    const dir = await this.output(project, prefix)
    try {
      return await run(dir)
    } catch (error) {
      await rm(dir, { recursive: true, force: true })
      throw error
    }
  }
  changed(projectId: string, payload: Params = {}) {
    this.db.exec('SAVEPOINT publish_video_event')
    try {
      const row = this.db
        .prepare('UPDATE studio_state SET eventRevision=eventRevision+1 WHERE projectId=? RETURNING eventRevision')
        .get(projectId)
      this.db
        .prepare('INSERT INTO studio_events VALUES (?,?,?)')
        .run(projectId, z.int().parse(row?.eventRevision), JSON.stringify({ projectId, ...payload }))
      this.db.exec('RELEASE publish_video_event')
    } catch (error) {
      this.db.exec('ROLLBACK TO publish_video_event; RELEASE publish_video_event')
      throw error
    }
  }
  events(projectId: string) {
    // The host dispatches events only on a tool response. Deliver pending changes once, including terminal job events.
    const rows = this.db
      .prepare('DELETE FROM studio_events WHERE projectId=? RETURNING revision,payload')
      .all(projectId)
    return rows
      .map((row) => ({
        topic: 'video-studio.changed',
        revision: z.int().parse(row.revision),
        payload: z.record(z.string(), z.unknown()).parse(JSON.parse(z.string().parse(row.payload))),
      }))
      .sort((a, b) => a.revision - b.revision)
  }
  launch(project: ProjectAccess, kind: string, payload: Params, task: (work: Work) => Promise<unknown>) {
    const job = transaction(this.db, () => {
      const pending = this.jobs.enqueue({ projectId: project.id, kind, payload })
      const running = this.jobs.start(pending.jobId)
      this.changed(project.id, { jobId: running.jobId, status: 'running', kind })
      return running
    })
    const controller = new AbortController()
    const progress = (pct: number, stage: string) => {
      controller.signal.throwIfAborted()
      transaction(this.db, () => {
        this.jobs.updateProgress(job.jobId, pct, stage)
        this.changed(project.id, { jobId: job.jobId, status: 'running', progressPct: pct, stage })
      })
    }
    const done = new Promise<void>((resolve) => setImmediate(resolve)).then(async () => {
      try {
        const result = await task({ signal: controller.signal, progress })
        transaction(this.db, () => {
          const settled = this.jobs.complete(job.jobId, result)
          this.changed(project.id, { jobId: job.jobId, status: settled.status, kind })
        })
      } catch (e) {
        transaction(this.db, () => {
          const settled = this.jobs.fail(job.jobId, e instanceof Error ? e.message : String(e))
          this.changed(project.id, { jobId: job.jobId, status: settled.status, kind })
        })
      } finally {
        this.active.delete(job.jobId)
      }
    })
    this.active.set(job.jobId, { controller, done })
    return job
  }
  job(projectId: string, jobId: string) {
    const job = this.jobs.get(jobId)
    if (!job || job.projectId !== projectId) throw Error('项目任务不存在')
    return job
  }
  cancel(project: ProjectAccess, jobId: string) {
    this.job(project.id, jobId)
    const job = this.jobs.requestCancel(jobId)
    this.active.get(jobId)?.controller.abort()
    this.changed(project.id, { jobId, status: job.status, cancelRequested: true })
    return job
  }
  async close() {
    // A closed stdio session can mean a detached workbench. Let accepted jobs (and chained proxy jobs) finish.
    while (this.active.size > 0) {
      await Promise.all([...this.active.values()].map((x) => x.done))
    }
    this.db.close()
  }
}
export interface ToolContext {
  engine: Engine
  grants: Grants
}
export function access(context: ToolContext, args: Params) {
  return context.engine.access(context.grants, field(args, 'projectId'))
}
export async function storedPath(engine: Engine, project: ProjectAccess, path: string) {
  const folder = await engine.folder(project)
  const rel = relative(folder, path)
  return below(folder, rel.split(/[\\/]/u))
}
