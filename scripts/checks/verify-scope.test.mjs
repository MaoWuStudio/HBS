// SPDX-License-Identifier: MPL-2.0
import { readFileSync } from 'node:fs'
import { parse } from 'yaml'
import { describe, expect, it, vi } from 'vitest'
import { planVerification } from './verify-scope.mjs'

const push = { event: 'push', head: 'next' }
const release = { event: 'workflow_dispatch', head: 'next', release: true }
const manifests = ['package.json', 'package-lock.json']
const completed = { id: 5, head_sha: 'green', status: 'completed', conclusion: 'success' }

function fixture(files, change = () => {}) {
  const runGit = vi.fn((command, ...args) => {
    if (command === 'merge-base') return ''
    if (command === 'diff') return files.join('\0') + '\0'
    if (command !== 'show') throw new Error(command)
    const [ref, name] = args[0].split(':')
    const version = ref === 'green' ? '1.2.5' : '1.2.6'
    const data = name === 'package.json'
      ? { version, scripts: { test: 'vitest' } }
      : { version, packages: { '': { version }, 'node_modules/a': { version: '1.0.0' } } }
    if (ref === 'next') change(name, data)
    return JSON.stringify(data)
  })
  return { runGit, latest: vi.fn(() => completed) }
}

describe('verify change selection', () => {
  it('compares the entire unverified range even after failed or superseded pushes', async () => {
    const deps = fixture(['electron/main.ts', ...manifests, 'CONTRIBUTING.md'])
    expect(await planVerification(push, deps)).toMatchObject({ full: true, version: false })
    expect(deps.latest).toHaveBeenCalledWith('status=success')
    expect(deps.runGit).toHaveBeenCalledWith('merge-base', '--is-ancestor', 'green', 'next')
    expect(deps.runGit).toHaveBeenCalledWith('diff', '--name-only', '--no-renames', '-z', 'green', 'next', '--')
  })

  it('combines version checks, workflow lint and SDK docs only when application inputs are identical', async () => {
    const deps = fixture([...manifests, 'packages/ai/README.zh-CN.md', '.github/workflows/codeql.yml'])
    expect(await planVerification(push, deps)).toMatchObject({
      full: false, version: true, docs: true, sdkDocs: true, workflows: true,
    })
    expect(await planVerification(push, fixture(manifests))).toMatchObject({ full: false, version: true, docs: false })
    expect(await planVerification(push, fixture(['.github/workflows/codeql.yml']))).toMatchObject({ full: false, workflows: true })
    expect(await planVerification(push, fixture(['docs/guide.md']))).toMatchObject({ full: false, docs: true, sdkDocs: false })
  })

  it('keeps dependency, script and packaging changes on the full suite and rejects inconsistent versions', async () => {
    for (const change of [
      (name, data) => { if (data.scripts) data.scripts.test = 'other' },
      (name, data) => { if (data.packages) data.packages['node_modules/a'].version = '1.2.6' },
      (name, data) => { if (data.scripts) data.build = { files: [] } },
    ]) {
      expect(await planVerification(push, fixture(manifests, change))).toMatchObject({ full: true, version: false })
    }
    const invalid = fixture(manifests, (name, data) => { if (data.packages) data.packages[''].version = '1.2.5' })
    await expect(planVerification(push, invalid)).rejects.toThrow('must match')
    const missing = fixture(manifests)
    const read = missing.runGit.getMockImplementation()
    missing.runGit.mockImplementation((command, ...args) => {
      if (args[0] === 'green:package-lock.json') throw new Error('Missing blob')
      return read(command, ...args)
    })
    expect((await planVerification(push, missing)).full).toBe(true)
  })

  it('preserves PR comparison, native and runtime prompt checks without querying main', async () => {
    for (const file of ['native/src/lib.rs', '.github/workflows/verify.yml', '.github/workflows/release.yml',
      'scripts/checks/verify-scope.mjs', 'plugins/tool/skills/demo/SKILL.md', 'src/unknown.ts']) {
      const deps = fixture([file])
      const result = await planVerification({ event: 'pull_request', prBase: 'parent', head: 'merge' }, deps)
      expect(result.full, file).toBe(true)
      expect(result.native, file).toBe(file.startsWith('native/') || file.startsWith('.github/'))
      expect(deps.latest).not.toHaveBeenCalled()
      expect(deps.runGit).toHaveBeenCalledWith('diff', '--name-only', '--no-renames', '-z', 'parent', 'merge', '--')
    }
  })

  it('uses full checks for manual runs, a missing baseline, API failures and divergent history', async () => {
    const deps = fixture(['README.md'])
    expect((await planVerification({ event: 'workflow_dispatch' }, deps)).full).toBe(true)
    expect(deps.latest).not.toHaveBeenCalled()
    deps.latest.mockReturnValueOnce(undefined).mockImplementationOnce(() => { throw new Error('API unavailable') })
    deps.runGit.mockImplementationOnce(() => { throw new Error('Not an ancestor') })
    for (let i = 0; i < 3; i++) expect((await planVerification(push, deps)).full).toBe(true)
  })
})

describe('release verification', () => {
  it('waits for the exact push and reuses its success', async () => {
    const run = { ...completed, head_sha: release.head }
    const latest = vi.fn().mockReturnValueOnce({ ...run, status: 'queued' })
      .mockReturnValueOnce({ ...run, status: 'in_progress' }).mockReturnValueOnce(run)
    const wait = vi.fn()
    expect(await planVerification(release, { latest, wait })).toEqual({ full: false, verified: true })
    expect(latest).toHaveBeenCalledWith('head_sha=next')
    expect(wait).toHaveBeenCalledTimes(2)
  })

  it('runs the full suite on a missing, failed, cancelled or unrelated result', async () => {
    for (const run of [undefined, completed, ...['failure', 'cancelled'].map(conclusion => ({ ...completed, head_sha: release.head, conclusion }))]) {
      expect((await planVerification(release, { latest: () => run })).full).toBe(true)
    }
  })

  it('requires source verification alongside the platform builds before publishing', () => {
    const workflow = name => parse(readFileSync(new URL(`../../.github/workflows/${name}.yml`, import.meta.url), 'utf8'))
    const verify = workflow('verify')
    const jobs = workflow('release').jobs
    expect(verify.on.workflow_call.inputs.release_check.type).toBe('boolean')
    expect(jobs['verify-source']).toMatchObject({ uses: './.github/workflows/verify.yml', with: { release_check: true } })
    const publisher = jobs['publish-desktop'] ?? jobs['publish-windows']
    expect(publisher.needs).toEqual(expect.arrayContaining(['verify-source', 'release-windows']))
    if (jobs['release-linux']) expect(publisher.needs).toContain('release-linux')
  })
})
