// SPDX-License-Identifier: MPL-2.0
import {
  revalidateMainHbsWorkspaceBinding,
  resolveMainHbsWorkspaceBinding,
  type HbsMainWorkspaceBinding,
  type HbsMainWorkspaceBindingResolution,
} from '../../tools/permissions/main-workspace-binding'

const externalAgentWorkspaceBindingBrand: unique symbol = Symbol(
  'external-agent-main-workspace-binding',
)
const sourceBindings = new WeakMap<object, Readonly<HbsMainWorkspaceBinding>>()

export interface ExternalAgentMainWorkspaceBinding {
  readonly [externalAgentWorkspaceBindingBrand]: true
  readonly schemaVersion: 1
  readonly workspaceId: string
  readonly sessionId: string
  readonly canonicalPath: string
}

export function issueExternalAgentMainWorkspaceBinding(
  source: unknown,
): Readonly<ExternalAgentMainWorkspaceBinding> | undefined {
  if (!revalidateMainHbsWorkspaceBinding(source)) return undefined
  const binding: Readonly<ExternalAgentMainWorkspaceBinding> = Object.freeze({
    [externalAgentWorkspaceBindingBrand]: true as const,
    schemaVersion: 1 as const,
    workspaceId: source.workspaceId,
    sessionId: source.sessionId,
    canonicalPath: source.canonicalPath,
  })
  sourceBindings.set(binding, source)
  return binding
}

export function revalidateExternalAgentMainWorkspaceBinding(
  value: unknown,
): value is Readonly<ExternalAgentMainWorkspaceBinding> {
  if (!value || typeof value !== 'object') return false
  const source = sourceBindings.get(value as object)
  if (!source || !revalidateMainHbsWorkspaceBinding(source)) return false
  const binding = value as ExternalAgentMainWorkspaceBinding
  return binding.schemaVersion === 1
    && binding.workspaceId === source.workspaceId
    && binding.sessionId === source.sessionId
    && binding.canonicalPath === source.canonicalPath
}

export function resolveExternalAgentMainWorkspaceBinding(
  input: Parameters<typeof resolveMainHbsWorkspaceBinding>[0],
  dependencies?: Parameters<typeof resolveMainHbsWorkspaceBinding>[1],
): Readonly<
  | { status: 'ready'; binding: Readonly<ExternalAgentMainWorkspaceBinding> }
  | Extract<HbsMainWorkspaceBindingResolution, { status: 'unavailable' }>
> {
  const resolution = resolveMainHbsWorkspaceBinding(input, dependencies)
  if (resolution.status !== 'ready') return resolution
  const binding = issueExternalAgentMainWorkspaceBinding(resolution.binding)
  return binding
    ? Object.freeze({ status: 'ready' as const, binding })
    : Object.freeze({
        status: 'unavailable' as const,
        reasonCode: 'hbs_workspace_binding_identity_unavailable' as const,
      })
}
