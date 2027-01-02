// SPDX-License-Identifier: MPL-2.0
import { readFileSync } from 'node:fs'
import { parse } from 'yaml'
import { describe, expect, it, vi } from 'vitest'
import { planVerification } from './verify-scope.mjs'

const scheduled = { event: 'schedule', head: 'next' }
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
  it('compares the scheduled head with the last successful scheduled baseline', () => {
    const deps = fixture(['electron/main.ts', ...manifests, 'CONTRIBUTING.md'])
    expect(planVerification(scheduled, deps)).toMatchObject({ full: true, version: false })
    expect(deps.latest).toHaveBeenCalledWith('schedule')
    expect(deps.runGit).toHaveBeenCalledWith('merge-base', '--is-ancestor', 'green', 'next')
    expect(deps.runGit).toHaveBeenCalledWith('diff', '--name-only', '--no-renames', '-z', 'green', 'next', '--')
  })

  it('avoids repeating a scheduled suite on the same commit and retries cancelled attempts', () => {
    const deps = fixture([])
    for (const conclusion of ['success', 'failure']) {
      deps.latest.mockReturnValueOnce({ ...completed, head_sha: scheduled.head, conclusion })
      expect(planVerification(scheduled, deps)).toEqual({ full: false })
    }
    deps.latest.mockReturnValueOnce({ ...completed, head_sha: scheduled.head, conclusion: 'cancelled' })
    expect(planVerification(scheduled, deps).full).toBe(true)
    deps.latest.mockReturnValueOnce({ ...completed, conclusion: 'failure' })
    expect(planVerification(scheduled, deps).full).toBe(true)
    expect(deps.runGit).not.toHaveBeenCalled()
  })

  it('keeps pushes lightweight even for native, version and workflow changes or a missing base', () => {
    for (const files of [['native/src/lib.rs'], manifests, ['.github/workflows/verify.yml']]) {
      const deps = fixture(files)
      const result = planVerification(push, deps)
      expect(result).toMatchObject({ full: false, version: false, quick: true })
      expect(result.matrix).toBeUndefined()
      expect(deps.latest).toHaveBeenCalledWith('push')
      expect(deps.runGit).toHaveBeenCalledWith('diff', '--name-only', '--no-renames', '-z', 'green', 'next', '--')
    }
    expect(planVerification(push, { latest: () => undefined })).toEqual({ full: false, quick: true, workflows: true })
    expect(planVerification(push, fixture(['README.md']))).toMatchObject({ quick: false, docs: true })
  })

  it('combines version checks, workflow lint and SDK docs only when application inputs are identical', () => {
    const deps = fixture([...manifests, 'packages/ai/README.zh-CN.md', '.github/workflows/codeql.yml'])
    expect(planVerification(scheduled, deps)).toMatchObject({
      full: false, version: true, docs: true, sdkDocs: true, workflows: true,
    })
    expect(planVerification(scheduled, fixture(manifests))).toMatchObject({ full: false, version: true, docs: false })
    expect(planVerification(scheduled, fixture(['.github/workflows/codeql.yml']))).toMatchObject({ full: false, workflows: true })
    expect(planVerification(scheduled, fixture(['docs/guide.md']))).toMatchObject({ full: false, docs: true, sdkDocs: false })
  })

  it('keeps dependency, script and packaging changes on the full suite and rejects inconsistent versions', () => {
    for (const change of [
      (name, data) => { if (data.scripts) data.scripts.test = 'other' },
      (name, data) => { if (data.packages) data.packages['node_modules/a'].version = '1.2.6' },
      (name, data) => { if (data.scripts) data.build = { files: [] } },
    ]) {
      expect(planVerification(scheduled, fixture(manifests, change))).toMatchObject({ full: true, version: false })
    }
    const invalid = fixture(manifests, (name, data) => { if (data.packages) data.packages[''].version = '1.2.5' })
    expect(() => planVerification(scheduled, invalid)).toThrow('must match')
    expect(() => planVerification(push, invalid)).toThrow('must match')
    const missing = fixture(manifests)
    const read = missing.runGit.getMockImplementation()
    missing.runGit.mockImplementation((command, ...args) => {
      if (args[0] === 'green:package-lock.json') throw new Error('Missing blob')
      return read(command, ...args)
    })
    expect(planVerification(scheduled, missing).full).toBe(true)
  })

  it('selects related PR tests and keeps all shards for native and workflow changes', () => {
    for (const file of ['native/src/lib.rs', '.github/workflows/verify.yml', '.github/workflows/release.yml',
      'scripts/checks/verify-scope.mjs', 'plugins/tool/skills/demo/SKILL.md', 'src/unknown.ts']) {
      const deps = fixture([file])
      const result = planVerification({ event: 'pull_request', prBase: 'parent', head: 'merge' }, deps)
      expect(result, file).toMatchObject({ pr: true, full: false, related: !result.native })
      expect(result.matrix).toHaveLength(result.native ? 6 : 3)
      expect(result.native, file).toBe(file.startsWith('native/') || file.startsWith('.github/'))
      expect(deps.latest).not.toHaveBeenCalled()
      expect(deps.runGit).toHaveBeenCalledWith('diff', '--name-only', '--no-renames', '-z', 'parent', 'merge', '--')
    }
  })

  it('uses full checks for manual runs, a missing baseline, API failures and divergent history', () => {
    const deps = fixture(['README.md'])
    expect(planVerification({ event: 'workflow_dispatch' }, deps).full).toBe(true)
    expect(deps.latest).not.toHaveBeenCalled()
    deps.latest.mockReturnValueOnce(undefined).mockImplementationOnce(() => { throw new Error('API unavailable') })
    deps.runGit.mockImplementationOnce(() => { throw new Error('Not an ancestor') })
    for (let i = 0; i < 3; i++) expect(planVerification(scheduled, deps).full).toBe(true)
  })
})

describe('release verification', () => {
  it('always verifies the tag from scratch even when the same commit passed quick checks', () => {
    const latest = vi.fn(() => ({ ...completed, head_sha: release.head }))
    const result = planVerification(release, { latest })
    expect(result).toMatchObject({ full: true, workflows: true, related: false })
    expect(result.matrix.map(({ project, shard }) => `${project} ${shard}`)).toEqual([
      'node 1/2', 'node 2/2', 'jsdom 1/1', 'integration 1/3', 'integration 2/3', 'integration 3/3',
    ])
    expect(latest).not.toHaveBeenCalled()
  })

  it('requires source verification alongside the platform builds before publishing', () => {
    const workflow = name => parse(readFileSync(new URL(`../../.github/workflows/${name}.yml`, import.meta.url), 'utf8'))
    const verify = workflow('verify')
    const jobs = workflow('release').jobs
    expect(verify.on.push.branches).toEqual(['main'])
    expect(verify.on.schedule).toBeUndefined()
    expect(verify.jobs['pr-checks'].if).toContain('needs.scope.outputs.quick')
    expect(verify.jobs['windows-runtime'].if).toContain('needs.scope.outputs.matrix')
    expect(verify.jobs.verify.if).toBe("needs.scope.outputs.full == 'true'")
    expect(verify.on.workflow_call.inputs.release_check.type).toBe('boolean')
    expect(jobs['verify-source']).toMatchObject({ uses: './.github/workflows/verify.yml', with: { release_check: true } })
    const publisher = jobs['publish-desktop'] ?? jobs['publish-windows']
    expect(publisher.needs).toEqual(expect.arrayContaining(['verify-source', 'release-windows']))
    if (jobs['release-linux']) expect(publisher.needs).toContain('release-linux')
  })
})
