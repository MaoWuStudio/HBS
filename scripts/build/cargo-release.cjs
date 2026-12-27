// SPDX-License-Identifier: MPL-2.0

/** Older Cargo rejects trim-paths even when compiling a different profile.
 * Probe the same trusted executable and environment used for this build. */
function buildCargoRelease(plan, cwd, env, spawnSync) {
  const options = { cwd, env, shell: false, windowsHide: true }
  const version = spawnSync(plan.cargoExecutable, ['--version'], { ...options, encoding: 'utf8' })
  const match = version.status === 0 && /^cargo (\d+)\.(\d+)\./u.exec(version.stdout)
  const args = [...plan.cargoArguments]
  if (match && (Number(match[1]) > 1 || Number(match[1]) === 1 && Number(match[2]) >= 101)) {
    args.push('--config', 'profile.release.trim-paths="object"')
  } else {
    console.warn('[native] Cargo 1.101+ required for trim-paths. Build paths may be present in this release.')
  }
  return spawnSync(plan.cargoExecutable, args, { ...options, stdio: 'inherit' })
}

module.exports = { buildCargoRelease }
