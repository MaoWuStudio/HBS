// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import { rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import type { Engine, Params, ProjectAccess } from '../mcp/engine.ts'
import { builtinTemplates } from './builtinTemplates/index.ts'
import { configureHtml, mergeParams, motionTokens, paramValue, readSubject } from './subjectTokenInjector.ts'
import { validateMotionHtml } from './htmlValidator.ts'

const rowSchema = z.object({
  cardId: z.string(),
  html: z.string(),
  htmlPath: z.string(),
  templateId: z.string(),
  subjectId: z.string().nullable(),
  overrides: z.string(),
  initialParams: z.string(),
})
export const cardPathPrefix = 'motion.params:'
export function getCard(engine: Engine, project: ProjectAccess, cardId: string) {
  const row = rowSchema.parse(
    engine.db.prepare('SELECT * FROM studio_cards WHERE projectId=? AND cardId=?').get(project.id, cardId),
  )
  const checked = validateMotionHtml(row.html)
  if (!checked.ok || !checked.schema) throw Error('动效定义无效：' + JSON.stringify(checked.errors))
  let params = mergeParams(checked.schema, JSON.parse(row.initialParams))
  const prefix = cardPathPrefix + JSON.stringify(cardId) + ':'
  for (const edit of engine.edits.list(project.id))
    if (edit.pathKey.startsWith(prefix)) params = mergeParams(checked.schema, edit.toValue, params)
  return {
    cardId,
    html: row.html,
    htmlPath: row.htmlPath,
    schema: checked.schema,
    templateId: row.templateId,
    boundSubjectId: row.subjectId,
    tokenOverrides: z.record(z.string(), z.string()).parse(JSON.parse(row.overrides)),
    params,
  }
}

export async function registerCard(engine: Engine, project: ProjectAccess, args: Params) {
  const html =
    args.html === undefined
      ? builtinTemplates.get(z.string().parse(args.templateId))?.html
      : z.string().parse(args.html)
  if (!html) throw Error('动效模板不存在')
  const validated = validateMotionHtml(html)
  if (!validated.ok || !validated.schema) throw Error('动效定义无效：' + JSON.stringify(validated.errors))
  const cardId = z
    .string()
    .min(1)
    .parse(args.cardId ?? randomUUID())
  const subjectId = z
    .string()
    .nullable()
    .parse(args.subjectId ?? null)
  const subject = subjectId && project.mount ? await readSubject(project.mount, subjectId) : null
  if (subjectId && !subject) throw Error('找不到绑定的共享主体')
  motionTokens(subject, args.tokenOverrides)
  const params = mergeParams(validated.schema, args.params ?? {})
  const dir = await engine.output(project, 'motion-card'),
    dest = join(dir, 'template.html')
  try {
    await writeFile(dest, html, { flag: 'wx' })
    engine.db
      .prepare(
        'INSERT INTO studio_cards(projectId,cardId,html,htmlPath,templateId,subjectId,overrides,initialParams) VALUES (?,?,?,?,?,?,?,?)',
      )
      .run(
        project.id,
        cardId,
        html,
        dest,
        validated.schema.templateId,
        subjectId,
        JSON.stringify(args.tokenOverrides ?? {}),
        JSON.stringify(params),
      )
  } catch (error) {
    await rm(dir, { recursive: true, force: true })
    throw error
  }
  engine.changed(project.id)
  return { ...getCard(engine, project, cardId), warnings: validated.warnings }
}
export function patchCard(engine: Engine, project: ProjectAccess, cardId: string, input: unknown) {
  const card = getCard(engine, project, cardId)
  const patch = z.record(z.string(), z.unknown()).parse(input)
  const next = mergeParams(card.schema, patch, card.params)
  const keys = Object.keys(patch).sort()
  if (!keys.length) return card
  const pick = (values: typeof next) => Object.fromEntries(keys.map((key) => [key, paramValue(values, key)]))
  const from = pick(card.params),
    to = pick(next)
  engine.edits.pushEdit(project.id, {
    pathKey: cardPathPrefix + JSON.stringify(cardId) + ':' + JSON.stringify(keys),
    targetLabel: card.schema.title,
    timecodeLabel: '',
    fromValue: from,
    toValue: to,
    fromLabel: JSON.stringify(from),
    toLabel: JSON.stringify(to),
  })
  engine.changed(project.id)
  return getCard(engine, project, cardId)
}
export async function configuredCard(
  engine: Engine,
  project: ProjectAccess,
  cardId: string,
  bound: readonly string[],
  viewport: { width: number; height: number; fps: number; durationSec: number },
) {
  const card = getCard(engine, project, cardId),
    subjectId = card.boundSubjectId ?? bound[0]
  const subject = subjectId && project.mount ? await readSubject(project.mount, subjectId) : null
  return configureHtml(card.html, motionTokens(subject, card.tokenOverrides), card.params, viewport)
}
