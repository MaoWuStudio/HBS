// SPDX-License-Identifier: MPL-2.0
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const scriptPath = fileURLToPath(import.meta.url)
const defaultRepositoryRoot = path.resolve(path.dirname(scriptPath), '../..')
const cleanupRelativePath = 'installer/cleanup/remove-windows-sandbox-legacy-provisioning.ps1'
const applyDisabledMarker = 'HBS_LEGACY_SANDBOX_CLEANUP_APPLY_DISABLED'
const forbiddenMutations = [
  'deleteappcontainerprofile',
  'fwpmfilterdelete',
  'fwpmsublayerdelete',
  'fwpmproviderdelete',
  'remove-item',
  'remove-itemproperty',
  'remove-localgroup',
  'remove-localuser',
  'remove-netfirewallrule',
  'remove-netipaddress',
  'netsh advfirewall firewall delete',
  'netsh wfp',
]
const activeWiringExtensions = new Set([
  '.bat',
  '.cjs',
  '.cmd',
  '.js',
  '.json',
  '.mjs',
  '.nsh',
  '.ps1',
  '.py',
  '.rs',
  '.sh',
  '.toml',
  '.ts',
  '.tsx',
  '.yaml',
  '.yml',
])

function repositoryFiles(root, errors) {
  const result = spawnSync(
    'git',
    ['ls-files', '--cached', '--others', '--exclude-standard', '-z'],
    {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
    },
  )
  if (result.status !== 0) {
    errors.push('Unable to enumerate repository files for legacy cleanup wiring validation')
    return []
  }
  return result.stdout.split('\0').filter(Boolean)
}

export function checkLegacyWindowsProvisioningCleanup({
  repositoryRoot = defaultRepositoryRoot,
} = {}) {
  const root = path.resolve(repositoryRoot)
  const cleanupPath = path.join(root, cleanupRelativePath)
  const errors = []
  if (!fs.existsSync(cleanupPath)) return { checked: false, errors }

  const cleanupSource = fs.readFileSync(cleanupPath, 'utf8')
  const normalizedCleanupSource = cleanupSource.toLowerCase()
  const applyGuard = /if\s*\(\$apply\)\s*\{\s*throw\s+['"]hbs_legacy_sandbox_cleanup_apply_disabled:/i.exec(cleanupSource)
  const inventoryBoundary = normalizedCleanupSource.indexOf('$accountnamepattern')
  if (!cleanupSource.includes(applyDisabledMarker) || !applyGuard) {
    errors.push(`${cleanupRelativePath} must keep -Apply fail-closed`)
  } else if (inventoryBoundary === -1 || applyGuard.index > inventoryBoundary) {
    errors.push(`${cleanupRelativePath} must reject -Apply before inventory setup`)
  }

  for (const mutation of forbiddenMutations) {
    if (normalizedCleanupSource.includes(mutation)) {
      errors.push(`${cleanupRelativePath} is inventory-only and must not contain ${mutation}`)
    }
  }

  const cleanupFileNameLowerCase = path.basename(cleanupRelativePath).toLowerCase()
  for (const relativeCandidate of repositoryFiles(root, errors)) {
    const relative = relativeCandidate.replaceAll('\\', '/')
    const file = path.join(root, ...relative.split('/'))
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) continue
    if (relative === cleanupRelativePath
      || relative === 'scripts/checks/check-legacy-windows-provisioning-cleanup.mjs'
      || /\.(?:test|spec)\.[^.]+$/.test(relative)
      || !activeWiringExtensions.has(path.extname(file).toLowerCase())) continue
    if (fs.readFileSync(file, 'utf8').toLowerCase().includes(cleanupFileNameLowerCase)) {
      errors.push(`${relative} must not wire the transitional Windows provisioning cleanup into an active path`)
    }
  }

  return { checked: true, errors }
}

export function runLegacyWindowsProvisioningCleanupCheck(repositoryRoot = defaultRepositoryRoot) {
  const result = checkLegacyWindowsProvisioningCleanup({ repositoryRoot })
  if (result.errors.length > 0) {
    console.error('Legacy Windows provisioning cleanup check failed:')
    for (const error of result.errors) console.error(`- ${error}`)
    process.exitCode = 1
    return
  }
  console.log(result.checked
    ? 'Legacy Windows provisioning cleanup check passed.'
    : 'Legacy Windows provisioning cleanup check skipped; cleanup script is absent.')
}

if (process.argv[1] && path.resolve(process.argv[1]) === scriptPath) {
  runLegacyWindowsProvisioningCleanupCheck()
}
