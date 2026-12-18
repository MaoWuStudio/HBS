// SPDX-License-Identifier: MPL-2.0
import type { McpServerAsset } from '@shared/assets/assetContracts'
import { prepareMcpCredentialMigration, readMcpCredentialValue } from '../persistence/mcp-credential-store'

function stringRecord(input: unknown, reason: string): Record<string, string> {
  if (input === undefined) return Object.create(null) as Record<string, string>
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error(reason)
  const entries = Object.entries(input)
  if (entries.some(([key, value]) => !key || typeof value !== 'string')) throw new Error(reason)
  return Object.assign(Object.create(null) as Record<string, string>, Object.fromEntries(entries))
}

export function projectMcpAssetForRenderer(asset: McpServerAsset): McpServerAsset {
  const { env, legacyEnvKeys: _legacyEnvKeys, ...visible } = asset
  const keys = Object.keys(stringRecord(env, 'mcp_environment_invalid'))
  return { ...visible, ...(keys.length ? { legacyEnvKeys: keys } : {}) }
}

export function prepareMcpAssetCredentialWrite(
  input: McpServerAsset,
  previous: McpServerAsset | undefined,
  classifications: unknown,
) {
  const legacyEnv = stringRecord(previous?.env ?? input.env, 'mcp_environment_invalid')
  if (input.legacyEnvKeys !== undefined && (!Array.isArray(input.legacyEnvKeys)
    || input.legacyEnvKeys.some((key) => typeof key !== 'string' || !Object.hasOwn(legacyEnv, key)))) {
    throw new Error('mcp_legacy_environment_source_required')
  }
  const plainEnv = stringRecord(Object.hasOwn(input, 'plainEnv') ? input.plainEnv : previous?.plainEnv, 'mcp_plain_environment_invalid')
  const envCredentialRefs = stringRecord(Object.hasOwn(input, 'envCredentialRefs') ? input.envCredentialRefs : previous?.envCredentialRefs, 'mcp_credential_refs_invalid')
  if (classifications !== undefined && (!classifications || typeof classifications !== 'object' || Array.isArray(classifications))) {
    throw new Error('mcp_environment_classification_invalid')
  }
  const secrets: Array<{ key: string; name: string; value: string }> = []
  for (const [key, raw] of Object.entries(classifications ?? {})) {
    if (!Object.hasOwn(legacyEnv, key) || !raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error('mcp_environment_classification_invalid')
    }
    if (Object.hasOwn(plainEnv, key) || Object.hasOwn(envCredentialRefs, key)) {
      throw new Error('mcp_environment_name_conflict')
    }
    const kind = (raw as { kind?: unknown }).kind
    if (kind === 'plain') plainEnv[key] = legacyEnv[key]
    else if (kind === 'credential') secrets.push({ key, name: `${input.name} · ${key}`, value: legacyEnv[key] })
    else throw new Error('mcp_environment_classification_invalid')
    delete legacyEnv[key]
  }
  const credentialKeys = new Set([...Object.keys(envCredentialRefs), ...secrets.map((entry) => entry.key)])
  for (const key of credentialKeys) {
    if (Object.hasOwn(plainEnv, key) || Object.hasOwn(legacyEnv, key)) throw new Error('mcp_environment_name_conflict')
  }
  for (const key of Object.keys(plainEnv)) {
    if (Object.hasOwn(legacyEnv, key)) throw new Error('mcp_environment_classification_required')
  }
  for (const id of Object.values(envCredentialRefs)) readMcpCredentialValue(id)
  const migration = prepareMcpCredentialMigration(secrets)
  secrets.forEach((entry, index) => { envCredentialRefs[entry.key] = migration.credentials[index].id })
  const { legacyEnvKeys: _legacyEnvKeys, ...asset } = input
  const updatedAsset: McpServerAsset = {
    ...asset,
    env: Object.keys(legacyEnv).length ? legacyEnv : undefined,
    plainEnv: Object.keys(plainEnv).length ? plainEnv : undefined,
    envCredentialRefs: Object.keys(envCredentialRefs).length ? envCredentialRefs : undefined,
  }
  return { asset: updatedAsset, commit: migration.commit, rollback: migration.rollback }
}

export function resolveMcpAssetEnvironment(asset: Readonly<McpServerAsset>): Record<string, string> {
  return {
    ...stringRecord(asset.env, 'mcp_environment_invalid'),
    ...stringRecord(asset.plainEnv, 'mcp_plain_environment_invalid'),
    ...Object.fromEntries(Object.entries(stringRecord(asset.envCredentialRefs, 'mcp_credential_refs_invalid'))
      .map(([name, id]) => [name, readMcpCredentialValue(id)])),
  }
}
