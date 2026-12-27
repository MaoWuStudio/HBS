// SPDX-License-Identifier: MPL-2.0
import { execFileSync } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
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

function selectChecks({ files, base, head, read }) {
  const code = files.filter(file => !isDocumentation(file))
  const workflows = files.some(file => /^\.github\/workflows\/[^/]+\.ya?ml$/u.test(file))
  // Changes to verification, builds, reusable actions or release jobs still need the full suite.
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
        return fallback(error)
      }
      version = Boolean(before && after.version !== before.version && isDeepStrictEqual(before.rest, after.rest))
    }
  }
  const full = runtime.length > 0 && !version
  return {
    full, workflows, version,
    docs: !full && files.length > code.length,
    sdkDocs: files.some(file => sdkDoc.test(file)),
    native: full && code.some(file => nativeInput.test(file)),
  }
}

function git(...args) {
  return execFileSync('git', args, { encoding: 'utf8', windowsHide: true, maxBuffer: Infinity })
}

function latestPush(query) {
  const path = `repos/${process.env.GITHUB_REPOSITORY}/actions/workflows/verify.yml/runs`
  const output = execFileSync('gh', ['api', `${path}?branch=main&event=push&per_page=1&${query}`], { encoding: 'utf8' })
  const run = JSON.parse(output).workflow_runs[0]
  if (run?.event === 'push' && run.head_branch === 'main') return run
  return undefined
}

const fullChecks = { full: true, native: true, workflows: true }

function fallback(error) {
  console.warn('Cannot establish a verified baseline. Running the full suite.', error.message)
  return fullChecks
}

async function verifiedRelease(head, latest, wait) {
  // A push run covers all application changes since its last green ancestor.
  // Only the exact tag commit can reuse that result.
  const query = `head_sha=${head}`
  let run = latest(query)
  while (run?.head_sha === head && ['queued', 'pending', 'in_progress'].includes(run.status)) {
    console.log(`Waiting for verify run ${run.id} on ${head}`)
    await wait(30000)
    run = latest(query)
  }
  if (!run || run.head_sha !== head || run.status !== 'completed' || run.conclusion !== 'success') return fullChecks
  console.log(`Reusing verify run ${run.id} on ${head}`)
  return { full: false, verified: true }
}

export async function planVerification({ event, head, prBase, release }, {
  latest = latestPush, runGit = git, wait = delay,
} = {}) {
  if (release) return verifiedRelease(head, latest, wait).catch(fallback)
  if (event === 'workflow_dispatch') return fullChecks

  let base = prBase
  let files
  try {
    if (event === 'push') {
      const run = latest('status=success')
      if (run?.conclusion !== 'success' || !run.head_sha || run.head_sha === head) return fullChecks
      base = run.head_sha
      runGit('merge-base', '--is-ancestor', base, head)
    }
    if (!base) return fullChecks
    console.log(`Selecting checks for ${base}..${head}`)
    files = runGit('diff', '--name-only', '--no-renames', '-z', base, head, '--').split('\0').filter(Boolean)
  } catch (error) {
    return fallback(error)
  }
  return selectChecks({ files, base, head, read: (ref, file) => runGit('show', `${ref}:${file}`) })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const env = process.env
  const checks = await planVerification({
    event: env.GITHUB_EVENT_NAME, head: env.GITHUB_SHA, prBase: env.PR_BASE, release: env.RELEASE_CHECK === 'true',
  })
  console.log('Selected checks', checks)
  for (const [key, value] of Object.entries(checks)) appendFileSync(env.GITHUB_OUTPUT, `${key}=${value}\n`)
}
