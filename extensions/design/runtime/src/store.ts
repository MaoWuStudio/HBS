// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite'

export type ArtifactKind = 'ui' | 'img' | 'vid' | 'pres'
export type SubjectKind = 'ds' | 'char' | 'brand'
export type ProjectKind = 'draft' | 'adopted'
export type IntentVerb = 'move' | 'change' | 'add' | 'delete' | 'note'

export interface DesignTemplate {
  id: string
  kind: ArtifactKind
  name: string
  desc: string
}

export interface DesignSubject {
  id: string
  kind: SubjectKind
  name: string
  source: string
  c1: string
  c2: string
  summary: string
  updatedAt: number
}

export interface ArtboardElement {
  id: string
  label: string
  role: string
  tokenBg: string
  tokenText: string
  radius: number
  padding: number
  text: string
  sourceHint: string
}

export interface DesignArtboard {
  id: string
  projectId: string
  title: string
  viewport: string
  stateName: string
  elements: ArtboardElement[]
  directEdits: number
  updatedAt: number
}

export interface IntentNote {
  id: string
  projectId: string
  seq: number
  boardId: string
  elementId: string
  elementLabel: string
  verb: IntentVerb
  note: string
  sourceHint: string
  createdAt: number
}

export interface DesignProject {
  id: string
  name: string
  kind: ProjectKind
  artifactKind: ArtifactKind
  templateId: string
  pathHint: string
  summary: string
  subjectIds: string[]
  starred: boolean
  updatedAt: number
}

export class DesignError extends Error {
  constructor(readonly code: string, message: string) {
    super(message)
  }
}

export function fail(code: string, message: string): never {
  throw new DesignError(code, message)
}

export function obj(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail('INVALID_INPUT', '需要对象参数。')
  return raw as Record<string, unknown>
}

export function str(input: Record<string, unknown>, key: string, allowEmpty = false): string {
  const val = input[key]
  if (typeof val !== 'string' || (!allowEmpty && !val.trim())) fail('INVALID_INPUT', `无效文本字段 ${key}`)
  return val
}

export const DESIGN_TEMPLATES: DesignTemplate[] = [
  { id: 'ui-blank', kind: 'ui', name: '空白画板', desc: '从零开始编排界面层级与设计令牌' },
  { id: 'ui-desktop', kind: 'ui', name: '桌面工作面', desc: '三栏工作台、可折叠列表与浮岛画布' },
  { id: 'ui-mobile', kind: 'ui', name: '移动应用', desc: '390×844 竖屏应用壳与轻量化导航' },
  { id: 'ui-components', kind: 'ui', name: '组件与多状态', desc: '默认、悬停、空态与加载态对照画板' },
  { id: 'ui-extension', kind: 'ui', name: '扩展插件面', desc: 'frameless 工作面与四主题令牌映射' },
  { id: 'ui-device-shell', kind: 'ui', name: '设备外壳皮肤', desc: 'iOS / Android / Win / macOS 外壳组件' },
  { id: 'img-icons', kind: 'img', name: '图标与徽标', desc: '线性功能图标与品牌单色标识' },
  { id: 'img-empty', kind: 'img', name: '空状态插画', desc: '克制低饱和插画与主题适配' },
  { id: 'vid-motion', kind: 'vid', name: '交互动效预演', desc: '面板展开、浮岛淡出与切换节奏' },
  { id: 'pres-spec', kind: 'pres', name: '设计规范文档', desc: '令牌表、组件边界与交互状态说明' },
  { id: 'pres-deck', kind: 'pres', name: '演示画板', desc: '多屏对比与评审演示流程' },
]

function defaultElements(boardTitle: string): ArtboardElement[] {
  return [
    {
      id: 'el-topbar',
      label: '顶栏导航条',
      role: 'header',
      tokenBg: 'var(--surface-1)',
      tokenText: 'var(--text-primary)',
      radius: 10,
      padding: 12,
      text: `${boardTitle} · 商店 / 仓库 / 创作`,
      sourceHint: 'ui/src/hubView.ts:242',
    },
    {
      id: 'el-hero',
      label: '主内容卡片',
      role: 'card',
      tokenBg: 'var(--surface-2)',
      tokenText: 'var(--text-primary)',
      radius: 12,
      padding: 16,
      text: '低噪音信息层级，四主题语义令牌直通',
      sourceHint: 'ui/src/hubView.ts:340',
    },
    {
      id: 'el-action',
      label: '主操作按钮',
      role: 'button',
      tokenBg: 'var(--accent)',
      tokenText: 'var(--accent-contrast)',
      radius: 8,
      padding: 10,
      text: '进入创作工作台',
      sourceHint: 'ui/src/hubView.ts:448',
    },
  ]
}

export class DesignStore {
  readonly db: DatabaseSync

  constructor(root: string) {
    if (!root || !path.isAbsolute(root)) fail('STORAGE_INVALID', '需要宿主提供的绝对 PLUGIN_DATA 目录。')
    mkdirSync(root, { recursive: true })
    if (!lstatSync(root).isDirectory() || lstatSync(root).isSymbolicLink()) fail('STORAGE_INVALID', '无效存储目录。')
    const file = path.join(root, 'design.db')
    if (existsSync(file) && (lstatSync(file).isSymbolicLink() || !lstatSync(file).isFile())) fail('STORAGE_INVALID', '无效数据库路径。')
    this.db = new DatabaseSync(file)
    this.db.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL')
    this.migrate()
  }

  close(): void {
    this.db.close()
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS subjects(
        id TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL, source TEXT NOT NULL,
        c1 TEXT NOT NULL, c2 TEXT NOT NULL, summary TEXT NOT NULL, updatedAt INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS projects(
        id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL, artifactKind TEXT NOT NULL,
        templateId TEXT NOT NULL, pathHint TEXT NOT NULL, summary TEXT NOT NULL,
        subjectIds TEXT NOT NULL, starred INTEGER NOT NULL DEFAULT 0, updatedAt INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS artboards(
        id TEXT PRIMARY KEY, projectId TEXT NOT NULL REFERENCES projects ON DELETE CASCADE,
        title TEXT NOT NULL, viewport TEXT NOT NULL, stateName TEXT NOT NULL,
        elements TEXT NOT NULL, directEdits INTEGER NOT NULL DEFAULT 0, updatedAt INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS intent_notes(
        id TEXT PRIMARY KEY, projectId TEXT NOT NULL REFERENCES projects ON DELETE CASCADE,
        seq INTEGER NOT NULL, boardId TEXT NOT NULL, elementId TEXT NOT NULL, elementLabel TEXT NOT NULL,
        verb TEXT NOT NULL, note TEXT NOT NULL, sourceHint TEXT NOT NULL, createdAt INTEGER NOT NULL
      );
    `)
    const seeded = this.db.prepare("SELECT value FROM meta WHERE key='seeded'").get()
    if (seeded) return
    const now = Date.now()
    const insertSubj = this.db.prepare('INSERT OR IGNORE INTO subjects VALUES (?,?,?,?,?,?,?,?)')
    insertSubj.run('hbs-ds', 'ds', '鸿宝书 Design System', '内置语义令牌', '#B0542F', '#F8F7F4', '四主题暖灰纸石底与陶土强调色语义体系。', now)
    insertSubj.run('paper-ds', 'ds', '纸墨阅读主题', '内置主题预设', '#B86335', '#F5F0E6', '长时间阅读与叙事场景的低疲劳纸感配色。', now)
    insertSubj.run('hbs-brand', 'brand', '鸿宝书品牌标识', '品牌资产包', '#B0542F', '#211F1C', '明暗两套单色与标准工作台徽标规范。', now)
    insertSubj.run('default-char', 'char', '通用角色设定卡', '主体模板', '#4A6FA5', '#EDF2F7', '用于角色立绘、头像与设定卡的一致性参照。', now)

    const p1 = 'proj-workbench-redesign'
    const p2 = 'proj-device-shell-kit'
    const insertProj = this.db.prepare('INSERT OR IGNORE INTO projects VALUES (?,?,?,?,?,?,?,?,?,?)')
    insertProj.run(p1, '扩展工作面重设计', 'draft', 'ui', 'ui-desktop', 'drafts/workbench-redesign', '商店 · 仓库 · 创作与低噪音浮岛画布探索', JSON.stringify(['hbs-ds']), 1, now)
    insertProj.run(p2, '多系统设备外壳组件集', 'draft', 'ui', 'ui-device-shell', 'drafts/device-shell-kit', 'iOS / Android / Windows / macOS 外壳与槽位皮肤', JSON.stringify(['hbs-ds', 'paper-ds']), 0, now - 60000)

    const insertBoard = this.db.prepare('INSERT OR IGNORE INTO artboards VALUES (?,?,?,?,?,?,?,?)')
    insertBoard.run('board-hub', p1, '一级入口 · 商店与仓库', '1280×800', '默认', JSON.stringify(defaultElements('一级入口')), 0, now)
    insertBoard.run('board-studio', p1, '创作工作台 · 浮岛预览', '1280×800', '默认', JSON.stringify(defaultElements('创作工作台')), 0, now)
    insertBoard.run('board-shell-ios', p2, 'iOS 悬浮设备壳', '390×844', '默认', JSON.stringify(defaultElements('iOS 外壳')), 0, now)
    this.db.prepare("INSERT OR REPLACE INTO meta VALUES ('seeded','1')").run()
    this.db.prepare("INSERT OR REPLACE INTO meta VALUES ('revision','1')").run()
  }

  private bumpRevision(): number {
    const cur = Number(this.db.prepare("SELECT value FROM meta WHERE key='revision'").get()?.value ?? 0) + 1
    this.db.prepare("INSERT OR REPLACE INTO meta VALUES ('revision',?)").run(String(cur))
    return cur
  }

  private parseProject(r: Record<string, SQLOutputValue>): DesignProject {
    return {
      id: String(r.id),
      name: String(r.name),
      kind: (r.kind === 'adopted' ? 'adopted' : 'draft'),
      artifactKind: (['ui', 'img', 'vid', 'pres'].includes(String(r.artifactKind)) ? String(r.artifactKind) : 'ui') as ArtifactKind,
      templateId: String(r.templateId),
      pathHint: String(r.pathHint),
      summary: String(r.summary),
      subjectIds: JSON.parse(String(r.subjectIds)) as string[],
      starred: Number(r.starred) === 1,
      updatedAt: Number(r.updatedAt),
    }
  }

  private parseArtboard(r: Record<string, SQLOutputValue>): DesignArtboard {
    return {
      id: String(r.id),
      projectId: String(r.projectId),
      title: String(r.title),
      viewport: String(r.viewport),
      stateName: String(r.stateName),
      elements: JSON.parse(String(r.elements)) as ArtboardElement[],
      directEdits: Number(r.directEdits),
      updatedAt: Number(r.updatedAt),
    }
  }

  private parseNote(r: Record<string, SQLOutputValue>): IntentNote {
    return {
      id: String(r.id),
      projectId: String(r.projectId),
      seq: Number(r.seq),
      boardId: String(r.boardId),
      elementId: String(r.elementId),
      elementLabel: String(r.elementLabel),
      verb: String(r.verb) as IntentVerb,
      note: String(r.note),
      sourceHint: String(r.sourceHint),
      createdAt: Number(r.createdAt),
    }
  }

  list() {
    const projects = this.db.prepare('SELECT * FROM projects ORDER BY starred DESC, updatedAt DESC').all().map(r => this.parseProject(r))
    const subjects = this.db.prepare('SELECT * FROM subjects ORDER BY updatedAt DESC').all().map(r => ({
      id: String(r.id),
      kind: String(r.kind) as SubjectKind,
      name: String(r.name),
      source: String(r.source),
      c1: String(r.c1),
      c2: String(r.c2),
      summary: String(r.summary),
      updatedAt: Number(r.updatedAt),
    }))
    const quickActions = [
      ...projects.slice(0, 4).map(p => ({
        id: 'proj-' + p.id,
        label: p.name,
        command: { type: 'open-app', appId: 'studio', params: { view: 'project', projectId: p.id } },
      })),
      { id: 'home', label: '设计首页', command: { type: 'open-app', appId: 'studio', params: { view: 'home' } } },
      { id: 'subjects', label: '主体库', command: { type: 'open-app', appId: 'studio', params: { view: 'home', tab: 'subj' } } },
    ]
    return { projects, subjects, templates: DESIGN_TEMPLATES, quickActions }
  }

  openProject(projectId: string) {
    const row = this.db.prepare('SELECT * FROM projects WHERE id=?').get(projectId)
    if (!row) fail('NOT_FOUND', '设计项目不存在。')
    const project = this.parseProject(row)
    const artboards = this.db.prepare('SELECT * FROM artboards WHERE projectId=? ORDER BY updatedAt ASC').all(projectId).map(r => this.parseArtboard(r))
    const intentNotes = this.db.prepare('SELECT * FROM intent_notes WHERE projectId=? ORDER BY seq ASC').all(projectId).map(r => this.parseNote(r))
    return { project, artboards, intentNotes }
  }

  createProject(input: Record<string, unknown>) {
    const name = str(input, 'name')
    const kind: ProjectKind = input.kind === 'adopted' ? 'adopted' : 'draft'
    const artifactKind: ArtifactKind = (['ui', 'img', 'vid', 'pres'].includes(String(input.artifactKind)) ? String(input.artifactKind) : 'ui') as ArtifactKind
    const templateId = typeof input.templateId === 'string' && input.templateId.trim() ? input.templateId : 'ui-blank'
    const summary = typeof input.summary === 'string' && input.summary.trim() ? input.summary.trim() : '从设计首页创建的新项目'
    const subjectIds = Array.isArray(input.subjectIds) ? input.subjectIds.filter((s): s is string => typeof s === 'string') : ['hbs-ds']
    const id = 'proj-' + randomUUID().slice(0, 8)
    const now = Date.now()
    const pathHint = kind === 'adopted' ? (typeof input.pathHint === 'string' && input.pathHint.trim() ? input.pathHint.trim() : `workspace/${id}`) : `drafts/${id}`
    this.db.prepare('INSERT INTO projects VALUES (?,?,?,?,?,?,?,?,0,?)').run(
      id, name, kind, artifactKind, templateId, pathHint, summary, JSON.stringify(subjectIds), now,
    )
    const boardId = 'board-' + randomUUID().slice(0, 6)
    const viewport = templateId === 'ui-mobile' || templateId === 'ui-device-shell' ? '390×844' : '1280×800'
    this.db.prepare('INSERT INTO artboards VALUES (?,?,?,?,?,?,0,?)').run(
      boardId, id, `${name} · 首屏`, viewport, '默认', JSON.stringify(defaultElements(name)), now,
    )
    const revision = this.bumpRevision()
    return { projectId: id, revision, ...this.openProject(id) }
  }

  toggleStar(projectId: string) {
    const row = this.db.prepare('SELECT starred FROM projects WHERE id=?').get(projectId)
    if (!row) fail('NOT_FOUND', '设计项目不存在。')
    const next = Number(row.starred) === 1 ? 0 : 1
    this.db.prepare('UPDATE projects SET starred=?, updatedAt=? WHERE id=?').run(next, Date.now(), projectId)
    return { projectId, starred: next === 1, revision: this.bumpRevision() }
  }

  deleteProject(projectId: string) {
    const row = this.db.prepare('SELECT id FROM projects WHERE id=?').get(projectId)
    if (!row) fail('NOT_FOUND', '设计项目不存在。')
    this.db.prepare('DELETE FROM projects WHERE id=?').run(projectId)
    return { projectId, deleted: true, revision: this.bumpRevision() }
  }

  upsertArtboard(input: Record<string, unknown>) {
    const projectId = str(input, 'projectId')
    if (!this.db.prepare('SELECT id FROM projects WHERE id=?').get(projectId)) fail('NOT_FOUND', '设计项目不存在。')
    const id = typeof input.boardId === 'string' && input.boardId.trim() ? input.boardId : 'board-' + randomUUID().slice(0, 6)
    const title = str(input, 'title')
    const viewport = typeof input.viewport === 'string' && input.viewport.trim() ? input.viewport : '1280×800'
    const stateName = typeof input.stateName === 'string' && input.stateName.trim() ? input.stateName : '默认'
    const elements = Array.isArray(input.elements) ? input.elements : defaultElements(title)
    const directEdits = typeof input.directEdits === 'number' && Number.isFinite(input.directEdits) ? Math.max(0, Math.round(input.directEdits)) : 0
    const now = Date.now()
    this.db.prepare(`INSERT INTO artboards(id,projectId,title,viewport,stateName,elements,directEdits,updatedAt) VALUES (?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET title=excluded.title,viewport=excluded.viewport,stateName=excluded.stateName,elements=excluded.elements,directEdits=excluded.directEdits,updatedAt=excluded.updatedAt`).run(
      id, projectId, title, viewport, stateName, JSON.stringify(elements), directEdits, now,
    )
    this.db.prepare('UPDATE projects SET updatedAt=? WHERE id=?').run(now, projectId)
    return { boardId: id, revision: this.bumpRevision(), ...this.openProject(projectId) }
  }

  deleteArtboard(projectId: string, boardId: string) {
    this.db.prepare('DELETE FROM artboards WHERE projectId=? AND id=?').run(projectId, boardId)
    return { boardId, deleted: true, revision: this.bumpRevision(), ...this.openProject(projectId) }
  }

  addIntentNote(input: Record<string, unknown>) {
    const projectId = str(input, 'projectId')
    if (!this.db.prepare('SELECT id FROM projects WHERE id=?').get(projectId)) fail('NOT_FOUND', '设计项目不存在。')
    const boardId = str(input, 'boardId')
    const elementId = str(input, 'elementId')
    const elementLabel = str(input, 'elementLabel')
    const verbRaw = str(input, 'verb')
    const verb: IntentVerb = (['move', 'change', 'add', 'delete', 'note'].includes(verbRaw) ? verbRaw : 'note') as IntentVerb
    const note = str(input, 'note', true)
    const sourceHint = typeof input.sourceHint === 'string' ? input.sourceHint : ''
    const maxSeq = Number(this.db.prepare('SELECT COALESCE(MAX(seq),0) AS m FROM intent_notes WHERE projectId=?').get(projectId)?.m ?? 0)
    const id = 'note-' + randomUUID().slice(0, 6)
    const seq = maxSeq + 1
    const now = Date.now()
    this.db.prepare('INSERT INTO intent_notes VALUES (?,?,?,?,?,?,?,?,?,?)').run(
      id, projectId, seq, boardId, elementId, elementLabel, verb, note, sourceHint, now,
    )
    return { noteId: id, seq, revision: this.bumpRevision(), ...this.openProject(projectId) }
  }

  clearIntentNotes(projectId: string, noteId?: string) {
    if (noteId) this.db.prepare('DELETE FROM intent_notes WHERE projectId=? AND id=?').run(projectId, noteId)
    else this.db.prepare('DELETE FROM intent_notes WHERE projectId=?').run(projectId)
    return { revision: this.bumpRevision(), ...this.openProject(projectId) }
  }

  createSubject(input: Record<string, unknown>) {
    const name = str(input, 'name')
    const kind: SubjectKind = (['ds', 'char', 'brand'].includes(String(input.kind)) ? String(input.kind) : 'ds') as SubjectKind
    const source = typeof input.source === 'string' && input.source.trim() ? input.source.trim() : '自定义主体包'
    const c1 = typeof input.c1 === 'string' && /^#[0-9a-fA-F]{6}$/u.test(input.c1) ? input.c1 : '#B0542F'
    const c2 = typeof input.c2 === 'string' && /^#[0-9a-fA-F]{6}$/u.test(input.c2) ? input.c2 : '#F8F7F4'
    const summary = typeof input.summary === 'string' ? input.summary.trim() : ''
    const id = 'subj-' + randomUUID().slice(0, 6)
    this.db.prepare('INSERT INTO subjects VALUES (?,?,?,?,?,?,?,?)').run(id, kind, name, source, c1, c2, summary, Date.now())
    return { subjectId: id, revision: this.bumpRevision(), ...this.list() }
  }

  deleteSubject(subjectId: string) {
    this.db.prepare('DELETE FROM subjects WHERE id=?').run(subjectId)
    return { subjectId, deleted: true, revision: this.bumpRevision(), ...this.list() }
  }
}
