// SPDX-License-Identifier: MPL-2.0
import { useMemo, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react'
import { formatChatSkillCommand } from '@shared/assets/chatSkillCommand'
import {
  expandComposerCommandTemplate,
  matchComposerCommands,
  readComposerCommandQuery,
} from '@shared/commands/composerCommandMatching'
import { useChatSkillCatalog } from './useChatSkillCatalog'
import { readComposerMentionToken, useComposerWorkspaceMentions } from './useComposerWorkspaceMentions'
import { useI18n } from '@/i18n/I18nProvider'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import type { PrototypeComposerDraft } from './prototypeComposerDraft'
import type { PrototypeComposerSlash } from './prototypeComposerTypes'

import { composerContributions } from '@/features/commands/composerProjection'
import { usePersonalCommands } from '@/features/commands/usePersonalCommands'
import {
  actionKey,
  commandDirectory,
  commandInfo,
  commandKey,
  type CommandDefinition,
  type CommandTrigger,
} from '@shared/commands/commandDirectory'
import { parseComposerCommand } from '@shared/commands/composerCommandMatching'
import {
  withCommandContributions,
  type ComposerMenuCommand,
  type PrototypeComposerCommand,
} from '@shared/commands/composerCommandCatalog'
import type { InstalledExtension } from '@shared/extensions/extensionContracts'
import { useWorkbenchStore, type Workspace } from '@/store'
import { requestExtensionAppPopover } from '@/features/extensions/extensionAppPopoverRequest'
import { resolveExtensionIconUrl } from '@/features/extensions/ExtensionRegistry'
import { useThemeOptional } from '@/theme/ThemeProvider'
export { PROTOTYPE_COMPOSER_COMMANDS, type PrototypeComposerCommand } from '@shared/commands/composerCommandCatalog'

/** Source slashOf/composerKeyOf port with Host skill identities and actual compaction. */
export function usePrototypeComposerCommands(
  draft: PrototypeComposerDraft,
  workspace: Workspace | null,
  onCommand: (id: PrototypeComposerCommand) => void | Promise<void>,
  onOpenExtensionApp?: (
    extension: InstalledExtension,
    appId: string,
    params?: Readonly<Record<string, string>>,
  ) => void,
) {
  const workspacePath = workspace?.path ?? null
  const workspaceId = workspace?.id ?? null
  const { t } = useI18n()
  const uiText = usePrototypeText()
  const isDark = useThemeOptional()?.resolvedThemePreset === 'dark'
  const [selection, setSelection] = useState({ key: '', index: 0 })
  const [dismissedMention, setDismissedMention] = useState<string | null>(null)
  const personal = usePersonalCommands({ workspacePath, sessionId: draft.sessionId })
  const targetId = JSON.stringify([
    workspaceId,
    workspacePath,
    draft.draftScope,
    draft.sessionId,
    draft.editingMessageId,
    draft.queueEditId,
  ])
  const [argumentsFor, askArguments] = useState<{
    id: string
    revision: string
    inputRevision: number
    title: string
    hint: string
    resume: (args: string) => void
  } | null>(null)
  const [picker, setPicker] = useState<{
    target: string
    revision: number
    query: string
    start: number
    end: number
  } | null>(null)
  const [discovery, setDiscovery] = useState<string | null>(null)
  const [prediction, setPrediction] = useState<{ target: string; text: string } | null>(null)
  const menu = picker?.target === targetId && picker.revision === draft.commandRevision ? picker : null
  const open = () => {
    const el = draft.textareaRef.current
    setPicker({
      target: targetId,
      revision: draft.commandRevision,
      query: '',
      start: el?.selectionStart ?? 0,
      end: el?.selectionEnd ?? 0,
    })
  }
  const close = () => {
    setPicker(null)
    if (menu && draft.visible) {
      draft.textareaRef.current?.focus()
      draft.textareaRef.current?.setSelectionRange(menu.start, menu.end)
    }
  }
  useLayoutEffect(() => {
    setPicker(null)
    setDiscovery(null)
    setPrediction(null)
    askArguments(null)
  }, [targetId, draft.visible])
  const personalLabel = uiText('个人命令')
  const { extra, extensions } = useMemo(
    () => composerContributions(personal.items, draft.commandExtensions, personalLabel),
    [personal.items, draft.commandExtensions, personalLabel],
  )
  const catalog = useMemo(
    () =>
      withCommandContributions(
        draft.commandCatalog,
        extra.filter((cmd) => cmd.definition.triggers.includes('slash')),
      ),
    [draft.commandCatalog, extra],
  )
  const literal = draft.editingReplacement
  const q = menu
    ? menu.query.replace(/^[/／]/u, '')
    : literal
      ? null
      : readComposerCommandQuery(draft.value)
  const parsed = menu
    ? parseComposerCommand('/' + q, catalog)
    : literal
      ? null
      : parseComposerCommand(draft.value, catalog)
  const pluginInvocation =
    parsed && ('extension' in parsed.command || 'source' in parsed.command || parsed.command.id === 'predict' || parsed.command.id === 'explain')
      ? parsed
      : null
  const anySkill = parsed?.command.id === 'skill'
  const goalInput = !menu && parsed?.command.id === 'goal' && parsed.args.length > 0
  const tail = anySkill ? parsed.args.trimStart() : (q ?? '')
  const selectedSkill = !menu && anySkill && /^(?:"(?:[^"\\]|\\.)*"|[^\s"]+)\s+/u.test(tail)
  const skills = useChatSkillCatalog({ active: draft.visible, workspacePath, sessionId: draft.sessionId })
  const hits =
    (q !== null || pluginInvocation) && !anySkill && !goalInput
      ? pluginInvocation
        ? [pluginInvocation.command]
        : matchComposerCommands(catalog, q ?? '')
      : []
  const slashOn =
    draft.visible &&
    (!!menu ||
      ((!!pluginInvocation ||
        (q !== null && !selectedSkill && !goalInput && (anySkill || hits.length > 0 || !/\s/u.test(q)))) &&
        !draft.leading))
  const skillHits =
    slashOn && !pluginInvocation
      ? (anySkill ? skills.selectable : skills.mounted).filter(
          (entry) =>
            !tail ||
            [entry.asset.name, entry.asset.id, entry.asset.description, entry.scope, ...(entry.asset.tags ?? [])]
              .join(' ')
              .normalize('NFKC')
              .toLowerCase()
              .includes(tail.normalize('NFKC').toLowerCase().replace(/^"/u, '')),
        )
      : []
  const skillId = (entry: (typeof skills.entries)[number]) =>
    'skill:' + entry.scope + ':' + encodeURIComponent(entry.asset.id)
  const directory = useMemo(
    () =>
      commandDirectory([
        ...draft.commandCatalog.map(commandInfo),
        ...extra.map((cmd) => cmd.definition),
        ...skills.selectable.map(
          (entry): CommandDefinition => ({
            id: skillId(entry),
            source: 'skill',
            label: entry.asset.name + ' · ' + entry.scope,
            revision: entry.manifestPath,
            input: 'draft',
            effects: ['draft'],
            triggers: ['button', 'slash', 'shortcut'],
            defaultPlace: 'hidden',
          }),
        ),
      ]),
    [draft.commandCatalog, extra, skills.selectable],
  )
  const lifetime = useMemo(() => ({ targetId, visible: draft.visible }), [targetId, draft.visible])
  const target = { surface: draft.draftScope, object: targetId, revision: draft.commandRevision, document: lifetime }
  const live = useRef({ target, resolve: directory.resolve })
  const mounted = useRef(false)
  useLayoutEffect(() => {
    live.current = { target, resolve: directory.resolve }
    mounted.current = draft.visible
    return () => {
      mounted.current = false
    }
  })
  const current = () => ({
    ...live.current,
    target: { ...live.current.target, revision: mounted.current ? draft.readRevision() : -1 },
  })
  const notify = (cause: unknown) =>
    draft.addToast({ type: 'error', message: cause instanceof Error ? cause.message : uiText('命令执行失败。') })
  const textareaEl = draft.textareaRef.current
  const caret =
    textareaEl && textareaEl.value === draft.bodyValue && document.activeElement === textareaEl
      ? textareaEl.selectionEnd
      : draft.bodyValue.length
  const mentionToken = !slashOn && workspacePath ? readComposerMentionToken(draft.bodyValue, caret) : null
  const mentionIdentity = mentionToken ? `${mentionToken.start}:${mentionToken.query}` : null
  const mentionOn = Boolean(draft.visible && workspacePath && mentionToken && dismissedMention !== mentionIdentity)
  const mentions = useComposerWorkspaceMentions({
    active: mentionOn,
    workspace,
    sessionId: draft.sessionId,
    token: mentionToken,
  })

  const selectionKey = mentionOn
    ? `mention:${mentionIdentity}:${mentions.matches.map((item) => item.path).join('|')}`
    : JSON.stringify([
        targetId,
        draft.commandRevision,
        q,
        hits.map((command) => [command.id, command.label]),
        skillHits.map((entry) => [entry.scope, entry.asset.id]),
        skills.error,
      ])
  const count = mentionOn
    ? mentions.matches.length
    : hits.length + skillHits.length + (slashOn && skills.error ? 1 : 0)
  // An unqualified search hit (including a colliding short name) remains a
  // suggestion until the user picks a row with the mouse or arrow keys.
  const defaultIndex =
    !mentionOn &&
    ((!menu && !draft.commandTyped) ||
      (hits[0] &&
        ('extension' in hits[0] || 'source' in hits[0] || hits[0].id === 'predict' || hits[0].id === 'explain') &&
        (!pluginInvocation || (!menu && !draft.commandTyped))) ||
      (!hits.length && skillHits.length > 1))
      ? -1
      : 0
  const index = selection.key === selectionKey ? Math.min(selection.index, Math.max(0, count - 1)) : defaultIndex
  const setIndex = (nextIndex: number) => setSelection({ key: selectionKey, index: nextIndex })
  const insertSkill = (
    entry: (typeof skills.entries)[number],
    body = draft.leading ? draft.bodyValue : menu || q === null ? draft.value : '',
  ) => {
    setIndex(0)
    close()
    draft.setValue(formatChatSkillCommand(entry.asset.id, entry.scope) + body)
    draft.textareaRef.current?.focus()
  }
  const pickMention = (item: (typeof mentions.matches)[number]) => {
    if (!mentionToken || !workspacePath) return
    setIndex(0)
    const before = draft.bodyValue.slice(0, mentionToken.start)
    const after = draft.bodyValue.slice(mentionToken.end)
    const trimmedAfter = !before && after.startsWith(' ') ? after.slice(1) : after
    const nextValue = `${before}${trimmedAfter}`
    draft.setValue((draft.leading?.prefix ?? '') + nextValue)
    void draft.attachWorkspaceEntry({ workspacePath, relativePath: item.path, isFolder: item.isFolder })
    requestAnimationFrame(() => {
      const textarea = draft.textareaRef.current
      if (textarea) {
        textarea.focus()
        const pos = Math.min(before.length, textarea.value.length)
        textarea.setSelectionRange(pos, pos)
      }
    })
  }
  const running = useRef(new Map<string, object>())
  const dispatch = (id: string, trigger: CommandTrigger = 'button', anchor?: HTMLElement) => {
    const intent = directory.prepare(id, trigger, target)
    const requestKey = JSON.stringify([id, targetId, draft.commandRevision])
    if (!intent || running.current.has(requestKey)) return
    const typed = trigger === 'slash' && !menu
    const args = parsed && commandKey(parsed.command) === id ? parsed.args.replace(/^(?:\r\n|\s)/u, '') : ''
    const body = typed ? args : draft.bodyValue
    const el = draft.textareaRef.current
    const selected = draft.bodyValue.slice(menu?.start ?? el?.selectionStart, menu?.end ?? el?.selectionEnd)
    close()
    const execute = (userArgs: string) => {
      if (running.current.has(requestKey)) return
      running.current.set(requestKey, intent)
      void intent
        .commit(current, async (valid) => {
          const consume = () => {
            if (typed && valid()) draft.setValue(args)
          }
          const write = (text: string) => {
            if (!valid()) return
            draft.setValue(text)
            requestAnimationFrame(() => {
              if (
                el &&
                el === draft.textareaRef.current &&
                el.value === text &&
                mounted.current &&
                live.current.target.object === targetId
              ) {
                el.focus()
                el.setSelectionRange(text.length, text.length)
              }
            })
          }
          const runBuiltin = async (key: PrototypeComposerCommand) => {
            if (!valid()) return
            if (key === 'explain') {
              write(t('composer.command.explain.prompt') + '\n' + body)
              return
            }
            if (key === 'predict') {
              if (typed) write(body)
              setPrediction({ target: targetId, text: typed ? body : draft.value })
              return
            }
            if (key === 'mcp') {
              if (typed) write(body)
              setDiscovery(targetId)
              return
            }
            if (key === 'skill') {
              if (typed) {
                draft.setValue('/skill ')
                return
              }
              open()
              setPicker((value) => value && { ...value, query: 'skill ' })
              return
            }
            if (key === 'goal' || key === 'compact') {
              draft.setValue('/' + key + ' ' + body)
              el?.focus()
              return
            }
            if (key === 'clear' && draft.generating) {
              draft.addToast({ type: 'info', message: t('prototype.chat.stopBeforeClear') })
              return
            }
            await onCommand(key)
            consume()
          }
          const extensionAction = (key: string) => {
            const matches = extensions.flatMap((ext) =>
              (ext.contributes.actions ?? [])
                .filter((a) => actionKey(ext.packageId, a.id) === key)
                .map((action) => ({ ext, action })),
            )
            if (matches.length !== 1 || !valid() || !directory.resolve(key))
              throw new Error(uiText('插件操作已失效，请重新选择。'))
            const {
              ext,
              action: { command },
            } = matches[0]
            if (command.type === 'insert-draft') {
              write(body ? body + '\n' + command.text : command.text)
              return
            }
            if (command.type === 'open-popover')
              requestExtensionAppPopover({
                extensionId: ext.id,
                appId: command.appId,
                sessionId: draft.sessionId,
                draftScope: draft.draftScope,
                workspacePath,
                workspaceId,
                modelId: draft.models.selectedModelId ?? undefined,
                width: command.width,
                height: command.height,
                anchor: anchor ?? el?.closest<HTMLElement>('.hbs-composer') ?? el,
              })
            else onOpenExtensionApp?.(ext, command.appId, command.params)
            consume()
          }
          const skill = skills.selectable.find((entry) => skillId(entry) === id)
          if (skill) {
            insertSkill(skill, body)
            return
          }
          if (id.startsWith('action:')) {
            extensionAction(id)
            return
          }
          const cmd = [...draft.commandCatalog, ...extra].find((item) => commandKey(item) === id)
          if (!cmd) return
          if ('source' in cmd) {
            const result = await personal.run(id, userArgs, { draft: body, selection: selected, current: valid })
            if (!valid()) return
            if (result.type === 'draft' || result.type === 'skill') write(result.text)
            else if (result.type === 'cancelled') return
            else if (result.type === 'submit') await draft.send(result.text)
            else if (result.type === 'extension') extensionAction(actionKey(result.packageId, result.actionId))
            else if (result.type === 'host') {
              const host = draft.commandCatalog.find((c) => c.id === result.id)
              if (host && !('source' in host) && !('extension' in host)) await runBuiltin(host.id)
            } else consume()
            return
          }
          if (!('extension' in cmd)) {
            await runBuiltin(cmd.id)
            return
          }
          const action = cmd.contribution.action
          if (action.type === 'prompt-template') {
            const text = expandComposerCommandTemplate(action.template, args || body)
            if (action.submit) await draft.send(text)
            else write(text)
          } else if (action.type === 'open-app') {
            if (!cmd.extension.contributes.apps.some((app) => app.id === action.appId)) return
            if (action.presentation === 'popover')
              requestExtensionAppPopover({
                extensionId: cmd.extension.id,
                appId: action.appId,
                sessionId: draft.sessionId,
                draftScope: draft.draftScope,
                workspacePath,
                workspaceId,
                modelId: draft.models.selectedModelId ?? undefined,
                anchor: el?.closest<HTMLElement>('.hbs-composer') ?? el,
              })
            else if (onOpenExtensionApp) onOpenExtensionApp(cmd.extension, action.appId)
            else return
            consume()
          } else if (action.target === 'workbench.toggle-dock') {
            const state = useWorkbenchStore.getState()
            state.setWorkbenchPanelOpen(!state.workbenchPanel.open)
            consume()
          } else
            await runBuiltin(
              (
                {
                  'session.compact': 'compact',
                  'session.clear': 'clear',
                  'workbench.open-settings': 'config',
                } as const
              )[action.target],
            )
        })
        .catch(notify)
        .finally(() => running.current.delete(requestKey))
    }
    const parameters = intent.descriptor.parameters
    if (parameters?.length && !args && intent.descriptor.input === 'arguments') {
      askArguments({
        id,
        revision: intent.descriptor.revision,
        inputRevision: target.revision,
        title: intent.descriptor.label,
        hint: parameters
          .map(
            (field) => field.name + (field.required ? ' *' : '') + (field.default ? ' (' + field.default + ')' : ''),
          )
          .join(' · '),
        resume: execute,
      })
    } else execute(args)
  }
  const run = (command: ComposerMenuCommand) => dispatch(commandKey(command), 'slash')
  const rows = mentionOn
    ? mentions.matches.map((item, i) => ({
        id: `mention:${item.path}`,
        name: `@${item.name}`,
        desc: item.desc,
        d: item.d,
        d2: item.d2,
        on: i === index,
        bg: i === index ? 'var(--hover)' : 'transparent',
        hover: () => setIndex(i),
        run: () => pickMention(item),
      }))
    : hits.map((command, i) => ({
        id: command.id,
        name: command.label,
        canonical: command.name,
        d: command.d,
        d2: command.d2,
        desc: command.desc,
        ...('source' in command
          ? { source: command.source }
          : 'extension' in command
            ? {
                source: command.extension.name,
                iconUrl: resolveExtensionIconUrl(command.extension, isDark),
                argumentHint: command.contribution.argumentHint,
              }
            : {}),
        on: i === index,
        bg: i === index ? 'var(--hover)' : 'transparent',
        hover: () => setIndex(i),
        run: () => run(command),
      }))
  const skillRows = mentionOn
    ? []
    : [
        ...skillHits.map((entry) => ({
          id: skillId(entry),
          name: `/skill ${entry.asset.name}`,
          desc: [entry.asset.metadata?.extensionName ?? entry.scope, entry.asset.description || entry.asset.id].join(
            ' · ',
          ),
          pick: () => dispatch(skillId(entry), 'slash'),
        })),
        ...(slashOn && skills.error
          ? [{ id: 'catalog:retry', name: uiText('重试技能读取'), desc: skills.error, pick: skills.retry }]
          : []),
      ]
  const [dismissed, setDismissed] = useState<string | null>(null)
  const ignored = !menu && dismissed === selectionKey
  const on = (!ignored && slashOn) || (mentionOn && (rows.length > 0 || !mentions.busy))
  const slash: PrototypeComposerSlash = {
    on,
    rows,
    noHit: on && !rows.length && !skillRows.length,
    hasSkills: skillRows.length > 0,
    skillRows,
  }
  const submit = () => {
    if (!on) {
      if (ignored && pluginInvocation) return true
      if (!draft.visible || !pluginInvocation || !draft.commandTyped) return false
      run(pluginInvocation.command)
      return true
    }
    if (index < 0) return true
    if (mentionOn && !rows.length) return false
    if (index < rows.length) rows[index]?.run()
    else skillRows[index - rows.length]?.pick()
    return true
  }
  const onKey = (event: KeyboardEvent<HTMLTextAreaElement | HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 || event.defaultPrevented) return
    if (event.repeat && event.key === 'Enter' && slashOn) {
      event.preventDefault()
      return
    }
    if (mentionOn && slash.on) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault()
        if (rows.length) setIndex((index + (event.key === 'ArrowDown' ? 1 : rows.length - 1)) % rows.length)
        return
      }
      if ((event.key === 'Enter' && !event.shiftKey) || event.key === 'Tab') {
        if (rows.length) {
          event.preventDefault()
          rows[index]?.run()
          return
        }
      }
      if (event.key === 'Escape') {
        event.preventDefault()
        setDismissedMention(mentionIdentity)
        return
      }
    }
    if (slashOn && slash.on) {
      const total = rows.length + skillRows.length
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault()
        if (total)
          setIndex(event.key === 'ArrowDown' ? (index + 1) % total : (Math.max(0, index) + total - 1) % total)
      } else if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault()
        submit()
      } else if (event.key === 'Escape') {
        event.preventDefault()
        if (menu) close()
        else setDismissed(selectionKey)
      }
      return
    }
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
      event.preventDefault()
      if (!submit()) void draft.send()
      return
    }
    if (draft.big) {
      if (event.key === 'Escape') {
        event.preventDefault()
        if (draft.preview) draft.setPreview(false)
        else draft.setBig(false)
      }
      return
    }
    if (event.key === 'Escape' && draft.generating) {
      event.preventDefault()
      void draft.stop()
      return
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      if (!submit()) void draft.send()
    }
  }
  return {
    slash,
    onKey,
    skills,
    insertSkill,
    submit,
    directory,
    dispatch,
    open,
    close,
    menu,
    argumentsFor:
      argumentsFor?.inputRevision === draft.commandRevision &&
      argumentsFor.revision === directory.resolve(argumentsFor.id)?.revision
        ? argumentsFor
        : null,
    doneArguments: (value?: string) => {
      askArguments(null)
      if (value !== undefined) argumentsFor?.resume(value)
      draft.textareaRef.current?.focus()
    },
    header: personal.items.filter((item) => item.placements.includes('context-bar')),
    changeQuery: (query: string) => setPicker((value) => value && { ...value, query }),
    prediction,
    clearPrediction: () => setPrediction(null),
    discovery: discovery === targetId,
    closeDiscovery: () => setDiscovery(null),
    manage: () => onCommand('mcp'),
    resetIndex: () => {
      setDismissed(null)
      setSelection({ key: '', index: 0 })
      setDismissedMention(null)
    },
  }
}
