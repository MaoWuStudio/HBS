// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ToolExecutionContext } from '@shared/tools/toolExecutionContext'
import {
  issueMainOwnedWorkspaceContext,
} from '../../workspace/files/workspace-filesystem-authority-composition'
import {
  issueMainWorkspaceToolExecutionContext,
  releaseMainWorkspaceToolExecutionContext,
  resolvePathWithinToolExecutionContext,
} from '../execution-context/tool-execution-context'
import {
  captureHostAuthorizedPathIdentity,
  captureHostReadablePathIdentity,
  copyHostAuthorizedFile,
  copyHostAuthorizedFileAsync,
  copyHostAuthorizedTree,
  HostAuthorizedFileMutationError,
  readHostAuthorizedFileMutationError,
  registerHostPrivateMutationRoot,
  writeHostAuthorizedFile,
} from './host-authorized-file-mutation'
import {
  installPosixModeTestHarness,
  runLinuxKernelPermissionProbe,
} from './test-support/posix-mode-test-harness'

describe('host-authorized-file-mutation OverlayFS & security guards', () => {
  const tempRoots: string[] = []
  const contexts: ReturnType<typeof issueMainOwnedWorkspaceContext>[] = []

  function createUntouchedWorkspace() {
    // Deliberately do NOT pre-create any child files or directories inside root,
    // so the very first write triggers simulated lowerdir -> upperdir copy-up.
    const root = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), 'hbs-overlayfs-untouched-')),
    )
    tempRoots.push(root)
    const workspaceId = `ws-${tempRoots.length}`
    const sessionId = `sess-${tempRoots.length}`
    const context = issueMainOwnedWorkspaceContext(
      {
        loadWorkspaces: () => [{
          id: workspaceId,
          name: workspaceId,
          path: root,
          branch: '',
          sessionId,
        }],
      },
      {
        workspaceId,
        folderPath: root,
        accessMode: 'workspace-write',
        sessionId,
        actor: 'main-agent',
        persistence: 'runtime',
      },
    )
    contexts.push(context)
    return { root, context }
  }

  afterEach(() => {
    vi.restoreAllMocks()
    for (const ctx of contexts.splice(0)) {
      releaseMainWorkspaceToolExecutionContext(ctx)
    }
    for (const root of tempRoots.splice(0)) {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  function installSimulatedLinuxOverlayFs(
    untouchedDir: string,
    options?: {
      swapInodeAfterCopyUp?: boolean
      mismatchDescriptorInode?: boolean
    },
  ) {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux')
    const normalizedRoot = path.resolve(untouchedDir)
    const realLstatSync = fs.lstatSync
    const realOpenSync = fs.openSync
    const realFstatSync = fs.fstatSync
    const realCloseSync = fs.closeSync
    const realMkdirSync = fs.mkdirSync

    let copiedUp = false
    let dirProbeCount = 0
    let nextSyntheticDirFd = 910_000
    const syntheticDirFds = new Map<number, fs.BigIntStats>()

    const overlayDirStats = (base: fs.BigIntStats, forDescriptor = false): fs.BigIntStats => {
      const dev = base.dev > 0n ? base.dev : 65_024n
      const baseIno = base.ino > 0n ? base.ino : 400_001n
      const ino = forDescriptor && options?.mismatchDescriptorInode
        ? baseIno + 999n
        : copiedUp && options?.swapInodeAfterCopyUp
          ? baseIno + 1n
          : baseIno
      const birthtimeNs = copiedUp ? 9_876_543_210n : 1_000_000n
      return Object.assign(Object.create(Object.getPrototypeOf(base)), base, {
        dev,
        ino,
        birthtimeNs,
      })
    }

    vi.spyOn(fs, 'lstatSync').mockImplementation(((targetPath: fs.PathLike, statOpts?: unknown) => {
      const stats = realLstatSync(targetPath, statOpts as never) as fs.Stats | fs.BigIntStats
      if (
        typeof targetPath === 'string'
        && path.resolve(targetPath) === normalizedRoot
        && 'birthtimeNs' in stats
      ) {
        return overlayDirStats(stats)
      }
      return stats
    }) as typeof fs.lstatSync)

    vi.spyOn(fs, 'mkdirSync').mockImplementation(((targetPath: fs.PathLike, mkdirOpts?: unknown) => {
      const created = realMkdirSync(targetPath, mkdirOpts as never)
      if (typeof targetPath === 'string' && path.resolve(path.dirname(targetPath)) === normalizedRoot) {
        copiedUp = true
      }
      return created
    }) as typeof fs.mkdirSync)

    vi.spyOn(fs, 'openSync').mockImplementation(((targetPath: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode | null) => {
      const numericFlags = typeof flags === 'number' ? flags : 0
      const dirFlag = fs.constants.O_DIRECTORY ?? 0
      const noFollowFlag = fs.constants.O_NOFOLLOW ?? 0
      const isDirectoryOpen = typeof targetPath === 'string' && (
        dirFlag !== 0
          ? (numericFlags & dirFlag) !== 0
          : (numericFlags & fs.constants.O_CREAT) === 0
            && fs.existsSync(targetPath)
            && realLstatSync(targetPath).isDirectory()
      )
      if (typeof targetPath === 'string' && isDirectoryOpen) {
        if (noFollowFlag !== 0) {
          expect((numericFlags & noFollowFlag) !== 0).toBe(true)
        }
        dirProbeCount += 1
        const rawStats = realLstatSync(targetPath, { bigint: true })
        const fd = ++nextSyntheticDirFd
        syntheticDirFds.set(
          fd,
          path.resolve(targetPath) === normalizedRoot
            ? overlayDirStats(rawStats, true)
            : Object.assign(Object.create(Object.getPrototypeOf(rawStats)), rawStats, {
                dev: rawStats.dev > 0n ? rawStats.dev : 65_024n,
                ino: rawStats.ino > 0n ? rawStats.ino : 400_002n,
              }),
        )
        return fd
      }

      const fd = mode !== undefined && mode !== null
        ? realOpenSync(targetPath, flags, mode)
        : realOpenSync(targetPath, flags)
      if (
        typeof targetPath === 'string'
        && path.resolve(path.dirname(targetPath)) === normalizedRoot
        && (numericFlags & fs.constants.O_CREAT) !== 0
      ) {
        copiedUp = true
      }
      return fd
    }) as typeof fs.openSync)

    vi.spyOn(fs, 'fstatSync').mockImplementation(((fd: number, statOpts?: unknown) => {
      const synthetic = syntheticDirFds.get(fd)
      if (synthetic) {
        return synthetic
      }
      return realFstatSync(fd, statOpts as never)
    }) as typeof fs.fstatSync)

    vi.spyOn(fs, 'closeSync').mockImplementation(((fd: number) => {
      if (syntheticDirFds.delete(fd)) {
        return
      }
      realCloseSync(fd)
    }) as typeof fs.closeSync)

    return {
      wasCopiedUp: () => copiedUp,
      getDirProbeCount: () => dirProbeCount,
    }
  }

  it('allows first write and subsequent rewrite on an untouched Linux OverlayFS lowerdir whose birthtimeNs changes on copy-up', () => {
    const { root, context } = createUntouchedWorkspace()
    expect(fs.readdirSync(root)).toEqual([])
    const overlay = installSimulatedLinuxOverlayFs(root)

    const target = resolvePathWithinToolExecutionContext(context, 'schedule.py', 'write')
    const firstWrite = writeHostAuthorizedFile({
      context,
      target,
      expectedIdentity: null,
      content: 'print("first write")\r\n',
    })

    expect(overlay.wasCopiedUp()).toBe(true)
    expect(overlay.getDirProbeCount()).toBeGreaterThanOrEqual(2)
    expect(firstWrite.created).toBe(true)
    expect(fs.readFileSync(target.absolutePath, 'utf8')).toBe('print("first write")\r\n')

    const capturedIdentity = captureHostAuthorizedPathIdentity({
      context,
      target,
      allowedKinds: ['file'],
    })
    const secondWrite = writeHostAuthorizedFile({
      context,
      target,
      expectedIdentity: capturedIdentity,
      content: 'print("second write")\n',
    })

    expect(secondWrite.created).toBe(false)
    expect(fs.readFileSync(target.absolutePath, 'utf8')).toBe('print("second write")\n')

    // Also verify nested parent mkdir copy-up on a second untouched OverlayFS root.
    const nestedWs = createUntouchedWorkspace()
    expect(fs.readdirSync(nestedWs.root)).toEqual([])
    vi.restoreAllMocks()
    const nestedOverlay = installSimulatedLinuxOverlayFs(nestedWs.root)
    const nestedTarget = resolvePathWithinToolExecutionContext(nestedWs.context, 'src/solver.py', 'write')
    const nestedResult = writeHostAuthorizedFile({
      context: nestedWs.context,
      target: nestedTarget,
      expectedIdentity: null,
      content: 'x = 1\n',
    })
    expect(nestedOverlay.wasCopiedUp()).toBe(true)
    expect(nestedResult.created).toBe(true)
    expect(fs.readFileSync(nestedTarget.absolutePath, 'utf8')).toBe('x = 1\n')
  })

  it('rejects concurrent parent directory inode replacement and descriptor/lstat mismatches without touching target', () => {
    const { root, context } = createUntouchedWorkspace()
    installSimulatedLinuxOverlayFs(root, { swapInodeAfterCopyUp: true })
    const target = resolvePathWithinToolExecutionContext(context, 'blocked.txt', 'write')

    let thrown: unknown
    try {
      writeHostAuthorizedFile({
        context,
        target,
        expectedIdentity: null,
        content: 'should not commit',
      })
    } catch (error) {
      thrown = error
    }

    const mutationError = readHostAuthorizedFileMutationError(thrown)
    expect(mutationError).toBeInstanceOf(HostAuthorizedFileMutationError)
    expect(mutationError).toMatchObject({
      effectState: 'not_started',
      reasonCode: 'host_authorized_directory_identity_changed',
      evidenceCode: 'host_authorized_file_replace_not_started',
      causeDetails: {
        causeCode: 'host_authorized_directory_identity_changed',
      },
    })
    expect(fs.existsSync(target.absolutePath)).toBe(false)

    vi.restoreAllMocks()
    const mismatchWs = createUntouchedWorkspace()
    installSimulatedLinuxOverlayFs(mismatchWs.root, { mismatchDescriptorInode: true })
    const mismatchTarget = resolvePathWithinToolExecutionContext(mismatchWs.context, 'mismatch.txt', 'write')
    expect(() =>
      writeHostAuthorizedFile({
        context: mismatchWs.context,
        target: mismatchTarget,
        expectedIdentity: null,
        content: 'should not commit',
      }),
    ).toThrowError(HostAuthorizedFileMutationError)
    expect(fs.existsSync(mismatchTarget.absolutePath)).toBe(false)
  })

  it('rejects concurrent file content drift, multiply-linked files, and symlink swaps', () => {
    const { root, context } = createUntouchedWorkspace()
    const target = resolvePathWithinToolExecutionContext(context, 'existing.txt', 'write')
    writeHostAuthorizedFile({
      context,
      target,
      expectedIdentity: null,
      content: 'v1',
    })

    const expectedIdentity = captureHostAuthorizedPathIdentity({
      context,
      target,
      allowedKinds: ['file'],
    })

    // External concurrent edit changes byteLength/mtimeNs before commit.
    fs.writeFileSync(target.absolutePath, 'external concurrent modification')
    let driftError: unknown
    try {
      writeHostAuthorizedFile({
        context,
        target,
        expectedIdentity,
        content: 'v2',
      })
    } catch (error) {
      driftError = error
    }
    expect(readHostAuthorizedFileMutationError(driftError)).toMatchObject({
      effectState: 'not_started',
      reasonCode: 'host_authorized_target_identity_changed',
    })
    expect(fs.readFileSync(target.absolutePath, 'utf8')).toBe('external concurrent modification')

    // Hard-linked file (nlink > 1) must be rejected before mutation.
    const hardlinkSibling = path.join(root, 'hardlink-alias.txt')
    fs.linkSync(target.absolutePath, hardlinkSibling)
    expect(() => resolvePathWithinToolExecutionContext(context, 'existing.txt', 'write')).toThrow(
      /multiply_linked_file/u,
    )
    fs.unlinkSync(hardlinkSibling)

    // Parent canonical-path symlink swap between authorization and directory check.
    const realpathOrig = fs.realpathSync.native
    vi.spyOn(fs.realpathSync, 'native').mockImplementation(((p: fs.PathLike) => {
      if (typeof p === 'string' && path.resolve(p) === path.resolve(root)) {
        return path.join(path.dirname(root), 'escaped-outside-root')
      }
      return realpathOrig(p)
    }) as typeof fs.realpathSync.native)

    const freshTarget = {
      ...target,
      relativePath: 'symlink-parent-escaped.txt',
      scopeRelativePath: 'symlink-parent-escaped.txt',
      displayPath: 'symlink-parent-escaped.txt',
      absolutePath: path.join(root, 'symlink-parent-escaped.txt'),
    }
    let symlinkError: unknown
    try {
      writeHostAuthorizedFile({
        context,
        target: freshTarget,
        expectedIdentity: null,
        content: 'blocked',
      })
    } catch (error) {
      symlinkError = error
    }
    expect(readHostAuthorizedFileMutationError(symlinkError)).toMatchObject({
      effectState: 'not_started',
    })
    expect(fs.existsSync(freshTarget.absolutePath)).toBe(false)
  })

  it('preserves existing POSIX permissions (0644, 0640, 0755, 0600, 0444), strips setuid/setgid/sticky bits, and keeps staging 0600 while writing', async () => {
    const { root, context } = createUntouchedWorkspace()
    const posix = installPosixModeTestHarness(0o022)

    const cases: Array<{
      name: string
      initialMode: number
      expectedMode: number
      initialContent: string
      nextContent: string
    }> = [
      {
        name: 'tsconfig.json',
        initialMode: 0o644,
        expectedMode: 0o644,
        initialContent: '{"compilerOptions":{"strict":false}}\n',
        nextContent: '{"compilerOptions":{"strict":true}}\n',
      },
      {
        name: 'group-config.json',
        initialMode: 0o640,
        expectedMode: 0o640,
        initialContent: '{"scope":"group-v1"}\n',
        nextContent: '{"scope":"group-v2"}\n',
      },
      {
        name: 'build-tool.sh',
        initialMode: 0o755,
        expectedMode: 0o755,
        initialContent: '#!/bin/sh\necho v1\n',
        nextContent: '#!/bin/sh\necho v2\n',
      },
      {
        name: 'private.key',
        initialMode: 0o600,
        expectedMode: 0o600,
        initialContent: 'secret-v1\n',
        nextContent: 'secret-v2\n',
      },
      {
        name: 'readonly.cfg',
        initialMode: 0o444,
        expectedMode: 0o444,
        initialContent: 'locked-v1\n',
        nextContent: 'locked-v2\n',
      },
      {
        name: 'setuid-helper.sh',
        initialMode: 0o4755,
        expectedMode: 0o0755,
        initialContent: '#!/bin/sh\necho suid-v1\n',
        nextContent: '#!/bin/sh\necho suid-v2\n',
      },
      {
        name: 'setgid-helper.sh',
        initialMode: 0o2750,
        expectedMode: 0o0750,
        initialContent: '#!/bin/sh\necho sgid-v1\n',
        nextContent: '#!/bin/sh\necho sgid-v2\n',
      },
      {
        name: 'sticky-note.txt',
        initialMode: 0o1644,
        expectedMode: 0o0644,
        initialContent: 'sticky-v1\n',
        nextContent: 'sticky-v2\n',
      },
    ]

    // Intercept writeFileSync on staging fds to inspect staging mode mid-write before fchmodSync/renameSync.
    const realWriteFileSync = fs.writeFileSync
    vi.spyOn(fs, 'writeFileSync').mockImplementation(((
      file: fs.PathOrFileDescriptor,
      data: string | NodeJS.ArrayBufferView,
      options?: fs.WriteFileOptions,
    ) => {
      if (typeof file === 'number') {
        posix.recordStagingModesInDirectory(root)
      }
      return realWriteFileSync(file, data, options)
    }) as typeof fs.writeFileSync)

    for (const item of cases) {
      const fullPath = path.join(root, item.name)
      realWriteFileSync(fullPath, item.initialContent)
      posix.setMode(fullPath, item.initialMode)
      expect(posix.readMode(fullPath)).toBe(item.initialMode)

      const target = resolvePathWithinToolExecutionContext(context, item.name, 'write')
      const expectedIdentity = captureHostAuthorizedPathIdentity({
        context,
        target,
        allowedKinds: ['file'],
      })
      const committed = writeHostAuthorizedFile({
        context,
        target,
        expectedIdentity,
        content: item.nextContent,
      })

      expect(committed.created).toBe(false)
      expect(fs.readFileSync(fullPath, 'utf8')).toBe(item.nextContent)
      expect(posix.readMode(fullPath)).toBe(item.expectedMode)
      expect(Number(BigInt(committed.committedIdentity.mode!) & 0o7777n)).toBe(item.expectedMode)
    }

    expect(posix.getObservedStagingModes().length).toBe(cases.length)
    for (const staged of posix.getObservedStagingModes()) {
      expect(staged.modeDuringWrite).toBe(0o600)
      expect(fs.existsSync(staged.stagingPath)).toBe(false)
    }

    // Verify copyHostAuthorizedFile, copyHostAuthorizedFileAsync, and copyHostAuthorizedTree preserve modes & strip setuid.
    const suidCopySourcePath = path.join(root, 'copy-suid-src.sh')
    realWriteFileSync(suidCopySourcePath, '#!/bin/sh\necho copy-suid\n')
    posix.setMode(suidCopySourcePath, 0o4755)
    const suidSource = resolvePathWithinToolExecutionContext(context, 'copy-suid-src.sh', 'read')
    const suidSourceIdentity = captureHostReadablePathIdentity({ context, target: suidSource, allowedKinds: ['file'] })
    const copiedExecTarget = resolvePathWithinToolExecutionContext(context, 'copied-exec.sh', 'write')
    copyHostAuthorizedFile({
      context,
      source: suidSource,
      target: copiedExecTarget,
      expectedSourceIdentity: suidSourceIdentity,
      expectedTargetIdentity: null,
    })
    expect(posix.readMode(copiedExecTarget.absolutePath)).toBe(0o755)

    const asyncTarget = resolvePathWithinToolExecutionContext(context, 'copied-async.json', 'write')
    const tsconfigSource = resolvePathWithinToolExecutionContext(context, 'tsconfig.json', 'read')
    const tsconfigIdentity = captureHostReadablePathIdentity({ context, target: tsconfigSource, allowedKinds: ['file'] })
    await copyHostAuthorizedFileAsync({
      context,
      source: tsconfigSource,
      target: asyncTarget,
      expectedSourceIdentity: tsconfigIdentity,
      expectedTargetIdentity: null,
    })
    expect(posix.readMode(asyncTarget.absolutePath)).toBe(0o644)

    // Copying onto an existing private 0600 destination preserves the destination's 0600 mode.
    const privateOverwriteTarget = resolvePathWithinToolExecutionContext(context, 'private.key', 'write')
    const privateOverwriteIdentity = captureHostAuthorizedPathIdentity({
      context,
      target: privateOverwriteTarget,
      allowedKinds: ['file'],
    })
    copyHostAuthorizedFile({
      context,
      source: tsconfigSource,
      target: privateOverwriteTarget,
      expectedSourceIdentity: tsconfigIdentity,
      expectedTargetIdentity: privateOverwriteIdentity,
    })
    expect(posix.readMode(privateOverwriteTarget.absolutePath)).toBe(0o600)

    // Tree copy preserves 0755 and 0644 child file modes.
    const treeSrc = path.join(root, 'bundle-src')
    fs.mkdirSync(treeSrc)
    realWriteFileSync(path.join(treeSrc, 'run.sh'), '#!/bin/sh\necho tree\n')
    posix.setMode(path.join(treeSrc, 'run.sh'), 0o755)
    realWriteFileSync(path.join(treeSrc, 'config.json'), '{}\n')
    posix.setMode(path.join(treeSrc, 'config.json'), 0o644)
    const treeSourceResolved = resolvePathWithinToolExecutionContext(context, 'bundle-src', 'read')
    const treeSourceIdentity = captureHostReadablePathIdentity({
      context,
      target: treeSourceResolved,
      allowedKinds: ['directory'],
    })
    const treeTargetResolved = resolvePathWithinToolExecutionContext(context, 'bundle-dst', 'write')
    copyHostAuthorizedTree({
      context,
      source: treeSourceResolved,
      target: treeTargetResolved,
      expectedSourceIdentity: treeSourceIdentity,
    })
    expect(posix.readMode(path.join(root, 'bundle-dst', 'run.sh'))).toBe(0o755)
    expect(posix.readMode(path.join(root, 'bundle-dst', 'config.json'))).toBe(0o644)
  })

  it('honors POSIX umask for brand-new workspace files while keeping .hongbaoshu sidecars and private policy 0600', () => {
    const { root, context } = createUntouchedWorkspace()
    const posix = installPosixModeTestHarness(0o022)

    // Under umask 0022: workspace new file -> 0644, .hongbaoshu sidecar -> 0600 (and 0700 parent dir).
    const pubTarget = resolvePathWithinToolExecutionContext(context, 'src/lib/ledgerStore.ts', 'write')
    writeHostAuthorizedFile({ context, target: pubTarget, expectedIdentity: null, content: 'export const ledger = []\n' })
    expect(posix.readMode(pubTarget.absolutePath)).toBe(0o644)

    const sidecarTarget = resolvePathWithinToolExecutionContext(context, '.hongbaoshu/memory/MEMORY.md', 'write')
    writeHostAuthorizedFile({ context, target: sidecarTarget, expectedIdentity: null, content: '# Private memory\n' })
    expect(posix.readMode(sidecarTarget.absolutePath)).toBe(0o600)
    expect(posix.readMode(path.join(root, '.hongbaoshu'))).toBe(0o700)
    expect(posix.readMode(path.join(root, '.hongbaoshu', 'memory'))).toBe(0o700)

    // Copying a 0644 source into a non-recovery .hongbaoshu sidecar (e.g. plan asset) keeps the sidecar 0600.
    const planAssetSource = resolvePathWithinToolExecutionContext(context, 'src/lib/ledgerStore.ts', 'read')
    const planAssetSourceIdentity = captureHostReadablePathIdentity({
      context,
      target: planAssetSource,
      allowedKinds: ['file'],
    })
    const planAssetTarget = resolvePathWithinToolExecutionContext(context, '.hongbaoshu/assets/plan/p1/attachment.ts', 'write')
    copyHostAuthorizedFile({
      context,
      source: planAssetSource,
      target: planAssetTarget,
      expectedSourceIdentity: planAssetSourceIdentity,
      expectedTargetIdentity: null,
    })
    expect(posix.readMode(planAssetTarget.absolutePath)).toBe(0o600)

    // Copying a 0644 source into a pre-existing 0755 .hongbaoshu/file-recovery/items tree
    // tightens the ancestor recovery directories to 0700 and writes the payload file at 0600.
    const preExistingRecoveryItems = path.join(root, '.hongbaoshu', 'file-recovery', 'items')
    fs.mkdirSync(preExistingRecoveryItems, { recursive: true })
    posix.setMode(path.join(root, '.hongbaoshu'), 0o755)
    posix.setMode(path.join(root, '.hongbaoshu', 'file-recovery'), 0o755)
    posix.setMode(preExistingRecoveryItems, 0o755)
    const recoveryPayloadTarget = resolvePathWithinToolExecutionContext(
      context,
      '.hongbaoshu/file-recovery/items/item-1/payload/ledgerStore.ts',
      'write',
    )
    copyHostAuthorizedFile({
      context,
      source: planAssetSource,
      target: recoveryPayloadTarget,
      expectedSourceIdentity: planAssetSourceIdentity,
      expectedTargetIdentity: null,
    })
    expect(posix.readMode(path.join(root, '.hongbaoshu'))).toBe(0o700)
    expect(posix.readMode(path.join(root, '.hongbaoshu', 'file-recovery'))).toBe(0o700)
    expect(posix.readMode(preExistingRecoveryItems)).toBe(0o700)
    expect(posix.readMode(recoveryPayloadTarget.absolutePath)).toBe(0o600)

    // Registered Host-private storage root outside .hongbaoshu (e.g. /opt/hbs/state/project-memory) stays 0600/0700 under umask 0022.
    const hostPrivateRoot = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hbs-host-private-store-')))
    tempRoots.push(hostPrivateRoot)
    const releasePrivateRoot = registerHostPrivateMutationRoot(hostPrivateRoot)
    try {
      const hostPrivateContext = issueMainOwnedWorkspaceContext(
        {
          loadWorkspaces: () => [{
            id: 'ws-host-private',
            name: 'ws-host-private',
            path: hostPrivateRoot,
            branch: '',
            sessionId: 'sess-host-private',
          }],
        },
        {
          workspaceId: 'ws-host-private',
          folderPath: hostPrivateRoot,
          accessMode: 'workspace-write',
          sessionId: 'sess-host-private',
          actor: 'main-agent',
          persistence: 'runtime',
        },
      )
      contexts.push(hostPrivateContext)
      const hostMemTarget = resolvePathWithinToolExecutionContext(
        hostPrivateContext,
        'project-memory/hash.md',
        'write',
      )
      writeHostAuthorizedFile({
        context: hostPrivateContext,
        target: hostMemTarget,
        expectedIdentity: null,
        content: 'isolated host memory\n',
      })
      expect(posix.readMode(path.join(hostPrivateRoot, 'project-memory'))).toBe(0o700)
      expect(posix.readMode(hostMemTarget.absolutePath)).toBe(0o600)
    } finally {
      releasePrivateRoot()
    }

    const explicitPrivateTarget = resolvePathWithinToolExecutionContext(context, 'explicit-private.json', 'write')
    writeHostAuthorizedFile({
      context,
      target: explicitPrivateTarget,
      expectedIdentity: null,
      newFileModePolicy: 'private',
      content: '{"token":"redacted"}\n',
    })
    expect(posix.readMode(explicitPrivateTarget.absolutePath)).toBe(0o600)

    // Under umask 0027: workspace new file -> 0640 (never forced to 0644).
    posix.setUmask(0o027)
    const groupTarget = resolvePathWithinToolExecutionContext(context, 'src/groupOnly.ts', 'write')
    writeHostAuthorizedFile({ context, target: groupTarget, expectedIdentity: null, content: 'export const g = 1\n' })
    expect(posix.readMode(groupTarget.absolutePath)).toBe(0o640)

    // Under umask 0077: workspace new file -> 0600.
    posix.setUmask(0o077)
    const strictTarget = resolvePathWithinToolExecutionContext(context, 'src/strictPrivate.ts', 'write')
    writeHostAuthorizedFile({ context, target: strictTarget, expectedIdentity: null, content: 'export const p = 1\n' })
    expect(posix.readMode(strictTarget.absolutePath)).toBe(0o600)
  })

  it('rejects before publishing on pre-open or mid-write target mode races and staging mode mismatches', () => {
    const { root, context } = createUntouchedWorkspace()
    const posix = installPosixModeTestHarness(0o022)

    const targetPath = path.join(root, 'race-target.json')
    fs.writeFileSync(targetPath, '{"v":1}\n')
    posix.setMode(targetPath, 0o644)

    const target = resolvePathWithinToolExecutionContext(context, 'race-target.json', 'write')
    const captured = captureHostAuthorizedPathIdentity({ context, target, allowedKinds: ['file'] })

    // Race 1: external chmod tightens 0644 -> 0600 before writeHostAuthorizedFile begins.
    posix.setMode(targetPath, 0o600)
    let targetStarted = false
    let raceError1: unknown
    try {
      writeHostAuthorizedFile({
        context,
        target,
        expectedIdentity: captured,
        content: '{"v":2}\n',
        onTargetStart: () => { targetStarted = true },
      })
    } catch (error) {
      raceError1 = error
    }
    expect(targetStarted).toBe(false)
    expect(readHostAuthorizedFileMutationError(raceError1)).toMatchObject({
      effectState: 'not_started',
      reasonCode: 'host_authorized_target_identity_changed',
    })
    expect(fs.readFileSync(targetPath, 'utf8')).toBe('{"v":1}\n')
    expect(posix.readMode(targetPath)).toBe(0o600)

    // Race 2: external chmod changes target mode WHILE staging bytes are being written, before renameSync.
    posix.setMode(targetPath, 0o644)
    const freshCaptured = captureHostAuthorizedPathIdentity({ context, target, allowedKinds: ['file'] })
    const realWriteFileSync = fs.writeFileSync
    let injectedMidWriteModeRace = false
    const writeSpy = vi.spyOn(fs, 'writeFileSync').mockImplementation(((
      file: fs.PathOrFileDescriptor,
      data: string | NodeJS.ArrayBufferView,
      options?: fs.WriteFileOptions,
    ) => {
      const res = realWriteFileSync(file, data, options)
      if (typeof file === 'number' && !injectedMidWriteModeRace) {
        injectedMidWriteModeRace = true
        posix.setMode(targetPath, 0o600)
      }
      return res
    }) as typeof fs.writeFileSync)

    let raceError2: unknown
    try {
      writeHostAuthorizedFile({
        context,
        target,
        expectedIdentity: freshCaptured,
        content: '{"v":3}\n',
        onTargetStart: () => { targetStarted = true },
      })
    } catch (error) {
      raceError2 = error
    }
    writeSpy.mockRestore()

    expect(injectedMidWriteModeRace).toBe(true)
    expect(targetStarted).toBe(false)
    expect(readHostAuthorizedFileMutationError(raceError2)).toMatchObject({
      effectState: 'not_started',
      reasonCode: 'host_authorized_target_identity_changed',
    })
    expect(fs.readFileSync(targetPath, 'utf8')).toBe('{"v":1}\n')
    expect(posix.readMode(targetPath)).toBe(0o600)
    expect(fs.readdirSync(root).filter(name => name.startsWith('.hbs-write-'))).toEqual([])
  })

  it.runIf(process.platform === 'linux')('enforces preserved modes against real Linux kernel execve and non-owner access checks', () => {
    const probeRoot = fs.realpathSync.native(fs.mkdtempSync('/tmp/hbs-mode-probe-'))
    fs.chmodSync(probeRoot, 0o755)
    tempRoots.push(probeRoot)

    const workspaceId = 'ws-linux-kernel-probe'
    const sessionId = 'sess-linux-kernel-probe'
    const context = issueMainOwnedWorkspaceContext(
      {
        loadWorkspaces: () => [{
          id: workspaceId,
          name: workspaceId,
          path: probeRoot,
          branch: '',
          sessionId,
        }],
      },
      {
        workspaceId,
        folderPath: probeRoot,
        accessMode: 'workspace-write',
        sessionId,
        actor: 'main-agent',
        persistence: 'runtime',
      },
    )
    contexts.push(context)

    const tsconfigPath = path.join(probeRoot, 'tsconfig.json')
    const scriptPath = path.join(probeRoot, 'verify-exec.sh')
    const groupPath = path.join(probeRoot, 'group-only.txt')
    const privatePath = path.join(probeRoot, 'private-secret.txt')
    const readOnlyPath = path.join(probeRoot, 'readonly.txt')

    fs.writeFileSync(tsconfigPath, '{"compilerOptions":{"jsx":"preserve"}}\n')
    fs.chmodSync(tsconfigPath, 0o644)

    fs.writeFileSync(scriptPath, '#!/bin/sh\necho BEFORE_EDIT\n')
    fs.chmodSync(scriptPath, 0o755)

    fs.writeFileSync(groupPath, 'group-before\n')
    fs.chmodSync(groupPath, 0o640)

    fs.writeFileSync(privatePath, 'secret-before\n')
    fs.chmodSync(privatePath, 0o600)

    fs.writeFileSync(readOnlyPath, 'readonly-before\n')
    fs.chmodSync(readOnlyPath, 0o444)

    const mutateExisting = (relName: string, nextContent: string) => {
      const resolved = resolvePathWithinToolExecutionContext(context, relName, 'write')
      const expectedIdentity = captureHostAuthorizedPathIdentity({
        context,
        target: resolved,
        allowedKinds: ['file'],
      })
      return writeHostAuthorizedFile({
        context,
        target: resolved,
        expectedIdentity,
        content: nextContent,
      })
    }

    mutateExisting('tsconfig.json', '{"extends":"./base.json","compilerOptions":{"jsx":"react-jsx"}}\n')
    mutateExisting('verify-exec.sh', '#!/bin/sh\necho AFTER_ATOMIC_EDIT_OK\n')
    mutateExisting('group-only.txt', 'group-after\n')
    mutateExisting('private-secret.txt', 'secret-after\n')
    mutateExisting('readonly.txt', 'readonly-after\n')

    const newLedgerTarget = resolvePathWithinToolExecutionContext(context, 'src/lib/ledgerStore.ts', 'write')
    writeHostAuthorizedFile({
      context,
      target: newLedgerTarget,
      expectedIdentity: null,
      content: 'export const ledgerStore = { version: 1 }\n',
    })

    const hostStoreProbeRoot = fs.realpathSync.native(fs.mkdtempSync('/tmp/hbs-host-store-probe-'))
    fs.chmodSync(hostStoreProbeRoot, 0o755)
    tempRoots.push(hostStoreProbeRoot)
    const releaseHostStore = registerHostPrivateMutationRoot(hostStoreProbeRoot)
    let hostStoreMemoryFilePath = ''
    try {
      const hostStoreCtx = issueMainOwnedWorkspaceContext(
        {
          loadWorkspaces: () => [{
            id: 'ws-linux-host-store',
            name: 'ws-linux-host-store',
            path: hostStoreProbeRoot,
            branch: '',
            sessionId: 'sess-linux-host-store',
          }],
        },
        {
          workspaceId: 'ws-linux-host-store',
          folderPath: hostStoreProbeRoot,
          accessMode: 'workspace-write',
          sessionId: 'sess-linux-host-store',
          actor: 'main-agent',
          persistence: 'runtime',
        },
      )
      contexts.push(hostStoreCtx)
      const hostMemTarget = resolvePathWithinToolExecutionContext(hostStoreCtx, 'project-memory/project.md', 'write')
      writeHostAuthorizedFile({
        context: hostStoreCtx,
        target: hostMemTarget,
        expectedIdentity: null,
        content: 'private host memory\n',
      })
      hostStoreMemoryFilePath = hostMemTarget.absolutePath
    } finally {
      releaseHostStore()
    }

    const status = fs.readFileSync('/proc/self/status', 'utf8')
    const umaskMatch = /^Umask:\s*([0-7]{1,4})\s*$/mu.exec(status)
    const expectedNewMode = umaskMatch
      ? (0o666 & ~(Number.parseInt(umaskMatch[1], 8) & 0o777))
      : 0o644

    expect(fs.statSync(tsconfigPath).mode & 0o7777).toBe(0o644)
    expect(fs.statSync(scriptPath).mode & 0o7777).toBe(0o755)
    expect(fs.statSync(groupPath).mode & 0o7777).toBe(0o640)
    expect(fs.statSync(privatePath).mode & 0o7777).toBe(0o600)
    expect(fs.statSync(readOnlyPath).mode & 0o7777).toBe(0o444)
    expect(fs.statSync(newLedgerTarget.absolutePath).mode & 0o7777).toBe(expectedNewMode)
    expect(fs.statSync(hostStoreMemoryFilePath).mode & 0o7777).toBe(0o600)
    expect(fs.statSync(path.join(hostStoreProbeRoot, 'project-memory')).mode & 0o7777).toBe(0o700)

    runLinuxKernelPermissionProbe({
      readableJsonFile: tsconfigPath,
      expectedJsonKey: 'extends',
      expectedJsonValue: './base.json',
      newWorkspaceSourceFile: newLedgerTarget.absolutePath,
      expectedNewWorkspaceSourceContent: 'export const ledgerStore = { version: 1 }\n',
      expectNewWorkspaceOtherReadable: (expectedNewMode & 0o004) !== 0,
      executableScriptFile: scriptPath,
      expectedScriptOutput: 'AFTER_ATOMIC_EDIT_OK',
      groupReadableFile: groupPath,
      expectedGroupContent: 'group-after\n',
      privateFile: privatePath,
      privateHostStoreFile: hostStoreMemoryFilePath,
      readOnlyFile: readOnlyPath,
      expectedReadOnlyContent: 'readonly-after\n',
    })
  })
})

describe('Main-owned workspace tool execution context', () => {
  const roots: string[] = []

  afterEach(() => {
    for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
  })

  function fixture() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hbs-main-workspace-authority-'))
    roots.push(root)
    let registered = true
    const context = issueMainWorkspaceToolExecutionContext({
      workspaceId: 'workspace-1',
      rootPath: root,
      accessMode: 'workspace-write',
      revalidateRegistration: () => registered,
    })
    return { root, context, revoke: () => { registered = false } }
  }

  it.runIf(process.platform === 'linux')('keeps a literal final backslash distinct from a separator', () => {
    const { root, context } = fixture()
    const name = 'project\\'
    fs.mkdirSync(path.join(root, name))
    expect(resolvePathWithinToolExecutionContext(context, name, 'read')).toMatchObject({
      relativePath: name, scopeRelativePath: name, absolutePath: path.join(root, name),
    })
    fs.rmdirSync(path.join(root, name))
    fs.mkdirSync(path.join(root, 'project'))
    fs.symlinkSync(path.join(root, 'project'), path.join(root, name))
    expect(() => resolvePathWithinToolExecutionContext(context, name, 'read')).toThrow('workspace_path_reparse_escape')
  })

  it('accepts only the exact Main-issued object, never a structural clone, and releases immediately', () => {
    const { context } = fixture()
    expect(resolvePathWithinToolExecutionContext(context, '.', 'read').insideWorkspace).toBe(true)
    expect(() => resolvePathWithinToolExecutionContext({ ...context }, '.', 'read'))
      .toThrow('workspace_authority_not_main_issued')
    expect(() => resolvePathWithinToolExecutionContext({
      ...context,
      contextId: 'forged',
    } as ToolExecutionContext, '.', 'read')).toThrow('workspace_authority_not_main_issued')

    releaseMainWorkspaceToolExecutionContext(context)
    expect(() => resolvePathWithinToolExecutionContext(context, '.', 'read'))
      .toThrow('workspace_authority_not_main_issued')
  })

  it('does not impose a global token table limit on concurrently live contexts', () => {
    const { root } = fixture()
    const contexts = Array.from({ length: 600 }, (_, index) => (
      issueMainWorkspaceToolExecutionContext({
        workspaceId: `workspace-${index}`,
        rootPath: root,
        accessMode: 'read-only',
        revalidateRegistration: () => true,
      })
    ))
    expect(resolvePathWithinToolExecutionContext(contexts[0], '.', 'read').insideWorkspace).toBe(true)
    expect(resolvePathWithinToolExecutionContext(contexts[599], '.', 'read').insideWorkspace).toBe(true)
    contexts.forEach(releaseMainWorkspaceToolExecutionContext)
  })

  it('rejects traversal, absolute escape, symlink ancestors, and revoked bindings while preserving replaced roots', () => {
    const { root, context, revoke } = fixture()
    const external = fs.mkdtempSync(path.join(os.tmpdir(), 'hbs-main-workspace-external-'))
    roots.push(external)
    const link = path.join(root, 'escape')
    fs.symlinkSync(external, link, process.platform === 'win32' ? 'junction' : 'dir')
    expect(() => resolvePathWithinToolExecutionContext(context, '..', 'read'))
      .toThrow('workspace_path_outside_registered_root')
    expect(() => resolvePathWithinToolExecutionContext(context, external, 'read'))
      .toThrow('workspace_path_outside_registered_root')
    expect(() => resolvePathWithinToolExecutionContext(context, path.join('escape', 'secret.txt'), 'read'))
      .toThrow('workspace_path_reparse_escape')

    const moved = `${root}-moved`
    fs.renameSync(root, moved)
    roots.splice(roots.indexOf(root), 1, moved)
    fs.mkdirSync(root)
    roots.push(root)
    expect(resolvePathWithinToolExecutionContext(context, '.', 'read').absolutePath).toBe(root)

    revoke()
    expect(() => resolvePathWithinToolExecutionContext(context, '.', 'read'))
      .toThrow('workspace_authority_registration_changed')
  })
})
