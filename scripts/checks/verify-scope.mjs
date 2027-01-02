// SPDX-License-Identifier: MPL-2.0
import { execFileSync } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'

const sdkDoc = /^packages\/(ai|harness-core)\/(README(\.zh-CN)?|CHANGELOG)\.md$/u
const nativeInput = /^(native\/|third_party\/(openai-codex|bergamot|microsoft-conpty)\/|\.github\/(workflows|actions)\/|package(-lock)?\.json$|scripts\/.*(native|runtime-command-broker|computer-use-sidecar|cargo-release|bergamot))/u

function isDocumentation(file) {
  // Markdown elsewhere can be an executable prompt or a skill.
  return sdkDoc.test(file)
    || /^docs\/.*\.(md|markdown)$/u.test(file)
    || /^(ARCHITECTURE|LICENSING|OUTPUT-POLICY|TRADEMARK)\.md$/u.test(file)
    || /^\.github\/(CODE_OF_CONDUCT|PULL_REQUEST_TEMPLATE)\.md$/u.test(file)
    || /^\.github\/ISSUE_TEMPLATE\/[^/]+\.(ya?ml|md|markdown)$/u.test(file)
    || /(^|\/)(AGENTS|README|CONTRIBUTING|CHANGELOG|LICENSE|NOTICE|SECURITY)(\.(md|markdown))?$/u.test(file)
}

function manifests(read, ref) {
  const pkg = JSON.parse(read(ref, 'package.json'))
  const lock = JSON.parse(read(ref, 'package-lock.json'))
  const version = pkg.version
  const consistent = typeof version === 'string' && version.length > 0
    && version === lock.version && version === lock.packages?.['']?.version
  if (!consistent) return null
  delete pkg.version
  delete lock.version
  delete lock.packages[''].version
  return { version, rest: [pkg, lock] }
}

function selectChecks({ event, files, base, head, read }) {
  const code = files.filter(file => !isDocumentation(file))
  const workflows = files.some(file => /^\.github\/workflows\/[^/]+\.ya?ml$/u.test(file))
  // CodeQL runs independently of the desktop build.
  const runtime = code.filter(file => file !== '.github/workflows/codeql.yml')
  let version = false
  const manifestFiles = runtime.filter(file => file === 'package.json' || file === 'package-lock.json')
  if (manifestFiles.length) {
    const after = manifests(read, head)
    if (!after) throw new Error('Desktop versions in package.json and package-lock.json must match')
    if (runtime.length === 2 && manifestFiles.length === 2) {
      let before
      try {
        before = manifests(read, base)
      } catch (error) {
        // A partial checkout may not have the old manifest blobs.
        return fallback(event, error)
      }
      version = Boolean(before && after.version !== before.version && isDeepStrictEqual(before.rest, after.rest))
    }
  }
  const changed = runtime.length > 0 && !version
  return {
    ...(changed ? codeChecks(event, code.some(file => nativeInput.test(file))) : { full: false }),
    workflows, version: version && event !== 'push',
    quick: event === 'push' && (changed || version),
    docs: !changed && files.length > code.length,
    sdkDocs: files.some(file => sdkDoc.test(file)),
  }
}

function git(...args) {
  return execFileSync('git', args, { encoding: 'utf8', windowsHide: true, maxBuffer: Infinity })
}

function latestMainRun(event) {
  const status = event === 'push' ? 'success' : 'completed'
  const path = `repos/${process.env.GITHUB_REPOSITORY}/actions/workflows/verify.yml/runs`
  const output = execFileSync('gh', ['api', `${path}?branch=main&event=${event}&status=${status}&per_page=1`], { encoding: 'utf8' })
  const run = JSON.parse(output).workflow_runs[0]
  if (run?.event === event && run.head_branch === 'main') return run
  return undefined
}

function codeChecks(event, native = true) {
  if (event === 'push') return { full: false, quick: true }
  const pr = event === 'pull_request'
  const related = pr && !native
  const matrix = []
  for (const [project, count] of [['node', 2], ['jsdom', 1], ['integration', 3]]) {
    const shards = related ? 1 : count
    for (let i = 1; i <= shards; i++) matrix.push({ project, shard: `${i}/${shards}` })
  }
  return { full: !pr, pr, native, related, matrix }
}

function fallback(event, error) {
  console.warn('Cannot narrow checks for this event.', error.message)
  return { ...codeChecks(event), workflows: true }
}

export function planVerification({ event, head, prBase, release }, {
  latest = latestMainRun, runGit = git,
} = {}) {
  // Quick pushes and PRs must never satisfy the source check for a release.
  if (release || event === 'workflow_dispatch') return { ...codeChecks('workflow_dispatch'), workflows: true }

  let base = prBase
  let files
  try {
    if (event === 'schedule' || event === 'push') {
      // A newer push can cancel its predecessor. Include everything since the last green push.
      const run = latest(event)
      if (event === 'schedule' && run?.head_sha === head && ['success', 'failure'].includes(run.conclusion)) {
        console.log(`No new commit since scheduled run ${run.id} (${run.conclusion}).`)
        return { full: false }
      }
      if (run?.conclusion !== 'success' || !run.head_sha || run.head_sha === head) return { ...codeChecks(event), workflows: true }
      base = run.head_sha
      runGit('merge-base', '--is-ancestor', base, head)
    }
    if (!base) return { ...codeChecks(event), workflows: true }
    console.log(`Selecting checks for ${base}..${head}`)
    files = runGit('diff', '--name-only', '--no-renames', '-z', base, head, '--').split('\0').filter(Boolean)
  } catch (error) {
    return fallback(event, error)
  }
  return selectChecks({ event, files, base, head, read: (ref, file) => runGit('show', `${ref}:${file}`) })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const env = process.env
  const checks = planVerification({
    event: env.GITHUB_EVENT_NAME, head: env.GITHUB_SHA, prBase: env.PR_BASE, release: env.RELEASE_CHECK === 'true',
  })
  console.log('Selected checks', checks)
  for (const [key, value] of Object.entries(checks)) appendFileSync(env.GITHUB_OUTPUT, `${key}=${JSON.stringify(value)}\n`)
}
