// SPDX-License-Identifier: MPL-2.0
import PrototypeApp from './PrototypeApp'
import { ThemeProvider } from '@/theme/ThemeProvider'
import { WorkbenchCommandsProvider } from '@/features/commands/workbenchCommands'
import { ExtensionRegistryProvider } from '@/features/extensions/ExtensionRegistry'
import { ComposerInsertionBridge } from '@/features/chat/composer/ComposerInsertionBridge'
import { BuiltinModuleRegistryProvider } from '@/features/extensions/BuiltinModuleRegistry'
import { FirstRunWelcome } from './shell/FirstRunWelcome'
import '@/styles/variables.css'
import './prototype.css'

export function DefaultFrontendRoot() {
  return (
    <FirstRunWelcome>
      <BuiltinModuleRegistryProvider><ExtensionRegistryProvider><ThemeProvider>
        <WorkbenchCommandsProvider><ComposerInsertionBridge /><PrototypeApp /></WorkbenchCommandsProvider>
      </ThemeProvider></ExtensionRegistryProvider></BuiltinModuleRegistryProvider>
    </FirstRunWelcome>
  )
}

export const SelectedFrontend = DefaultFrontendRoot
