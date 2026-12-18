// SPDX-License-Identifier: MPL-2.0
import { useState } from 'react'
import { useScopedConfirmation } from '@/components/ui/useScopedConfirmation'
import { useWorkbenchUi } from '@/components/ui/workbenchUi'
import { SearchField } from '@/components/ui/SearchField'
import { useSectionDraft } from '@/features/configuration/sectionDrafts'
import { useAgentToolsText } from '@/features/agent/useAgentToolsText'
import type { AssetInventoryEntry, SkillAsset } from '@shared/assets/assetContracts'
import {
  expandPersonalCommand,
  exportPersonalCommand,
  importPersonalCommand,
  parsePersonalCommand,
  personalCommandId,
  type PersonalCommandAsset,
  type PersonalCommandItem,
} from '@shared/commands/personalCommands'
import { usePersonalInventory } from './usePersonalCommands'
import { PersonalCommandFields, newPersonalCommand, kinds, CommandToggle } from './PersonalCommandFields'
import { PersonalAutomationPanel } from './PersonalAutomationPanel'
import './personalCommands.css'

type Edit = { asset: PersonalCommandAsset; base?: PersonalCommandItem; declaration?: string; initial?: string }
type Props = {
  workspacePath: string | null
  sessionId: string | null
  skills: readonly AssetInventoryEntry<SkillAsset>[]
}
const stringify = (value: unknown) => JSON.stringify(value, null, 2)
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error))

export function PersonalCommands({ workspacePath, sessionId, skills }: Props) {
  const t = useAgentToolsText()
  const { notify } = useWorkbenchUi()
  const inventory = usePersonalInventory({ workspacePath, sessionId: workspacePath ? sessionId : null })
  const [edit, set] = useSectionDraft<Edit | null>('personal.' + (workspacePath ?? ''), null)
  const [query, search] = useState('')
  const [exchange, share] = useState<{ mode: 'import' | 'export'; text: string } | null>(null)
  const [sample, setSample] = useState('')
  const [result, preview] = useState('')
  const [busy, lock] = useState(false)
  const [issue, problem] = useState('')
  const confirm = useScopedConfirmation({ edit, inventory })
  const start = (next: Edit | null) => {
    set(next)
    preview('')
    problem('')
    setSample('')
    share(null)
  }
  const scope = workspacePath ? 'workspace' : 'global'
  const scopeName = (value: PersonalCommandAsset['scope']) => t(value === 'global' ? '个人' : '工作区')
  const command = (input: Edit) => {
    const asset = parsePersonalCommand(input.declaration === undefined ? input.asset : JSON.parse(input.declaration))
    if (asset.id !== input.asset.id || asset.scope !== input.asset.scope || asset.source !== input.asset.source)
      throw new Error(t('不能改写命令身份，请创建副本。'))
    return asset
  }
  const apply = async (operation: () => Promise<void> | void) => {
    if (busy) return
    problem('')
    lock(true)
    try {
      await operation()
    } catch (error) {
      problem(errorText(error))
    } finally {
      lock(false)
    }
  }
  const store = async (item: PersonalCommandAsset, base?: PersonalCommandItem, remove = false) => {
    const saved = await window.workbench.editPersonalCommand({
      workspacePath: item.scope === 'workspace' ? workspacePath : null,
      id: item.id,
      asset: remove ? null : item,
      expectedRevision: base?.revision ?? null,
    })
    inventory.refresh()
    if (edit) start(saved ? { base: saved, asset: saved.asset } : null)
    notify(t(remove ? '已删除' : '已保存'), 'success')
  }
  // Copies and imports are unsaved work even before the user types. Only a blank form starts clean.
  const dirty = edit && (edit.declaration ?? stringify(edit.asset)) !== (edit.base ? stringify(edit.base.asset) : edit.initial)
  const enter = (next: Edit | null) =>
    void apply(async () => {
      if (
        dirty &&
        !(await confirm(
          'leave',
          {
            title: t('放弃未保存的修改？'),
            body: edit?.asset.name || t('个人命令'),
            label: t('放弃修改'),
            tone: 'danger',
          },
          (state) => state.edit === edit,
        ))
      )
        return
      start(next)
    })
  const rows = inventory.items.filter(({ asset }) =>
    [asset.name, asset.description, ...asset.aliases, asset.id, t(kinds[asset.action.kind])]
      .join(' ')
      .normalize('NFKC')
      .toLowerCase()
      .includes(query.trim().normalize('NFKC').toLowerCase()),
  )
  const patch = (update: Partial<PersonalCommandAsset>) => {
    if (edit) set({ ...edit, asset: { ...edit.asset, ...update } })
    problem('')
    preview('')
  }
  const validate = (expand: boolean) =>
    void apply(() => {
      if (!edit) return
      const item = command(edit)
      if (!expand) preview(t('声明有效，尚未执行。'))
      else {
        const text = expandPersonalCommand(item, sample, { draft: sample, selection: sample })
        preview(
          item.output === 'owner' ? [stringify(item.action), text].filter(Boolean).join('\n') : text || t('空文本'),
        )
      }
    })
  const showJson = (raw: string) => {
    if (!edit) return
    set({ ...edit, declaration: raw })
    preview('')
    problem('')
  }
  const stale = !!edit?.base && !inventory.items.some(({ revision }) => revision === edit.base?.revision)
  const automation = edit && ['capability', 'background', 'automation'].includes(edit.asset.action.kind)
  return (
    <section className="pc-commands" aria-label={t('个人命令')} aria-busy={busy}>
      {inventory.errors.length > 0 && (
        <details>
          <summary>{t('部分命令无法读取')}</summary>
          {inventory.errors.join('\n')}
        </details>
      )}
      {!edit ? (
        <>
          <div className="pc-row">
            <SearchField
              aria-label={t('搜索个人命令')}
              placeholder={t('搜索名称、短命令或类型')}
              value={query}
              onValueChange={search}
            />
            <button
              type="button"
              onClick={() => {
                problem('')
                share({ mode: 'import', text: '' })
              }}
            >
              {t('导入')}
            </button>
            <button type="button" className="pc-primary" onClick={() => {
              const asset = newPersonalCommand(scope)
              enter({ asset, initial: stringify(asset) })
            }}>
              {t('新建命令')}
            </button>
          </div>
          {exchange && (
            <section className="pc-box">
              <label>
                {t(exchange.mode === 'export' ? '分享前请核对文本内容' : '粘贴命令 JSON')}
                <textarea
                  rows={8}
                  value={exchange.text}
                  readOnly={exchange.mode === 'export'}
                  onChange={(event) => share({ ...exchange, text: event.target.value })}
                />
              </label>
              <div className="pc-row">
                <button
                  type="button"
                  onClick={() => {
                    share(null)
                    problem('')
                  }}
                >
                  {t('关闭')}
                </button>
                {exchange.mode === 'export' ? (
                  <button
                    type="button"
                    onClick={() =>
                      void apply(async () => {
                        await navigator.clipboard.writeText(exchange.text)
                        notify(t('已复制'), 'success')
                      })
                    }
                  >
                    {t('复制 JSON')}
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() =>
                      void apply(() =>
                        start({ asset: importPersonalCommand(exchange.text, crypto.randomUUID(), scope) }),
                      )
                    }
                  >
                    {t('检查并导入')}
                  </button>
                )}
              </div>
            </section>
          )}
          {rows.length === 0 && <p>{t(query ? '没有匹配的个人命令' : '暂无个人命令')}</p>}
          {rows.map((row) => {
            const { asset } = row
            return (
              <div className="pc-list-item" key={personalCommandId(asset)}>
                <button type="button" className="pc-name" onClick={() => enter({ asset, base: row })}>
                  <strong>{asset.name}</strong>
                  <small>
                    {[
                      asset.aliases.map((name) => '/' + name).join(' '),
                      scopeName(asset.scope),
                      t(kinds[asset.action.kind]),
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </small>
                </button>
                <div className="pc-row">
                  <CommandToggle
                    value={asset.enabled}
                    change={(enabled) => void apply(() => store({ ...asset, enabled }, row))}
                  >
                    {t(asset.enabled ? '已启用' : '已停用')}
                  </CommandToggle>
                  <button
                    type="button"
                    onClick={() =>
                      enter({
                        asset: {
                          ...asset,
                          id: crypto.randomUUID(),
                          scope,
                          source: 'local',
                          name: asset.name + t(' 副本'),
                          aliases: [],
                          enabled: false,
                          triggers: ['manual'],
                          shareable: false,
                        },
                      })
                    }
                  >
                    {t('复制')}
                  </button>
                  <button
                    type="button"
                    onClick={() => void apply(() => share({ mode: 'export', text: exportPersonalCommand(asset) }))}
                  >
                    {t('导出')}
                  </button>
                  <button type="button" onClick={() => enter({ asset, base: row })}>
                    {t('编辑')}
                  </button>
                </div>
              </div>
            )
          })}
        </>
      ) : (
        <>
          <div className="pc-row pc-heading">
            <strong>{edit.base ? edit.base.asset.name : t('新建命令')}</strong>
            <small>{scopeName(edit.asset.scope)}</small>
            <button
              type="button"
              disabled={busy}
              className="pc-end"
              onClick={() =>
                edit.declaration === undefined
                  ? showJson(stringify(edit.asset))
                  : void apply(() => set({ ...edit, asset: command(edit), declaration: undefined }))
              }
            >
              {t(edit.declaration === undefined ? '编辑声明' : '返回表单')}
            </button>
          </div>
          {stale && <p role="alert">{t('来源已变化。请关闭编辑器并重新打开，原稿暂时保留。')}</p>}
          <fieldset className="pc-box" disabled={busy}>
            {edit.declaration === undefined ? (
              <PersonalCommandFields asset={edit.asset} patch={patch} sessionId={sessionId} skills={skills} />
            ) : (
              <label>
                {t('命令声明')}
                <textarea
                  rows={16}
                  spellCheck={false}
                  value={edit.declaration}
                  onChange={(event) => showJson(event.target.value)}
                />
              </label>
            )}
            <div className="pc-row">
              <input
                placeholder={t('预览用示例输入')}
                aria-label={t('预览用示例输入')}
                value={sample}
                onChange={(event) => {
                  setSample(event.target.value)
                  preview('')
                }}
              />
              <button type="button" onClick={() => validate(false)}>
                {t('本地检查')}
              </button>
              <button type="button" onClick={() => validate(true)}>
                {t('展开预览')}
              </button>
            </div>
            {result && <pre role="status">{result}</pre>}
            {dirty && edit.base && (
              <details>
                <summary>{t('查看修改')}</summary>
                <pre>{stringify(edit.base.asset)}</pre>
                <hr />
                <pre>{edit.declaration ?? stringify(edit.asset)}</pre>
              </details>
            )}
            <div className="pc-row">
              {edit.base && (
                <button
                  type="button"
                  className="pc-danger"
                  disabled={stale}
                  onClick={() =>
                    void apply(async () => {
                      if (
                        edit.base &&
                        (await confirm(
                          'delete',
                          {
                            title: t('删除命令？'),
                            body: edit.base.asset.name + ' · ' + t('已绑定的自动化将失效。'),
                            tone: 'danger',
                            label: t('删除'),
                          },
                          (next) => next.edit === edit,
                        ))
                      )
                        await store(edit.base.asset, edit.base, true)
                    })
                  }
                >
                  {t('删除')}
                </button>
              )}
              <button type="button" className="pc-end" onClick={() => enter(null)}>
                {t('关闭')}
              </button>
              <button
                type="button"
                className="pc-primary"
                disabled={!dirty || stale}
                onClick={() => void apply(() => store(command(edit), edit.base))}
              >
                {t('保存')}
              </button>
            </div>
          </fieldset>
          {automation &&
            !stale &&
            (dirty ? (
              <small>{t('保存后可预览授权范围和配置自动化。')}</small>
            ) : (
              <PersonalAutomationPanel
                key={personalCommandId(edit.asset)}
                asset={edit.asset}
                workspacePath={edit.asset.scope === 'global' ? null : workspacePath}
              />
            ))}
        </>
      )}
      {issue && <p role="alert">{issue}</p>}
    </section>
  )
}
