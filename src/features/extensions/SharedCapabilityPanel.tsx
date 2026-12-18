// SPDX-License-Identifier: MPL-2.0
import { useCallback, useEffect, useRef, useState } from 'react'
import { ChevronRight, RefreshCw } from 'lucide-react'
import { useScopedConfirmation } from '@/components/ui/useScopedConfirmation'
import { ThemedSelect } from '@/components/ui/ThemedSelect'
import { useI18n } from '@/i18n/I18nProvider'
import type { CapabilityView, CapabilityClient, CapabilityOption } from '@shared/extensions/businessCapabilities'
import { CapabilityRepairs } from './CapabilityRepairs'
import './sharedCapabilityPanel.css'

const reasons: Record<string, [string, string]> = {
  unbound: ['未绑定', 'Not bound'],
  needs_check: ['待检查服务接口', 'Inspect the service'],
  needs_example: ['请验证独立样例', 'Verify independent examples'],
  needs_auth: ['待授权', 'Permission required'],
  missing_target: ['缺少目标插件', 'Install the target plugin'],
  target_disabled: ['目标已停用', 'Target disabled'],
  provider_missing: ['原提供方缺失', 'Provider missing'],
  consumer_disabled: ['调用方不可用', 'Consumer unavailable'],
  missing_provider: ['缺少匹配的提供方', 'No matching provider'],
  choose_provider: ['请选择提供方', 'Choose a provider'],
  target_changed: ['目标已变更，请重新检查', 'Target changed. Check again.'],
  provider_changed: ['提供方已更新，请重新授权', 'Provider changed. Review access.'],
  consumer_changed: ['调用范围已变更', 'Consumer changed'],
  revoked: ['已撤权', 'Revoked'],
  conflict: ['需解决冲突', 'Conflict'],
  service_changed: ['接口已变更，请重新验证', 'Interface changed. Verify again.'],
  private_operation: ['内部操作不可共享', 'Private operation'],
  missing_schema: ['缺少输出约定，请提供样例', 'Missing output schema. Supply examples.'],
  incompatible: ['接口不匹配', 'Incompatible interface'],
  example_mismatch: ['结果与独立样例不符', 'Example mismatch'],
  private_export: ['内容可能含私人信息，未导出', 'Potential private content. Export blocked.'],
  draft_changed: ['草稿已在别处修改，请刷新后比较', 'Draft changed. Refresh and compare.'],
  directory_exists: ['请使用未占用的导出名称', 'Choose a new export name'],
  local_unverified: ['无法确认第三方服务仅在本机运行', 'Local execution not verified'],
}
const pretty = (v: unknown) => JSON.stringify(v, null, 2)
const optionRef = (o: CapabilityOption) => ({ key: o.key, revision: o.revision })

export function SharedCapabilityPanel({ installationId, standalone }: { installationId?: string; standalone?: boolean }) {
  const { locale } = useI18n()
  const t = (zh: string, en: string) => (locale === 'en-US' ? en : zh)
  const reason = (id?: string) => (!id ? t('可用', 'Available') : reasons[id] ? t(...reasons[id]) : id)
  const [view, setView] = useState<CapabilityView>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [local, setLocal] = useState<Record<string, boolean>>({})
  const [editing, setEditing] = useState<{ text: string; revision?: string; source?: string; base?: string }>()
  const [input, setInput] = useState<Record<string, string>>({})
  const [picked, setPicked] = useState<Record<string, string>>({})
  const [automatic, setAutomatic] = useState<Record<string, boolean>>({})
  const [included, setIncluded] = useState<string[]>([])
  const [slug, setSlug] = useState('my-adapters')
  const [tool, setTool] = useState('')
  const [purpose, setPurpose] = useState('')
  const [service, setService] = useState('')
  const [open, setOpen] = useState(!!standalone)
  const seq = useRef(0)
  const confirm = useScopedConfirmation(view)
  const call = useCallback(async (request: Record<string, unknown>) => {
    const id = ++seq.current
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const response = await window.workbench.extensionsBusinessCapabilities?.(request)
      if (id !== seq.current || !response) return
      if (!response.ok) throw new Error(response.error.message)
      setView(response.value)
      return response.value
    } catch (e) {
      if (seq.current === id) setError(e instanceof Error ? e.message : String(e))
    } finally {
      if (id === seq.current) setBusy(false)
    }
  }, [])
  const reload = useCallback(() => {
    void call({ action: 'list' })
  }, [call])
  useEffect(() => {
    if (open) reload()
    return () => {
      seq.current++
    }
  }, [open, reload])
  if (!window.workbench?.extensionsBusinessCapabilities) return null
  const options = view?.options ?? []
  const showing = options.filter(
    (o) =>
      !installationId ||
      o.installationId === installationId ||
      o.targetId === installationId ||
      view?.consumers.some((c) => c.installationId === installationId && c.options.includes(o.key)),
  )
  const consumers = (view?.consumers ?? []).filter(
    (c) => !installationId || c.installationId === installationId || showing.some((o) => c.options.includes(o.key)),
  )
  const choose = (c: CapabilityClient) =>
    options.find((o) => o.key === (picked[c.key] ?? c.selected ?? (c.options.length === 1 ? c.options[0] : '')))
  const clientRef = (c: CapabilityClient) => ({
    client: c.key,
    caller: c.revision,
    ...(c.selected ? { previous: c.selected } : {}),
  })
  const grant = (c: CapabilityClient, o: CapabilityOption) => ({
    action: 'grant',
    local: local[c.key] ?? !!c.local,
    ...clientRef(c),
    ...optionRef(o),
    automatic: automatic[c.key] ?? !!c.automatic,
  })
  const request = async (key: string, title: string, body: string, action: Record<string, unknown>) => {
    if (await confirm(key, { title, body }, (next) => next === view)) return call(action)
  }
  const safe = (fn: () => Promise<void>) => {
    void fn().catch((e) => setError(String(e.message)))
  }
  const editor = async (o?: CapabilityOption) => {
    if (
      editing &&
      !(await confirm(
        'discard',
        { title: t('更换草稿？', 'Replace draft?'), body: t('未保存的内容将丢失。', 'Unsaved changes will be lost.') },
        (v) => v === view,
      ))
    )
      return
    const external = o && !o.key.startsWith('local/')
    const upstream = options.find((row) => row.key === o?.upstream)
    const target = o?.provider.target
    setEditing({
      text: o
        ? pretty({
            ...o.provider,
            ...(target && 'server' in target ? { target: { ...target, packageId: o.targetName } } : {}),
          })
        : '',
      ...(external
        ? { source: o.key, base: o.revision, revision: view?.revisions[o.provider.id] }
        : o
          ? { revision: view?.revisions[o.provider.id], ...(upstream && { source: upstream.key, base: upstream.revision }) }
          : {}),
    })
  }
  const generate = async () => {
    const selected = view?.services.find((s) => JSON.stringify([s.packageId, s.server]) === service)
    if (!selected) return
    const result = await request(
      'generate',
      t('生成适配草稿？', 'Generate a draft?'),
      t(
        '将读取所选服务接口并交给已配置的提取模型，可能产生用量。',
        'Share the selected interface with the configured extraction model. Usage may apply.',
      ) +
        ' ' +
        selected.packageId +
        ' / ' +
        tool,
      { action: 'generate', packageId: selected.packageId, server: selected.server, tool, purpose },
    )
    const draft = result?.result as { provider?: unknown } | undefined
    if (draft?.provider) setEditing({ text: pretty(draft.provider) })
  }
  const exportData = { ids: included, slug }
  const changes = consumers.flatMap((c) => {
    const o = choose(c)
    return o && !o.reason && picked[c.key] && c.reason !== 'consumer_disabled' ? [grant(c, o)] : []
  })
  return (
    <section className="cap-panel">
      {!standalone && <button type="button" className="cap-heading" aria-expanded={open} onClick={() => setOpen(!open)}>
        <ChevronRight size={15} />
        {t('共享能力与适配', 'Shared capabilities and adapters')}
      </button>}
      {open && (
        <div>
          <div className="cap-line">
            <strong>{t('调用授权', 'Caller permissions')}</strong>
            <button type="button" disabled={busy} onClick={reload}>
              <RefreshCw size={13} />
              {t('刷新', 'Refresh')}
            </button>
          </div>
          {!busy && !consumers.length && <p>{t('当前没有能力需求', 'No requirements')}</p>}
          {consumers.map((c) => {
            const o = choose(c)
            const label =
              c.installationId === '@chat'
                ? 'Chat / ' + c.capability
                : c.label + ' · ' + (c.taskId ?? c.appId) + ' / ' + c.capability
            const destination =
              o &&
              [
                o.targetName,
                'server' in o.provider.target ? o.provider.target.tool : o.provider.target.inference,
                o.provider.effects
                  .map(
                    (f) =>
                      ({
                        read: t('读取', 'Read'),
                        write: t('写入', 'Write'),
                        network: t('联网', 'Network'),
                        metered: t('可能计量', 'May incur usage'),
                      })[f],
                  )
                  .join(', '),
                c.mediaTypes?.join(', '),
              ]
                .filter(Boolean)
                .join(' · ')
            return (
              <div className="cap-item" key={c.key}>
                <div className="cap-line">
                  <span>{label}</span>
                  <small>{reason(c.reason)}</small>
                </div>
                <div className="cap-line">
                  <ThemedSelect
                    aria-label={label}
                    value={o?.key ?? ''}
                    onChange={(e) => setPicked({ ...picked, [c.key]: e.target.value })}
                  >
                    <option value="">{t('选择提供方', 'Choose provider')}</option>
                    {options
                      .filter((row) => c.options.includes(row.key))
                      .map((row) => (
                        <option value={row.key} key={row.key}>
                          {row.provider.title} · {row.key.startsWith('local/') ? t('本地', 'Local') : row.packageId}{' '}
                          {row.reason && reason(row.reason)}
                        </option>
                      ))}
                  </ThemedSelect>
                  <button
                    type="button"
                    disabled={
                      busy ||
                      !o ||
                      !!o.reason ||
                      c.reason === 'consumer_disabled' ||
                      (c.selected === o.key &&
                        !c.reason &&
                        grant(c, o).automatic === !!c.automatic &&
                        grant(c, o).local === !!c.local)
                    }
                    onClick={() =>
                      o &&
                      void request(
                        c.key,
                        t('授权所选调用方？', 'Allow this caller?'),
                        label + ' → ' + destination,
                        grant(c, o),
                      )
                    }
                  >
                    {t('授权', 'Allow')}
                  </button>
                  {c.selected && c.reason !== 'revoked' && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() =>
                        void request(c.key, t('撤销并清除未领取结果？', 'Revoke and discard pending results?'), label, {
                          action: 'revoke',
                          ...clientRef(c),
                        })
                      }
                    >
                      {t('撤权', 'Revoke')}
                    </button>
                  )}
                </div>
                {o && (
                  <div className="cap-line">
                    <small>{destination}</small>
                    {'inference' in o.provider.target && (
                      <button
                        type="button"
                        role="switch"
                        className="cap-switch"
                        disabled={!!c.localOnly}
                        aria-checked={!!c.localOnly || (local[c.key] ?? !!c.local)}
                        onClick={() => setLocal({ ...local, [c.key]: !(local[c.key] ?? c.local) })}
                      >
                        {t('仅本机', 'Local only')}
                      </button>
                    )}
                    {'server' in o.provider.target && (
                      <button
                        className="cap-switch"
                        type="button"
                        role="switch"
                        aria-checked={automatic[c.key] ?? !!c.automatic}
                        onClick={() => setAutomatic({ ...automatic, [c.key]: !(automatic[c.key] ?? c.automatic) })}
                      >
                        {t('授权时允许兼容修复', 'Allow compatible repairs on grant')}
                      </button>
                    )}
                  </div>
                )}
              </div>
            )
          })}
          {changes.length > 1 && (
            <button
              disabled={busy}
              onClick={() =>
                void request(
                  'repair',
                  t('确认所选授权？', 'Confirm selected grants?'),
                  changes.map((c) => c.client + ' → ' + c.key).join('\n'),
                  { action: 'repair', items: changes },
                )
              }
            >
              {t('集中确认', 'Review together')} ({changes.length})
            </button>
          )}
          <CapabilityRepairs onChange={reload} />
          <div className="cap-line">
            <strong>{t('提供方与依赖', 'Providers and dependencies')}</strong>
            <button type="button" onClick={() => void editor()}>
              {t('新建适配', 'New adapter')}
            </button>
          </div>
          {showing.map((o) => {
            const p = o.provider,
              local = o.key.startsWith('local/')
            const fields = optionRef(o)
            return (
              <details key={o.key} className="cap-item">
                <summary>
                  {p.title} · {o.targetName}{' '}
                  <small>
                    {o.reason
                      ? reason(o.reason)
                      : o.verified
                        ? t('样例已验证', 'Examples verified')
                        : o.checked
                          ? t('接口已检查', 'Inspected')
                          : t('宿主推理', 'Host inference')}
                  </small>
                </summary>
                <p>
                  {o.packageId ?? t('本地', 'Local')} · {p.capability}@{p.contractVersion} · v{p.version} ·{' '}
                  {p.effects.join(' / ')}
                </p>
                <p>
                  {p.purpose} {o.review?.join(', ')}
                </p>
                {o.repaired && <p>{t('已复核新增的可选输入。', 'New optional inputs reviewed.')}</p>}
                {o.observed && (
                  <p>
                    {t('上次运行', 'Last run')} · {new Date(o.observed).toLocaleString(locale)}
                  </p>
                )}
                <div className="cap-line">
                  {'server' in p.target && (
                    <button
                      type="button"
                      disabled={busy || !o.targetId}
                      onClick={() =>
                        void request(
                          o.key,
                          t('连接服务并读取接口？', 'Connect and inspect?'),
                          o.targetName + ' · ' + p.effects.join(', '),
                          { action: 'check', ...fields },
                        )
                      }
                    >
                      {t('检查接口', 'Inspect')}
                    </button>
                  )}
                  {'server' in p.target && (
                    <button type="button" onClick={() => void editor(o)}>
                      {local ? t('编辑', 'Edit') : t('另存本地适配', 'Create local copy')}
                    </button>
                  )}
                  {local && (
                    <button
                      type="button"
                      onClick={() =>
                        void request(o.key, t('移除本地适配？', 'Remove local adapter?'), p.title, {
                          action: 'delete',
                          id: p.id,
                          revision: view?.revisions[p.id],
                        })
                      }
                    >
                      {t('移除', 'Remove')}
                    </button>
                  )}
                </div>
                {o.upstream && (
                  <details>
                    <summary>{t('上游声明', 'Upstream declaration')}</summary>
                    <pre>{pretty(options.find((row) => row.key === o.upstream)?.provider)}</pre>
                  </details>
                )}
                {o.review?.length ? (
                  <p role="alert">
                    {t(
                      '上游与本地都有改动。请对照声明重新保存或移除本地覆盖。',
                      'Compare the upstream and local copies before saving or removing the override.',
                    )}
                  </p>
                ) : null}
                <details>
                  <summary>{t('查看声明', 'Declaration')}</summary>
                  <pre>{pretty(p)}</pre>
                </details>
                {'server' in p.target && (
                  <>
                    <textarea
                      aria-label={t('独立样例或合成输入', 'Independent examples or synthetic input')}
                      placeholder={t(
                        '粘贴独立样例数组或实测输入 JSON',
                        'Paste independent examples or synthetic input JSON',
                      )}
                      value={input[o.key] ?? ''}
                      onChange={(e) => setInput({ ...input, [o.key]: e.target.value })}
                    />
                    <div className="cap-line">
                      <button
                        disabled={busy || !input[o.key]}
                        onClick={() =>
                          safe(async () => {
                            await request(o.key, t('检查接口及独立样例？', 'Inspect and verify examples?'), o.targetName, {
                              action: 'verify',
                              ...fields,
                              examples: JSON.parse(input[o.key]),
                            })
                          })
                        }
                      >
                        {t('验证样例', 'Verify examples')}
                      </button>
                      <button
                        disabled={busy || !!o.reason || !input[o.key] || p.effects.includes('write')}
                        onClick={() =>
                          safe(async () => {
                            await request(
                              o.key,
                              t('实际调用，可能产生用量', 'Run a live test with possible usage'),
                              o.targetName + ' · ' + p.effects.join(', '),
                              { action: 'test', ...fields, data: JSON.parse(input[o.key]) },
                            )
                          })
                        }
                      >
                        {t('实测', 'Live test')}
                      </button>
                    </div>
                  </>
                )}
              </details>
            )
          })}
          {editing && (
            <div className="cap-item">
              <strong>{t('本地适配草稿', 'Local draft')}</strong>
              <textarea
                rows={9}
                aria-label={t('适配声明', 'Adapter JSON')}
                value={editing.text}
                onChange={(e) => setEditing({ ...editing, text: e.target.value })}
              />
              <div className="cap-line">
                <button
                  disabled={busy || !editing.text}
                  onClick={() =>
                    safe(async () => {
                      const { text, ...base } = editing
                      if (await call(JSON.parse(JSON.stringify({ action: 'draft', provider: JSON.parse(text), ...base }))))
                        setEditing(undefined)
                    })
                  }
                >
                  {t('保存草稿', 'Save draft')}
                </button>
                <button onClick={() => setEditing(undefined)}>{t('放弃修改', 'Discard')}</button>
              </div>
              <details>
                <summary>{t('用模型生成草稿', 'Generate with model')}</summary>
                <ThemedSelect
                  value={service}
                  aria-label={t('目标服务', 'Target service')}
                  onChange={(e) => setService(e.target.value)}
                >
                  <option value="">{t('选择服务', 'Choose service')}</option>
                  {view?.services.map((s) => (
                    <option key={s.packageId + '/' + s.server} value={JSON.stringify([s.packageId, s.server])}>
                      {s.packageId} / {s.server}
                    </option>
                  ))}
                </ThemedSelect>
                <input placeholder={t('操作名', 'Tool name')} value={tool} onChange={(e) => setTool(e.target.value)} />
                <input
                  placeholder={t('用途与单位', 'Purpose and units')}
                  value={purpose}
                  onChange={(e) => setPurpose(e.target.value)}
                />
                <button disabled={busy || !tool || !service || !purpose} onClick={() => void generate()}>
                  {t('生成', 'Generate')}
                </button>
              </details>
            </div>
          )}
          {view?.previous.map((id) => (
            <button key={id} onClick={() => void call({ action: 'undo', id, revision: view.revisions[id] })}>
              {t('还原上一版', 'Restore previous')} · {id}
            </button>
          ))}
          {!!view?.drafts.length && (
            <details className="cap-item">
              <summary>{t('导出适配插件', 'Export adapters')}</summary>
              {view.drafts.map((p) => (
                <button
                  key={p.id}
                  aria-pressed={included.includes(p.id)}
                  onClick={() =>
                    setIncluded(included.includes(p.id) ? included.filter((i) => i !== p.id) : [...included, p.id])
                  }
                >
                  {p.title}
                </button>
              ))}
              <input aria-label={t('插件名称', 'Package name')} value={slug} onChange={(e) => setSlug(e.target.value)} />
              <button disabled={busy || !included.length} onClick={() => void call({ action: 'preview', ...exportData })}>
                {t('预览文件', 'Preview files')}
              </button>
              {view.export && (
                <>
                  <pre>{view.export.file + '\n' + view.export.content}</pre>
                  {view.export.directory ? (
                    <p>{view.export.directory}</p>
                  ) : (
                    <button
                      disabled={busy}
                      onClick={() =>
                        void request(
                          'export',
                          t('导出已审阅的声明？', 'Export reviewed declarations?'),
                          t('请确认没有私有资料或真实样例。', 'Confirm no private data or real samples are included.'),
                          { action: 'export', ...exportData, content: view.export?.content },
                        )
                      }
                    >
                      {t('确认导出', 'Export')}
                    </button>
                  )}
                </>
              )}
            </details>
          )}
          {view?.result !== undefined && <pre>{pretty(view.result)}</pre>}
          <div role="status">{busy ? t('处理中…', 'Working…') : error ? reason(error) : notice}</div>
        </div>
      )}
    </section>
  )
}
