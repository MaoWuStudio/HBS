// SPDX-License-Identifier: MPL-2.0
import path from 'path'

import type { RuntimeCommandInvocation } from './runtime-command-invocation'
import type {
  RuntimeCommandHostPathToolFamily,
  RuntimeCommandResolvedCwd,
  RuntimeCommandResolvedExecutionSupportRoot,
} from '@shared/commands/runtimeCommandResolvedInvocation'
import type {
  RuntimeCommandInvocationResolutionReasonCode,
} from './runtime-command-invocation-resolver'
import type {
  RuntimeCommandInvocationResolverDependencies,
} from './runtime-command-invocation-resolver-dependencies'
import {
  boundedRuntimeCommandLabel as boundedLabel,
  dedupeRuntimeCommandPaths as dedupePaths,
  isSameOrInsideRuntimeCommandPath as isSameOrInside,
  normalizeRuntimeCommandPathIdentity as normalizePathIdentity,
  readCanonicalRuntimeCommandWindowsRoot as readCanonicalWindowsRoot,
  readRuntimeCommandEnvironmentValue as readEnvironmentValue,
  readRuntimeCommandWindowsPathext,
  runtimeCommandWindowsExecutableExtensions,
} from './runtime-command-resolver-path-utils'
import {
  isWindowsAppsStorePowerShellPath,
  resolveBundledWindowsPowerShellCandidates,
} from './bundled-powershell'

const MAX_HOST_PATH_CHARS = 32_767
const MAX_WORKSPACE_BIN_ANCESTORS = 16

interface ExecutableResolution {
  status: 'resolved'
  executablePath: string
  toolName: HostToolName | 'generic'
  requestedLookupKey: string
  resolutionSource: 'explicit-path' | 'host-path' | 'workspace-bin'
}

interface SpawnResolution {
  status: 'resolved'
  executablePath: string
  targetExecutablePath: string
  executionSupportRoots: readonly RuntimeCommandResolvedExecutionSupportRoot[]
  argv: readonly string[]
  includeTargetExecutableDirectoryInPath: boolean
  hostPathToolFamily: RuntimeCommandHostPathToolFamily
}

type RejectedResolution = {
  status: 'rejected'
  reasonCode: RuntimeCommandInvocationResolutionReasonCode
  message: string
}

type HostToolName =
  | 'git'
  | 'node'
  | 'npm'
  | 'npx'
  | 'pnpm'
  | 'pnpx'
  | 'yarn'
  | 'corepack'
  | 'python'
  | 'py'
  | 'cargo'
  | 'rustc'
  | 'rustup'
  | 'go'
  | 'dotnet'
  | 'pwsh'
  | 'powershell'
  | 'cmd'
  | 'git-bash'

export interface ExecutableResolverContext {
  platform: NodeJS.Platform
  sourceEnvironment: NodeJS.ProcessEnv
  workspaceRoot?: string
  hostExecutableCandidates?: Readonly<Record<string, readonly string[]>>
  hostHomeDirectory: string
  cwd: RuntimeCommandResolvedCwd
  dependencies: RuntimeCommandInvocationResolverDependencies
}

type RuntimeCommandToolSupportContext = Pick<
  ExecutableResolverContext,
  'platform' | 'sourceEnvironment' | 'dependencies'
>

export function resolveRuntimeCommandSpawn(
  invocation: RuntimeCommandInvocation,
  context: ExecutableResolverContext,
): SpawnResolution | RejectedResolution {
  if (invocation.shell === 'powershell') {
    // The PowerShell family defaults to pwsh. Respect a requested executable
    // (including powershell.exe) without silently changing its dialect.
    const program = invocation.shellProgram
    const shell = resolveExecutable(!program || program.toLowerCase() === 'powershell' ? 'pwsh' : program, context)
    if (shell.status === 'rejected') return shellUnavailable('PowerShell', shell)
    return resolvedSpawn(shell.executablePath, shell.executablePath, [
      ...(!invocation.loginShell ? ['-NoProfile'] : []),
      '-Command',
      preparePowerShellUtf8Script(invocation.commandText ?? ''),
    ], true, 'powershell-shell', resolveToolExecutionSupportRoots(shell, context))
  }
  if (invocation.shell === 'cmd') {
    const shell = resolveFirstExecutable(
      invocation.shellProgram ? [invocation.shellProgram, 'cmd'] : ['cmd'],
      context,
    )
    if (shell.status === 'rejected') return shellUnavailable('CMD', shell)
    return resolvedSpawn(shell.executablePath, shell.executablePath, [
      '/c',
      invocation.commandText ?? '',
    ], true, 'cmd-shell')
  }
  if (invocation.shell === 'git-bash') {
    const shell = resolveFirstExecutable(
      invocation.shellProgram
        ? [invocation.shellProgram, path.win32.basename(invocation.shellProgram), 'git-bash']
        : ['git-bash'],
      context,
    )
    if (shell.status === 'rejected') return shellUnavailable('Git Bash', shell)
    return resolvedSpawn(shell.executablePath, shell.executablePath, [
      invocation.loginShell ? '-lc' : '-c',
      invocation.commandText ?? '',
    ], true, 'git-bash-shell', resolveToolExecutionSupportRoots(shell, context))
  }

  const requested = invocation.argv[0]
  if (!requested) {
    return reject(
      'runtime_command_invocation_executable_unsupported',
      'Direct Command execution requires an executable argv entry.',
    )
  }
  const target = resolveExecutable(requested, context)
  if (target.status === 'rejected') return target
  const targetArgs = invocation.argv.slice(1)
  if (context.platform === 'win32' && /\.(?:cmd|bat)$/i.test(target.executablePath)) {
    const commandLine = buildSafeBatchCommandLine(target.executablePath, targetArgs)
    if (!commandLine) {
      return reject(
        'runtime_command_invocation_batch_argument_unsafe',
        'Windows batch invocation rejected an argument that cannot be represented without cmd.exe expansion.',
      )
    }
    const cmd = resolveFirstExecutable(['cmd'], context)
    if (cmd.status === 'rejected') return shellUnavailable('CMD batch wrapper', cmd)
    return resolvedSpawn(
      cmd.executablePath,
      target.executablePath,
      [
      '/d',
      '/v:off',
      '/s',
      '/c',
      commandLine,
      ],
      false,
      runtimeCommandHostPathToolFamily(target.toolName),
    )
  }
  return resolvedSpawn(
    target.executablePath,
    target.executablePath,
    targetArgs,
    false,
    runtimeCommandHostPathToolFamily(target.toolName),
    resolveToolExecutionSupportRoots(target, context),
  )
}

/** Included in the approved/hashed plan. PowerShell's own parser preserves
 * using/param and named blocks. Capture each root block's last success even on
 * return; invoking a scriptblock alone resets $? and can hide native failures.
 * Empty blocks must not overwrite a preceding failure. Windows PowerShell's
 * -Command does not run process blocks without pipeline input; PowerShell 7 does.
 * Finally only records status: terminating errors and explicit exit still unwind. */
function preparePowerShellUtf8Script(source: string): string {
  return `$OutputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::InputEncoding = $OutputEncoding; [Console]::OutputEncoding = $OutputEncoding
& {
  param($hbsSource)
  $hbsTokens = $null; $hbsErrors = $null
  $hbsAst = [System.Management.Automation.Language.Parser]::ParseInput($hbsSource, [ref]$hbsTokens, [ref]$hbsErrors)
  if ($hbsErrors.Count -gt 0) { throw $hbsErrors[0].Message }
  $hbsStatusName = '__hbs_status_' + [guid]::NewGuid().ToString('N')
  Set-Variable -Name $hbsStatusName -Value $true
  $hbsBlocks = @($hbsAst.DynamicParamBlock, $hbsAst.BeginBlock, $hbsAst.ProcessBlock, $hbsAst.EndBlock, $hbsAst.CleanBlock) | Where-Object { $null -ne $_ } | Sort-Object -Property { $_.Extent.StartOffset } -Descending
  foreach ($hbsBlock in $hbsBlocks) {
    if (-not $hbsBlock.Statements -and -not $hbsBlock.Traps) { continue }
    $hbsStart = $hbsBlock.Extent.StartOffset; $hbsEnd = $hbsBlock.Extent.EndOffset
    if (-not $hbsBlock.Unnamed) {
      $hbsOpen = $hbsTokens | Where-Object { $_.Kind -eq 'LCurly' -and $_.Extent.StartOffset -ge $hbsStart } | Select-Object -First 1
      $hbsStart = $hbsOpen.Extent.EndOffset; $hbsEnd--
    } else {
      $hbsFirst = @($hbsBlock.Statements) + @($hbsBlock.Traps) | Where-Object { $null -ne $_ } | Sort-Object -Property { $_.Extent.StartOffset } | Select-Object -First 1
      if ($null -eq $hbsFirst) { continue }
      $hbsStart = $hbsFirst.Extent.StartOffset
    }
    $hbsSource = $hbsSource.Substring(0, $hbsStart) + "try {\n" + $hbsSource.Substring($hbsStart, $hbsEnd - $hbsStart) + "\n} finally { $" + $hbsStatusName + " = $" + "? }\n" + $hbsSource.Substring($hbsEnd)
  }
  try {
    if ($PSVersionTable.PSVersion.Major -le 5) { $input | . ([scriptblock]::Create($hbsSource)) }
    else { . ([scriptblock]::Create($hbsSource)) }
  } catch { throw }
  if (-not (Get-Variable -Name $hbsStatusName -ValueOnly)) { exit 1 }
} '${source.replaceAll("'", "''")}'`
}

function resolvedSpawn(
  executablePath: string,
  targetExecutablePath: string,
  argv: readonly string[],
  includeTargetExecutableDirectoryInPath = true,
  hostPathToolFamily: RuntimeCommandHostPathToolFamily = 'generic',
  executionSupportRoots: readonly RuntimeCommandResolvedExecutionSupportRoot[] = [],
): SpawnResolution {
  return {
    status: 'resolved',
    executablePath,
    targetExecutablePath,
    executionSupportRoots: Object.freeze(executionSupportRoots.map((root) => Object.freeze({
      path: root.path,
    }))),
    argv: Object.freeze([...argv]),
    includeTargetExecutableDirectoryInPath,
    hostPathToolFamily,
  }
}

export function mergeRuntimeCommandExecutionSupportRoots(
  values: readonly RuntimeCommandResolvedExecutionSupportRoot[],
  platform: NodeJS.Platform,
): { status: 'resolved'; roots: readonly RuntimeCommandResolvedExecutionSupportRoot[] } | RejectedResolution {
  const roots: RuntimeCommandResolvedExecutionSupportRoot[] = []
  const seen = new Set<string>()
  for (const value of values) {
    const key = normalizePathIdentity(value.path, platform)
    if (seen.has(key)) continue
    seen.add(key)
    roots.push(Object.freeze({ path: value.path }))
    if (roots.length > 32) {
      return reject(
        'runtime_command_invocation_executable_unsupported',
        'The resolved Command execution support-root set exceeds the Host bound.',
      )
    }
  }
  return { status: 'resolved', roots: Object.freeze(roots) }
}

function runtimeCommandHostPathToolFamily(
  toolName: HostToolName | 'generic',
): RuntimeCommandHostPathToolFamily {
  if (toolName === 'git' || toolName === 'git-bash') return 'git'
  if (toolName === 'node') return 'node'
  if (isNodePackageShim(toolName)) return 'node-package'
  if (toolName === 'python' || toolName === 'py') return 'python'
  if (toolName === 'cargo' || toolName === 'rustc' || toolName === 'rustup') return 'rust'
  if (toolName === 'go') return 'go'
  if (toolName === 'dotnet') return 'dotnet'
  return 'generic'
}

function resolveToolExecutionSupportRoots(
  target: Pick<ExecutableResolution, 'executablePath' | 'toolName'>,
  context: RuntimeCommandToolSupportContext,
): readonly RuntimeCommandResolvedExecutionSupportRoot[] {
  if (context.platform !== 'win32') return Object.freeze([])
  const roots: RuntimeCommandResolvedExecutionSupportRoot[] = []
  const seen = new Set<string>()
  const add = (requested: string | undefined) => {
    if (!requested) return false
    const canonical = canonicalExactDirectory(requested, context)
    if (!canonical) return false
    const key = normalizePathIdentity(canonical, 'win32')
    if (seen.has(key)) return true
    seen.add(key)
    roots.push(Object.freeze({ path: canonical }))
    return true
  }

  if (target.toolName === 'git' || target.toolName === 'git-bash') {
    const installRoot = findGitForWindowsInstallRoot(target.executablePath, context)
    if (installRoot) {
      // mingw64 contains Git's libexec/share/runtime DLL graph; usr contains
      // the shell/subprocess toolchain; etc contains only installation policy.
      // The mutable user-level Git config remains outside this authority.
      add(path.win32.join(installRoot, 'mingw64'))
      add(path.win32.join(installRoot, 'usr'))
      add(path.win32.join(installRoot, 'etc'))
    }
  } else if (target.toolName === 'go') {
    const goRoot = findGoInstallationRoot(target.executablePath, context)
    if (goRoot) add(goRoot)
  } else if (target.toolName === 'python') {
    const pythonRoot = findPythonInstallationRoot(target.executablePath, context)
    if (pythonRoot) add(pythonRoot)
  } else if (target.toolName === 'node') {
    // Explicitly bind the sibling runtime directory even though it normally
    // deduplicates against PATH in the native ACL projection.
    add(path.win32.dirname(target.executablePath))
  } else if (target.toolName === 'pwsh') {
    // PowerShell 7 ships its managed runtime graph beside pwsh.exe. PATH
    // authority covers lookup of the image only; recursively loading the
    // pinned installation requires an explicit non-PATH support root.
    add(path.win32.dirname(target.executablePath))
  } else if (target.toolName === 'powershell') {
    const windowsRoot = readCanonicalWindowsRoot(context.sourceEnvironment.SystemRoot)
      ?? readCanonicalWindowsRoot(context.sourceEnvironment.WINDIR)
    if (windowsRoot) {
      // Windows PowerShell 5.1 loads .NET Framework/GAC assemblies outside
      // its executable directory. Bind only the Host-owned runtime roots;
      // profiles and mutable user directories are intentionally excluded.
      add(path.win32.join(windowsRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319'))
      add(path.win32.join(windowsRoot, 'Microsoft.NET', 'Framework', 'v4.0.30319'))
      add(path.win32.join(windowsRoot, 'Microsoft.NET', 'assembly'))
      add(path.win32.join(windowsRoot, 'assembly'))
    }
  } else if (target.toolName === 'cargo' || target.toolName === 'rustc') {
    const toolchainRoot = findRustToolchainRoot(target.executablePath, context)
    if (toolchainRoot) add(toolchainRoot)
  }
  return Object.freeze(roots)
}

function findGitForWindowsInstallRoot(
  executablePath: string,
  context: RuntimeCommandToolSupportContext,
): string | undefined {
  for (const ancestor of boundedAncestors(executablePath, 6)) {
    const root = canonicalExactDirectory(ancestor, context)
    if (!root) continue
    const commandGit = canonicalExactFile(path.win32.join(root, 'cmd', 'git.exe'), context)
    const binGit = canonicalExactFile(path.win32.join(root, 'bin', 'git.exe'), context)
    const mingwGit = canonicalExactFile(path.win32.join(root, 'mingw64', 'bin', 'git.exe'), context)
    const binBash = canonicalExactFile(path.win32.join(root, 'bin', 'bash.exe'), context)
    const usr = canonicalExactDirectory(path.win32.join(root, 'usr'), context)
    const mingw64 = canonicalExactDirectory(path.win32.join(root, 'mingw64'), context)
    if (
      usr
      && mingw64
      && [commandGit, binGit, mingwGit, binBash].some((candidate) => (
        candidate
        && normalizePathIdentity(candidate, 'win32') === normalizePathIdentity(executablePath, 'win32')
      ))
    ) return root
  }
  return undefined
}

function findGoInstallationRoot(
  executablePath: string,
  context: RuntimeCommandToolSupportContext,
): string | undefined {
  const bin = path.win32.dirname(executablePath)
  if (!path.win32.basename(bin).toLowerCase().startsWith('bin')) return undefined
  const root = canonicalExactDirectory(path.win32.dirname(bin), context)
  if (
    !root
    || !canonicalExactDirectory(path.win32.join(root, 'pkg', 'tool'), context)
    || !canonicalExactDirectory(path.win32.join(root, 'src'), context)
    || !canonicalExactDirectory(path.win32.join(root, 'lib'), context)
  ) return undefined
  return root
}

function findPythonInstallationRoot(
  executablePath: string,
  context: RuntimeCommandToolSupportContext,
): string | undefined {
  const executableDirectory = path.win32.dirname(executablePath)
  const candidate = path.win32.basename(executableDirectory).toLowerCase() === 'scripts'
    ? path.win32.dirname(executableDirectory)
    : executableDirectory
  const root = canonicalExactDirectory(candidate, context)
  return root && canonicalExactDirectory(path.win32.join(root, 'Lib'), context)
    ? root
    : undefined
}

function findRustToolchainRoot(
  executablePath: string,
  context: RuntimeCommandToolSupportContext,
): string | undefined {
  const bin = path.win32.dirname(executablePath)
  const root = path.win32.dirname(bin)
  if (
    path.win32.basename(bin).toLowerCase() !== 'bin'
    || path.win32.basename(path.win32.dirname(root)).toLowerCase() !== 'toolchains'
  ) return undefined
  const canonical = canonicalExactDirectory(root, context)
  return canonical && canonicalExactDirectory(path.win32.join(canonical, 'lib', 'rustlib'), context)
    ? canonical
    : undefined
}

function boundedAncestors(value: string, maxCount: number): readonly string[] {
  const result: string[] = []
  let current = path.win32.dirname(value)
  for (let index = 0; index < maxCount; index += 1) {
    result.push(current)
    const parent = path.win32.dirname(current)
    if (normalizePathIdentity(parent, 'win32') === normalizePathIdentity(current, 'win32')) break
    current = parent
  }
  return result
}

function shellUnavailable(label: string, rejection: RejectedResolution): RejectedResolution {
  return reject(
    'runtime_command_invocation_shell_unavailable',
    `${label} is unavailable under Host executable authority (${rejection.reasonCode}).`,
  )
}

function resolveFirstExecutable(
  names: readonly string[],
  context: ExecutableResolverContext,
): ExecutableResolution | RejectedResolution {
  let lastRejection: RejectedResolution | undefined
  for (const name of names) {
    const result = resolveExecutable(name, context)
    if (result.status === 'resolved') return result
    lastRejection = result
  }
  return lastRejection ?? reject(
    'runtime_command_invocation_executable_unavailable',
    'No Host executable candidate was available.',
  )
}

function resolveExecutable(
  requested: string,
  context: ExecutableResolverContext,
): ExecutableResolution | RejectedResolution {
  const pathApi = context.platform === 'win32' ? path.win32 : path.posix
  if (pathApi.isAbsolute(requested) || requested.includes('/') || requested.includes('\\')) {
    return resolveExplicitExecutablePath(requested, context)
  }
  const requestedBasename = pathApi.basename(requested)
  const windowsExtensions = windowsExecutableExtensions(context)
  const requestedLookupKey = normalizeExecutableLookupKey(requestedBasename, windowsExtensions)
  const toolName = normalizeHostToolName(requestedBasename, windowsExtensions) ?? 'generic'
  if (
    toolName === 'generic'
    && !/^[A-Za-z0-9][A-Za-z0-9._+@-]{0,127}$/.test(requestedBasename)
  ) {
    return reject(
      'runtime_command_invocation_executable_unsupported',
      `Executable "${boundedLabel(requestedBasename)}" is not a valid Host tool name.`,
    )
  }

  if (toolName === 'generic') {
    const workspaceBin = resolveWorkspaceBinExecutable(
      requestedBasename,
      requestedLookupKey,
      context,
    )
    if (workspaceBin) return workspaceBin
  }

  const hostPathDirectories = buildHostPathDirectories(context)
  const hostPathCandidates = buildHostPathExecutableCandidates(
    requestedBasename,
    context,
    hostPathDirectories,
  )
  const candidates = dedupePaths([
    ...(pathApi.isAbsolute(requested) ? [requested] : []),
    ...readHostCandidateOverrides(toolName, requested, context),
    ...(context.platform === 'win32' && toolName === 'pwsh'
      ? resolveBundledWindowsPowerShellCandidates({ platform: 'win32' })
      : []),
    ...hostPathCandidates,
    ...(toolName === 'generic' ? [] : buildDefaultExecutableCandidates(toolName, context)),
  ], context.platform)
  for (const candidate of candidates) {
    if (!pathApi.isAbsolute(candidate)) continue
    if (!candidateMatchesTool(
      candidate,
      toolName,
      requestedLookupKey,
      context.platform,
      windowsExtensions,
    )) {
      continue
    }
    const canonical = context.dependencies.realpath(pathApi.normalize(candidate))
    if (!canonical || !pathApi.isAbsolute(canonical) || !context.dependencies.isRegularFile(canonical)) continue
    if (
      context.platform === 'win32'
      && toolName === 'pwsh'
      && (isWindowsAppsStorePowerShellPath(candidate) || isWindowsAppsStorePowerShellPath(canonical))
    ) {
      continue
    }
    return {
      status: 'resolved',
      executablePath: canonical,
      toolName,
      requestedLookupKey,
      resolutionSource: 'host-path',
    }
  }
  return reject(
    'runtime_command_invocation_executable_unavailable',
    `No Host candidate for ${boundedLabel(requestedBasename)} was available.`,
  )
}

function canonicalExactDirectory(
  requested: string,
  context: Pick<ExecutableResolverContext, 'dependencies'>,
): string | undefined {
  const normalized = path.win32.normalize(requested)
  const canonical = context.dependencies.realpath(normalized)
  return canonical
    && normalizePathIdentity(canonical, 'win32') === normalizePathIdentity(normalized, 'win32')
    && context.dependencies.isDirectory(canonical)
    ? canonical
    : undefined
}

function canonicalExactFile(
  requested: string,
  context: Pick<ExecutableResolverContext, 'dependencies'>,
): string | undefined {
  const normalized = path.win32.normalize(requested)
  const canonical = context.dependencies.realpath(normalized)
  return canonical
    && normalizePathIdentity(canonical, 'win32') === normalizePathIdentity(normalized, 'win32')
    && context.dependencies.isRegularFile(canonical)
    ? canonical
    : undefined
}

/**
 * Resolves a bare project-local tool without delegating lookup to PATH. The
 * search mirrors the useful part of package-manager bin lookup (cwd ancestors
 * up to the workspace root) but is deliberately bounded. Selection follows
 * aliases just as PATH lookup does and records the canonical regular-file
 * pathname in the spawn plan.
 */
function resolveWorkspaceBinExecutable(
  requestedBasename: string,
  requestedLookupKey: string,
  context: ExecutableResolverContext,
): ExecutableResolution | RejectedResolution | undefined {
  if (!context.workspaceRoot) return undefined
  const pathApi = context.platform === 'win32' ? path.win32 : path.posix
  const workspaceRequested = pathApi.normalize(context.workspaceRoot)
  const workspaceRoot = context.dependencies.realpath(workspaceRequested)
  if (!workspaceRoot || !pathApi.isAbsolute(workspaceRoot)) return undefined
  const cwd = context.dependencies.realpath(pathApi.normalize(context.cwd.absolutePath))
  if (!cwd || !isSameOrInside(cwd, workspaceRoot, pathApi)) return undefined

  const searchRoots: string[] = []
  let current = cwd
  for (let depth = 0; depth < MAX_WORKSPACE_BIN_ANCESTORS; depth += 1) {
    searchRoots.push(current)
    if (normalizePathIdentity(current, context.platform) === normalizePathIdentity(workspaceRoot, context.platform)) {
      break
    }
    const parent = pathApi.dirname(current)
    if (parent === current || !isSameOrInside(parent, workspaceRoot, pathApi)) break
    current = parent
  }
  if (!searchRoots.some((entry) => (
    normalizePathIdentity(entry, context.platform) === normalizePathIdentity(workspaceRoot, context.platform)
  ))) searchRoots.push(workspaceRoot)

  const names = context.platform === 'win32'
    ? windowsExecutableNames(requestedBasename, context)
    : [requestedBasename]

  for (const root of searchRoots) {
    const requestedBin = pathApi.join(root, 'node_modules', '.bin')
    if (!context.dependencies.isDirectory(requestedBin)) continue
    const binDirectory = context.dependencies.realpath(requestedBin)
    if (!binDirectory || !pathApi.isAbsolute(binDirectory)) {
      return reject(
        'runtime_command_invocation_executable_unavailable',
        `Workspace tool directory for ${boundedLabel(requestedBasename)} has no canonical target.`,
      )
    }

    for (const name of names) {
      const requestedCandidate = pathApi.join(binDirectory, name)
      if (!context.dependencies.isRegularFile(requestedCandidate)) continue
      const canonical = context.dependencies.realpath(requestedCandidate)
      if (!canonical || !pathApi.isAbsolute(canonical)) {
        return reject(
          'runtime_command_invocation_executable_unavailable',
          `Workspace tool ${boundedLabel(requestedBasename)} has no canonical target.`,
        )
      }
      if (!candidateMatchesTool(
        requestedCandidate,
        'generic',
        requestedLookupKey,
        context.platform,
        windowsExecutableExtensions(context),
      )) continue
      return {
        status: 'resolved',
        executablePath: canonical,
        toolName: 'generic',
        requestedLookupKey,
        resolutionSource: 'workspace-bin',
      }
    }
  }
  return undefined
}

/**
 * Resolves an explicitly addressed local executable independently from PATH.
 * Relative paths are rooted at the already canonical cwd. Both relative and
 * absolute requests resolve to a canonical regular-file target without an
 * installation-root allowlist or a second filesystem permission gate. The
 * selected sandbox profile remains the execution authority.
 */
function resolveExplicitExecutablePath(
  requested: string,
  context: ExecutableResolverContext,
): ExecutableResolution | RejectedResolution {
  const pathApi = context.platform === 'win32' ? path.win32 : path.posix
  const requestedAbsolutePath = !pathApi.isAbsolute(requested)
    ? pathApi.resolve(context.cwd.absolutePath, requested)
    : pathApi.normalize(requested)
  const canonical = context.dependencies.realpath(requestedAbsolutePath)
  if (
    !canonical
    || !pathApi.isAbsolute(canonical)
    || !context.dependencies.isRegularFile(canonical)
  ) {
    return reject(
      'runtime_command_invocation_executable_unavailable',
      `Explicit executable "${boundedLabel(pathApi.basename(requested))}" is unavailable.`,
    )
  }
  const requestedBasename = pathApi.basename(requestedAbsolutePath)
  return {
    status: 'resolved',
    executablePath: canonical,
    toolName: normalizeHostToolName(requestedBasename, windowsExecutableExtensions(context))
      ?? 'generic',
    requestedLookupKey: normalizeExecutableLookupKey(
      requestedBasename,
      windowsExecutableExtensions(context),
    ),
    resolutionSource: 'explicit-path',
  }
}

function readHostCandidateOverrides(
  toolName: HostToolName | 'generic',
  requested: string,
  context: ExecutableResolverContext,
): string[] {
  const result: string[] = []
  const extensions = windowsExecutableExtensions(context)
  const requestedKey = normalizeExecutableLookupKey(requested, extensions)
  for (const [key, values] of Object.entries(context.hostExecutableCandidates ?? {})) {
    const normalizedKey = normalizeExecutableLookupKey(key, extensions)
    if (normalizedKey === toolName || normalizedKey === requestedKey) result.push(...values)
  }
  return result
}

function buildDefaultExecutableCandidates(
  toolName: HostToolName,
  context: ExecutableResolverContext,
): string[] {
  return context.platform === 'win32'
    ? buildDefaultWindowsExecutableCandidates(toolName, context)
    : buildDefaultPosixExecutableCandidates(toolName, context)
}

/**
 * Converts the Host-owned process PATH into exact file candidates. The target
 * process is never asked to perform the first image lookup: every entry is
 * canonicalized and the selected image pathname is placed in the resolved
 * plan before dispatch and spawn.
 */
function buildHostPathExecutableCandidates(
  requestedBasename: string,
  context: ExecutableResolverContext,
  directories: readonly string[],
): string[] {
  const pathApi = context.platform === 'win32' ? path.win32 : path.posix
  const names = context.platform === 'win32'
    ? windowsExecutableNames(requestedBasename, context)
    : [requestedBasename]
  const candidates: string[] = []
  for (const directory of directories) {
    for (const name of names) candidates.push(pathApi.join(directory, name))
  }
  return candidates
}

/**
 * Produces canonical directories from the Host PATH for this spawn.
 */
export function buildHostPathDirectories(
  context: ExecutableResolverContext,
): readonly string[] {
  const pathApi = context.platform === 'win32' ? path.win32 : path.posix
  const rawPath = readEnvironmentValue(context.sourceEnvironment, 'PATH', context.platform)
  if (!rawPath || rawPath.length > MAX_HOST_PATH_CHARS * 4) return Object.freeze([])
  const result: string[] = []
  const seen = new Set<string>()
  for (const rawEntry of rawPath.split(pathApi.delimiter)) {
    let entry = rawEntry.trim()
    if (entry.startsWith('"') && entry.endsWith('"')) entry = entry.slice(1, -1).trim()
    if (!entry || entry.includes('\0') || entry.includes('%') || !pathApi.isAbsolute(entry)) continue
    const normalized = pathApi.normalize(entry)
    const canonical = context.dependencies.realpath(normalized)
    if (
      !canonical
      || !pathApi.isAbsolute(canonical)
      || !context.dependencies.isDirectory(canonical)
    ) continue
    const key = normalizePathIdentity(canonical, context.platform)
    if (seen.has(key)) continue
    seen.add(key)
    result.push(canonical)
  }
  return Object.freeze(result)
}

function buildDefaultWindowsExecutableCandidates(
  toolName: HostToolName,
  context: ExecutableResolverContext,
): string[] {
  const env = context.sourceEnvironment
  const home = path.win32.resolve(context.hostHomeDirectory)
  const appData = readAbsoluteEnvironmentDirectory(env.APPDATA, path.win32)
    ?? path.win32.join(home, 'AppData', 'Roaming')
  const localAppData = readAbsoluteEnvironmentDirectory(env.LOCALAPPDATA, path.win32)
    ?? path.win32.join(home, 'AppData', 'Local')
  const localPrograms = path.win32.join(localAppData, 'Programs')
  const localPython = path.win32.join(localAppData, 'Python')
  const localPnpm = path.win32.join(localAppData, 'pnpm')
  const appNpm = path.win32.join(appData, 'npm')
  const cargoBin = path.win32.join(home, '.cargo', 'bin')
  const systemRoot = readCanonicalWindowsRoot(env.SystemRoot)
    ?? readCanonicalWindowsRoot(env.WINDIR)
  const programFilesRoots = dedupePaths([
    env.ProgramW6432,
    env.ProgramFiles,
    env['ProgramFiles(x86)'],
    systemRoot ? path.win32.join(path.win32.parse(systemRoot).root, 'Program Files') : undefined,
    systemRoot ? path.win32.join(path.win32.parse(systemRoot).root, 'Program Files (x86)') : undefined,
  ], 'win32')
  const candidates: string[] = []
  const addUnderProgramFiles = (...segments: string[]) => {
    for (const root of programFilesRoots) candidates.push(path.win32.join(root, ...segments))
  }

  if (toolName === 'cmd' && systemRoot) candidates.push(path.win32.join(systemRoot, 'System32', 'cmd.exe'))
  if (toolName === 'powershell' && systemRoot) {
    candidates.push(path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'))
  }
  if (toolName === 'pwsh') {
    candidates.push(...resolveBundledWindowsPowerShellCandidates({ platform: 'win32' }))
    for (const root of programFilesRoots) {
      const powershellRoot = path.win32.join(root, 'PowerShell')
      const versions = context.dependencies
        .readDirectoryNames(powershellRoot)
        .filter((version) => /^\d+(?:\.\d+)*(?:-[A-Za-z0-9._-]+)?$/.test(version))
      for (const version of versions) {
        candidates.push(
          path.win32.join(powershellRoot, version, 'pwsh.exe'),
          path.win32.join(powershellRoot, version, 'pwsh-preview.exe'),
        )
      }
    }
  }
  if (toolName === 'git' || toolName === 'git-bash') {
    const executable = toolName === 'git' ? ['cmd', 'git.exe'] : ['bin', 'bash.exe']
    addUnderProgramFiles('Git', ...executable)
    candidates.push(path.win32.join(localPrograms, 'Git', ...executable))
  }
  if (toolName === 'node' || ['npm', 'npx', 'pnpm', 'pnpx', 'yarn', 'corepack'].includes(toolName)) {
    const filename = toolName === 'node' ? 'node.exe' : `${toolName}.cmd`
    addUnderProgramFiles('nodejs', filename)
    candidates.push(path.win32.join(localPrograms, 'nodejs', filename))
    if (toolName !== 'node') candidates.push(path.win32.join(appNpm, filename))
    if (toolName === 'pnpm' || toolName === 'pnpx') {
      candidates.push(
        path.win32.join(localPnpm, `${toolName}.exe`),
        path.win32.join(localPnpm, filename),
      )
    }
  }
  if (toolName === 'python' || toolName === 'py') {
    const filename = toolName === 'py' ? 'py.exe' : 'python.exe'
    if (toolName === 'py' && systemRoot) candidates.push(path.win32.join(systemRoot, filename))
    const pythonRoots = [
      ...programFilesRoots,
      path.win32.join(localPrograms, 'Python'),
    ]
    for (const root of pythonRoots) {
      for (const directory of context.dependencies.readDirectoryNames(root)) {
        if (/^Python\d+(?:-\d+)?$/i.test(directory)) {
          candidates.push(path.win32.join(root, directory, filename))
        }
      }
      candidates.push(path.win32.join(root, filename))
    }
    if (toolName === 'python') {
      const pythonInstallRoot = localPython
      candidates.push(path.win32.join(pythonInstallRoot, 'bin', filename))
      for (const directory of context.dependencies.readDirectoryNames(pythonInstallRoot)) {
        if (/^pythoncore-\d+(?:\.\d+)*(?:-[A-Za-z0-9_-]+)?$/i.test(directory)) {
          candidates.push(path.win32.join(pythonInstallRoot, directory, filename))
        }
      }
    }
  }
  if (toolName === 'cargo' || toolName === 'rustc' || toolName === 'rustup') {
    candidates.push(path.win32.join(cargoBin, `${toolName}.exe`))
  }
  if (toolName === 'go') addUnderProgramFiles('Go', 'bin', 'go.exe')
  if (toolName === 'dotnet') addUnderProgramFiles('dotnet', 'dotnet.exe')
  return candidates
}

function buildDefaultPosixExecutableCandidates(
  toolName: HostToolName,
  context: ExecutableResolverContext,
): string[] {
  const filename = posixExecutableName(toolName)
  const roots = ['/usr/bin', '/usr/local/bin', '/opt/homebrew/bin', '/opt/local/bin']
  const candidates = roots.map((root) => path.posix.join(root, filename))
  if (toolName === 'cargo' || toolName === 'rustc' || toolName === 'rustup') {
    candidates.push(path.posix.join(context.hostHomeDirectory, '.cargo', 'bin', filename))
  } else {
    candidates.push(path.posix.join(context.hostHomeDirectory, '.local', 'bin', filename))
  }
  return candidates
}

function readAbsoluteEnvironmentDirectory(
  value: string | undefined,
  pathApi: typeof path.win32 | typeof path.posix,
): string | undefined {
  const normalized = value?.trim()
  return normalized && !normalized.includes('\0') && pathApi.isAbsolute(normalized)
    ? pathApi.normalize(normalized)
    : undefined
}

function posixExecutableName(toolName: HostToolName): string {
  if (toolName === 'git-bash') return 'bash'
  if (toolName === 'cmd' || toolName === 'powershell') return toolName
  return toolName
}

function normalizeHostToolName(
  value: string,
  windowsExtensions: readonly string[] = ['.exe', '.com', '.cmd', '.bat'],
): HostToolName | undefined {
  const key = normalizeExecutableLookupKey(value, windowsExtensions)
  if (key === 'python3') return 'python'
  if (key === 'bash' || key === 'gitbash') return 'git-bash'
  if (
    key === 'git'
    || key === 'node'
    || key === 'npm'
    || key === 'npx'
    || key === 'pnpm'
    || key === 'pnpx'
    || key === 'yarn'
    || key === 'corepack'
    || key === 'python'
    || key === 'py'
    || key === 'cargo'
    || key === 'rustc'
    || key === 'rustup'
    || key === 'go'
    || key === 'dotnet'
    || key === 'pwsh'
    || key === 'powershell'
    || key === 'cmd'
    || key === 'git-bash'
  ) return key
  return undefined
}

function normalizeExecutableLookupKey(
  value: string,
  windowsExtensions: readonly string[] = ['.exe', '.com', '.cmd', '.bat'],
): string {
  const normalized = value.trim().toLowerCase()
  const extension = [...windowsExtensions]
    .filter(Boolean)
    .sort((left, right) => right.length - left.length)
    .find((candidate) => normalized.endsWith(candidate.toLowerCase()))
  return extension ? normalized.slice(0, -extension.length) : normalized
}

export function isMsysProcessImage(value: string, platform: NodeJS.Platform): boolean {
  if (platform !== 'win32') return false
  return /^(?:bash|sh|dash)\.exe$/i.test(path.win32.basename(value))
}

function candidateMatchesTool(
  candidate: string,
  expected: HostToolName | 'generic',
  requestedLookupKey: string,
  platform: NodeJS.Platform,
  windowsExtensions: readonly string[] = [],
): boolean {
  const pathApi = platform === 'win32' ? path.win32 : path.posix
  if (expected === 'generic') {
    return normalizeExecutableLookupKey(pathApi.basename(candidate), windowsExtensions)
      === requestedLookupKey
  }
  return normalizeHostToolName(pathApi.basename(candidate), windowsExtensions) === expected
}

function windowsExecutableExtensions(context: ExecutableResolverContext): readonly string[] {
  if (context.platform !== 'win32') return Object.freeze([])
  const pathext = readRuntimeCommandWindowsPathext(context.sourceEnvironment)
  return pathext === undefined
    ? Object.freeze([])
    : runtimeCommandWindowsExecutableExtensions(pathext)
}

function windowsExecutableNames(
  requestedBasename: string,
  context: ExecutableResolverContext,
): readonly string[] {
  const extensions = windowsExecutableExtensions(context)
  const lower = requestedBasename.toLowerCase()
  if (extensions.some((extension) => lower.endsWith(extension.toLowerCase()))) {
    return Object.freeze([requestedBasename])
  }
  return Object.freeze(extensions.length > 0
    ? extensions.map((extension) => `${requestedBasename}${extension}`)
    : [requestedBasename])
}

function buildSafeBatchCommandLine(executablePath: string, argv: readonly string[]): string | undefined {
  const values = [executablePath, ...argv]
  if (values.some((value) => /[\0\r\n"%!]/.test(value))) return undefined
  const inner = values.map((value) => `"${value}"`).join(' ')
  return `"${inner}"`
}

const RUNTIME_COMMAND_SHELL_DEVELOPMENT_CATALOG: readonly HostToolName[] = Object.freeze([
  'git',
  'node',
  'npm',
  'pnpm',
  'python',
  'cargo',
  'go',
  'dotnet',
])

// A PowerShell 7 outer shell already contributes its own directory to PATH.
// Keep the legacy Windows PowerShell alias reachable for nested commands
// without broadening the CMD or Git Bash catalogs.
const RUNTIME_COMMAND_WINDOWS_POWERSHELL_COMPATIBILITY_CATALOG: readonly HostToolName[] = Object.freeze([
  'powershell',
])

/**
 * Produces a bounded development-tool fallback catalog after preserving the
 * inherited Host PATH. The catalog is compatibility discovery, not an
 * installation-root permission boundary.
 */
export function buildRuntimeCommandToolFamilyPathCatalog(input: {
  context: ExecutableResolverContext
  toolFamily: RuntimeCommandHostPathToolFamily
  resolvedExecutablePath: string
}): {
  status: 'resolved'
  directories: readonly string[]
  executionSupportRoots: readonly RuntimeCommandResolvedExecutionSupportRoot[]
} | RejectedResolution {
  const pathApi = input.context.platform === 'win32' ? path.win32 : path.posix
  const directories: string[] = []
  const executionSupportRoots: RuntimeCommandResolvedExecutionSupportRoot[] = []
  const addExecutableDirectory = (executablePath: string) => {
    directories.push(pathApi.dirname(executablePath))
  }
  const shellCatalog = input.toolFamily === 'powershell-shell'
    || input.toolFamily === 'cmd-shell'
    || input.toolFamily === 'git-bash-shell'
  if (shellCatalog) {
    const toolCatalog = input.context.platform === 'win32'
      && input.toolFamily === 'powershell-shell'
      ? [
          ...RUNTIME_COMMAND_SHELL_DEVELOPMENT_CATALOG,
          ...RUNTIME_COMMAND_WINDOWS_POWERSHELL_COMPATIBILITY_CATALOG,
        ]
      : RUNTIME_COMMAND_SHELL_DEVELOPMENT_CATALOG
    for (const toolName of toolCatalog) {
      const resolution = resolveExecutable(toolName, input.context)
      if (resolution.status !== 'resolved') continue
      const executablePath = resolution.executablePath
      addExecutableDirectory(executablePath)
      executionSupportRoots.push(...resolveToolExecutionSupportRoots(resolution, input.context))
      if (toolName === 'git') {
        directories.push(...buildGitRuntimePathDirectories(
          executablePath,
          input.context,
        ))
      }
    }
  }
  if (input.toolFamily === 'git-bash-shell' || input.toolFamily === 'git') {
    directories.push(...buildGitRuntimePathDirectories(
      input.resolvedExecutablePath,
      input.context,
    ))
  }
  const mergedSupportRoots = mergeRuntimeCommandExecutionSupportRoots(
    executionSupportRoots,
    input.context.platform,
  )
  if (mergedSupportRoots.status === 'rejected') return mergedSupportRoots
  return {
    status: 'resolved',
    directories: Object.freeze(dedupePaths(directories, input.context.platform)),
    executionSupportRoots: mergedSupportRoots.roots,
  }
}

function buildGitRuntimePathDirectories(
  executablePath: string,
  context: Pick<ExecutableResolverContext, 'platform' | 'dependencies'>,
): string[] {
  if (context.platform !== 'win32') return []
  const executableDirectory = path.win32.dirname(executablePath)
  if (!/^(?:bin|cmd)$/i.test(path.win32.basename(executableDirectory))) return []
  const gitRoot = path.win32.dirname(executableDirectory)
  return [
    path.win32.join(gitRoot, 'cmd'),
    path.win32.join(gitRoot, 'bin'),
    path.win32.join(gitRoot, 'usr', 'bin'),
    path.win32.join(gitRoot, 'mingw64', 'bin'),
    path.win32.join(gitRoot, 'mingw32', 'bin'),
  ].filter((candidate) => context.dependencies.isDirectory(candidate))
}

export function isNodePackageShim(toolName: HostToolName | 'generic'): boolean {
  return toolName === 'npm'
    || toolName === 'npx'
    || toolName === 'pnpm'
    || toolName === 'pnpx'
    || toolName === 'yarn'
    || toolName === 'corepack'
}

function reject(
  reasonCode: RuntimeCommandInvocationResolutionReasonCode,
  message: string,
): RejectedResolution {
  return { status: 'rejected', reasonCode, message }
}
