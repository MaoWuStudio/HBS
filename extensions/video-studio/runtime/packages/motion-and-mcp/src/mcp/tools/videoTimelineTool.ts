// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { parseEditIntent } from '../../../../contracts-store/src/index.ts'
import { transaction } from '../../../../contracts-store/src/store/database.ts'
import { writeIntent } from '../../../../contracts-store/src/store/projectRepo.ts'
import { compileTimeline } from '../../../../timeline-compiler/src/index.ts'
import { access, field, id } from '../engine.ts'
import type { Engine, Params, ToolContext } from '../engine.ts'
import { validateMotionHtml } from '../../motion/htmlValidator.ts'
import { patchCard, registerCard } from '../../motion/cardStore.ts'

export const timelineActions = [
  'get_intent',
  'commit_intent',
  'rollback_turn',
  'compile_timeline',
  'register_motion_card',
  'patch_motion_card_params',
  'validate_motion_html',
] as const
function emptyIntent(projectId: string, revision: number) {
  return parseEditIntent({
    projectId,
    revision,
    aspect: '16:9',
    recipeId: 'default',
    boundSubjectIds: [],
    spineSource: { kind: 'chunked_tts', sentences: [] },
    removedWordIds: [],
    clips: [],
    seams: [],
    overlays: [],
    bgmTracks: [],
    captionStyle: 'clear',
    loudnessTargetLufs: -16,
    bgmDuckingDb: -12,
    chapters: [],
  })
}
export function currentIntent(engine: Engine, projectId: string) {
  return (
    engine.projects.getEditIntent(projectId) ?? emptyIntent(projectId, engine.projects.getProject(projectId)!.revision)
  )
}
export function compileProject(engine: Engine, projectId: string, options: unknown) {
  return compileTimeline(currentIntent(engine, projectId), engine.projects.listFactIndexes(projectId), options ?? {})
}
export async function timeline(context: ToolContext, args: Params) {
  if (args.action === 'validate_motion_html') return validateMotionHtml(args.html)
  const project = access(context, args),
    engine = context.engine
  switch (args.action) {
    case 'get_intent':
      return currentIntent(engine, project.id)
    case 'commit_intent': {
      const next = parseEditIntent(args.intent)
      if (next.projectId !== project.id) throw Error('剪辑意图属于其他项目')
      const turnId = id.parse(args.turnId ?? randomUUID()),
        summary = z.string().parse(args.summary ?? '')
      // The first turn has the same reversible baseline that get_intent shows for an empty project.
      const saved = transaction(engine.db, () => {
        const before = currentIntent(engine, project.id)
        const after = writeIntent(engine.db, next)
        engine.db
          .prepare(
            'INSERT INTO turn_snapshots(projectId,turnId,summary,beforeIntentJson,afterIntentJson) VALUES (?,?,?,?,?)',
          )
          .run(project.id, turnId, summary, JSON.stringify(before), JSON.stringify(after))
        engine.changed(project.id)
        return after
      })
      return { turnId, intent: saved }
    }
    case 'rollback_turn': {
      const intent = engine.turns.rollbackTurn(project.id, field(args, 'turnId'))
      engine.changed(project.id)
      return intent
    }
    case 'compile_timeline':
      return compileProject(engine, project.id, args.options)
    case 'register_motion_card':
      return registerCard(engine, project, args)
    case 'patch_motion_card_params':
      return patchCard(engine, project, field(args, 'cardId'), args.paramsPatch)
    default:
      throw Error('未知剪辑操作')
  }
}
