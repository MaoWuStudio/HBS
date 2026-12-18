// SPDX-License-Identifier: MPL-2.0
import {
  mkdirSync,
  mkdtempSync,
  promises as fsPromises,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { assessMcpAssetEligibility } from '@shared/assets/mcpAssetEligibility'
import type { McpServerAsset } from '@shared/assets/assetContracts'
import {
  scanFileAssets,
  scanFileAssetsInBackground,
  scanSelectedToolPresets,
  type AssetScannerOptions,
  type AssetScannerRestrictedReadAuthority,
} from './asset-scanner'
import { releaseSelectedToolPresetVersions } from './selected-tool-preset-cache'
import { createMainOwnedWorkspaceAssetScanLease } from './workspace-asset-scan-authority'

describe('skill presentation at the asset file boundary', () => {
  const parent = path.resolve('.tmp/test-artifacts')
  const roots: string[] = []

  afterEach(async () => {
    vi.restoreAllMocks()
    for (const root of roots.splice(0)) {
      if (!root.startsWith(`${parent}${path.sep}`)) throw new Error('Unexpected skill fixture path')
      await fsPromises.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    }
  })

  it.each([false, true])('discovers complete skills past former file and JSON limits (background=%s)', async (background) => {
    await fsPromises.mkdir(parent, { recursive: true })
    const root = await fsPromises.mkdtemp(path.join(parent, 'large-skill-scan-'))
    roots.push(root)
    const skills = path.join(root, 'skills')
    await fsPromises.mkdir(skills)
    const body = 'x'.repeat(256 * 1024 + 1)
    await fsPromises.writeFile(path.join(skills, 'large.md'), `---\nid: large\n---\n${body}`)
    let deep: unknown = 'leaf'
    for (let index = 0; index < 33; index += 1) deep = { child: deep }
    const metadata = { body: 'Small body', deep, siblings: Array.from({ length: 20_001 }, () => 0) }
    const manifest = { id: 'deep', kind: 'skill', schemaVersion: 1, version: '1', name: 'Deep', source: 'local', scope: 'global', enabled: true, metadata }
    await fsPromises.writeFile(path.join(skills, 'deep.json'), JSON.stringify(manifest))
    const options = { scopes: ['profile'] as ['profile'], kinds: ['skill'] as ['skill'] }
    const result = background ? await scanFileAssetsInBackground({ profileRoot: root }, options) : scanFileAssets({ profileRoot: root }, options)
    expect(result.errors).toEqual([])
    expect(result.assets.find(entry => entry.asset.id === 'large')?.asset.metadata?.body).toBe(body)
    expect(result.assets.find(entry => entry.asset.id === 'deep')?.asset.metadata).toEqual(metadata)
  })

  it('finishes background skill discovery when filesystem work outlasts the synchronous scan deadline', async () => {
    await fsPromises.mkdir(parent, { recursive: true })
    const root = await fsPromises.mkdtemp(path.join(parent, 'asset-skill-slow-'))
    roots.push(root)
    await fsPromises.mkdir(path.join(root, 'skills'))
    await fsPromises.writeFile(path.join(root, 'skills', 'word.md'), '---\nid: word\nname: Word reports\nenabled: true\n---\nCreate DOCX reports.')
    let clock = 0
    vi.spyOn(Date, 'now').mockImplementation(() => { clock += 300; return clock })
    const result = await scanFileAssetsInBackground({ profileRoot: root }, { scopes: ['profile'], kinds: ['skill'] })
    expect(result.errors).toEqual([])
    expect(result.assets).toEqual([expect.objectContaining({ asset: expect.objectContaining({ id: 'word', enabled: true }) })])
  })

  it.each([false, true])('isolates malformed presentation fields and preserves Markdown mounting intent (background=%s)', async (background) => {
    await fsPromises.mkdir(parent, { recursive: true })
    const root = await fsPromises.mkdtemp(path.join(parent, 'asset-skill-presentation-'))
    roots.push(root)
    const skills = path.join(root, 'skills')
    await fsPromises.mkdir(skills)
    const documents = new Map<string, string>()
    const base = { kind: 'skill', schemaVersion: 1, version: '1', name: 'A file skill', source: 'local', scope: 'global', enabled: true, entry: 'builtin://test', metadata: { body: 'Exact body\r\n  indentation', future: { retained: true } } }
    for (const [id, fields] of [
      ['valid', { tags: ['writing', ''], slots: ['chat.composer'] }],
      ['invalid-tags', { tags: 42 }],
      ['invalid-tag-item', { tags: ['writing', null] }],
      ['invalid-slots', { slots: 'chat.composer' }],
    ] as const) documents.set(`${id}.json`, JSON.stringify({ ...base, id, ...fields }))
    documents.set('default.md', '---\nid: default\ntags: writing\n---\n# Default body\n')
    documents.set('unmounted.md', '---\nid: unmounted\nslots: []\n---\n# Unmounted body\n')
    documents.set('mounted.md', '---\nid: mounted\nslots: [chat.composer, files.selection]\n---\n# Mounted body\n')
    documents.set('invalid-direct.md', '---\nid: invalid-direct\nslots: true\n---\n# Bad field, retained on disk\n')
    for (const [name, contents] of documents) await fsPromises.writeFile(path.join(skills, name), contents)
    const options = { scopes: ['profile'] as const, kinds: ['skill'] as const, canonicalReadRoot: root }
    const result = background
      ? await scanFileAssetsInBackground({ profileRoot: root }, { ...options, scopes: [...options.scopes], kinds: [...options.kinds] })
      : scanFileAssets({ profileRoot: root }, { ...options, scopes: [...options.scopes], kinds: [...options.kinds] })
    expect(result.assets.map((entry) => entry.asset.id).sort()).toEqual(['default', 'mounted', 'unmounted', 'valid'])
    const assets = Object.fromEntries(result.assets.map((entry) => [entry.asset.id, entry.asset]))
    expect(assets.default).not.toHaveProperty('slots')
    expect(assets.default.tags).toEqual(['writing'])
    expect(assets.unmounted).toMatchObject({ slots: [] })
    expect(assets.mounted).toMatchObject({ slots: ['chat.composer', 'files.selection'] })
    expect(assets.valid).toMatchObject({ tags: ['writing', ''], metadata: base.metadata })
    expect(result.errors.map((entry) => entry.message).sort()).toEqual(['asset_skill_slots_invalid', 'asset_skill_slots_invalid', 'asset_skill_tags_invalid', 'asset_skill_tags_invalid'])
    for (const [name, contents] of documents) expect(await fsPromises.readFile(path.join(skills, name), 'utf8')).toBe(contents)
  })

  it('parses YAML folded block scalars and null frontmatter values and tolerates empty slot strings in skill.json', async () => {
    await fsPromises.mkdir(parent, { recursive: true })
    const root = await fsPromises.mkdtemp(path.join(parent, 'asset-skill-yaml-'))
    roots.push(root)
    const skills = path.join(root, 'skills')
    await fsPromises.mkdir(skills)
    await fsPromises.writeFile(
      path.join(skills, 'folded.md'),
      '---\nid: folded-skill\nname: Folded Skill\ndescription: >\n  First folded line\n  second folded line\ninput: null\noutput: ~\nenabled: true\n---\n# Folded body\n',
    )
    await fsPromises.writeFile(
      path.join(skills, 'empty-slot-item.json'),
      JSON.stringify({
        id: 'empty-slot-item',
        kind: 'skill',
        schemaVersion: 1,
        version: '1.0.0',
        name: 'Empty Slot Item',
        source: 'local',
        scope: 'global',
        enabled: true,
        slots: ['chat.composer', ''],
        tags: '',
        metadata: { body: 'Skill JSON body' },
      }),
    )
    const result = scanFileAssets({ profileRoot: root }, { scopes: ['profile'], kinds: ['skill'] })
    expect(result.errors).toEqual([])
    const folded = result.assets.find((entry) => entry.asset.id === 'folded-skill')?.asset
    expect(folded).toMatchObject({
      description: 'First folded line second folded line',
      inputContract: undefined,
      outputContract: undefined,
    })
    const emptySlotItem = result.assets.find((entry) => entry.asset.id === 'empty-slot-item')?.asset
    expect(emptySlotItem).toMatchObject({
      slots: ['chat.composer'],
    })
  })
})

describe('HTTP MCP eligibility', () => {
  it('accepts valid http and https MCP URLs while rejecting credentials and fragments', () => {
    const baseAsset: McpServerAsset = {
      id: 'local-http-mcp',
      kind: 'mcp-server',
      schemaVersion: 1,
      version: '1.0.0',
      name: 'Local HTTP MCP',
      source: 'local',
      scope: 'global',
      enabled: true,
      transport: 'http',
      url: 'http://127.0.0.1:8787/mcp',
    }
    expect(assessMcpAssetEligibility(baseAsset)).toEqual({ runnable: true })
    expect(assessMcpAssetEligibility({ ...baseAsset, url: 'https://mcp.example.com/v1' })).toEqual({ runnable: true })
    expect(assessMcpAssetEligibility({ ...baseAsset, url: 'http://user:pass@127.0.0.1:8787/mcp' })).toEqual({
      runnable: false,
      reasonCode: 'mcp_http_url_invalid',
    })
  })
})

describe('workspace asset scan Main authority', () => {
  const cleanupRoots: string[] = []

  function createFixture() {
    const parent = path.resolve('.tmp/test-artifacts/workspace-asset-authority')
    mkdirSync(parent, { recursive: true })
    const root = mkdtempSync(path.join(parent, 'run-'))
    cleanupRoots.push(root)
    const workspacePath = path.join(root, 'workspace')
    const profileRoot = path.join(root, 'profile')
    const workspaceRoot = path.join(workspacePath, '.hongbaoshu')
    mkdirSync(workspaceRoot, { recursive: true })
    mkdirSync(profileRoot, { recursive: true })
    const workspaces = [{ id: 'ws-1', name: 'Workspace', path: workspacePath, branch: 'main' }]
    return { root, workspacePath, workspaceRoot, profileRoot, workspaces }
  }

  function writeSkill(workspaceRoot: string, id: string, body: string): void {
    const directory = path.join(workspaceRoot, 'skills', id)
    mkdirSync(directory, { recursive: true })
    writeFileSync(path.join(directory, 'skill.json'), JSON.stringify({
      id,
      kind: 'skill',
      schemaVersion: 1,
      version: '1.0.0',
      name: id,
      source: 'local',
      scope: 'workspace',
      enabled: true,
      entry: 'SKILL.md',
    }))
    writeFileSync(path.join(directory, 'SKILL.md'), body)
  }

  afterEach(() => {
    vi.restoreAllMocks()
    for (const root of cleanupRoots.splice(0)) {
      if (path.dirname(root) !== path.resolve('.tmp/test-artifacts/workspace-asset-authority')) throw new Error('Unexpected test directory')
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    }
  })

  it('reconciles arbitrary manifest IDs without reopening unchanged preset bodies', async () => {
    const fixture = createFixture()
    const directory = path.join(fixture.workspaceRoot, 'tool-presets')
    mkdirSync(directory, { recursive: true })
    const write = (name: string, id: string) => writeFileSync(path.join(directory, name), JSON.stringify({
      id, kind: 'tool-preset', version: '1', schemaVersion: 1, source: 'local', scope: 'workspace', name: id, enabled: true, toolNames: ['read'],
    }))
    for (let i = 0; i < 32; i++) write(`preset-${i}.json`, `id-${i}`)
    const lease = createMainOwnedWorkspaceAssetScanLease({ workspacePath: fixture.workspacePath, loadWorkspaces: () => fixture.workspaces })
    const roots = { profileRoot: fixture.profileRoot, workspaceRoot: fixture.workspaceRoot }
    let bodies = 0
    let stamps = 0
    const authority: AssetScannerRestrictedReadAuthority = { ...lease.authority, async readVersionedUtf8File(file, version) {
      stamps++
      const result = await lease.authority.readVersionedUtf8File!(file, version)
      if (result.content !== undefined) bodies++
      return result
    } }
    const read = () => scanSelectedToolPresets(roots, 'workspace', new Set(['id-1']), 'preset-fixture', authority)
    try {
      expect((await read()).assets).toHaveLength(1)
      expect(bodies).toBe(32)
      expect((await read()).assets).toHaveLength(1)
      expect(bodies).toBe(32)
      write('preset-9.json', 'id-1')
      expect((await read()).assets.map(entry => path.basename(entry.manifestPath)).sort()).toEqual(['preset-1.json', 'preset-9.json'])
      expect(bodies).toBe(33)
      expect(stamps).toBe(96)
      releaseSelectedToolPresetVersions('preset-fixture')
      expect((await read()).assets).toHaveLength(2)
      expect(bodies).toBe(65)
    } finally { releaseSelectedToolPresetVersions('preset-fixture'); lease.release() }
  })

  it('rejects a replaced profile preset after open while retaining independent siblings and the next revision', async () => {
    const fixture = createFixture()
    const folder = path.join(fixture.profileRoot, 'tool-presets')
    mkdirSync(folder, { recursive: true })
    const replaced = path.join(folder, 'selected.json')
    const preset = (id: string) => JSON.stringify({ id, name: id, kind: 'tool-preset', schemaVersion: 1, source: 'local', scope: 'global', enabled: true, toolNames: ['read'] })
    writeFileSync(replaced, preset('previous'))
    writeFileSync(path.join(folder, 'sibling.json'), preset('sibling'))
    const open = fsPromises.open.bind(fsPromises)
    let changed = false
    const spy = vi.spyOn(fsPromises, 'open').mockImplementation(async (...args) => {
      const handle = await open(...args)
      if (!changed && path.resolve(String(args[0])) === replaced) {
        changed = true
        renameSync(replaced, path.join(folder, 'previous.bak'))
        writeFileSync(replaced, preset('next'))
      }
      return handle
    })
    const read = () => scanSelectedToolPresets({ profileRoot: fixture.profileRoot }, 'profile', new Set(['previous', 'next', 'sibling']), 'replaced-preset')
    try {
      const interrupted = await read()
      expect(changed).toBe(true)
      expect(interrupted.assets.map(row => row.asset.id)).toEqual(['sibling'])
      expect(interrupted.errors).toContainEqual(expect.objectContaining({ manifestPath: replaced }))
      expect((await read()).assets.map(row => row.asset.id).sort()).toEqual(['next', 'sibling'])
    } finally { spy.mockRestore(); releaseSelectedToolPresetVersions('replaced-preset') }
  })

  it.each([false, true])('reports an out-of-scope directory link while keeping healthy siblings (background=%s)', async (background) => {
    const fixture = createFixture()
    const outside = path.join(fixture.root, 'outside')
    writeSkill(outside, 'private', 'Private text')
    writeSkill(fixture.workspaceRoot, 'visible', '# Authorized body')
    const link = path.join(fixture.workspaceRoot, 'skills', 'linked')
    symlinkSync(path.join(outside, 'skills', 'private'), link, process.platform === 'win32' ? 'junction' : 'dir')
    const lease = createMainOwnedWorkspaceAssetScanLease({ workspacePath: fixture.workspacePath, loadWorkspaces: () => fixture.workspaces })
    const roots = { profileRoot: fixture.profileRoot, workspaceRoot: fixture.workspaceRoot }
    const options: AssetScannerOptions = { scopes: ['workspace'], kinds: ['skill'], restrictedReadAuthority: lease.authority }
    try {
      const result = background ? await scanFileAssetsInBackground(roots, options) : scanFileAssets(roots, options)
      expect(result.assets.map(entry => entry.asset.id)).toEqual(['visible'])
      expect(result.errors).toEqual([expect.objectContaining({ manifestPath: link })])
      expect(JSON.stringify(result)).not.toContain('Private text')
    } finally { lease.release() }
  })

  it('reads a large workspace MCP manifest after all directory pages while retaining lease revocation', async () => {
    const fixture = createFixture()
    const directory = path.join(fixture.workspaceRoot, 'mcp')
    mkdirSync(directory)
    for (let index = 0; index < 4100; index++) writeFileSync(path.join(directory, `entry-${index}.txt`), '')
    writeFileSync(path.join(directory, 'server.json'), JSON.stringify({ id: 'large-workspace-mcp', kind: 'mcp-server',
      name: 'Large workspace MCP', schemaVersion: 1, version: '1', source: 'local', scope: 'workspace', enabled: true,
      transport: 'http', url: 'https://example.com/mcp', metadata: { padding: 'x'.repeat(300 * 1024) } }))
    const lease = createMainOwnedWorkspaceAssetScanLease({ workspacePath: fixture.workspacePath, sessionId: 'large-mcp', loadWorkspaces: () => fixture.workspaces })
    try {
      const result = await scanFileAssetsInBackground({ profileRoot: fixture.profileRoot, workspaceRoot: fixture.workspaceRoot },
        { scopes: ['workspace'], kinds: ['mcp-server'], restrictedReadAuthority: lease.authority })
      expect(result.errors).toEqual([])
      expect(result.assets.map(entry => entry.asset.id)).toEqual(['large-workspace-mcp'])
      lease.release()
      const revoked = await scanFileAssetsInBackground({ profileRoot: fixture.profileRoot, workspaceRoot: fixture.workspaceRoot },
        { scopes: ['workspace'], kinds: ['mcp-server'], restrictedReadAuthority: lease.authority })
      expect(revoked.assets).toEqual([])
      expect(revoked.errors).toMatchObject([{ message: 'asset_workspace_scan_authority_required' }])
    } finally { lease.release() }
  }, 30000)

  it('keeps a slow authorized workspace skill available without weakening the lease checks', async () => {
    const fixture = createFixture()
    writeSkill(fixture.workspaceRoot, 'word', '# Word document authoring')
    let clock = Date.now()
    vi.spyOn(Date, 'now').mockImplementation(() => { clock += 300; return clock })
    const lease = createMainOwnedWorkspaceAssetScanLease({ workspacePath: fixture.workspacePath, sessionId: 'slow-skill', loadWorkspaces: () => fixture.workspaces })
    const listDirectoryAsync = vi.fn(lease.authority.listDirectoryAsync!)
    const result = await scanFileAssetsInBackground({ profileRoot: fixture.profileRoot, workspaceRoot: fixture.workspaceRoot },
      { scopes: ['workspace'], kinds: ['skill'], restrictedReadAuthority: { ...lease.authority, listDirectoryAsync } })
    expect(listDirectoryAsync.mock.calls.filter(([dir]) => dir === path.join(fixture.workspaceRoot, 'skills'))).toHaveLength(1)
    expect(result.errors).toEqual([])
    expect(result.assets.map(entry => entry.asset.id)).toEqual(['word'])
    lease.release()
    const retired = await scanFileAssetsInBackground({ profileRoot: fixture.profileRoot, workspaceRoot: fixture.workspaceRoot },
      { scopes: ['workspace'], kinds: ['skill'], restrictedReadAuthority: lease.authority })
    expect(retired.assets).toEqual([])
    expect(retired.errors).not.toEqual([])
  })

  it('reuses picker skills once under a fresh workspace lease and rejects a lease revoked during handoff', async () => {
    const fixture = createFixture()
    writeSkill(fixture.workspaceRoot, 'picked', '# Picked body')
    const roots = { profileRoot: fixture.profileRoot, workspaceRoot: fixture.workspaceRoot }
    const open = () => createMainOwnedWorkspaceAssetScanLease({
      workspacePath: fixture.workspacePath, sessionId: 'session-a', loadWorkspaces: () => fixture.workspaces,
    })
    const picker = open()
    const skills = await scanFileAssetsInBackground(roots, { scopes: ['workspace'], kinds: ['skill'], restrictedReadAuthority: picker.authority })
    picker.release()
    expect(skills.assets.map(entry => entry.asset.id)).toEqual(['picked'])
    const lease = open()
    try {
      const listDirectoryAsync = vi.fn(lease.authority.listDirectoryAsync!)
      const authority = { ...lease.authority, listDirectoryAsync }
      const result = await scanFileAssetsInBackground(roots, {
        scopes: ['workspace'], kinds: ['skill', 'mcp-server'], restrictedReadAuthority: authority, takeWorkspaceSkills: async () => skills,
      })
      expect(result.assets).toEqual(skills.assets)
      expect(listDirectoryAsync.mock.calls.map(([dir]) => dir)).toEqual([path.join(fixture.workspaceRoot, 'mcp')])
      const retired = await scanFileAssetsInBackground(roots, {
        scopes: ['workspace'], kinds: ['skill'], restrictedReadAuthority: authority,
        takeWorkspaceSkills: async () => { lease.release(); return skills },
      })
      expect(retired.assets).toEqual([])
      expect(retired.errors.length).toBeGreaterThan(0)
    } finally { lease.release() }
  })

  it('reads manifest, skill entry, and direct skill through an exact registered lease', () => {
    const fixture = createFixture()
    writeSkill(fixture.workspaceRoot, 'checked-skill', '# Checked body')
    const skillsDirectory = path.join(fixture.workspaceRoot, 'skills')
    writeFileSync(path.join(skillsDirectory, 'direct.md'), '---\nid: direct-skill\nenabled: true\n---\n# Direct body')
    const lease = createMainOwnedWorkspaceAssetScanLease({
      workspacePath: fixture.workspacePath,
      sessionId: 'session-a',
      loadWorkspaces: () => fixture.workspaces,
    })

    const result = scanFileAssets(
      { profileRoot: fixture.profileRoot, workspaceRoot: fixture.workspaceRoot },
      { scopes: ['workspace'], kinds: ['skill'], restrictedReadAuthority: lease.authority },
    )

    expect(result.errors).toEqual([])
    expect(result.assets.map((entry) => entry.asset.id).sort()).toEqual(['checked-skill', 'direct-skill'])
    expect(result.assets.find((entry) => entry.asset.id === 'checked-skill')?.asset.metadata)
      .toMatchObject({ body: '# Checked body' })
    lease.release()
    expect(lease.authority.isCurrent()).toBe(false)
    expect(() => lease.authority.listDirectory(skillsDirectory)).toThrow('asset_workspace_scan_lease_released')
  })

  it.each([
    ['sync', false],
    ['async', true],
  ] as const)('rejects a parent directory replaced by a junction before %s consumption', async (_label, background) => {
    const fixture = createFixture()
    writeSkill(fixture.workspaceRoot, 'candidate', '# Internal body')
    const externalRoot = path.join(fixture.root, 'external')
    writeSkill(externalRoot, 'candidate', '# EXTERNAL_SECRET')
    const lease = createMainOwnedWorkspaceAssetScanLease({
      workspacePath: fixture.workspacePath,
      loadWorkspaces: () => fixture.workspaces,
    })
    const candidateDirectory = path.join(fixture.workspaceRoot, 'skills', 'candidate')
    const preservedDirectory = `${candidateDirectory}-preserved`
    const externalCandidate = path.join(externalRoot, 'skills', 'candidate')
    let replaced = false
    let successfulReads = 0
    const replaceObservedDirectory = (directoryPath: string) => {
      if (!replaced && path.resolve(directoryPath) === path.resolve(candidateDirectory)) {
        renameSync(candidateDirectory, preservedDirectory)
        symlinkSync(externalCandidate, candidateDirectory, 'junction')
        replaced = true
      }
    }
    const authority: AssetScannerRestrictedReadAuthority = {
      ...lease.authority,
      listDirectory: (directoryPath) => {
        const entries = lease.authority.listDirectory(directoryPath)
        replaceObservedDirectory(directoryPath)
        return entries
      },
      listDirectoryAsync: async (directoryPath) => {
        const entries = await lease.authority.listDirectoryAsync!(directoryPath)
        replaceObservedDirectory(directoryPath)
        return entries
      },
      readUtf8FileAsync: async (filePath, maxBytes) => {
        const result = await lease.authority.readUtf8FileAsync!(filePath, maxBytes)
        successfulReads += 1
        return result
      },
      readUtf8File: (filePath, maxBytes) => {
        const result = lease.authority.readUtf8File(filePath, maxBytes)
        successfulReads += 1
        return result
      },
    }

    const options: AssetScannerOptions = {
      scopes: ['workspace'],
      kinds: ['skill'],
      restrictedReadAuthority: authority,
    }
    const result = background
      ? await scanFileAssetsInBackground(
          { profileRoot: fixture.profileRoot, workspaceRoot: fixture.workspaceRoot },
          options,
        )
      : scanFileAssets(
          { profileRoot: fixture.profileRoot, workspaceRoot: fixture.workspaceRoot },
          options,
        )

    expect(replaced).toBe(true)
    expect(successfulReads).toBe(0)
    expect(result.assets).toEqual([])
    expect(JSON.stringify(result)).not.toContain('EXTERNAL_SECRET')
    expect(result.errors.some((entry) => entry.message.includes('reparse'))).toBe(true)
    lease.release()
  })

  it('fails closed when the registry removes or rebinds the leased workspace', () => {
    const fixture = createFixture()
    writeSkill(fixture.workspaceRoot, 'stale-skill', '# Stale')
    let workspaces = fixture.workspaces
    const lease = createMainOwnedWorkspaceAssetScanLease({
      workspacePath: fixture.workspacePath,
      loadWorkspaces: () => workspaces,
    })
    workspaces = [{ ...fixture.workspaces[0], path: path.join(fixture.root, 'rebound') }]

    const result = scanFileAssets(
      { profileRoot: fixture.profileRoot, workspaceRoot: fixture.workspaceRoot },
      { scopes: ['workspace'], kinds: ['skill'], restrictedReadAuthority: lease.authority },
    )

    expect(lease.authority.isCurrent()).toBe(false)
    expect(result.assets).toEqual([])
    expect(result.errors.length).toBeGreaterThan(0)
    lease.release()
  })

  it('scans a workspace registered via a directory junction while still blocking internal escape links', async () => {
    const fixture = createFixture()
    writeSkill(fixture.workspaceRoot, 'junction-skill', '# Junction workspace body')
    const outside = path.join(fixture.root, 'outside-secret')
    writeSkill(outside, 'secret-skill', '# SECRET_BODY')
    symlinkSync(
      path.join(outside, 'skills', 'secret-skill'),
      path.join(fixture.workspaceRoot, 'skills', 'internal-escape'),
      process.platform === 'win32' ? 'junction' : 'dir',
    )

    const junctionWorkspacePath = path.join(fixture.root, 'workspace-junction')
    symlinkSync(fixture.workspacePath, junctionWorkspacePath, process.platform === 'win32' ? 'junction' : 'dir')
    const junctionWorkspaces = [{ id: 'ws-junction', name: 'Junction WS', path: junctionWorkspacePath, branch: 'main' }]
    const lease = createMainOwnedWorkspaceAssetScanLease({
      workspacePath: junctionWorkspacePath,
      loadWorkspaces: () => junctionWorkspaces,
    })
    try {
      const result = await scanFileAssetsInBackground(
        { profileRoot: fixture.profileRoot, workspaceRoot: path.join(junctionWorkspacePath, '.hongbaoshu') },
        { scopes: ['workspace'], kinds: ['skill'], restrictedReadAuthority: lease.authority },
      )
      expect(result.assets.map((entry) => entry.asset.id)).toEqual(['junction-skill'])
      expect(JSON.stringify(result)).not.toContain('SECRET_BODY')
      expect(result.errors).toHaveLength(1)
    } finally {
      lease.release()
    }
  })
})
