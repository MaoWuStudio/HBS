// SPDX-License-Identifier: MPL-2.0
import path from 'node:path'
import { realpathSync } from 'node:fs'
import { linuxInferenceCommand } from '../../tools/runtime-command/linux-command-sandbox'

interface Paths { root: string; python: string; script: string; interpreters: string }
export function inferenceSandbox() {
  return process.platform === 'win32' ? 'Windows AppContainer' : process.platform === 'linux' ? 'Bubblewrap + seccomp' : 'unavailable'
}

/** Keep proxy credentials, user directories, loader flags and Host caches out of both child environments. */
export function inferenceEnvironment(): NodeJS.ProcessEnv {
  const device = process.env.CUDA_VISIBLE_DEVICES
  if (process.platform === 'win32' && process.env.SystemRoot) {
    const system = process.env.SystemRoot
    return { SystemRoot: system, WINDIR: system, PATH: path.join(system, 'System32'),
      ...(device && { CUDA_VISIBLE_DEVICES: device }) }
  }
  if (process.platform === 'linux') return {
    HBS_TARGET_HOME: '/tmp', HBS_TARGET_TMPDIR: '/tmp', HBS_TARGET_PATH: '/usr/bin:/bin',
    HBS_TARGET_LANG: 'C.UTF-8', HBS_TARGET_HF_HOME: '/tmp/huggingface', HBS_TARGET_CUDA_CACHE_DISABLE: '1',
    ...(device && { HBS_TARGET_CUDA_VISIBLE_DEVICES: device }),
  }
  throw new Error('model_sandbox_unavailable')
}

export function restrictedWorker(paths: Paths, weights: string, python: string, digest: string, mode: 'check' | 'stdio') {
  if (process.arch !== 'x64' || path.relative(path.join(paths.root, 'weights'), weights)
    || path.relative(realpathSync.native(paths.root), paths.root)) throw new Error('model_sandbox_unavailable')
  const common = ['--' + mode, '--digest', digest]
  if (process.platform === 'win32') {
    // The parent uses the Host-selected base interpreter, never code from the plugin venv.
    const executable = path.join(paths.interpreters, 'cpython-' + python + '-windows-x86_64-none', 'python.exe')
    if (path.relative(realpathSync.native(executable), executable)) throw new Error('model_sandbox_unavailable')
    return { executable, args: ['-I', '-S', '-B', '-u', path.join(path.dirname(paths.script), 'windows_worker.py'), ...common] }
  }
  if (process.platform !== 'linux') throw new Error('model_sandbox_unavailable')
  const site = path.join(paths.root, 'env/lib/python' + python.split('.').slice(0, 2).join('.') + '/site-packages')
  const boot = 'import sys,runpy;sys.path.append(sys.argv.pop(1));sys.argv.pop(0);runpy.run_path(sys.argv[0],run_name="__main__")'
  return linuxInferenceCommand({ ...paths, args: ['-I', '-S', '-B', '-u', '-c', boot, site, paths.script,
    '--root', paths.root, '--weights', weights, ...common] })
}
