// SPDX-License-Identifier: MPL-2.0
import { useState } from 'react'
import { Settings2 } from 'lucide-react'
import { useInstalledExtensions } from '@/features/extensions/ExtensionRegistry'
import { useThemeOptional } from '@/theme/ThemeProvider'
import { useI18n } from '@/i18n/I18nProvider'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { usePersonalCommands } from './usePersonalCommands'
import { useChatSkillCatalog } from '../chat/composer/useChatSkillCatalog'
import { CommandLayoutEditor, addEntries } from './CommandLayout'
import { localizeComposerCommands } from '@shared/commands/composerCommandCatalog'
import { composerContributions } from './composerProjection'
import { commandInfo, type CommandDefinition } from '@shared/commands/commandDirectory'

function GlobalLayout({ showPrediction, onClose }: { showPrediction: boolean; onClose: () => void }) {
  const { t } = useI18n(),
    text = usePrototypeText()
  const installed = useInstalledExtensions()
  const extensions = useThemeOptional()?.customizationSafeMode
    ? []
    : installed.extensions.filter((item) => item.enabled)
  const personal = usePersonalCommands({ sessionId: null, workspacePath: null })
  const skills = useChatSkillCatalog({ active: true, sessionId: null, workspacePath: null })
  const entries: CommandDefinition[] = [
    ...addEntries(
      ['files', 'folders', 'images', 'mention', 'slash'].map((id, i) => ({
        id,
        label: text(['文件和文件夹', '选择文件夹', '截图或图片', '引用工作区文件', '斜杠命令'][i]),
      })),
    ),
    ...localizeComposerCommands(t, extensions).map((cmd) => {
      const info = commandInfo(cmd)
      if (cmd.id === 'predict' && !showPrediction) info.defaultPlace = 'hidden'
      return info
    }),
    ...composerContributions(personal.items, extensions, text('个人命令')).extra.map((item) => item.definition),
    ...skills.selectable.map(
      (entry): CommandDefinition => ({
        id: 'skill:' + entry.scope + ':' + encodeURIComponent(entry.asset.id),
        source: 'skill',
        label: entry.asset.name + ' · ' + entry.scope,
        revision: entry.manifestPath,
        input: 'draft',
        effects: ['draft'],
        triggers: ['button', 'shortcut'],
        defaultPlace: 'hidden',
      }),
    ),
  ]
  return <CommandLayoutEditor entries={entries} surface="side" initialScope="global" onClose={onClose} />
}
export function CommandLayoutSettings({ showPrediction }: { showPrediction: boolean }) {
  const [open, change] = useState(false),
    text = usePrototypeText()
  return (
    <div data-setting-key="commandLayout">
      <button type="button" onClick={() => change(true)} className="hbs-layout-launch">
        <Settings2 size={15} />
        {text('输入器布局')}
      </button>
      {open && <GlobalLayout showPrediction={showPrediction} onClose={() => change(false)} />}
    </div>
  )
}
