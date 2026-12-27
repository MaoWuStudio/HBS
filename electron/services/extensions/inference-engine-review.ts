// SPDX-License-Identifier: MPL-2.0
import { engineOptions, hash, object, publicRepo, revision, sha256, weightPath } from '../providers/local/engine-manifest'
import { configuredComponents, sourceIndex } from '../providers/local/model-source-analysis'
import { composeAdapter } from './inference-adapter-template'

type Document = { revision: string; untrustedDocument: string; sha256?: string }
type Snapshot = { revision: string; files: Map<string, Document> }
const invalid = (): never => { throw new Error('model_engine_invalid') }
const unread = (): never => { throw new Error('model_review_missing') }
const text = (s: unknown) => typeof s === 'string' && s.trim() ? s : invalid()
const symbols = (value: unknown) => {
  if (!Array.isArray(value) || !value.every((s): s is string => typeof s === 'string' && /^[a-zA-Z_]\w*$/u.test(s))) return invalid()
  return new Set(value)
}

/** Scoped to one tool binding. Only documents returned by the host enter the advisory index. */
export class EngineReview {
  private readonly snapshots = new Map<string, Snapshot>()
  private readonly attempts = new Set<string>()

  record(repository: string, file: string, github: boolean, doc: Document) {
    if (!revision(doc.revision) || !(github ? file === '@files' || file.endsWith('.py') : /\.(?:json|ya?ml|safetensors|md)$/iu.test(file))) return
    const key = (github ? 'git/' : 'hub/') + repository
    let snapshot = this.snapshots.get(key)
    if (snapshot?.revision !== doc.revision) {
      snapshot = { revision: doc.revision, files: new Map() }
      this.snapshots.set(key, snapshot)
    }
    snapshot.files.set(file, { ...doc, untrustedDocument: file.endsWith('.md') ? '' : doc.untrustedDocument })
  }

  private sources(row: Record<string, unknown>) {
    if (!publicRepo(row.repository) || row.github !== undefined && !publicRepo(row.github)) return invalid()
    const hub = this.snapshots.get('hub/' + row.repository)
    const git = row.github ? this.snapshots.get('git/' + row.github) : undefined
    if (hub && row.revision !== undefined && hub.revision !== row.revision) throw new Error('model_revision_changed')
    if (git && row.commit !== undefined && git.revision !== row.commit) throw new Error('model_source_changed')
    return { hub, git }
  }

  private index(row: Record<string, unknown>) {
    const { hub, git } = this.sources(row)
    const docs = new Map<string, string>()
    const code = new Map<string, string>()
    for (const [file, doc] of hub?.files ?? []) {
      if (!Array.isArray(row.files) || !file.endsWith('.safetensors') || row.files.includes(file)) docs.set('hub/' + file, doc.untrustedDocument)
    }
    for (const [file, doc] of git?.files ?? []) if (file.endsWith('.py')) code.set(file, doc.untrustedDocument)
    const graph = sourceIndex(code)
    const { choices, unresolved } = configuredComponents(docs, graph)
    const selected = new Map(Object.entries(object(row.modules ?? {})).map(([file, names]) => [file, symbols(names)]))
    const snippets = [row.setup, row.inference, row.prepareInput, row.adapter].filter(v => typeof v === 'string').join('\n')
    const { linked, missing } = graph.resolve(selected, snippets)
    const index = git?.files.get('@files')
    const paths: unknown = index && JSON.parse(index.untrustedDocument)
    const pending = [...new Set([...unresolved, ...missing, ...[...graph.imports.values()].flatMap(names => [...names.values()])])]
      .filter(file => !code.has(file) && (!Array.isArray(paths) || paths.includes(file)))
    return { hub, git, graph, choices, selected, linked, pending }
  }

  analyze(spec: unknown) {
    const row = object(spec)
    const { hub, git, graph, choices, linked, pending } = this.index(row)
    if (!hub && !git) return unread()
    return { revision: hub?.revision, commit: git?.revision,
      definitions: Object.fromEntries([...graph.symbols].map(([file, defs]) => [file, [...defs.keys()]])),
      components: Object.fromEntries([...choices].map(([key, { file, name, init }]) => [key, { file, name, init: JSON.parse(init) }])),
      suggestedModules: Object.fromEntries([...linked].map(([file, names]) => [file, [...names]])), pending,
      ...(row.template !== undefined && { preview: this.prepare(row) }),
    }
  }

  /** Existing full adapters remain valid. Templates expand only when explicitly selected. */
  prepare(spec: unknown): Record<string, unknown> {
    const row = object(spec)
    const { hub, git } = this.sources(row)
    const result = { ...row }
    if (hub) result.revision = hub.revision
    if (git) result.commit = git.revision
    if (row.template !== undefined) {
      if (row.adapter !== undefined || row.pipeline !== undefined || !Array.isArray(row.files) || !row.files.every(weightPath)) return invalid()
      const { sampleRate, kind } = engineOptions(row)
      const weights = row.files.filter(f => f.endsWith('.safetensors'))
      if (!weights.length || weights.some(file => !hash(hub?.files.get(file)?.sha256))) return unread()
      const { selected, graph, choices } = this.index(row)
      const sequential = row.template === 'sequential'
      let setup: string
      if (sequential) {
        if (weights.length !== 1 || !Array.isArray(row.components) || !row.components.length || row.setup !== undefined || row.inference !== undefined
          || new Set(row.components).size !== row.components.length || row.normalize !== undefined && (kind !== 'audio' || typeof row.normalize !== 'boolean')) return invalid()
        const lines = ['nets = {}']
        for (const key of row.components) {
          const component = choices.get(text(key)) ?? unread()
          const names = selected.get(component.file) ?? new Set<string>()
          selected.set(component.file, names.add(component.name))
          const prefix = JSON.stringify(key)
          lines.push('nets[' + prefix + '] = component(' + component.name + '(**json.loads(' + JSON.stringify(component.init) + ')), ' + prefix + ')')
        }
        setup = lines.join('\n')
      } else {
        if (row.template !== 'component' || row.components !== undefined || row.prepareInput !== undefined || row.normalize !== undefined) return invalid()
        setup = text(row.setup)
      }
      const body = text(sequential ? row.prepareInput : row.inference)
      const { linked } = graph.resolve(selected, setup + '\n' + body)
      result.adapter = composeAdapter(setup, body, row.files, kind === 'audio' ? sampleRate : undefined, sequential, row.normalize === true)
      if (kind === 'audio') result.audioOutput = 'samples'
      if (kind === 'video') result.videoOutput = 'frames'
      if (row.github) result.modules = Object.fromEntries([...linked].map(([file, names]) => [file, [...names]]))
      for (const key of ['template', 'components', 'setup', 'inference', 'prepareInput', 'normalize']) delete result[key]
    }
    if (typeof result.adapter === 'string' && (row.template !== undefined || result.checkGlobals === undefined)) result.checkGlobals = true
    if (result.github && result.modules) {
      const supplied = result.sourceDigests === undefined ? undefined : object(result.sourceDigests)
      const digests: [string, string][] = []
      for (const file of Object.keys(object(result.modules))) {
        const reviewed = git?.files.get(file)?.sha256
        if (reviewed && supplied && supplied[file] !== reviewed) throw new Error('model_source_changed')
        if (!reviewed && row.template !== undefined) return unread()
        if (reviewed) digests.push([file, reviewed])
      }
      if (digests.length) {
        if (digests.length !== Object.keys(object(result.modules)).length && !supplied) return unread()
        result.sourceDigests = { ...supplied, ...Object.fromEntries(digests) }
      }
    }
    return result
  }

  claimTrial(spec: Record<string, unknown>) {
    // Top-level key order has no meaning. Module order and array order can affect execution.
    const key = sha256(JSON.stringify(Object.keys(spec).sort().map(k => [k, spec[k]])))
    if (this.attempts.has(key)) throw new Error('model_trial_duplicate')
    this.attempts.add(key)
  }
}
