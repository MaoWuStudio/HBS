// SPDX-License-Identifier: MPL-2.0
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs'
import path from 'node:path'
import { Worker } from 'node:worker_threads'
import { build } from 'esbuild'
import ts from 'typescript'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { checkLegacyWindowsProvisioningCleanup } from './check-legacy-windows-provisioning-cleanup.mjs'
import { checkRepositoryDocs } from './check-repository-docs.mjs'
import { checkTestDiscovery, findFocusedTestCalls, stripsElectronRunAsNode } from './check-test-discovery.mjs'
import { inspectTestHygiene, listTrackedTestFiles } from './check-test-hygiene.mjs'
import { checkMobileSyncContracts, compileMobileSyncFiles, inspectMobileSyncSource } from './mobile-sync-contracts.mjs'

const repositoryRoot = path.resolve(import.meta.dirname, '../..')
const artifactBase = path.resolve(process.cwd(), '.tmp', 'test-artifacts')
const checkerSource = fs.readFileSync(new URL('./check-repository-structure.mjs', import.meta.url))
const policySource = fs.readFileSync(new URL('./repository-policy.mjs', import.meta.url))

function runGit(root, args) {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr.trim()}`)
}

function writeFixtureFile(root, relativePath, contents) {
  const filePath = path.join(root, ...relativePath.split('/'))
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, contents)
}

async function cleanupFixtures(directories) {
  while (directories.length > 0) {
    const target = path.resolve(directories.pop())
    const relative = path.relative(artifactBase, target)
    if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      throw new Error('test_cleanup_path_invalid')
    }
    await fs.promises.rm(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
}

describe('repository structure policy', () => {
  const fixtureDirectories = []

  afterEach(async () => {
    await cleanupFixtures(fixtureDirectories)
  })

  function createRepositoryFixture(files = {}) {
    fs.mkdirSync(artifactBase, { recursive: true })
    const root = fs.mkdtempSync(path.join(artifactBase, 'repo-structure-'))
    fixtureDirectories.push(root)

    writeFixtureFile(root, 'scripts/checks/check-repository-structure.mjs', checkerSource)
    writeFixtureFile(root, 'scripts/checks/repository-policy.mjs', policySource)
    writeFixtureFile(root, 'packages/harness-core/package.json', JSON.stringify({
      devDependencies: { vitest: '*' },
    }))
    for (const [relativePath, contents] of Object.entries(files)) {
      writeFixtureFile(root, relativePath, contents)
    }

    runGit(root, ['init', '--quiet'])
    runGit(root, ['add', '--all'])
    return root
  }

  function runStructureCheck(root) {
    return spawnSync(process.execPath, ['scripts/checks/check-repository-structure.mjs'], {
      cwd: root,
      encoding: 'utf8',
      env: process.env,
      windowsHide: true,
    })
  }

  it('ignores import examples in comments, strings, templates and regular expressions', () => {
    const root = createRepositoryFixture({
      'src/example.ts': [
        '// import fs from "node:fs"',
        '/* export { readFile } from "node:fs" */',
        'export const example = "import fs from \'node:fs\'"',
        'export const template = `require("node:fs")`',
        'export const pattern = /import fs from "node:fs"/',
      ].join('\n'),
    })
    const result = runStructureCheck(root)
    expect(result.status, result.stderr).toBe(0)
  })

  it.each([
    'import fs from "node:fs"',
    'export { readFile } from "node:fs"',
    'const fs = require("node:fs")',
    'const fs = module.require("node:fs")',
    'void import("node:fs")',
    'import fs = require("node:fs")',
    'type Fs = import("node:fs")',
    'const value = `${require("node:fs")}`',
  ])('retains real platform import rejection for %s', (source) => {
    const root = createRepositoryFixture({ 'src/runtime.ts': source })
    const result = runStructureCheck(root)
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('src/runtime.ts is Renderer-owned and must not import node:fs')
  })

  it('keeps module-format TypeScript inside the existing Renderer import boundary', () => {
    const root = createRepositoryFixture({ 'src/runtime.mts': 'import "node:fs"\n' })
    const result = runStructureCheck(root)
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('src/runtime.mts is Renderer-owned and must not import node:fs')
  })

  it('accepts different module sizes and layouts while preserving process boundaries', () => {
    const root = createRepositoryFixture({
      'src/Common/Mixed_name.ts': 'export const marker = "\u9225? \uE123"\n',
      'src/common/largeModule.ts': `${Array.from({ length: 2_001 }, () => '// review guidance').join('\n')}\n`,
      'src/services/client.ts': 'export const client = true\n',
      'electron/services/host.ts': 'export const host = true\n',
      'electron/legacy_file.ts': 'export const removedPath = "native/windows-isolation-addon"\n',
      'electron/services/config/crossOwner.ts': 'import "../harness/state"\n',
      'apps/desktop/index.ts': 'export const app = true\n',
      'sdk/client.ts': 'export const client = true\n',
      'packages/another-core/src/index.ts': 'export const value = true\n',
      'shared/domain/value.ts': 'export const value = true\n',
      'docs/agent-guide.md': '# Ordinary documentation\n',
    })

    const result = runStructureCheck(root)

    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain('Repository structure check passed.')
  })

  it('keeps Chat dispatch above Harness and routing, and AI orchestration above providers', () => {
    const result = runStructureCheck(createRepositoryFixture({
      'electron/services/harness/context/prefix.ts': 'import { type Route, resolve } from "../../chat/dispatch/runtime"',
      'electron/services/routing/route.ts': 'export { prepare } from "../chat/providers/prepare"',
      'electron/services/harness/agents/tasks.ts': 'import {} from "../../chat"',
      'electron/services/providers/auth/check.ts': 'void import("../../ai/provider-manager")',
      'electron/services/providers/cli/launch.ts': 'import run, { type Config } from "../../ai/cli"',
      'electron/services/providers/protocol/cache.ts': 'import "../../ai/register"',
    }))
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('must not load Chat dispatch at runtime via ../../chat/dispatch/runtime')
    expect(result.stderr).toContain('must not load Chat dispatch at runtime via ../chat/providers/prepare')
    expect(result.stderr).toContain('tasks.ts must not load Chat dispatch at runtime via ../../chat.')
    for (const name of ['provider-manager', 'cli', 'register']) {
      expect(result.stderr).toContain(`must not load AI orchestration at runtime via ../../ai/${name}`)
    }
  })

  it('accepts Host type references, forward imports and cross-domain tests', () => {
    const result = runStructureCheck(createRepositoryFixture({
      'electron/services/providers/cli/contract.ts': [
        'import type { ChatParams } from "../../ai/types"',
        'import { type ProviderConfig } from "../../ai/types"',
        'export type { Tool } from "../../ai/types"',
        'export { type Response } from "../../ai/types"',
        'type Route = import("../../ai/types").Route',
      ].join('\n'),
      'electron/services/ai/model.ts': 'import "../providers/cli/contract"',
      'electron/services/chat/dispatch/turn.ts': 'import "../../harness/context/prefix"',
      'electron/services/harness/context/prefix.test.ts': 'import "../../chat/dispatch/turn"',
    }))
    expect(result.status, result.stderr).toBe(0)
  })

  it('blocks optional plugin implementation imports in host and renderer runtime sources', () => {
    const result = runStructureCheck(createRepositoryFixture({
      'electron/main.ts': 'import "../plugins/browser-control/src/tool"',
      'src/client.ts': 'import "@/../plugins/terminal/src/main"; import "@xterm/addon-fit/internal"; import "playwright-core"',
      'src/test-support/View.ts': 'import "../../plugins/diff/src/view"',
      'src/indirect.ts': 'import "./test-support/View"',
      'src/sample.fixture.ts': 'import "playwright"; import "../plugins/browser/src/main"',
      'electron/main.test.ts': 'import "../plugins/computer-use/lib"',
    }))
    expect(result.status).toBe(1)
    for (const name of ['../plugins/browser-control/src/tool', '@/../plugins/terminal/src/main', '@xterm/addon-fit/internal', 'playwright-core']) {
      expect(result.stderr).toContain('must not import optional plugin implementation ' + name)
    }
    expect(result.stderr).toContain('src/indirect.ts must not import optional plugin implementation ../../plugins/diff/src/view')
    expect(result.stderr).toContain('src/indirect.ts is production source and must not import test-only helper ./test-support/View')
    expect(result.stderr).not.toMatch(/sample\.fixture|main\.test/)
  })

  it('blocks production sources from importing test-support, directory barrels, package test/support, and fixture helpers', () => {
    const result = runStructureCheck(createRepositoryFixture({
      'electron/services/providers/test-support/index.ts': 'export const req = {}\n',
      'electron/services/providers/test-support/builders.ts': 'export const req = {}\n',
      'electron/services/providers/testing/fetch-loopback-server.ts': 'export const listenOnFetchLoopback = () => {}\n',
      'electron/services/providers/testing/provider-vcr-harness.ts': 'export const runProviderVcr = () => {}\n',
      'electron/services/providers/prod.ts': [
        'import "./test-support/builders"',
        'import "./test-support"',
        'import "./test-support/"',
        'import "./testing/fetch-loopback-server"',
        'import "./testing/provider-vcr-harness"',
      ].join('\n'),
      'electron/services/providers/prod.test.ts': [
        'import "./test-support"',
        'import "./testing/fetch-loopback-server"',
      ].join('\n'),
      'packages/harness-core/test/support/harnessTestHelpers.ts': 'export const helper = true\n',
      'packages/harness-core/src/prod.ts': 'import "../test/support/harnessTestHelpers"\n',
      'shared/example.fixture.ts': 'export const sample = 1\n',
      'shared/prod.ts': 'import "./example.fixture"\n',
    }))
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('electron/services/providers/prod.ts is production source and must not import test-only helper ./test-support/builders')
    expect(result.stderr).toContain('electron/services/providers/prod.ts is production source and must not import test-only helper ./test-support')
    expect(result.stderr).toContain('electron/services/providers/prod.ts is production source and must not import test-only helper ./test-support/')
    expect(result.stderr).toContain('electron/services/providers/prod.ts is production source and must not import test-only helper ./testing/fetch-loopback-server')
    expect(result.stderr).not.toContain('provider-vcr-harness')
    expect(result.stderr).toContain('packages/harness-core/src/prod.ts is production source and must not import test-only helper ../test/support/harnessTestHelpers')
    expect(result.stderr).toContain('shared/prod.ts is production source and must not import test-only helper ./example.fixture')
    expect(result.stderr).not.toContain('prod.test.ts')
  })

  it('retains canonical instruction naming and fatal UTF-8 validation', () => {
    const root = createRepositoryFixture({
      'agent.md': '# wrong instruction filename\n',
      'src/invalid.ts': Buffer.from([0xc3, 0x28]),
    })

    const result = runStructureCheck(root)

    expect(result.status).toBe(1)
    expect(result.stderr).toContain('agent.md must use the canonical repository instruction filename AGENTS.md')
    expect(result.stderr).toContain('src/invalid.ts is not valid UTF-8')
  })

  it('retains process boundaries and the protocol emitter boundary regardless of directory depth', () => {
    const root = createRepositoryFixture({
      'electron/services/rendererLeak.ts': 'import "../../src/runtimeState"\n',
      'src/services/runtimeLeak.ts': 'import "node:fs"\n',
      'electron/unowned.ts': 'export const channel = "bridge:message"\n',
      'electron/template-unowned.ts': 'export const channel = `bridge:message`\n',
      'electron/services/config/rendererLeak.ts': 'import "../../../src/runtimeState"\n',
      'src/runtimeLeak.ts': 'import fs from "node:fs"\nexport { fs }\n',
      'src/electronLeak.ts': 'import "../electron/main"\n',
      'src/harnessLeak.ts': 'import "../packages/harness-core/src/index"\n',
      'shared/electronLeak.ts': 'import "electron/main"\n',
      'packages/ai/src/protocol.ts': 'import "../../../shared/providers/providerToolProtocol"\n',
      'packages/ai/src/hostLeak.ts': 'import "../../../electron/services/ai"\nimport "@hongbaoshu/harness-core"\n',
      'packages/harness-core/src/appLeak.ts': 'import "../../../src/store/index"\n',
    })

    const result = runStructureCheck(root)

    expect(result.status).toBe(1)
    expect(result.stderr).toContain('electron/services/rendererLeak.ts must not import Renderer-owned module ../../src/runtimeState')
    expect(result.stderr).toContain('src/services/runtimeLeak.ts is Renderer-owned and must not import node:fs')
    expect(result.stderr).toContain('electron/unowned.ts must emit bridge:message through electron/main/protocol-message-emitter.ts')
    expect(result.stderr).toContain('electron/template-unowned.ts must emit bridge:message through electron/main/protocol-message-emitter.ts')
    expect(result.stderr).toContain('electron/services/config/rendererLeak.ts must not import Renderer-owned module ../../../src/runtimeState')
    expect(result.stderr).toContain('src/runtimeLeak.ts is Renderer-owned and must not import node:fs')
    expect(result.stderr).toContain('src/electronLeak.ts must not import Electron implementation ../electron/main')
    expect(result.stderr).toContain('src/harnessLeak.ts is Renderer-owned and must not import ../packages/harness-core/src/index')
    expect(result.stderr).toContain('shared/electronLeak.ts is a process-neutral contract and must not import electron/main')
    expect(result.stderr).not.toContain('packages/ai/src/protocol.ts')
    expect(result.stderr).toContain('packages/ai/src/hostLeak.ts is a portable model protocol and must not import ../../../electron/services/ai')
    expect(result.stderr).toContain('packages/ai/src/hostLeak.ts is a portable model protocol and must not import @hongbaoshu/harness-core')
    expect(result.stderr).toContain('packages/harness-core/src/appLeak.ts is Harness Core-owned and must not import ../../../src/store/index')
  })

  it('uses the Core manifest without allowing platform imports or test dependencies into runtime code', () => {
    const root = createRepositoryFixture({
      'packages/harness-core/package.json': JSON.stringify({
        dependencies: { '@example/pure': '*', electron: '*' },
        peerDependencies: { 'pure-peer': '*' },
        optionalDependencies: { 'pure-optional': '*' },
        devDependencies: { vitest: '*', 'fixture-helper': '*' },
      }),
      'packages/harness-core/src/declared.ts': 'import "@example/pure/parser"\nimport "pure-peer"\nimport "pure-optional"\n',
      'packages/harness-core/test/fixture.test.ts': 'import "vitest"\nimport "fixture-helper"\n',
      'packages/harness-core/src/undeclared.ts': 'import "missing-package"\n',
      'packages/harness-core/src/testLeak.ts': 'import "fixture-helper"\n',
      'packages/harness-core/src/platformLeak.ts': 'import "electron/main"\nimport "node:fs"\n',
    })

    const result = runStructureCheck(root)

    expect(result.status).toBe(1)
    expect(result.stderr).not.toContain('src/declared.ts')
    expect(result.stderr).not.toContain('test/fixture.test.ts')
    expect(result.stderr).toContain('must not import missing-package')
    expect(result.stderr).toContain('must not import fixture-helper')
    expect(result.stderr).toContain('must not import electron/main')
    expect(result.stderr).toContain('must not import node:fs')
  })

  it('keeps the public frontend contract independent from Renderer implementation details', () => {
    const root = createRepositoryFixture({
      'packages/frontend-api/src/internalLeak.ts': 'import { useWorkbenchStore } from "@/store"\nexport { useWorkbenchStore }\n',
      'packages/frontend-api/src/packageLeak.ts': 'import { create } from "zustand"\nexport { create }\n',
      'packages/frontend-api/src/reactBinding.ts': 'import { createContext } from "react"\nexport { createContext }\n',
      'packages/frontend-api/src/localContract.ts': 'export interface Contract { readonly id: string }\n',
      'packages/frontend-api/src/public.ts': 'export type { Contract } from "./localContract"\n',
    })

    const result = runStructureCheck(root)

    expect(result.status).toBe(1)
    expect(result.stderr).toContain('packages/frontend-api/src/internalLeak.ts is part of the public frontend contract and must not import implementation dependency @/store')
    expect(result.stderr).toContain('packages/frontend-api/src/packageLeak.ts is part of the public frontend contract and must not import implementation dependency zustand')
    expect(result.stderr).not.toContain('packages/frontend-api/src/reactBinding.ts')
    expect(result.stderr).not.toContain('packages/frontend-api/src/public.ts')
  })

  it('keeps the minimal frontend independent from the default HBS implementation', () => {
    const root = createRepositoryFixture({
      'src/frontends/minimal/storeLeak.tsx': 'import { useWorkbenchStore } from "@/store"\nexport { useWorkbenchStore }\n',
      'src/frontends/minimal/runtimeLeak.tsx': 'import "../../frontend-runtime/DefaultHbsFrontendRuntime"\n',
      'src/frontends/minimal/publicContract.tsx': 'import { useHbsSessions } from "@hongbaoshu/frontend-api/experimental"\nexport { useHbsSessions }\n',
      'src/frontends/minimal/reactBinding.tsx': 'import { useMemo } from "react"\nexport { useMemo }\n',
      'src/frontends/minimal/styles.css': '.root { display: block; }\n',
      'src/frontends/minimal/root.tsx': 'import "./styles.css"\nexport const Root = () => null\n',
    })

    const result = runStructureCheck(root)

    expect(result.status).toBe(1)
    expect(result.stderr).toContain('src/frontends/minimal/storeLeak.tsx is an independent frontend consumer and must not import HBS implementation dependency @/store')
    expect(result.stderr).toContain('src/frontends/minimal/runtimeLeak.tsx is an independent frontend consumer and must not import HBS implementation dependency ../../frontend-runtime/DefaultHbsFrontendRuntime')
    expect(result.stderr).not.toContain('src/frontends/minimal/publicContract.tsx')
    expect(result.stderr).not.toContain('src/frontends/minimal/reactBinding.tsx')
    expect(result.stderr).not.toContain('src/frontends/minimal/root.tsx')
  })

  it('keeps the default product frontend independent from the minimal acceptance frontend', () => {
    const root = createRepositoryFixture({
      'src/frontends/default/minimalLeak.tsx': 'import "../minimal/MinimalFrontendRoot"\n',
      'src/frontends/default/productUi.tsx': 'import "../../components/layout/AppShell"\n',
    })

    const result = runStructureCheck(root)

    expect(result.status).toBe(1)
    expect(result.stderr).toContain('src/frontends/default/minimalLeak.tsx is the default product frontend and must not import the minimal acceptance frontend ../minimal/MinimalFrontendRoot')
    expect(result.stderr).not.toContain('src/frontends/default/productUi.tsx')
  })

  it('prevents bundled plugins and standalone extensions from importing Host or Renderer internals', () => {
    const root = createRepositoryFixture({
      'shared/ui/popupPlacement.ts': 'export const placement = "bottom"\n',
      'plugins/shared/plugin-i18n.ts': 'export const t = (k: string) => k\n',
      'plugins/secretary/ui/valid.mjs': 'import "@hongbaoshu/frontend-api/plugin"\nimport "../../shared/plugin-i18n"\nimport "../../../shared/ui/popupPlacement"\n',
      'plugins/secretary/ui/rendererLeak.mjs': 'import "../../../src/store/index"\n',
      'plugins/office/hostLeak.mjs': 'import "../../electron/main"\nimport "electron"\n',
      'plugins/browser/src/siblingLeak.ts': 'import "../../terminal/src/main"\n',
      'extensions/board/ui/src/valid.ts': 'import "@hongbaoshu/frontend-api/plugin"\n',
      'extensions/board/runtime/src/hostLeak.ts': 'import "../../../../electron/services/ai"\nimport "@hongbaoshu/harness-core"\n',
      'extensions/board/ui/src/sharedLeak.ts': 'import "../../../../shared/ui/popupPlacement"\n',
      'extensions/example/test/verify-zip.mjs': 'import "electron"\n',
    })

    const result = runStructureCheck(root)

    expect(result.status).toBe(1)
    expect(result.stderr).not.toContain('plugins/secretary/ui/valid.mjs')
    expect(result.stderr).not.toContain('extensions/board/ui/src/valid.ts')
    expect(result.stderr).not.toContain('extensions/example/test/verify-zip.mjs')
    expect(result.stderr).toContain('plugins/secretary/ui/rendererLeak.mjs is plugin-owned and must not import Host or Renderer implementation ../../../src/store/index')
    expect(result.stderr).toContain('plugins/office/hostLeak.mjs is plugin-owned and must not import Host or Renderer implementation ../../electron/main')
    expect(result.stderr).toContain('plugins/office/hostLeak.mjs is plugin-owned and must not import Host or Renderer implementation electron')
    expect(result.stderr).toContain('plugins/browser/src/siblingLeak.ts is plugin-owned and must not import Host or Renderer implementation ../../terminal/src/main')
    expect(result.stderr).toContain('extensions/board/runtime/src/hostLeak.ts is a standalone extension and must not import Host or Renderer implementation ../../../../electron/services/ai')
    expect(result.stderr).toContain('extensions/board/runtime/src/hostLeak.ts is a standalone extension and must not import Host or Renderer implementation @hongbaoshu/harness-core')
    expect(result.stderr).toContain('extensions/board/ui/src/sharedLeak.ts is a standalone extension and must not import Host or Renderer implementation ../../../../shared/ui/popupPlacement')
  })
})

describe('repository docs check', () => {
  const fixtureDirectories = []

  afterEach(async () => {
    await cleanupFixtures(fixtureDirectories)
  })

  function createRepositoryFixture(files, { untracked = [] } = {}) {
    fs.mkdirSync(artifactBase, { recursive: true })
    const root = fs.mkdtempSync(path.join(artifactBase, 'repo-docs-'))
    fixtureDirectories.push(root)

    runGit(root, ['init', '--quiet'])
    for (const [relativePath, contents] of Object.entries(files)) {
      writeFixtureFile(root, relativePath, contents)
    }

    const tracked = Object.keys(files).filter((relativePath) => !untracked.includes(relativePath))
    runGit(root, ['add', '--', ...tracked])
    return root
  }

  it('checks tracked and non-ignored untracked first-party docs while handling links, anchors, fences, and workspace manifests', () => {
    const root = createRepositoryFixture({
      '.gitignore': 'scratch.md\n',
      'package.json': JSON.stringify({ scripts: { verify: 'echo verify' } }),
      'README.md': [
        '`npm run verify`',
        '',
        '```sh',
        'npm run verify',
        '[example syntax](missing-inside-fence.md)',
        '```',
        '',
        '# Overview',
        '',
        '[guide](docs/guide.md#details)',
        '[space](<docs/with space.md#space-section>)',
        '[external](https://example.com/guide)',
        '[protocol relative](//example.com/guide)',
        '[section](#overview)',
        '[code line](packages/widget/src/index.ts#L1)',
        '[guide reference][guide-ref]',
        '',
        '[guide-ref]: docs/guide.md#details',
      ].join('\n'),
      'docs/guide.md': '# Details\n',
      'docs/with space.md': '# Space section\n',
      'extensions/new-ext/README.md': '# New Extension\n\nSee [guide](../../docs/guide.md#details).\n',
      'packages/widget/package.json': JSON.stringify({ scripts: { test: 'echo test' } }),
      'packages/widget/README.md': 'Run `npm run test`. See [entry](src/index.ts).\n',
      'packages/widget/src/index.ts': 'export {}\n',
      'third_party/vendor/README.md': 'npm run missing\n[missing](nowhere.md)\n',
      'scratch.md': 'npm run missing\n[missing](nowhere.md)\n',
    }, { untracked: ['scratch.md', 'extensions/new-ext/README.md'] })

    const result = checkRepositoryDocs({ repositoryRoot: root })

    expect(result.errors).toEqual([])
    expect(result.checkedFiles).toContain('README.md')
    expect(result.checkedFiles).toContain('extensions/new-ext/README.md')
    expect(result.checkedFiles).toContain('packages/widget/README.md')
    expect(result.checkedFiles).not.toContain('scratch.md')
    expect(result.checkedFiles).not.toContain('third_party/vendor/README.md')
  })

  it('flags missing heading anchors, raw HTML-only anchors, and HBS vs GitHub slug divergences', () => {
    const root = createRepositoryFixture({
      'package.json': JSON.stringify({ scripts: {} }),
      'docs/target.md': [
        '# Target Guide',
        '',
        '## SillyTavern / Prompt Pack 字段映射',
        '',
        '<a id="html-only-anchor"></a>',
        '## 实际小节',
      ].join('\n'),
      'README.md': [
        '# Home',
        '',
        '[missing self](#nonexistent)',
        '[missing cross](docs/target.md#nonexistent)',
        '[html anchor](docs/target.md#html-only-anchor)',
        '[github double hyphen](docs/target.md#sillytavern--prompt-pack-字段映射)',
        '[hbs single hyphen](docs/target.md#sillytavern-prompt-pack-字段映射)',
      ].join('\n'),
      'extensions/untracked/README.md': '[broken](missing.md)\n',
    }, { untracked: ['extensions/untracked/README.md'] })

    const result = checkRepositoryDocs({ repositoryRoot: root })

    expect(result.errors).toEqual(expect.arrayContaining([
      'README.md:3 links to missing heading anchor "#nonexistent"',
      'README.md:4 links to missing heading anchor "#nonexistent" in docs/target.md',
      'README.md:5 links to missing heading anchor "#html-only-anchor" in docs/target.md',
      'README.md:6 links to heading anchor "#sillytavern--prompt-pack-字段映射" in docs/target.md which diverges between HBS and GitHub heading slugs',
      'README.md:7 links to heading anchor "#sillytavern-prompt-pack-字段映射" in docs/target.md which diverges between HBS and GitHub heading slugs',
      'extensions/untracked/README.md:1 links to missing relative path "missing.md"',
    ]))
  })

  it('aggregates missing scripts and links and uses the nearest package.json', () => {
    const root = createRepositoryFixture({
      'package.json': JSON.stringify({ scripts: { verify: 'echo verify' } }),
      'README.md': [
        'npm run missing-root',
        '[missing](docs/missing.md)',
        '```markdown',
        '[example syntax](missing-inside-fence.md)',
        'npm run missing-fenced',
        '```',
      ].join('\n'),
      'packages/widget/package.json': JSON.stringify({ scripts: { test: 'echo test' } }),
      'packages/widget/README.md': 'npm run verify\n',
    })

    const result = checkRepositoryDocs({ repositoryRoot: root })

    expect(result.errors).toHaveLength(4)
    expect(result.errors).toEqual(expect.arrayContaining([
      'README.md:1 references npm script "missing-root", but package.json does not define it',
      'README.md:5 references npm script "missing-fenced", but package.json does not define it',
      'README.md:2 links to missing relative path "docs/missing.md"',
      'packages/widget/README.md:1 references npm script "verify", but packages/widget/package.json does not define it',
    ]))
    expect(result.errors.join('\n')).not.toContain('missing-inside-fence.md')
  })
})

describe('legacy Windows provisioning cleanup check', () => {
  const fixtureDirectories = []

  afterEach(async () => {
    await cleanupFixtures(fixtureDirectories)
  })

  function createRepositoryFixture(files) {
    fs.mkdirSync(artifactBase, { recursive: true })
    const root = fs.mkdtempSync(path.join(artifactBase, 'hbs-legacy-cleanup-check-'))
    fixtureDirectories.push(root)
    for (const [relativePath, contents] of Object.entries(files)) {
      writeFixtureFile(root, relativePath, contents)
    }
    runGit(root, ['init', '--quiet'])
    runGit(root, ['add', '--all'])
    return root
  }

  it('skips cleanly when the retired cleanup is absent', () => {
    const root = createRepositoryFixture({
      'package.json': '{}\n',
    })

    expect(checkLegacyWindowsProvisioningCleanup({ repositoryRoot: root })).toEqual({
      checked: false,
      errors: [],
    })
  })

  it('accepts an inventory-only cleanup with an early fail-closed Apply guard', () => {
    const root = createRepositoryFixture({
      'installer/cleanup/remove-windows-sandbox-legacy-provisioning.ps1': [
        'param([switch]$Apply)',
        'if ($Apply) { throw "HBS_LEGACY_SANDBOX_CLEANUP_APPLY_DISABLED: disabled" }',
        '$AccountNamePattern = "HbsSbxO_*"',
        '',
      ].join('\n'),
    })

    expect(checkLegacyWindowsProvisioningCleanup({ repositoryRoot: root })).toEqual({
      checked: true,
      errors: [],
    })
  })

  it('rejects a cleanup that no longer fails closed for Apply', () => {
    const root = createRepositoryFixture({
      'installer/cleanup/remove-windows-sandbox-legacy-provisioning.ps1': [
        'param([switch]$Apply)',
        '$AccountNamePattern = "HbsSbxO_*"',
        '',
      ].join('\n'),
    })

    const result = checkLegacyWindowsProvisioningCleanup({ repositoryRoot: root })

    expect(result.errors).toContain('installer/cleanup/remove-windows-sandbox-legacy-provisioning.ps1 must keep -Apply fail-closed')
  })

  it('rejects late guards and mutations', () => {
    const root = createRepositoryFixture({
      'installer/cleanup/remove-windows-sandbox-legacy-provisioning.ps1': [
        'param([switch]$Apply)',
        '$AccountNamePattern = "HbsSbxO_*"',
        'if ($Apply) { throw "HBS_LEGACY_SANDBOX_CLEANUP_APPLY_DISABLED: disabled" }',
        'Remove-Item -LiteralPath "C:\\unsafe"',
        '',
      ].join('\n'),
    })

    const result = checkLegacyWindowsProvisioningCleanup({ repositoryRoot: root })

    expect(result.errors).toContain('installer/cleanup/remove-windows-sandbox-legacy-provisioning.ps1 must reject -Apply before inventory setup')
    expect(result.errors).toContain('installer/cleanup/remove-windows-sandbox-legacy-provisioning.ps1 is inventory-only and must not contain remove-item')
  })

  it('finds case-insensitive active wiring in tracked and untracked repository entry points', () => {
    const root = createRepositoryFixture({
      'installer/cleanup/remove-windows-sandbox-legacy-provisioning.ps1': [
        'param([switch]$Apply)',
        'if ($Apply) { throw "HBS_LEGACY_SANDBOX_CLEANUP_APPLY_DISABLED: disabled" }',
        '$AccountNamePattern = "HbsSbxO_*"',
        '',
      ].join('\n'),
      '.github/workflows/reactivate.YAML': 'run: REMOVE-WINDOWS-SANDBOX-LEGACY-PROVISIONING.PS1\n',
      'native/reactivate.rs': 'const CLEANUP: &str = "remove-windows-sandbox-legacy-provisioning.ps1";\n',
      'scripts/reactivate.CMD': '@echo off\r\npowershell remove-windows-sandbox-legacy-provisioning.ps1\r\n',
    })
    writeFixtureFile(
      root,
      'tools/untracked-reactivate.bat',
      '@echo off\r\npowershell REMOVE-WINDOWS-SANDBOX-LEGACY-PROVISIONING.PS1\r\n',
    )

    const result = checkLegacyWindowsProvisioningCleanup({ repositoryRoot: root })

    expect(result.errors).toContain('.github/workflows/reactivate.YAML must not wire the transitional Windows provisioning cleanup into an active path')
    expect(result.errors).toContain('native/reactivate.rs must not wire the transitional Windows provisioning cleanup into an active path')
    expect(result.errors).toContain('scripts/reactivate.CMD must not wire the transitional Windows provisioning cleanup into an active path')
    expect(result.errors).toContain('tools/untracked-reactivate.bat must not wire the transitional Windows provisioning cleanup into an active path')
  })

  it('fails closed when repository files cannot be enumerated', () => {
    fs.mkdirSync(artifactBase, { recursive: true })
    const root = fs.mkdtempSync(path.join(artifactBase, 'hbs-legacy-cleanup-check-broken-git-'))
    fixtureDirectories.push(root)
    writeFixtureFile(root, '.git', 'gitdir: missing-git-directory\n')
    writeFixtureFile(
      root,
      'installer/cleanup/remove-windows-sandbox-legacy-provisioning.ps1',
      [
        'param([switch]$Apply)',
        'if ($Apply) { throw "HBS_LEGACY_SANDBOX_CLEANUP_APPLY_DISABLED: disabled" }',
        '$AccountNamePattern = "HbsSbxO_*"',
        '',
      ].join('\n'),
    )

    const result = checkLegacyWindowsProvisioningCleanup({ repositoryRoot: root })

    expect(result.errors).toContain('Unable to enumerate repository files for legacy cleanup wiring validation')
  })
})

describe.runIf(process.platform === 'win32')('Windows launcher preinstall guard', () => {
  const parent = path.resolve('.tmp/test-artifacts')
  let root

  beforeEach(() => {
    fs.mkdirSync(parent, { recursive: true })
    root = fs.mkdtempSync(path.join(parent, 'launcher-'))
    fs.mkdirSync(path.join(root, 'scripts/checks'), { recursive: true })
    fs.copyFileSync('启动工作台.bat', path.join(root, 'launch.bat'))
    fs.copyFileSync('scripts/checks/check-node-modules-locks.cjs', path.join(root, 'scripts/checks/check-node-modules-locks.cjs'))
    const { engines } = JSON.parse(fs.readFileSync('package.json', 'utf8'))
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ version: '1', engines }))
    fs.writeFileSync(path.join(root, 'package-lock.json'), '{}')
    fs.writeFileSync(path.join(root, 'npm.cmd'), '@echo off\r\nif "%1"=="--version" (echo 11.0.0 & exit /b 0)\r\necho %1>>called.txt\r\nexit /b -4082\r\n')
    writeFixtureFile(root, 'scripts/build/prepare-bundled-powershell.cjs', 'if (process.argv[2] !== "--print-ready") process.exitCode = 1')
  })

  afterEach(() => {
    if (path.dirname(root) === parent) fs.rmSync(root, { recursive: true, force: true })
  })

  function launch(options = '--ci') {
    return spawnSync(process.env.ComSpec, ['/d', '/c', `launch.bat ${options}`], {
      cwd: root, windowsHide: true, encoding: 'utf8',
      env: { ...process.env, HBS_NO_PAUSE: '1', PATH: root + path.delimiter + process.env.PATH },
    })
  }

  function installFixtureDependencies() {
    writeFixtureFile(root, 'node_modules/.package-lock.json', '{}')
    writeFixtureFile(root, 'node_modules/electron/package.json', '{"main":"index.cjs","version":"45.0.0"}')
    writeFixtureFile(root, 'node_modules/electron/index.cjs', 'module.exports = __filename')
  }

  it('keeps help and preflight read-only when the pinned shell needs preparation', () => {
    installFixtureDependencies()
    const help = launch('--help')
    expect(help.status, help.stderr).toBe(0)
    expect(help.stdout).toContain('launch.bat [options]')
    expect(launch('--invalid').status).toBe(2)
    const check = launch('--check')
    expect(check.status).toBe(1)
    expect(check.stdout).toContain('HBS dev')
    expect(check.stdout).not.toContain('HBS v1')
    expect(check.stdout).toContain('npm run prepare:powershell')
    expect(fs.existsSync(path.join(root, 'called.txt'))).toBe(false)
  })

  const bundledShell = path.resolve('build/powershell', `win32-${process.arch}`, 'pwsh.exe')
  it.skipIf(!fs.existsSync(bundledShell))('reports Electron memory exhaustion without suggesting a native rebuild', () => {
    installFixtureDependencies()
    writeFixtureFile(root, 'scripts/build/prepare-bundled-powershell.cjs',
      `console.log(${JSON.stringify(path.relative(root, bundledShell))})`)
    writeFixtureFile(root, 'npm.cmd', [
      '@echo off',
      'if "%1"=="--version" (echo 11.0.0 & exit /b 0)',
      'exit /b -536870904',
    ].join('\r\n'))
    const result = launch('--electron-dev')
    expect(result.status | 0, result.stdout + result.stderr).toBe(-536870904)
    expect(result.stdout).toContain('ran out of memory (0xE0000008)')
    expect(result.stdout).not.toContain('rebuild:native')
  })

  it.skipIf(!fs.existsSync(bundledShell))('hands off a cold launch to bundled PowerShell once and preserves the npm mode and exit status', () => {
    installFixtureDependencies()
    const executable = path.relative(root, bundledShell)
    writeFixtureFile(root, 'scripts/build/prepare-bundled-powershell.cjs', [
      'const fs = require("node:fs")',
      'if (process.argv[2] === "--print-ready") {',
      `  if (fs.existsSync("prepared")) console.log(${JSON.stringify(executable)})`,
      '} else fs.appendFileSync("prepared", "once")',
    ].join('\n'))
    writeFixtureFile(root, 'npm.cmd', [
      '@echo off',
      'if "%1"=="--version" (echo 11.0.0 & exit /b 0)',
      'echo %*>>called.txt',
      'if "%1"=="ci" exit /b 0',
      'where.exe pwsh.exe',
      'exit /b 37',
    ].join('\r\n'))
    const result = launch('--install --mirror --minimal')
    expect(result.status, result.stdout + result.stderr).toBe(37)
    expect(result.stdout).toContain('HBS | PowerShell 7.')
    expect(result.stdout).toContain(bundledShell)
    expect(fs.readFileSync(path.join(root, 'prepared'), 'utf8')).toBe('once')
    expect(fs.readFileSync(path.join(root, 'called.txt'), 'utf8').trim().split(/\r?\n/u)).toEqual(['ci', '--silent run dev:frontend:minimal'])
    const warm = launch('--electron-dev')
    expect(warm.status, warm.stdout + warm.stderr).toBe(37)
    expect(warm.stdout).toContain('HBS | PowerShell 7.')
    expect(warm.stdout).not.toContain('preparing the pinned HBS runtime')
    expect(fs.readFileSync(path.join(root, 'called.txt'), 'utf8').trim()).toMatch(/--silent run electron:dev$/u)
    const defaultLaunch = launch('')
    expect(defaultLaunch.status, defaultLaunch.stdout + defaultLaunch.stderr).toBe(37)
    expect(fs.readFileSync(path.join(root, 'called.txt'), 'utf8').trim()).toMatch(/--silent run dev$/u)
  })

  it('propagates a negative npm status and stops before reporting success', () => {
    const result = launch()
    expect(result.stdout).toContain('failed with exit code -4082')
    expect(result.status | 0).toBe(-4082)
    expect(result.stdout).not.toContain('dependencies synced')
    expect(fs.readFileSync(path.join(root, 'called.txt'), 'utf8').trim()).toBe('ci')
  })

  it('rejects vulnerable Node 26 releases below 26.15.1 in package manifests and launcher preflight', () => {
    const expectedEngine = '^22.22.2 || ^24.15.0 || >=26.15.1'
    for (const manifest of ['package.json', 'packages/harness-core/package.json', 'packages/frontend-api/package.json']) {
      const parsed = JSON.parse(fs.readFileSync(path.join(repositoryRoot, manifest), 'utf8'))
      expect(parsed.engines?.node, manifest).toBe(expectedEngine)
    }
    const lockPackages = JSON.parse(fs.readFileSync(path.join(repositoryRoot, 'package-lock.json'), 'utf8')).packages
    for (const key of ['', 'packages/harness-core', 'packages/frontend-api']) {
      expect(lockPackages[key]?.engines?.node, key || 'root').toBe(expectedEngine)
    }

    const runCheckWithNode = (nodeVersion) => {
      fs.writeFileSync(
        path.join(root, 'node.cmd'),
        `@echo off\r\necho ${nodeVersion}\r\nexit /b 0\r\n`,
      )
      return launch('--check')
    }

    const vulnerable = runCheckWithNode('v26.15.0')
    expect(vulnerable.stdout).toContain('Node.js   FAIL  v26.15.0')
    expect(vulnerable.stdout).toContain('>=26.15.1')
    expect(vulnerable.status).toBe(1)

    const patched = runCheckWithNode('v26.15.1')
    expect(patched.stdout).toContain('Node.js   OK    v26.15.1')
  })

  it('blocks npm on an exclusive file handle without touching file contents or mtime', async () => {
    const file = path.join(root, 'node_modules/better-sqlite3/prebuilds/win32-x64/better_sqlite3.node')
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, 'intact')
    const before = fs.statSync(file).mtimeMs
    const shell = path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe')
    const script = '$h=[IO.File]::Open($env:HBS_LOCK_FILE,"Open","Read","None"); try { [Console]::WriteLine("locked"); [Console]::ReadLine() } finally { $h.Dispose() }'
    const child = spawn(shell, ['-NoProfile', '-Command', script], { env: { ...process.env, HBS_LOCK_FILE: file }, windowsHide: true })
    const closed = once(child, 'close')
    try {
      const [ready] = await Promise.race([once(child.stdout, 'data'), closed.then(() => { throw new Error('lock fixture exited early') })])
      expect(ready.toString()).toContain('locked')
      const result = launch()
      expect(result.status).not.toBe(0)
      expect(result.stderr).toContain(file)
      expect(result.stderr).toContain('PID ' + child.pid)
      expect(fs.existsSync(path.join(root, 'called.txt'))).toBe(false)
    } finally {
      child.stdin.end('\n')
      await closed
    }
    expect(fs.readFileSync(file, 'utf8')).toBe('intact')
    expect(fs.statSync(file).mtimeMs).toBe(before)
  })

  it('reports the PID of a running executable under this node_modules', async () => {
    const directory = path.join(root, 'node_modules/runtime')
    fs.mkdirSync(directory, { recursive: true })
    const exe = path.join(directory, 'ping.exe')
    fs.copyFileSync(path.join(process.env.SystemRoot, 'System32/ping.exe'), exe)
    const child = spawn(exe, ['-t', '127.0.0.1'], { windowsHide: true })
    const closed = once(child, 'close')
    try {
      await once(child, 'spawn')
      const result = launch()
      expect(result.stderr).toContain('PID ' + child.pid + ' ping.exe')
      expect(result.status).not.toBe(0)
      expect(fs.existsSync(path.join(root, 'called.txt'))).toBe(false)
    } finally {
      child.kill()
      await closed
    }
  })
})

describe('code highlight worker bundle', () => {
  it('runs the browser code highlighter off thread without a DOM and transfers multiline tokens intact', async () => {
    const { outputFiles } = await build({
      entryPoints: ['src/components/content/codeHighlight.worker.ts'],
      bundle: true,
      platform: 'browser',
      format: 'esm',
      write: false,
    })
    const entry = `
      import { parentPort } from 'node:worker_threads'
      globalThis.self = { postMessage: value => parentPort.postMessage(value) }
      ${outputFiles[0].text}
      parentPort.once('message', data => self.onmessage({ data }))
    `
    const worker = new Worker(new URL('data:text/javascript;charset=utf-8,' + encodeURIComponent(entry)))
    try {
      const text = '/*\n' + '跨段注释\n'.repeat(1200) + '*/\nconst tail = "完整";\n'
      const response = once(worker, 'message')
      worker.postMessage({ text, language: 'typescript' })
      const [lines] = await response
      expect(lines[1000][0].classes).toContain('hljs-comment')
      expect(lines.at(-2)[0].classes).toContain('hljs-keyword')
      expect(lines.map((line) => line.map((token) => token.text).join('')).join('\n')).toBe(text)
    } finally {
      await worker.terminate()
    }
  })
})

describe('mobile desktop-contract sync boundary', () => {
  const fixturePath = path.join(repositoryRoot, 'shared/mobile-sync-fixture.ts')

  it('keeps the complete handoff closure pure and compiles it with the mobile options', () => {
    const files = checkMobileSyncContracts(repositoryRoot)
    expect(files).toContain(path.join(repositoryRoot, 'shared/links/hongbaoshuAddress.ts'))
    expect(files).toContain(path.join(repositoryRoot, 'packages/ai/src/protocol.ts'))
    expect(files).not.toContain(path.join(repositoryRoot, 'packages/ai/src/model.ts'))
  })

  it('requires a type-only import just as the mobile compiler does', () => {
    const typeFile = path.join(repositoryRoot, 'shared/mobile-sync-type-fixture.ts').replaceAll('\\', '/')
    const consumerFile = path.join(repositoryRoot, 'shared/mobile-sync-consumer-fixture.ts').replaceAll('\\', '/')
    const sources = new Map([
      [typeFile, 'export interface PortableType { value: string }'],
      [consumerFile, 'import { PortableType } from "./mobile-sync-type-fixture"; export const value: PortableType = { value: "test" }'],
    ])
    const readFile = ts.sys.readFile
    const fileExists = ts.sys.fileExists
    const read = vi.spyOn(ts.sys, 'readFile').mockImplementation((file) => sources.get(file.replaceAll('\\', '/')) ?? readFile(file))
    const exists = vi.spyOn(ts.sys, 'fileExists').mockImplementation((file) => sources.has(file.replaceAll('\\', '/')) || fileExists(file))
    try {
      expect(() => compileMobileSyncFiles([typeFile, consumerFile])).toThrow('must be imported using a type-only import')
      sources.set(consumerFile, 'import type { PortableType } from "./mobile-sync-type-fixture"; export const value: PortableType = { value: "test" }')
      expect(() => compileMobileSyncFiles([typeFile, consumerFile])).not.toThrow()
    } finally {
      read.mockRestore()
      exists.mockRestore()
    }
  })

  it.each([
    'const sharedValue = 1', 'let sharedValue = 1', 'var sharedValue = 1',
    'function sharedFunction() {}', 'class SharedClass {}',
    'interface SharedType {}', 'type SharedType = string', 'enum SharedEnum { Value }',
    'declare const sharedValue: string',
    'if (true) { var sharedValue = 1 }',
    'for (var sharedIndex = 0; sharedIndex < 1; sharedIndex++) {}',
  ])('rejects global declarations in a script: %s', (source) => {
    expect(() => inspectMobileSyncSource(fixturePath, source, repositoryRoot)).toThrow('Global declaration in script')
  })

  it('allows module-local declarations and a harmless empty script', () => {
    for (const source of ['export {}; const moduleValue = 1', 'export type Local = string', '// no declarations', '{ let blockLocal = 1 }', '(function () { var functionLocal = 1 })()']) {
      expect(inspectMobileSyncSource(fixturePath, source, repositoryRoot)).toEqual([])
    }
  })

  it.each([
    'export {}; declare global { interface GlobalValue {} }',
    'declare module "ambient" {}',
    '/// <reference lib="dom" />\nexport {}',
  ])('rejects explicit ambient declarations or references: %s', (source) => {
    expect(() => inspectMobileSyncSource(fixturePath, source, repositoryRoot)).toThrow()
  })
})

describe('test hygiene check', () => {
  const fixtureDirectories = []

  afterEach(async () => {
    await cleanupFixtures(fixtureDirectories)
  })

  function createHygieneFixture(files) {
    fs.mkdirSync(artifactBase, { recursive: true })
    const root = fs.mkdtempSync(path.join(artifactBase, 'test-hygiene-'))
    fixtureDirectories.push(root)
    runGit(root, ['init', '--quiet'])
    for (const [relativePath, contents] of Object.entries(files)) {
      writeFixtureFile(root, relativePath, contents)
    }
    runGit(root, ['add', '--all'])
    runGit(root, ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--quiet', '-m', 'init'])
    return root
  }

  it('classifies file size buckets and counts duplication signals across test files', () => {
    const repeatLines = (count) => Array.from({ length: count }, (_, index) => `// line ${index}`).join('\n')
    const root = createHygieneFixture({
      'src/prod.ts': 'export const ok = true\n',
      'src/tiny.test.ts': `// ${'@vitest-environment'} jsdom\nvi.mock("electron", () => ({}))\nvi.mock("fs", () => ({}))\n`,
      'electron/small.test.ts': [
        `type T = ${'HarnessModelRequest'}`,
        `function buildRequest(): ${'HarnessModelRequest'} { return { modelId: "m" } }`,
        `type C = ${'ProviderConfig'}`,
        `const createProviderConfig = (): ${'ProviderConfig'} => ({ provider: "openai" })`,
        repeatLines(90),
      ].join('\n'),
      'electron/cohesive.test.ts': [
        `const requests: ${'HarnessModelRequest'}[] = []`,
        `const variant = (base: ${'HarnessModelRequest'}): ${'HarnessModelRequest'} => ({ ...base, modelId: "v2" })`,
        'const config: RendererApiProviderConfig = {}',
        'const req = createTestHarnessModelRequest()',
        'const electronMock = createElectronMock()',
        'vi.mock("electron", () => electronMock.electronMock)',
        repeatLines(220),
      ].join('\n'),
      'electron/giant.test.ts': repeatLines(1005),
    })

    expect(listTrackedTestFiles(root)).toEqual([
      'electron/cohesive.test.ts',
      'electron/giant.test.ts',
      'electron/small.test.ts',
      'src/tiny.test.ts',
    ])
    const report = inspectTestHygiene({ repositoryRoot: root })
    expect(report.metrics).toMatchObject({
      totalFiles: 4,
      fragmentsLt80: 1,
      small80To199: 1,
      cohesive200To999: 1,
      giantsGe1000: 1,
      giantsGe2000: 0,
      localRequestBuilders: 1,
      localProviderConfigBuilders: 1,
      electronMocks: 1,
      jsdomPragmas: 1,
      totalViMocks: 3,
    })
    expect(report.largest[0].file).toBe('electron/giant.test.ts')
    expect(report.warnings).toEqual([
      'src/tiny.test.ts mocks "electron" ad-hoc; use createElectronMock from electron/test-support/electron-mock.ts',
    ])
    expect(report.errors).toEqual([
      `src/tiny.test.ts uses ${'@vitest-environment'} jsdom in a .test.ts file; rename to .test.tsx so it runs in the jsdom Vitest project`,
    ])
  })

  it('reports large suites without blocking and allows portable DOM exceptions', () => {
    const repeatLines = (count) => Array.from({ length: count }, (_, index) => `// line ${index}`).join('\n')
    const root = createHygieneFixture({
      'electron/monolith.test.ts': repeatLines(2000),
      'src/components/ui/portable/controls.test.ts': `// ${'@vitest-environment'} jsdom\n${repeatLines(90)}`,
    })

    const report = inspectTestHygiene({ repositoryRoot: root })
    expect(report.errors).toEqual([])
    expect(report.warnings).toEqual([
      'electron/monolith.test.ts is 2000 lines (>= 2000); split into cohesive subdomain suites',
    ])
  })

  it('warns on untracked tiny/oversized files, handles CJK/space/renamed paths, and distinguishes giant growth from shrinkage', () => {
    const giantBody = Array.from({ length: 1020 }, (_, index) => `// line ${index}`).join('\n')
    const root = createHygieneFixture({
      'electron/growing-giant.test.ts': giantBody,
      'electron/shrinking-giant.test.ts': giantBody,
      'electron/rename-old.test.ts': giantBody,
    })
    writeFixtureFile(root, 'electron/growing-giant.test.ts', giantBody + '\n// grew\n')
    writeFixtureFile(root, 'electron/shrinking-giant.test.ts', Array.from({ length: 1005 }, (_, i) => `// shrunk ${i}`).join('\n'))
    fs.renameSync(path.join(root, 'electron/rename-old.test.ts'), path.join(root, 'electron/rename new 中文.test.ts'))
    runGit(root, ['add', 'electron/rename-old.test.ts', 'electron/rename new 中文.test.ts'])
    // Leave new files intentionally untracked to verify incremental detection before git add.
    writeFixtureFile(root, 'src/untracked tiny 中文.test.ts', Array.from({ length: 70 }, (_, i) => `// line ${i}`).join('\n'))
    writeFixtureFile(root, 'electron/untracked-oversized.test.ts', Array.from({ length: 1010 }, (_, i) => `// line ${i}`).join('\n'))

    const report = inspectTestHygiene({ repositoryRoot: root, baseRef: 'HEAD' })
    expect(report.warnings).toEqual(expect.arrayContaining([
      expect.stringContaining('Added tiny test file (70 lines): src/untracked tiny 中文.test.ts'),
      expect.stringContaining('Added oversized test file (1010 lines): electron/untracked-oversized.test.ts'),
      expect.stringContaining('Oversized test file grew (1020 -> 1022 lines): electron/growing-giant.test.ts'),
    ]))
    expect(report.warnings.some((warning) => warning.includes('shrinking-giant.test.ts'))).toBe(false)
    expect(report.warnings.some((warning) => warning.includes('rename new 中文.test.ts'))).toBe(false)
  })
})

describe('test discovery and boundary check', () => {
  const fixtureDirectories = []

  afterEach(async () => {
    await cleanupFixtures(fixtureDirectories)
  })

  it('detects focused .only calls via AST while ignoring comments and strings', () => {
    const source = [
      '// it.only("commented", () => {})',
      'const label = "describe.only(x)"',
      'it.only("a", () => {})',
      'describe.concurrent.only("b", () => {})',
      'test.each([1]).only("c", () => {})',
      'it.only.each([1])("d", () => {})',
      'describe.only.each`value`("e", () => {})',
      'suite.only.concurrent("f", () => {})',
      'other.only.each([1])("ignored", () => {})',
      'const flag = test.only',
    ].join('\n')
    expect(findFocusedTestCalls(source, 'sample.test.ts')).toEqual([
      { line: 3, expression: 'it.only' },
      { line: 4, expression: 'describe.concurrent.only' },
      { line: 5, expression: 'test.each([1]).only' },
      { line: 6, expression: 'it.only.each' },
      { line: 7, expression: 'describe.only.each' },
      { line: 8, expression: 'suite.only.concurrent' },
    ])
    expect(findFocusedTestCalls('it["only"]("x", fn)', 'sample.test.ts')).toEqual([
      { line: 1, expression: 'it["only"]' },
    ])
  })

  it('detects ELECTRON_RUN_AS_NODE stripping while ignoring node-mode env settings and comments', () => {
    expect(stripsElectronRunAsNode('// delete env.ELECTRON_RUN_AS_NODE\nconst env = { ELECTRON_RUN_AS_NODE: "1" }', 'a.test.ts')).toBe(false)
    expect(stripsElectronRunAsNode('const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE', 'b.test.ts')).toBe(true)
    expect(stripsElectronRunAsNode('const env = { ...process.env, ELECTRON_RUN_AS_NODE: undefined }', 'c.test.ts')).toBe(true)
  })

  it('flags duplicate project collection, uncollected test files, fast-tier Electron spawns, and .only calls', () => {
    fs.mkdirSync(artifactBase, { recursive: true })
    const root = fs.mkdtempSync(path.join(artifactBase, 'test-discovery-'))
    fixtureDirectories.push(root)

    writeFixtureFile(root, 'vitest.config.mjs', `export default {
  test: {
    projects: [
      { test: { name: 'node', include: ['electron/**/*.test.ts'], exclude: ['electron/misnamed.test.ts'] } },
      { test: { name: 'integration', include: ['electron/**/*.integration.test.ts', 'electron/misnamed.test.ts'] } },
    ],
  },
}\n`)
    writeFixtureFile(root, 'electron/fast-electron.test.ts', 'const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE\n')
    writeFixtureFile(root, 'electron/misnamed.test.ts', 'expect(1).toBe(1)\n')
    writeFixtureFile(root, 'electron/dup.integration.test.ts', 'it.only("focused", () => {})\n')
    writeFixtureFile(root, 'src/orphan.test.ts', 'expect(1).toBe(1)\n')
    runGit(root, ['init', '--quiet'])
    runGit(root, ['add', '--all'])

    const report = checkTestDiscovery({ repositoryRoot: root, checkCoreProviderContracts: false })
    expect(report.errors).toEqual(expect.arrayContaining([
      expect.stringContaining('electron/dup.integration.test.ts is collected multiple times'),
      expect.stringContaining('electron/misnamed.test.ts is collected by project "integration" without a *.integration.test.ts suffix'),
      expect.stringContaining('src/orphan.test.ts is not collected by any configured test runner'),
      expect.stringContaining('electron/fast-electron.test.ts is collected by fast project "node" but strips ELECTRON_RUN_AS_NODE'),
      expect.stringContaining('electron/dup.integration.test.ts:1 contains focused test call it.only()'),
    ]))
  })
})
