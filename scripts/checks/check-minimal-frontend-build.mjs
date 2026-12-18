// SPDX-License-Identifier: MPL-2.0
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const repositoryRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
)
const artifactParent = path.join(repositoryRoot, '.tmp', 'test-artifacts')
const artifactRunId = `frontend-minimal-build-${process.pid}-${Date.now()}-${randomUUID()}`
const artifactDirectory = path.join(artifactParent, artifactRunId)
const viteCli = path.join(repositoryRoot, 'node_modules', 'vite', 'bin', 'vite.js')

function assertOwnedArtifactDirectory() {
  const relative = path.relative(artifactParent, artifactDirectory)
  if (
    !relative
    || relative.startsWith('..')
    || path.isAbsolute(relative)
    || path.dirname(relative) !== '.'
    || !path.basename(relative).startsWith('frontend-minimal-build-')
  ) {
    throw new Error('Minimal frontend artifact directory escaped its owned test root.')
  }
}

function assertBuiltFile(relativePath, description) {
  if (typeof relativePath !== 'string' || relativePath.length === 0) {
    throw new Error(`Minimal frontend manifest has no ${description} path.`)
  }
  const absolutePath = path.resolve(artifactDirectory, relativePath)
  const relative = path.relative(artifactDirectory, absolutePath)
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`Minimal frontend ${description} escaped the build directory.`)
  }
  if (!fs.statSync(absolutePath, { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`Minimal frontend ${description} is missing: ${relativePath}`)
  }
}

function assertHtmlReference(html, relativePath, description) {
  const browserPath = relativePath.replaceAll('\\', '/')
  if (!html.includes(`/${browserPath}`) && !html.includes(`./${browserPath}`)) {
    throw new Error(`Minimal frontend HTML does not load its ${description}: ${browserPath}`)
  }
}

function main() {
  assertOwnedArtifactDirectory()
  fs.mkdirSync(artifactParent, { recursive: true })
  fs.mkdirSync(artifactDirectory)

  try {
    const result = spawnSync(process.execPath, [
      viteCli,
      'build',
      '--mode',
      'frontend-minimal',
      '--outDir',
      artifactDirectory,
      '--emptyOutDir',
    ], {
      cwd: repositoryRoot,
      encoding: 'utf8',
      env: {
        ...process.env,
        HBS_RENDERER_ONLY_BUILD: '1',
      },
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
    })

    if (result.status !== 0 || result.error) {
      const details = [
        result.error instanceof Error ? result.error.message : '',
        result.stdout,
        result.stderr,
      ].filter(Boolean).join('\n').trim()
      throw new Error(`Minimal frontend build failed.\n${details}`)
    }

    const manifestPath = path.join(artifactDirectory, '.vite', 'manifest.json')
    if (!fs.existsSync(manifestPath)) {
      throw new Error('Minimal frontend build did not produce a Vite manifest.')
    }
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    const entry = Object.values(manifest).find((record) => (
      record && typeof record === 'object' && record.isEntry === true
    ))
    if (!entry) {
      throw new Error('Minimal frontend build did not produce a Renderer entry.')
    }

    const indexPath = path.join(artifactDirectory, 'index.html')
    if (!fs.statSync(indexPath, { throwIfNoEntry: false })?.isFile()) {
      throw new Error('Minimal frontend build did not produce index.html.')
    }
    const indexHtml = fs.readFileSync(indexPath, 'utf8')
    assertBuiltFile(entry.file, 'Renderer entry')
    assertHtmlReference(indexHtml, entry.file, 'Renderer entry')
    for (const cssFile of entry.css ?? []) {
      assertBuiltFile(cssFile, 'entry stylesheet')
      assertHtmlReference(indexHtml, cssFile, 'entry stylesheet')
    }

    console.log('Minimal independent frontend build and emitted entry closure passed.')
  } finally {
    fs.rmSync(artifactDirectory, { recursive: true, force: true })
  }
}

try {
  main()
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
}
