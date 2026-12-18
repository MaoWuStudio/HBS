// SPDX-License-Identifier: MPL-2.0
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { vi } from 'vitest'

const S_IFREG = 0o100000n
const S_IFDIR = 0o040000n
const MODE_BITS_MASK = 0o7777n

export interface PosixModeTestHarness {
  readonly isSimulated: boolean
  setMode(targetPath: string, mode: number): void
  readMode(targetPath: string): number
  setUmask(umask: number): void
  getObservedStagingModes(): readonly { stagingPath: string; modeDuringWrite: number }[]
  recordStagingModesInDirectory(dirPath: string): void
}

export function installPosixModeTestHarness(initialUmask = 0o022): PosixModeTestHarness {
  let currentUmask = initialUmask & 0o777
  const observedStagingModes: { stagingPath: string; modeDuringWrite: number }[] = []

  if (process.platform !== 'win32') {
    const realReadFileSync = fs.readFileSync
    let overrideUmask: number | null = null

    vi.spyOn(fs, 'readFileSync').mockImplementation(((
      file: fs.PathOrFileDescriptor,
      options?: unknown,
    ) => {
      if (file === '/proc/self/status' && overrideUmask !== null) {
        const octal = overrideUmask.toString(8).padStart(4, '0')
        return Buffer.isBuffer(options) || options === undefined || options === null
          ? Buffer.from(`Name:\tnode\nUmask:\t${octal}\n`, 'utf8')
          : `Name:\tnode\nUmask:\t${octal}\n`
      }
      return realReadFileSync(file, options as never)
    }) as typeof fs.readFileSync)

    return {
      isSimulated: false,
      setMode(targetPath: string, mode: number) {
        fs.chmodSync(targetPath, mode)
      },
      readMode(targetPath: string): number {
        return Number(fs.lstatSync(targetPath, { bigint: true }).mode & MODE_BITS_MASK)
      },
      setUmask(umask: number) {
        currentUmask = umask & 0o777
        overrideUmask = currentUmask
      },
      getObservedStagingModes: () => observedStagingModes,
      recordStagingModesInDirectory(dirPath: string) {
        for (const name of fs.readdirSync(dirPath)) {
          if (name.startsWith('.hbs-write-') && name.endsWith('.tmp')) {
            const full = path.join(dirPath, name)
            const modeDuringWrite = Number(fs.lstatSync(full, { bigint: true }).mode & MODE_BITS_MASK)
            observedStagingModes.push({ stagingPath: full, modeDuringWrite })
          }
        }
      },
    }
  }

  // Windows host: simulate POSIX kernel mode bits per (dev, ino) inside
  // host-authorized-file-mutation and workspace-sidecar-authority while keeping
  // Win32 path syntax validators on win32.
  vi.spyOn(process, 'platform', 'get').mockImplementation(() => {
    const stack = new Error().stack ?? ''
    return stack.includes('host-authorized-file-mutation')
      || stack.includes('workspace-sidecar-authority')
      ? 'linux'
      : 'win32'
  })
  const realOpenSync = fs.openSync
  const realCloseSync = fs.closeSync
  const realFstatSync = fs.fstatSync
  const realLstatSync = fs.lstatSync
  const realStatSync = fs.statSync
  const realMkdirSync = fs.mkdirSync
  const realReadFileSync = fs.readFileSync

  const modeByInode = new Map<string, bigint>()
  const fdToInodeKey = new Map<number, string>()
  const syntheticDirFds = new Map<number, { key: string; rawBig: fs.BigIntStats; targetPath: string }>()
  let nextSyntheticDirFd = 940_000
  let nextFallbackIno = 800_000n
  const fallbackInoByPath = new Map<string, bigint>()

  const inodeKeyFromStats = (stats: fs.BigIntStats, targetPath?: string): {
    key: string
    dev: bigint
    ino: bigint
  } => {
    const dev = stats.dev > 0n ? stats.dev : 65_024n
    let ino = stats.ino
    if (ino <= 0n) {
      const norm = targetPath ? path.resolve(targetPath).toLowerCase() : ''
      const existing = norm ? fallbackInoByPath.get(norm) : undefined
      if (existing !== undefined) {
        ino = existing
      } else {
        ino = ++nextFallbackIno
        if (norm) fallbackInoByPath.set(norm, ino)
      }
    }
    return { key: `${dev.toString()}:${ino.toString()}`, dev, ino }
  }

  const decorateStats = <T extends fs.Stats | fs.BigIntStats>(
    raw: T,
    rawBigInt: fs.BigIntStats,
    targetPath?: string,
  ): T => {
    const { key, dev, ino } = inodeKeyFromStats(rawBigInt, targetPath)
    const defaultMode = rawBigInt.isDirectory()
      ? (S_IFDIR | 0o755n)
      : (S_IFREG | BigInt(0o666 & ~currentUmask))
    const fullMode = modeByInode.get(key) ?? defaultMode
    if (!modeByInode.has(key)) {
      modeByInode.set(key, fullMode)
    }
    if ('birthtimeNs' in raw) {
      return Object.assign(Object.create(Object.getPrototypeOf(raw)), raw, {
        dev,
        ino,
        mode: fullMode,
      })
    }
    return Object.assign(Object.create(Object.getPrototypeOf(raw)), raw, {
      dev: Number(dev),
      ino: Number(ino),
      mode: Number(fullMode),
    })
  }

  vi.spyOn(fs, 'readFileSync').mockImplementation(((
    file: fs.PathOrFileDescriptor,
    options?: unknown,
  ) => {
    if (file === '/proc/self/status') {
      const octal = currentUmask.toString(8).padStart(4, '0')
      return Buffer.isBuffer(options) || options === undefined || options === null
        ? Buffer.from(`Name:\tnode\nUmask:\t${octal}\n`, 'utf8')
        : `Name:\tnode\nUmask:\t${octal}\n`
    }
    return realReadFileSync(file, options as never)
  }) as typeof fs.readFileSync)

  vi.spyOn(fs, 'mkdirSync').mockImplementation(((targetPath: fs.PathLike, options?: unknown) => {
    const explicitMode = typeof options === 'number'
      ? options
      : options && typeof options === 'object' && 'mode' in options && typeof (options as { mode?: unknown }).mode === 'number'
        ? (options as { mode: number }).mode
        : 0o777
    const isRecursive = Boolean(
      options
      && typeof options === 'object'
      && 'recursive' in options
      && (options as { recursive?: unknown }).recursive,
    )
    const missingBefore: string[] = []
    if (typeof targetPath === 'string') {
      let cursor = path.resolve(targetPath)
      while (!fs.existsSync(cursor)) {
        missingBefore.push(cursor)
        if (!isRecursive) break
        const parent = path.dirname(cursor)
        if (parent === cursor) break
        cursor = parent
      }
    }
    const result = realMkdirSync(targetPath, options as never)
    for (const createdDir of missingBefore) {
      if (fs.existsSync(createdDir)) {
        const rawBig = realLstatSync(createdDir, { bigint: true })
        const { key } = inodeKeyFromStats(rawBig, createdDir)
        modeByInode.set(key, S_IFDIR | BigInt((explicitMode & 0o7777) & ~currentUmask))
      }
    }
    return result
  }) as typeof fs.mkdirSync)

  vi.spyOn(fs, 'openSync').mockImplementation(((
    targetPath: fs.PathLike,
    flags: fs.OpenMode,
    mode?: fs.Mode | null,
  ) => {
    const numericFlags = typeof flags === 'number' ? flags : 0
    const dirFlag = fs.constants.O_DIRECTORY ?? 0
    const isDirectoryOpen = typeof targetPath === 'string' && (
      dirFlag !== 0
        ? (numericFlags & dirFlag) !== 0
        : (numericFlags & fs.constants.O_CREAT) === 0
          && fs.existsSync(targetPath)
          && realLstatSync(targetPath).isDirectory()
    )
    if (typeof targetPath === 'string' && isDirectoryOpen) {
      const rawBig = realLstatSync(targetPath, { bigint: true })
      const { key } = inodeKeyFromStats(rawBig, targetPath)
      decorateStats(rawBig, rawBig, targetPath)
      const fd = ++nextSyntheticDirFd
      syntheticDirFds.set(fd, { key, rawBig, targetPath })
      return fd
    }

    const existedBefore = typeof targetPath === 'string' && fs.existsSync(targetPath)
    // Always open underlying NTFS file as writable (0o666) so simulated POSIX
    // 0o444 / 0o600 modes never set NTFS FILE_ATTRIBUTE_READONLY on temp files.
    const fd = realOpenSync(targetPath, flags, 0o666)
    const rawBig = realFstatSync(fd, { bigint: true })
    const { key } = inodeKeyFromStats(rawBig, typeof targetPath === 'string' ? targetPath : undefined)
    fdToInodeKey.set(fd, key)
    if (!existedBefore && (numericFlags & fs.constants.O_CREAT) !== 0) {
      const numericMode = typeof mode === 'number'
        ? mode
        : typeof mode === 'string'
          ? Number.parseInt(mode, 8)
          : 0o666
      modeByInode.set(key, S_IFREG | BigInt((numericMode & 0o777) & ~currentUmask))
    }
    return fd
  }) as typeof fs.openSync)

  vi.spyOn(fs, 'closeSync').mockImplementation(((fd: number) => {
    if (syntheticDirFds.delete(fd)) {
      return
    }
    fdToInodeKey.delete(fd)
    realCloseSync(fd)
  }) as typeof fs.closeSync)

  vi.spyOn(fs, 'fchmodSync').mockImplementation(((fd: number, mode: fs.Mode) => {
    const numericMode = typeof mode === 'number' ? mode : Number.parseInt(String(mode), 8)
    const syntheticDir = syntheticDirFds.get(fd)
    if (syntheticDir) {
      modeByInode.set(syntheticDir.key, S_IFDIR | (BigInt(numericMode) & MODE_BITS_MASK))
      return
    }
    const key = fdToInodeKey.get(fd) ?? inodeKeyFromStats(realFstatSync(fd, { bigint: true })).key
    modeByInode.set(key, S_IFREG | (BigInt(numericMode) & MODE_BITS_MASK))
  }) as typeof fs.fchmodSync)

  vi.spyOn(fs, 'chmodSync').mockImplementation(((targetPath: fs.PathLike, mode: fs.Mode) => {
    const numericMode = typeof mode === 'number' ? mode : Number.parseInt(String(mode), 8)
    const rawBig = realLstatSync(targetPath, { bigint: true })
    const { key } = inodeKeyFromStats(rawBig, typeof targetPath === 'string' ? targetPath : undefined)
    const typeBits = rawBig.isDirectory() ? S_IFDIR : S_IFREG
    modeByInode.set(key, typeBits | (BigInt(numericMode) & MODE_BITS_MASK))
  }) as typeof fs.chmodSync)

  vi.spyOn(fs, 'fstatSync').mockImplementation(((fd: number, options?: unknown) => {
    const synthetic = syntheticDirFds.get(fd)
    if (synthetic) {
      return decorateStats(synthetic.rawBig, synthetic.rawBig, synthetic.targetPath)
    }
    const raw = realFstatSync(fd, options as never) as fs.Stats | fs.BigIntStats
    const rawBig = 'birthtimeNs' in raw ? raw : realFstatSync(fd, { bigint: true })
    return decorateStats(raw, rawBig)
  }) as typeof fs.fstatSync)

  vi.spyOn(fs, 'lstatSync').mockImplementation(((targetPath: fs.PathLike, options?: unknown) => {
    const raw = realLstatSync(targetPath, options as never) as fs.Stats | fs.BigIntStats
    if (raw.isSymbolicLink()) {
      return raw
    }
    const rawBig = 'birthtimeNs' in raw ? raw : realLstatSync(targetPath, { bigint: true })
    return decorateStats(raw, rawBig, typeof targetPath === 'string' ? targetPath : undefined)
  }) as typeof fs.lstatSync)

  vi.spyOn(fs, 'statSync').mockImplementation(((targetPath: fs.PathLike, options?: unknown) => {
    const raw = realStatSync(targetPath, options as never) as fs.Stats | fs.BigIntStats
    const rawBig = 'birthtimeNs' in raw ? raw : realStatSync(targetPath, { bigint: true })
    return decorateStats(raw, rawBig, typeof targetPath === 'string' ? targetPath : undefined)
  }) as typeof fs.statSync)

  return {
    isSimulated: true,
    setMode(targetPath: string, mode: number) {
      fs.chmodSync(targetPath, mode)
    },
    readMode(targetPath: string): number {
      return Number(fs.lstatSync(targetPath, { bigint: true }).mode & MODE_BITS_MASK)
    },
    setUmask(umask: number) {
      currentUmask = umask & 0o777
    },
    getObservedStagingModes: () => observedStagingModes,
    recordStagingModesInDirectory(dirPath: string) {
      for (const name of fs.readdirSync(dirPath)) {
        if (name.startsWith('.hbs-write-') && name.endsWith('.tmp')) {
          const full = path.join(dirPath, name)
          const modeDuringWrite = Number(fs.lstatSync(full, { bigint: true }).mode & MODE_BITS_MASK)
          observedStagingModes.push({ stagingPath: full, modeDuringWrite })
        }
      }
    },
  }
}

export interface LinuxNonOwnerProbeExpectations {
  readonly readableJsonFile: string
  readonly expectedJsonKey: string
  readonly expectedJsonValue: unknown
  readonly newWorkspaceSourceFile?: string
  readonly expectedNewWorkspaceSourceContent?: string
  readonly expectNewWorkspaceOtherReadable?: boolean
  readonly executableScriptFile: string
  readonly expectedScriptOutput: string
  readonly groupReadableFile?: string
  readonly expectedGroupContent?: string
  readonly privateFile: string
  readonly privateHostStoreFile?: string
  readonly readOnlyFile: string
  readonly expectedReadOnlyContent: string
}

/**
 * Execute real Linux kernel permission probes. When running as root (UID 0, e.g.
 * Docker / Harbor offline containers), drops supplementary groups, GID, and UID
 * in child processes to verify genuine non-owner read, execute, group-only, and
 * EACCES kernel enforcement. When running as an unprivileged user (e.g. WSL UID 1000
 * or Harbor UID 10001), verifies kernel execve and O_WRONLY read-only enforcement.
 */
export function runLinuxKernelPermissionProbe(expectations: LinuxNonOwnerProbeExpectations): {
  ranNonOwnerUidProbe: boolean
} {
  if (process.platform !== 'linux') {
    throw new Error('runLinuxKernelPermissionProbe requires native Linux')
  }

  const ownerExecOut = execFileSync(expectations.executableScriptFile, [], {
    encoding: 'utf8',
    timeout: 5_000,
  }).trim()
  if (ownerExecOut !== expectations.expectedScriptOutput) {
    throw new Error(`linux_owner_exec_probe_mismatch:${ownerExecOut}`)
  }

  const currentUid = typeof process.getuid === 'function' ? process.getuid() : -1
  if (currentUid !== 0) {
    let readonlyWriteBlocked = false
    try {
      const fd = fs.openSync(expectations.readOnlyFile, fs.constants.O_WRONLY)
      fs.closeSync(fd)
    } catch (error) {
      readonlyWriteBlocked = (error as NodeJS.ErrnoException | null)?.code === 'EACCES'
    }
    if (!readonlyWriteBlocked) {
      throw new Error('linux_non_root_readonly_write_was_not_blocked')
    }
    return { ranNonOwnerUidProbe: false }
  }

  const runAsUnprivilegedWorker = (uid: number, gid: number, groups: number[]) => {
    const probeScript = `
      const fs = require('node:fs');
      const { execFileSync } = require('node:child_process');
      const payload = JSON.parse(process.argv[1]);
      process.setgroups(payload.groups);
      process.setgid(payload.gid);
      process.setuid(payload.uid);
      if (process.getuid() !== payload.uid || process.getgid() !== payload.gid) {
        throw new Error('failed_to_drop_privileges');
      }
      const report = {};
      try {
        report.json = JSON.parse(fs.readFileSync(payload.readableJsonFile, 'utf8'));
      } catch (err) {
        report.jsonError = err && err.code ? err.code : String(err);
      }
      try {
        report.exec = execFileSync(payload.executableScriptFile, [], { encoding: 'utf8', timeout: 5000 }).trim();
      } catch (err) {
        report.execError = err && err.code ? err.code : String(err);
      }
      if (payload.groupReadableFile) {
        try {
          report.groupText = fs.readFileSync(payload.groupReadableFile, 'utf8');
        } catch (err) {
          report.groupError = err && err.code ? err.code : String(err);
        }
      }
      if (payload.newWorkspaceSourceFile) {
        try {
          report.newWorkspaceSourceText = fs.readFileSync(payload.newWorkspaceSourceFile, 'utf8');
        } catch (err) {
          report.newWorkspaceSourceError = err && err.code ? err.code : String(err);
        }
      }
      try {
        fs.readFileSync(payload.privateFile, 'utf8');
        report.privateError = 'UNEXPECTED_ALLOW';
      } catch (err) {
        report.privateError = err && err.code ? err.code : String(err);
      }
      if (payload.privateHostStoreFile) {
        try {
          fs.readFileSync(payload.privateHostStoreFile, 'utf8');
          report.privateHostStoreError = 'UNEXPECTED_ALLOW';
        } catch (err) {
          report.privateHostStoreError = err && err.code ? err.code : String(err);
        }
      }
      try {
        report.readOnlyText = fs.readFileSync(payload.readOnlyFile, 'utf8');
      } catch (err) {
        report.readOnlyReadError = err && err.code ? err.code : String(err);
      }
      try {
        const fd = fs.openSync(payload.readOnlyFile, fs.constants.O_WRONLY);
        fs.closeSync(fd);
        report.readOnlyWriteError = 'UNEXPECTED_ALLOW';
      } catch (err) {
        report.readOnlyWriteError = err && err.code ? err.code : String(err);
      }
      process.stdout.write(JSON.stringify(report));
    `
    const res = spawnSync(
      process.execPath,
      ['-e', probeScript, JSON.stringify({ uid, gid, groups, ...expectations })],
      {
        encoding: 'utf8',
        timeout: 10_000,
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      },
    )
    if (res.status !== 0) {
      throw new Error(`linux_non_owner_probe_failed:${res.status}:${res.stderr || res.stdout}`)
    }
    return JSON.parse(res.stdout) as Record<string, unknown>
  }

  const otherReport = runAsUnprivilegedWorker(65534, 65534, [65534])
  const parsedJson = otherReport.json as Record<string, unknown> | undefined
  if (!parsedJson || parsedJson[expectations.expectedJsonKey] !== expectations.expectedJsonValue) {
    throw new Error(`linux_non_owner_0644_read_failed:${JSON.stringify(otherReport)}`)
  }
  if (otherReport.exec !== expectations.expectedScriptOutput) {
    throw new Error(`linux_non_owner_0755_exec_failed:${JSON.stringify(otherReport)}`)
  }
  if (otherReport.privateError !== 'EACCES') {
    throw new Error(`linux_non_owner_0600_not_blocked:${JSON.stringify(otherReport)}`)
  }
  if (expectations.privateHostStoreFile && otherReport.privateHostStoreError !== 'EACCES') {
    throw new Error(`linux_non_owner_host_store_not_blocked:${JSON.stringify(otherReport)}`)
  }
  if (expectations.newWorkspaceSourceFile) {
    if (expectations.expectNewWorkspaceOtherReadable !== false) {
      if (otherReport.newWorkspaceSourceText !== expectations.expectedNewWorkspaceSourceContent) {
        throw new Error(`linux_non_owner_new_workspace_file_read_failed:${JSON.stringify(otherReport)}`)
      }
    } else if (otherReport.newWorkspaceSourceError !== 'EACCES') {
      throw new Error(`linux_non_owner_new_workspace_file_not_blocked:${JSON.stringify(otherReport)}`)
    }
  }
  if (otherReport.readOnlyText !== expectations.expectedReadOnlyContent) {
    throw new Error(`linux_non_owner_0444_read_failed:${JSON.stringify(otherReport)}`)
  }
  if (otherReport.readOnlyWriteError !== 'EACCES') {
    throw new Error(`linux_non_owner_0444_write_not_blocked:${JSON.stringify(otherReport)}`)
  }
  if (expectations.groupReadableFile) {
    if (otherReport.groupError !== 'EACCES') {
      throw new Error(`linux_non_owner_0640_other_not_blocked:${JSON.stringify(otherReport)}`)
    }
    const rootGid = typeof process.getgid === 'function' ? process.getgid() : 0
    const groupReport = runAsUnprivilegedWorker(65534, rootGid, [rootGid])
    if (groupReport.groupText !== expectations.expectedGroupContent) {
      throw new Error(`linux_non_owner_0640_group_read_failed:${JSON.stringify(groupReport)}`)
    }
  }

  return { ranNonOwnerUidProbe: true }
}

/**
 * When running as root on Linux (e.g. Docker / Harbor container gates), spawn an
 * unprivileged non-owner subprocess (UID/GID 65534, supplementary groups dropped)
 * to verify kernel EACCES on private recovery/parent paths and readability on
 * restored ordinary workspace paths.
 */
export function runLinuxNonOwnerAccessAssertions(input: {
  readonly mustDenyRead?: readonly string[]
  readonly mustDenyReaddir?: readonly string[]
  readonly mustAllowRead?: Readonly<Record<string, string>>
}): { ranNonOwnerUidProbe: boolean } {
  if (process.platform !== 'linux') {
    throw new Error('runLinuxNonOwnerAccessAssertions requires native Linux')
  }
  const currentUid = typeof process.getuid === 'function' ? process.getuid() : -1
  if (currentUid !== 0) {
    return { ranNonOwnerUidProbe: false }
  }
  const script = `
    const fs = require('node:fs');
    const payload = JSON.parse(process.argv[1]);
    process.setgroups([65534]);
    process.setgid(65534);
    process.setuid(65534);
    if (process.getuid() !== 65534 || process.getgid() !== 65534) {
      throw new Error('failed_to_drop_privileges');
    }
    const denyReadResults = {};
    for (const target of payload.mustDenyRead || []) {
      try {
        fs.readFileSync(target, 'utf8');
        denyReadResults[target] = 'UNEXPECTED_ALLOW';
      } catch (err) {
        denyReadResults[target] = err && err.code ? err.code : String(err);
      }
    }
    const denyReaddirResults = {};
    for (const dir of payload.mustDenyReaddir || []) {
      try {
        fs.readdirSync(dir);
        denyReaddirResults[dir] = 'UNEXPECTED_ALLOW';
      } catch (err) {
        denyReaddirResults[dir] = err && err.code ? err.code : String(err);
      }
    }
    const allowReadResults = {};
    for (const target of Object.keys(payload.mustAllowRead || {})) {
      try {
        allowReadResults[target] = { ok: true, content: fs.readFileSync(target, 'utf8') };
      } catch (err) {
        allowReadResults[target] = { ok: false, error: err && err.code ? err.code : String(err) };
      }
    }
    process.stdout.write(JSON.stringify({ denyReadResults, denyReaddirResults, allowReadResults }));
  `
  const res = spawnSync(
    process.execPath,
    ['-e', script, JSON.stringify(input)],
    {
      encoding: 'utf8',
      timeout: 10_000,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    },
  )
  if (res.status !== 0) {
    throw new Error(`linux_non_owner_access_probe_failed:${res.status}:${res.stderr || res.stdout}`)
  }
  const report = JSON.parse(res.stdout) as {
    denyReadResults: Record<string, string>
    denyReaddirResults: Record<string, string>
    allowReadResults: Record<string, { ok: boolean; content?: string; error?: string }>
  }
  for (const target of input.mustDenyRead ?? []) {
    if (report.denyReadResults[target] !== 'EACCES') {
      throw new Error(`linux_non_owner_expected_read_eacces:${target}:${report.denyReadResults[target]}`)
    }
  }
  for (const dir of input.mustDenyReaddir ?? []) {
    if (report.denyReaddirResults[dir] !== 'EACCES') {
      throw new Error(`linux_non_owner_expected_readdir_eacces:${dir}:${report.denyReaddirResults[dir]}`)
    }
  }
  for (const [target, expectedContent] of Object.entries(input.mustAllowRead ?? {})) {
    const actual = report.allowReadResults[target]
    if (!actual?.ok || actual.content !== expectedContent) {
      throw new Error(`linux_non_owner_expected_read_allow:${target}:${JSON.stringify(actual)}`)
    }
  }
  return { ranNonOwnerUidProbe: true }
}
