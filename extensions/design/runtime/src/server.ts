// SPDX-License-Identifier: MPL-2.0
import { Server, type Tool } from '@modelcontextprotocol/server'
import { serveStdio } from '@modelcontextprotocol/server/stdio'
import { DesignError, DesignStore, fail, obj, str } from './store.js'

const dataRoot = process.env.PLUGIN_DATA ?? ''
const store = new DesignStore(dataRoot)

const text = { type: 'string' }
const texts = { type: 'array', items: text }
const items = { type: 'array', items: { type: 'object', additionalProperties: true } }
const numeric = { type: 'number' }

const tools: Tool[] = [
  {
    name: 'design_workspace',
    description: '管理 Design 扩展的项目、主体库、画板与意图式批注。',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [
            'list', 'openProject', 'createProject', 'toggleStar', 'deleteProject',
            'upsertArtboard', 'deleteArtboard', 'addIntentNote', 'clearIntentNotes',
            'createSubject', 'deleteSubject',
          ],
        },
        projectId: text,
        boardId: text,
        noteId: text,
        subjectId: text,
        name: text,
        kind: text,
        artifactKind: text,
        templateId: text,
        pathHint: text,
        summary: text,
        subjectIds: texts,
        title: text,
        viewport: text,
        stateName: text,
        elements: items,
        directEdits: numeric,
        elementId: text,
        elementLabel: text,
        verb: text,
        note: text,
        sourceHint: text,
        source: text,
        c1: text,
        c2: text,
      },
      required: ['action'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, openWorldHint: false },
  },
]

function dispatch(raw: unknown) {
  const input = obj(raw)
  const action = str(input, 'action')
  switch (action) {
    case 'list':
      return { ok: true, value: store.list() }
    case 'openProject':
      return { ok: true, value: store.openProject(str(input, 'projectId')) }
    case 'createProject': {
      const value = store.createProject(input)
      const listed = store.list()
      return {
        ok: true,
        value,
        quickActions: listed.quickActions,
        _hbsEvents: [{ topic: 'design.changed', revision: value.revision, payload: { projectId: value.projectId } }],
      }
    }
    case 'toggleStar': {
      const value = store.toggleStar(str(input, 'projectId'))
      const listed = store.list()
      return {
        ok: true,
        value,
        quickActions: listed.quickActions,
        _hbsEvents: [{ topic: 'design.changed', revision: value.revision, payload: { projectId: value.projectId } }],
      }
    }
    case 'deleteProject': {
      const value = store.deleteProject(str(input, 'projectId'))
      const listed = store.list()
      return {
        ok: true,
        value,
        quickActions: listed.quickActions,
        _hbsEvents: [{ topic: 'design.changed', revision: value.revision, payload: { projectId: value.projectId } }],
      }
    }
    case 'upsertArtboard': {
      const value = store.upsertArtboard(input)
      return {
        ok: true,
        value,
        _hbsEvents: [{ topic: 'design.changed', revision: value.revision, payload: { boardId: value.boardId } }],
      }
    }
    case 'deleteArtboard': {
      const value = store.deleteArtboard(str(input, 'projectId'), str(input, 'boardId'))
      return {
        ok: true,
        value,
        _hbsEvents: [{ topic: 'design.changed', revision: value.revision, payload: { boardId: value.boardId } }],
      }
    }
    case 'addIntentNote': {
      const value = store.addIntentNote(input)
      return {
        ok: true,
        value,
        _hbsEvents: [{ topic: 'design.changed', revision: value.revision, payload: { noteId: value.noteId } }],
      }
    }
    case 'clearIntentNotes': {
      const value = store.clearIntentNotes(str(input, 'projectId'), typeof input.noteId === 'string' ? input.noteId : undefined)
      return {
        ok: true,
        value,
        _hbsEvents: [{ topic: 'design.changed', revision: value.revision, payload: {} }],
      }
    }
    case 'createSubject': {
      const value = store.createSubject(input)
      return {
        ok: true,
        value,
        _hbsEvents: [{ topic: 'design.changed', revision: value.revision, payload: { subjectId: value.subjectId } }],
      }
    }
    case 'deleteSubject': {
      const value = store.deleteSubject(str(input, 'subjectId'))
      return {
        ok: true,
        value,
        _hbsEvents: [{ topic: 'design.changed', revision: value.revision, payload: { subjectId: value.subjectId } }],
      }
    }
    default:
      return fail('UNKNOWN_ACTION', `未知设计工作区操作 ${action}`)
  }
}

function makeServer() {
  const server = new Server({ name: 'hbs-design-service', version: '0.1.0' }, { capabilities: { tools: {} } })
  server.setRequestHandler('tools/list', async () => ({ tools, ttlMs: 300_000, cacheScope: 'private' }))
  server.setRequestHandler('tools/call', async request => {
    try {
      if (request.params.name !== 'design_workspace') fail('UNKNOWN_TOOL', '未知工具。')
      const result = dispatch(request.params.arguments ?? {})
      return { content: [{ type: 'text', text: JSON.stringify(result.value) }], structuredContent: result }
    } catch (error) {
      const code = error instanceof DesignError ? error.code : 'DESIGN_ERROR'
      const message = error instanceof Error ? error.message : '设计服务请求失败。'
      return { isError: false, content: [{ type: 'text', text: `${code} ${message}` }], structuredContent: { ok: false, error: { code, message } } }
    }
  })
  return server
}

const handle = serveStdio(makeServer, { legacy: 'serve', onerror: error => console.error(error.message) })
process.stdin.once('end', () => { void handle.close().finally(() => store.close()) })
