// SPDX-License-Identifier: MPL-2.0
import { z } from 'zod'
import { listSubjects, readSubject } from '../../motion/subjectTokenInjector.ts'
import { builtinTemplates } from '../../motion/builtinTemplates/index.ts'
import { cardPathPrefix, getCard } from '../../motion/cardStore.ts'
import { currentIntent } from './videoTimelineTool.ts'
import { managedPreview } from './managedPreview.ts'
import { access, field, id } from '../engine.ts'
import type { Params, ToolContext } from '../engine.ts'

export const workspaceActions = [
  'create_project',
  'get_project',
  'list_projects',
  'list_subjects',
  'bind_subjects',
  'push_direct_edit',
  'undo_direct_edit',
  'undo_all_direct_edits',
  'list_capsules',
  'upsert_capsule',
  'delete_capsule',
  'get_job',
  'list_jobs',
  'cancel_job',
] as const
export async function workspace(context: ToolContext, args: Params) {
  const engine = context.engine
  if (args.action === 'list_projects')
    return engine.projects.listProjects().filter((p) => {
      try {
        engine.access(context.grants, p.projectId)
        return true
      } catch {
        return false
      }
    })
  if (args.action === 'create_project') return engine.create(context.grants, args)
  const project = access(context, args)
  switch (args.action) {
    case 'get_project': {
      const assets = engine.projects.listAssets(project.id)
      const mediaRows = engine.db
        .prepare('SELECT assetId, pluginMediaFileName FROM studio_asset_media WHERE projectId=?')
        .all(project.id) as Array<{ assetId: string; pluginMediaFileName: string }>
      const pluginMediaByAsset = new Map(mediaRows.map((row) => [row.assetId, row.pluginMediaFileName]))
      return {
        ...engine.projects.getProject(project.id),
        assets,
        assetFiles: await Promise.all(assets.map(async (asset) => {
          const pluginFile = pluginMediaByAsset.get(asset.assetId)
          const source = pluginFile && !project.mount ? null
            : await managedPreview(engine, project, asset.sourcePath).catch(() => null)
          const proxy = asset.proxyPath ? await managedPreview(engine, project, asset.proxyPath).catch(() => null) : null
          const pluginMediaUrl = pluginFile ? '/__plugin-data/media/' + pluginFile : source?.url
          return {
            assetId: asset.assetId,
            source: source?.slot ?? null,
            proxy: proxy?.slot ?? null,
            ...(pluginMediaUrl ? { pluginMediaUrl } : {}),
            ...(proxy?.url ? { pluginProxyUrl: proxy.url } : {}),
          }
        })),
        directEdits: engine.edits.list(project.id),
        templates: [...builtinTemplates.values()].map((t) => t.schema),
        cards: engine.db
          .prepare('SELECT cardId FROM studio_cards WHERE projectId=? ORDER BY cardId')
          .all(project.id)
          .map((row) => getCard(engine, project, id.parse(row.cardId))),
      }
    }
    case 'list_subjects':
      return project.mount ? listSubjects(project.mount) : { subjects: [], errors: [] }
    case 'bind_subjects': {
      const ids = z.array(id).parse(args.subjectIds)
      if (ids.length && !project.mount) throw Error('绑定共享主体需要已挂载的工作区')
      for (const key of ids) await readSubject(project.mount!, key)
      const intent = currentIntent(engine, project.id)
      const result = engine.projects.saveEditIntent({ ...intent, boundSubjectIds: ids })
      engine.changed(project.id)
      return result
    }
    case 'push_direct_edit': {
      if (field(args.edit, 'pathKey').startsWith(cardPathPrefix))
        throw Error('动效卡参数需使用 patch_motion_card_params')
      const result = engine.edits.pushEdit(project.id, args.edit, args.coalesceWindowMs)
      engine.changed(project.id)
      return result
    }
    case 'undo_direct_edit': {
      const result =
        args.editId === undefined ? engine.edits.undoLatest(project.id) : engine.edits.undoById(project.id, args.editId)
      engine.changed(project.id)
      return result
    }
    case 'undo_all_direct_edits': {
      const result = engine.edits.undoAll(project.id)
      engine.changed(project.id)
      return result
    }
    case 'list_capsules':
      return engine.capsules.list(project.id, args.status ?? 'draft')
    case 'upsert_capsule': {
      if (args.capsuleId === undefined) {
        const result = engine.capsules.add(project.id, args.capsule)
        engine.changed(project.id)
        return result
      }
      // Preserve the existing draft number. Validate replacement content through the B1 owner in the same transaction.
      const capsuleId = id.parse(args.capsuleId)
      engine.db.exec('BEGIN IMMEDIATE')
      try {
        const fresh = engine.capsules.add(project.id, args.capsule)
        const result = engine.db
          .prepare(
            `UPDATE intent_capsules SET data=(SELECT data FROM intent_capsules WHERE projectId=? AND capsuleId=?)
          WHERE projectId=? AND capsuleId=? AND status='draft' RETURNING seqNo`,
          )
          .get(project.id, fresh.capsuleId, project.id, capsuleId)
        if (!result) throw Error('草稿胶囊不存在')
        engine.db
          .prepare('DELETE FROM intent_capsules WHERE projectId=? AND capsuleId=?')
          .run(project.id, fresh.capsuleId)
        engine.changed(project.id)
        engine.db.exec('COMMIT')
        return { ...fresh, capsuleId, seqNo: result.seqNo }
      } catch (err) {
        engine.db.exec('ROLLBACK')
        throw err
      }
    }
    case 'delete_capsule': {
      const deleted = engine.capsules.remove(project.id, field(args, 'capsuleId'))
      if (deleted) engine.changed(project.id)
      return { deleted }
    }
    case 'get_job': {
      const job = engine.job(project.id, field(args, 'jobId'))
      if (job.status !== 'completed' || !['start_mp4_export_job', 'build_seam_audition_plan'].includes(job.kind)) return job
      const result = z.object({ type: z.literal('hbs.artifact_delivery'), artifact: z.object({
        path: z.string(), kind: z.enum(['video', 'audio']),
      }) }).passthrough().safeParse(job.result)
      if (!result.success) return job
      // Re-resolve the completed job under its current project grant, never a path supplied by the UI.
      const preview = await managedPreview(engine, project, result.data.artifact.path).catch(() => null)
      return { ...job, preview: preview ?? null }
    }
    case 'list_jobs':
      return engine.jobs.list(project.id)
    case 'cancel_job':
      return engine.cancel(project, field(args, 'jobId'))
    default:
      throw Error('未知工作区操作')
  }
}
