// SPDX-License-Identifier: MPL-2.0
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { RendererApiProviderConfig } from '@shared/contracts/providerConfig'
import {
  buildProviderApiKeyMutations,
  canSaveProviderApiKeyChanges,
  createApiKeyDraft,
  ensureApiKeys,
  getPersistableApiKeys,
  isUsableApiKeyDraft,
  normalizeApiKeyDrafts,
  type ApiKeyDraft,
} from './components/apiConfigCredentialDrafts'
import { createConfigurationReadCache, subscribeConfigurationRevision } from './configurationReadCache'
import { getMarkdownDocumentEditBlocks, replaceMarkdownDocumentBlock } from './prototypeDocumentModel'

describe('API provider credential drafts', () => {
  function configuredKey(overrides: Partial<ApiKeyDraft> = {}): ApiKeyDraft {
    return {
      id: 'stored-key',
      name: 'Stored key',
      apiKey: '',
      configured: true,
      enabled: true,
      ...overrides,
    }
  }

  it('hydrates only configured metadata and never invents a Renderer secret', () => {
    const projected: RendererApiProviderConfig = {
      apiKeys: [{
        id: 'key-1',
        name: 'Primary',
        configured: true,
        enabled: true,
        lastStatus: 'ok',
      }],
      activeApiKeyId: 'key-1',
      legacyContextWindowOverridesPresent: false,
    }

    expect(normalizeApiKeyDrafts(projected, 'openai', 'OpenAI')).toEqual([{
      id: 'key-1',
      name: 'Primary',
      apiKey: '',
      configured: true,
      enabled: true,
      createdAt: undefined,
      updatedAt: undefined,
      lastStatus: 'ok',
      note: undefined,
    }])
  })

  it('preserves an untouched stored key and replaces it only when a new value was typed', () => {
    expect(buildProviderApiKeyMutations([configuredKey()])).toEqual([{
      action: 'preserve',
      id: 'stored-key',
      name: 'Stored key',
      enabled: true,
    }])

    expect(buildProviderApiKeyMutations([configuredKey({ apiKey: 'replacement-secret' })]))
      .toEqual([{
        action: 'replace',
        id: 'stored-key',
        name: 'Stored key',
        enabled: true,
        apiKey: 'replacement-secret',
      }])
  })

  it('drops an empty unsaved draft but retains configured keys with blank replacement input', () => {
    const newKey = createApiKeyDraft('openai', 'OpenAI', 1)
    expect(getPersistableApiKeys([configuredKey(), newKey])).toEqual([configuredKey()])

    newKey.apiKey = '  new-secret  '
    expect(getPersistableApiKeys([configuredKey(), newKey])).toEqual([
      configuredKey(),
      expect.objectContaining({ id: newKey.id, apiKey: 'new-secret', configured: false }),
    ])
  })

  it('allows saving an explicit final-key deletion while keeping test eligibility false', () => {
    const emptyDraft = createApiKeyDraft('openai', 'OpenAI', 1)
    const disabledStoredKey = configuredKey({ enabled: false })
    expect(isUsableApiKeyDraft(emptyDraft)).toBe(false)
    expect(canSaveProviderApiKeyChanges([emptyDraft], [])).toBe(false)
    expect(canSaveProviderApiKeyChanges([emptyDraft], ['stored-key'])).toBe(true)
    expect(isUsableApiKeyDraft(disabledStoredKey)).toBe(false)
    expect(canSaveProviderApiKeyChanges([disabledStoredKey], [])).toBe(true)
  })

  it('does not reuse a deleted deterministic key ID for the replacement placeholder', () => {
    const deletedId = 'local-openai-default-1'
    const [replacementDraft] = ensureApiKeys([], 'openai', 'OpenAI')

    expect(replacementDraft.id).not.toBe(deletedId)
    replacementDraft.apiKey = 'replacement-secret'
    expect(buildProviderApiKeyMutations([replacementDraft])).toEqual([
      expect.objectContaining({
        action: 'replace',
        id: replacementDraft.id,
        apiKey: 'replacement-secret',
      }),
    ])
  })

  it('projects per-credential endpoints and emits baseUrl null only when clearing a saved endpoint', () => {
    const projected: RendererApiProviderConfig = {
      apiKeys: [
        {
          id: 'vertex-sa',
          name: 'Vertex JSON',
          configured: true,
          enabled: true,
          baseUrl: 'https://aiplatform.googleapis.com/v1/projects/proj-a/locations/global/endpoints/openapi',
          serviceAccountProjectId: 'proj-a',
        },
        {
          id: 'damaged-key',
          name: 'Damaged',
          configured: true,
          enabled: true,
          baseUrlUnavailable: true,
        },
      ],
      legacyContextWindowOverridesPresent: false,
    }

    const drafts = normalizeApiKeyDrafts(projected, 'google-vertex', 'Vertex AI')
    expect(drafts).toEqual([
      expect.objectContaining({
        id: 'vertex-sa',
        baseUrl: 'https://aiplatform.googleapis.com/v1/projects/proj-a/locations/global/endpoints/openapi',
        hadBaseUrl: true,
        serviceAccountProjectId: 'proj-a',
      }),
      expect.objectContaining({
        id: 'damaged-key',
        baseUrlUnavailable: true,
        hadBaseUrl: true,
      }),
    ])

    expect(buildProviderApiKeyMutations([drafts[0]])).toEqual([{
      action: 'preserve',
      id: 'vertex-sa',
      name: 'Vertex JSON',
      enabled: true,
      baseUrl: 'https://aiplatform.googleapis.com/v1/projects/proj-a/locations/global/endpoints/openapi',
    }])

    const cleared = { ...drafts[0], baseUrl: '   ' }
    expect(buildProviderApiKeyMutations(getPersistableApiKeys([cleared]))).toEqual([{
      action: 'preserve',
      id: 'vertex-sa',
      name: 'Vertex JSON',
      enabled: true,
      baseUrl: null,
    }])

    expect(buildProviderApiKeyMutations([drafts[1]])).toEqual([{
      action: 'preserve',
      id: 'damaged-key',
      name: 'Damaged',
      enabled: true,
    }])
  })
})

describe('configurationReadCache', () => {
  function connect() {
    let changed = () => {}
    vi.stubGlobal('window', {
      workbench: {
        onAgentConfigurationChanged: (callback: () => void) => { changed = callback },
      },
    })
    return () => changed()
  }

  afterEach(() => vi.unstubAllGlobals())

  it('shares cold reads and retains a stale snapshot across unmounted configuration changes', async () => {
    const changed = connect()
    const cache = createConfigurationReadCache<number>()
    const load = vi.fn().mockResolvedValueOnce(1).mockResolvedValueOnce(2)
    const notify = vi.fn()
    const unsubscribe = subscribeConfigurationRevision(notify)
    await expect(Promise.all([cache.read('global', load), cache.read('global', load)])).resolves.toEqual([1, 1])
    expect(await cache.read('global', load)).toBe(1)
    expect(load).toHaveBeenCalledTimes(1)
    unsubscribe()
    changed()
    expect(notify).not.toHaveBeenCalled()
    expect(cache.peek('global')).toBe(1)
    expect(await cache.read('global', load)).toBe(2)
    expect(load).toHaveBeenCalledTimes(2)
  })

  it('keeps later writes when old reads settle and retries failed revalidation', async () => {
    connect()
    const cache = createConfigurationReadCache<string>()
    let resolve!: (value: string) => void
    const old = cache.read('workspace-a', () => new Promise<string>(done => { resolve = done }))
    await Promise.resolve()
    cache.write('workspace-a', 'saved')
    resolve('obsolete')
    await expect(old).resolves.toBe('saved')
    expect(cache.peek('workspace-a')).toBe('saved')
    cache.invalidate('workspace-a')
    await expect(cache.read('workspace-a', async () => { throw new Error('offline') })).rejects.toThrow('offline')
    expect(cache.peek('workspace-a')).toBe('saved')
    expect(await cache.read('workspace-a', async () => 'refreshed')).toBe('refreshed')
    expect(cache.peek('workspace-b')).toBeUndefined()
    connect()
    expect(cache.peek('workspace-a')).toBeUndefined()
  })

  it('delivers the new configuration when an older request settles during revalidation', async () => {
    const changed = connect()
    const cache = createConfigurationReadCache<string>()
    let rejectOld!: (reason: Error) => void
    let resolveNew!: (value: string) => void
    const old = cache.read('config', () => new Promise<string>((_, reject) => { rejectOld = reject }))
    changed()
    const fresh = cache.read('config', () => new Promise<string>(resolve => { resolveNew = resolve }))
    await Promise.resolve()
    rejectOld(new Error('old request failed'))
    const both = Promise.all([old, fresh])
    await Promise.resolve()
    resolveNew('updated')
    await expect(both).resolves.toEqual(['updated', 'updated'])
    expect(cache.peek('config')).toBe('updated')
  })

  it('uses the newer error even when a superseded read finishes after the failed refresh', async () => {
    connect()
    const cache = createConfigurationReadCache<string>()
    let complete!: (value: string) => void
    const late = cache.read('profile', () => new Promise<string>(resolve => { complete = resolve }))
    await Promise.resolve()
    cache.invalidate('profile')
    const unavailable = new Error('profile unavailable')
    await expect(cache.read('profile', async () => { throw unavailable })).rejects.toBe(unavailable)
    complete('old profile')
    await expect(late).rejects.toBe(unavailable)
    expect(await cache.read('profile', async () => 'recovered')).toBe('recovered')
  })
})

describe('Markdown source block editing', () => {
  it.each([
    ['python', '```python\nfrom docx.oxml import OxmlElement\n\n# comment\n- literal code\n> literal code\n\tprint("ok")\n```'],
    ['text', '```text\n**literal text**\n\nsecond line\n```'],
    [undefined, '```\n# literal heading\n```'],
    ['unknown-language', '~~~unknown-language\n# literal heading\n\n- literal list\n~~~'],
    ['python', '````python\n```\n# nested fence source\n````'],
    ['python', '```python\n# unclosed fence\n\n\tprint("ok")'],
  ])('keeps the complete %s code source in one editable block', (language, source) => {
    const blocks = getMarkdownDocumentEditBlocks(source)
    expect(blocks).toHaveLength(1)
    expect(blocks[0]).toMatchObject({ kind: 'code', start: 0, end: source.length })
    expect(blocks[0].language).toBe(language)
    expect(source.slice(blocks[0].start, blocks[0].end)).toBe(source)
  })

  it('locates original CRLF and tab source without changing neighboring whitespace', () => {
    const prefix = '\r\n# 标题\r\n\r\n'
    const code = '```python\r\n\tprint("before")\r\n\r\n# literal comment\r\n```'
    const suffix = '\r\n\r\n:::unknown {keep="原文"}\r\ntrailing  \r\n'
    const source = prefix + code + suffix
    const blocks = getMarkdownDocumentEditBlocks(source)
    const codeBlock = blocks.find((block) => block.kind === 'code')!
    expect(source.slice(codeBlock.start, codeBlock.end)).toBe(code)
    const edited = code.replace('before', 'after')
    const result = replaceMarkdownDocumentBlock(source, codeBlock, edited.replace(/\r\n/gu, '\n'))
    expect(result).toBe(prefix + edited + suffix)
    const nextBlock = getMarkdownDocumentEditBlocks(result).find((block) => block.kind === 'code')!
    expect(result.slice(nextBlock.start, nextBlock.end)).toBe(edited)
  })

  it('keeps normalized textarea no-ops and single character edits faithful to mixed original line endings', () => {
    const prefix = '# Heading\r\n\r\n'
    const code = '```python\r\n\tprint("before")\n# comment\r\n\r\nlast = True\r```'
    const suffix = '\n\n:::unknown {keep="原文"}\r\n'
    const source = prefix + code + suffix
    const codeBlock = getMarkdownDocumentEditBlocks(source).find((block) => block.kind === 'code')!
    const normalized = code.replace(/\r\n?/gu, '\n')
    expect(replaceMarkdownDocumentBlock(source, codeBlock, normalized)).toBe(source)
    expect(replaceMarkdownDocumentBlock(source, codeBlock, normalized.replace('before', 'Before')))
      .toBe(prefix + code.replace('before', 'Before') + suffix)
  })

  it('uses the fragment line ending for inserted lines while preserving existing mixed suffixes', () => {
    const code = '```python\r\nx = 1\n# retained\r\n```'
    const source = 'Before\n\n' + code + '\r\n\r\nAfter'
    const codeBlock = getMarkdownDocumentEditBlocks(source).find((block) => block.kind === 'code')!
    const edited = code.replace(/\r\n/gu, '\n').replace('x = 1', 'x = 1\n\ty = 2')
    expect(replaceMarkdownDocumentBlock(source, codeBlock, edited))
      .toBe('Before\n\n' + code.replace('x = 1\n', 'x = 1\n\ty = 2\r\n') + '\r\n\r\nAfter')
  })

  it('inherits document line endings when adding multiple lines to a single-line block', () => {
    const source = '# Heading\r\n\r\nBody\r\n\r\nAfter'
    const block = getMarkdownDocumentEditBlocks(source)[1]
    expect(replaceMarkdownDocumentBlock(source, block, 'Body\nMore')).toBe(source.replace('Body', 'Body\r\nMore'))
    expect(replaceMarkdownDocumentBlock(source, block, '')).toBe(source.replace('Body', ''))
  })

  it('uses complete Markdown structures instead of treating their inner lines as prose blocks', () => {
    const structures = [
      '# **标题**',
      '> 引用\n>\n> ```text\n> # literal code\n> ```',
      '3. first\n   - [x] nested\n4. second',
      '| A | B |\n| --- | --- |\n| `x` | **y** |',
      '[^source]: Footnote\n\n    More detail',
      '<details>\n<summary>原始 HTML</summary>\ncontent\n</details>',
    ]
    const source = structures.join('\n\n')
    const blocks = getMarkdownDocumentEditBlocks(source)
    expect(blocks.map((block) => block.kind)).toEqual(['heading', 'blockquote', 'list', 'table', 'footnoteDefinition', 'html'])
    expect(blocks.map((block) => source.slice(block.start, block.end))).toEqual(structures)
  })

  it.each(['', '\r\n \t\r\n'])('keeps an empty document editable without introducing syntax', (source) => {
    expect(getMarkdownDocumentEditBlocks(source)).toEqual([{ start: 0, end: source.length, kind: 'paragraph' }])
  })
})
