// SPDX-License-Identifier: MPL-2.0
import { isComputerUseToolName } from '@shared/computer-use/computerUseTools'
import { discoverySurface } from '@shared/extensions/pluginDiscovery'
import { independentSurface, type CapabilitySettings } from '@shared/workspace/capabilityPolicy'
import { getExtensionManager } from '../extensions/extension-manager-instance'
import { pluginMcpId } from '../extensions/extension-mcp'
import type { ExtensionManifestV1 } from '@shared/extensions/extensionContracts'

type Installation = { id: string; installed: boolean; enabled: boolean; manifest: ExtensionManifestV1 }

export function readAgentInstallations() {
  return getExtensionManager().readWorkbenchInstallations()
}

export function pluginSurfaces({ id, manifest }: Installation) {
  const c = manifest.contributes
  return [
    ...c.workspaceSlots?.map(slot => discoverySurface({ extensionId: id, slotId: slot.id })) ?? [],
    ...c.apps.filter(app => app.hostSurface === 'chat').map(app => discoverySurface({ extensionId: id, appId: app.id })),
    ...c.agentSurfaces?.map(app => independentSurface(manifest.id, app.id)) ?? [],
  ]
}

/** Resolve local IDs only against their owner. Never interpret a foreign tool name as a host grant. */
export function managedResources(installs: Installation[]) {
  const managed: NonNullable<CapabilitySettings['managed']> = []
  const activeTools = new Set<string>()
  for (const { installed, enabled, manifest, id: extensionId } of installs) {
    if (!installed || !enabled) continue
    const c = manifest.contributes
    const packageId = manifest.id
    for (const rule of c.capabilityManagement ?? []) {
      let id: string
      if (rule.kind === 'skill') {
        if (!c.skills?.some(skill => skill.id === rule.id)) continue
        id = 'extension:' + packageId + ':' + rule.id
      } else if (rule.kind === 'mcp') id = pluginMcpId(extensionId, rule.id)
      else {
        const tool = c.tools?.find(tool => tool.id === rule.id)
        if (!tool || activeTools.has(tool.capability)) continue
        if (tool.capability === 'desktopAutomationV1') {
          const name = tool.id.replaceAll('-', '_')
          if (!isComputerUseToolName(name)) continue
          id = name
        } else id = tool.capability === 'browserAutomationV1' ? 'browser' : 'present_browser'
      }
      managed.push({ ...rule, id, packageId, extensionId })
    }
    for (const tool of c.tools ?? []) activeTools.add(tool.capability)
  }
  return managed
}
