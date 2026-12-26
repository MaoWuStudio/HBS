// SPDX-License-Identifier: MPL-2.0
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync, realpathSync, writeFileSync } from 'node:fs'
import path from 'node:path'

// Read the installed documents, so a working checkout cannot mask a missing file in the tarball.
export function checkSdkPackage(consumer, name, expectedOutput) {
  const directory = path.join(consumer, 'node_modules', '@hongbaoshu', name)
  assert.equal(realpathSync(directory), path.join(realpathSync(consumer), 'node_modules', '@hongbaoshu', name))
  const read = file => readFileSync(path.join(directory, file), 'utf8')
  const manifest = JSON.parse(read('package.json'))
  assert.equal(manifest.name, '@hongbaoshu/' + name)
  assert.equal(manifest.license, 'MPL-2.0')
  assert.deepEqual(manifest.dependencies ?? {}, {})
  assert.equal(manifest.repository.url, 'git+https://github.com/MaoWuStudio/HBS.git')
  assert.equal(manifest.repository.directory, 'packages/' + name)
  assert.ok(read('CHANGELOG.md').trim())

  function quickStart(file) {
    const markdown = read(file)
    for (const [, link] of markdown.matchAll(/\]\(([^)]+)\)/gu)) {
      if (link.startsWith('https://') || link.startsWith('#')) continue
      const target = path.resolve(directory, link.split('#')[0])
      assert.ok(target.startsWith(directory + path.sep), `${file}: link outside the package: ${link}`)
      realpathSync(target)
    }
    const block = markdown.match(/^```ts\r?\n([\s\S]*?)^```\s*$/mu)
    assert.ok(block, `Missing TypeScript quick start in ${name}/${file}`)
    return block[1]
  }

  const snippet = quickStart('README.md')
  assert.equal(quickStart('README.zh-CN.md'), snippet, `${name}: keep both quick starts identical`)
  writeFileSync(path.join(consumer, 'quick-start.mts'), snippet)
  const output = execFileSync(process.execPath, ['quick-start.mts'], {
    cwd: consumer, windowsHide: true, encoding: 'utf8',
  })
  assert.equal(output.trim(), expectedOutput, `${name}: unexpected README output`)
  console.log(`${manifest.name} README (EN + zh-CN): ${expectedOutput}`)
  return manifest
}
