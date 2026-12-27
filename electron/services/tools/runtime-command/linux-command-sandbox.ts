// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import path from 'node:path'
import {
  createUnavailableRestrictedSandboxBackendCapability,
  resolveHbsWorkspaceMetadataReadOnlySubpaths,
  type CommandSandboxBackendCapability,
  type CommandSandboxPolicy,
} from '../../sandbox/command-sandbox-policy'
import { materializeProjectRoots } from '../../sandbox/permission-profile'
import type { RuntimeCommandSandboxPolicyRootAuthority } from './runtime-command-broker-client-contract'

const bubblewrap = '/usr/bin/bwrap'
const guardMount = '/run/hbs-linux-guard'

function guardPath() {
  const parent = path.dirname(__dirname)
  if (path.basename(__dirname) !== 'dist-electron' && path.basename(__dirname) !== 'runtime-command') {
    throw new Error('linux_command_restricted_backend_unavailable')
  }
  const resources = path.basename(parent) === 'app.asar'
    ? path.dirname(parent)
    : path.resolve(__dirname, path.basename(__dirname) === 'dist-electron' ? '../build' : '../../../../build')
  return path.join(resources, 'linux-command-sandbox', 'linux-' + process.arch, 'hbs-linux-guard')
}

export function linuxCommandSandboxBackend(): Readonly<CommandSandboxBackendCapability> {
  try {
    if (process.platform !== 'linux') throw new Error('not_linux')
    const binary = fs.lstatSync(bubblewrap)
    if (!binary.isFile() || binary.uid !== 0 || (binary.mode & 0o022) !== 0) throw new Error('invalid_bwrap')
    fs.accessSync(bubblewrap, fs.constants.X_OK)
    const guard = guardPath()
    if (!fs.lstatSync(guard).isFile() || fs.realpathSync.native(guard) !== guard) throw new Error('invalid_guard')
    fs.accessSync(guard, fs.constants.X_OK)
  } catch {
    return createUnavailableRestrictedSandboxBackendCapability(['linux_command_restricted_backend_unavailable'])
  }
  return Object.freeze({
    kind: 'linux-bubblewrap', available: true,
    supportedModes: Object.freeze(['read-only', 'workspace-write'] as const),
    filesystemEnforcement: 'enforced', networkEnforcement: 'enforced', processTreeEnforcement: 'enforced',
    unavailableReasons: Object.freeze([]),
  })
}

/** Private filesystem for managed inference. The same guard and transport marker as command execution. */
export function linuxInferenceCommand(input: {
  root: string; python: string; script: string; interpreters: string; args: string[]
}) {
  if (!linuxCommandSandboxBackend().available) throw new Error('model_sandbox_unavailable')
  const root = input.root
  const mounts = [path.join(root, 'env'), path.join(root, 'weights'), path.join(root, 'engine.json'),
    input.interpreters, input.script, path.join(path.dirname(input.script), 'visual_worker.py')]
  const checks = mounts.flatMap(name => ['read', name, identity(name)])
  const devices = fs.readdirSync('/dev').filter(name => /^nvidia(?:\d+|ctl|-uvm|-uvm-tools)$/u.test(name))
  return { executable: bubblewrap, args: [
    '--die-with-parent', '--new-session', '--unshare-user', '--disable-userns', '--unshare-pid',
    '--unshare-ipc', '--unshare-uts', '--unshare-net', '--cap-drop', 'ALL',
    '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp', '--tmpfs', '/run',
    ...devices.flatMap(d => ['--dev-bind', '/dev/' + d, '/dev/' + d]),
    '--ro-bind', '/usr', '/usr',
    ...['/bin', '/lib', '/lib64', '/etc/ld.so.cache', '/etc/alternatives', '/sys/bus/pci', '/sys/devices']
      .flatMap(name => ['--ro-bind-try', name, name]),
    ...mounts.flatMap(name => ['--ro-bind', name, name]),
    '--ro-bind', guardPath(), guardMount, '--chdir', '/tmp', '--remount-ro', '/',
    '--', guardMount, '0', '0', 'restricted', 'read', '/', 'private-tmpfs', ...checks,
    '--', input.python, ...input.args,
  ] }
}

interface LinuxSandboxInput {
  policy: Readonly<CommandSandboxPolicy>
  workspaceRoots: readonly string[]
  temporaryWriteRoots: readonly string[]
  authorities: readonly RuntimeCommandSandboxPolicyRootAuthority[]
  cwd: string
  executable: string
  argv: readonly string[]
  environment: Readonly<Record<string, string>>
  expiresAtMs?: number
  expiresAtUptimeMs?: number
}

type Access = 'read' | 'write'

function unsupported(): never {
  throw new Error('linux_command_policy_not_representable')
}

function identity(name: string, expected?: RuntimeCommandSandboxPolicyRootAuthority) {
  const stat = fs.lstatSync(name, { bigint: true })
  if ((!stat.isDirectory() && !stat.isFile()) || fs.realpathSync.native(name) !== name) unsupported()
  const id = stat.dev.toString(16).padStart(16, '0') + ':' + stat.ino.toString(16).padStart(32, '0')
  if (expected && id !== expected.expectedIdentity.volumeSerialNumber + ':' + expected.expectedIdentity.fileId) {
    throw new Error('hbs_permission_turn_workspace_identity_changed')
  }
  return id
}

function inside(root: string, name: string): boolean {
  return name === root || name.startsWith(root + '/')
}

/**
 * Use the authorized, ordered profile, never the coarse preflight projection.
 * Unrepresentable policies fail before a target process can be started.
 * The guard checks device/inode pairs again from inside the new mount namespace.
 */
export function prepareLinuxSandboxCommand(input: LinuxSandboxInput) {
  if (!linuxCommandSandboxBackend().available) throw new Error('linux_command_restricted_backend_unavailable')
  const profile = input.policy.permissionProfile
  if (input.policy.mode === 'danger-full-access' || profile.type !== 'managed'
    || profile.file_system.type !== 'restricted') unsupported()
  const mounts = new Map<string, Access>()
  const grants = new Map(input.authorities.map(root => [root.canonicalPath, root]))
  const grant = (name: string, access: Access) => {
    const root = path.posix.resolve(name)
    if (!path.posix.isAbsolute(name) || root === '/' || ['/proc', '/sys', '/dev', '/run'].some(dir => inside(dir, root))) unsupported()
    if (access === 'write' && input.policy.mode !== 'workspace-write') unsupported()
    if (mounts.get(root) !== 'write') mounts.set(root, access)
  }
  let readRoot = false
  let privateTmp = false
  const rules = materializeProjectRoots(profile.file_system, input.workspaceRoots)
  for (const { path: target, access, missing_path_behavior: missing } of rules.entries) {
    if (access === 'deny' || target.type === 'glob_pattern') unsupported()
    if (target.type === 'path') {
      if (missing === 'skip' && !fs.lstatSync(target.path, { throwIfNoEntry: false })) continue
      grant(target.path, access)
    } else if (target.value.kind === 'root' && access === 'read') {
      readRoot = true
    } else if (target.value.kind === 'slash_tmp' && access === 'write') {
      privateTmp = true
    } else if (target.value.kind === 'tmpdir' && access === 'write') {
      for (const root of input.temporaryWriteRoots) {
        if (root === '/tmp') privateTmp = true
        else grant(root, 'write')
      }
    } else unsupported()
  }
  if (!readRoot) unsupported()

  // Keep the host's /tmp private. An actual workspace under /tmp must still
  // have the exact read or write grant associated with that registered root.
  if (privateTmp) {
    // AppImages are mounted beneath /tmp. Keep bundled tools and skills
    // available to profiles that already grant read access to the root.
    const resources = path.dirname(path.dirname(__dirname))
    if (path.basename(path.dirname(__dirname)) === 'app.asar' && resources.startsWith('/tmp/')) {
      grant(resources, 'read')
    }
    for (const root of input.workspaceRoots) {
      if (root.startsWith('/tmp/') && !mounts.has(root)) grant(root, 'read')
    }
  }
  for (const [name, access] of mounts) {
    if (access !== 'write') continue
    for (const child of resolveHbsWorkspaceMetadataReadOnlySubpaths(name)) {
      if (!mounts.has(child)) grant(child, 'read')
    }
  }
  for (const authority of input.authorities) {
    if (authority.access === 'deny_carveout') unsupported()
    if (authority.access === 'read_only_carveout') mounts.set(authority.canonicalPath, 'read')
  }

  const args = [
    '--die-with-parent', '--new-session', '--unshare-user', '--disable-userns', '--unshare-pid',
    '--unshare-ipc', '--unshare-uts', '--cap-drop', 'ALL',
    ...(profile.network === 'restricted' ? ['--unshare-net'] : []),
    '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/sys', '--tmpfs', '/run',
    '--ro-bind', guardPath(), guardMount, '--remount-ro', '/run', '--remount-ro', '/sys',
    ...(privateTmp ? ['--tmpfs', '/tmp'] : []),
  ]
  const checks = ['read', '/', identity('/'), 'cwd', input.cwd, identity(input.cwd, grants.get(input.cwd))]
  for (const [root, access] of [...mounts].sort(([a], [b]) => a.length - b.length)) {
    // A nested writable exception may not punch through a protected subtree.
    if (access === 'write' && input.authorities.some(a => a.access === 'read_only_carveout' && inside(a.canonicalPath, root))) unsupported()
    const id = identity(root, grants.get(root))
    args.push(access === 'write' ? '--bind' : '--ro-bind', root, root)
    checks.push(access, root, id)
  }
  args.push('--chdir', input.cwd, '--', guardMount,
    String(input.expiresAtMs ?? 0), String(input.expiresAtUptimeMs ?? 0), profile.network, ...checks,
    '--', input.executable, ...input.argv)
  const environment = Object.fromEntries(Object.entries(input.environment).map(([key, value]) => ['HBS_TARGET_' + key, value]))
  if (privateTmp) environment.HBS_TARGET_TMPDIR = '/tmp'
  return { executable: bubblewrap, argv: args, environment, guarded: true as const }
}
