// SPDX-License-Identifier: MPL-2.0
import { installHostFileBatchService } from '../services/host/file-batch'
import { registerSkillManagementService } from '../services/host/skill-management'
import { installHostServiceConfiguration } from '../services/host/service-configuration'
import { installHostSettings } from '../services/host/settings'

/** Install the same tool owners as Desktop without binding any renderer channels. */
export function installHeadlessTools() {
  const noWindow = () => null
  installHostFileBatchService()
  registerSkillManagementService(noWindow, null)
  installHostServiceConfiguration(noWindow, null)
  installHostSettings(noWindow, null, () => { throw new Error('desktop_ui_unavailable') })
}
