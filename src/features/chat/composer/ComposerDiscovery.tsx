// SPDX-License-Identifier: MPL-2.0
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ChevronRight } from 'lucide-react'
import type {
  ComposerMcpCatalog,
  ComposerMcpPrompt,
  ComposerMcpResult,
  ComposerMcpSource,
  ComposerMcpTurnRequest,
} from '@shared/extensions/composerMcp'
import { useNativeDialog } from '@/components/ui/useNativeDialog'
import { SearchField } from '@/components/ui/SearchField'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import type { PrototypeComposerDraft } from './prototypeComposerDraft'
import '@/features/extensions/extensionModelDialog.css'
import './composerDiscovery.css'

interface Props {
  draft: PrototypeComposerDraft
  workspacePath: string | null
  onManage: () => void
  onClose: () => void
}

/** Choosing a service opens only its catalog. Prompt fetch and draft insertion are separate explicit actions. */
export function ComposerDiscovery({ draft, workspacePath, onManage, onClose }: Props) {
  const ui = usePrototypeText()
  const dialog = useRef<HTMLDialogElement>(null)
  const search = useRef<HTMLInputElement>(null)
  const firstArg = useRef<HTMLTextAreaElement>(null)
  const primary = useRef<HTMLButtonElement>(null)
  const active = useRef<string | null>(null)
  const [owner] = useState(() => ({
    sessionId: draft.sessionId,
    workspacePath,
    scope: draft.draftScope,
    revision: draft.commandRevision,
    value: draft.value,
    editing: draft.editingMessageId,
    queue: draft.queueEditId,
  }))
  const [sources, setSources] = useState<ComposerMcpSource[]>()
  const [query, setQuery] = useState('')
  const [source, setSource] = useState<ComposerMcpSource>()
  const [catalog, setCatalog] = useState<ComposerMcpCatalog>()
  const [prompt, setPrompt] = useState<ComposerMcpPrompt>()
  const [args, setArgs] = useState<Record<string, string>>({})
  const [result, setResult] = useState<Extract<ComposerMcpResult, { type: 'prompt' }>>()
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const [reload, setReload] = useState(0)
  const stale =
    !draft.visible ||
    owner.workspacePath !== workspacePath ||
    draft.sessionId !== owner.sessionId ||
    owner.scope !== draft.draftScope ||
    draft.commandRevision !== owner.revision ||
    owner.value !== draft.value ||
    draft.editingMessageId !== owner.editing ||
    draft.queueEditId !== owner.queue
  const cancel = () => {
    const operationId = active.current
    active.current = null
    if (operationId) void window.workbench.composerMcp({ type: 'cancel', operationId }).catch(() => undefined)
  }
  const close = () => {
    cancel()
    onClose()
  }
  useNativeDialog(dialog, { initialFocus: search, onDismiss: close })
  useLayoutEffect(() => cancel, [])
  useLayoutEffect(() => {
    if (stale) close()
  })
  useLayoutEffect(() => {
    if (pending) return
    if (prompt) (firstArg.current ?? primary.current)?.focus()
    else search.current?.focus()
  }, [pending, prompt, source, result])
  useEffect(() => {
    let current = true
    const fail = () => {
      if (current) setError(ui('无法读取当前会话的 MCP 目录。'))
    }
    void window.workbench
      .composerMcp({ type: 'servers', sessionId: owner.sessionId, workspacePath: owner.workspacePath })
      .then((value) => {
        if (!current) return
        if (value.type === 'servers') setSources(value.servers)
        else if (value.type === 'error') setError(value.message)
        else fail()
      })
      .catch(fail)
    return () => {
      current = false
    }
  }, [owner, reload, ui])
  const lookup = async (server: ComposerMcpSource, selected?: ComposerMcpPrompt) => {
    if (active.current || stale) return
    const operationId = crypto.randomUUID()
    active.current = operationId
    setPending(true)
    setError('')
    setSource(server)
    const request = {
      operationId,
      sessionId: owner.sessionId,
      workspacePath: owner.workspacePath,
      serverId: server.id,
      revision: server.revision,
    }
    try {
      const response = await window.workbench.composerMcp(
        selected
          ? { type: 'prompt', ...request, name: selected.name, promptRevision: selected.revision, args }
          : { type: 'catalog', ...request },
      )
      if (active.current !== operationId) return
      if (response.type === 'catalog') {
        setCatalog(response.catalog)
        setQuery('')
      } else if (response.type === 'prompt') setResult(response)
      else if (response.type === 'error') setError(response.message)
    } catch {
      if (active.current === operationId) setError(ui('未能确认请求结果，请检查服务后再试。'))
    } finally {
      if (active.current === operationId) {
        active.current = null
        setPending(false)
      }
    }
  }
  const insert = (request?: ComposerMcpTurnRequest) => {
    if (stale || active.current || draft.readRevision() !== owner.revision || !dialog.current?.open) return
    if (request) draft.requestMcp(request)
    else if (result) draft.setValue([owner.value, result.text].filter(Boolean).join('\n\n'))
    close()
    draft.textareaRef.current?.focus()
  }
  const back = () => {
    cancel()
    setError('')
    setPending(false)
    setQuery('')
    if (result) {
      setResult(undefined)
      return
    }
    setArgs({})
    if (prompt) {
      setPrompt(undefined)
      return
    }
    setSource(undefined)
    setCatalog(undefined)
    setSources(undefined)
    setReload((value) => value + 1)
  }
  const match = (...items: (string | undefined)[]) =>
    items.some((item) => item?.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()))
  const prompts = catalog?.prompts.filter((item) => match(item.name, item.description))
  const tools = catalog?.tools.filter((item) => match(item.name, item.description))
  const invalid = prompt?.args.some((arg) => arg.required && (!Object.hasOwn(args, arg.name) || !args[arg.name].trim()))
  const searchLabel = ui(source ? '搜索工具或提示模板' : '搜索已挂载的 MCP 服务')
  return createPortal(
    <dialog ref={dialog} className="hbs-plugin-picker hbs-mcp-discovery" aria-label={ui('本轮 MCP')} closedby="any">
      <header>
        <strong>{prompt?.name ?? source?.name ?? ui('本轮 MCP')}</strong>
        <span>
          {source
            ? source.id + ' · ' + (source.transport === 'http' ? ui('联网服务') : ui('本机进程'))
            : ui('选择一个服务后才会连接并读取目录。')}
        </span>
      </header>
      {error && <small role="alert">{error}</small>}
      {pending && <p role="status">{ui(prompt ? '正在获取模板…' : '正在读取目录…')}</p>}
      {!pending && !prompt && (!source || catalog) && (
        <>
          <SearchField
            ref={search}
            aria-label={searchLabel}
            placeholder={searchLabel}
            value={query}
            onValueChange={setQuery}
            onKeyDown={(event) => {
              if (event.key === 'ArrowDown' && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) {
                event.preventDefault()
                dialog.current?.querySelector<HTMLButtonElement>('.hbs-plugin-picker__list button')?.focus()
              }
            }}
          />
          <div
            className="hbs-plugin-picker__list"
            onKeyDown={(event) => {
              if (
                event.nativeEvent.isComposing ||
                event.nativeEvent.keyCode === 229 ||
                !['ArrowDown', 'ArrowUp'].includes(event.key)
              )
                return
              event.preventDefault()
              const buttons = Array.from(event.currentTarget.querySelectorAll('button'))
              const index = buttons.indexOf(document.activeElement as HTMLButtonElement)
              ;(buttons[index + (event.key === 'ArrowDown' ? 1 : -1)] ?? search.current)?.focus()
            }}
          >
            {!source &&
              sources
                ?.filter((item) => match(item.name, item.id))
                .map((item) => (
                  <button
                    type="button"
                    key={item.id}
                    onClick={() => {
                      void lookup(item)
                    }}
                  >
                    <span>
                      {item.name}
                      <small>
                        {item.id} · {item.transport === 'http' ? ui('联网') : ui('启动本机服务')}
                      </small>
                    </span>
                    <ChevronRight size={16} />
                  </button>
                ))}
            {!source && !error && !sources && <p>{ui('正在读取…')}</p>}
            {!source && sources?.length === 0 && <p>{ui('当前会话没有可用的 MCP 服务。请先在管理页启用并挂载。')}</p>}
            {!source && !!sources?.length && !sources.some((item) => match(item.name, item.id)) && <p>{ui('未找到匹配项')}</p>}
            {catalog?.warnings.map((warning) => (
              <small key={warning}>{warning}</small>
            ))}
            {catalog && !!catalog.tools.length && !query && (
              <button type="button" onClick={() => insert(catalog.server)}>
                {ui('本轮请求使用此服务')}
              </button>
            )}
            {!!tools?.length && <small>{ui('工具 · 仅写入请求，发送后按原权限审批')}</small>}
            {tools?.map((item) => (
              <button key={item.name} type="button" onClick={() => insert(item.request)}>
                <span>
                  {item.name}
                  <small>{item.description}</small>
                </span>
                <small>{ui('本轮使用')}</small>
              </button>
            ))}
            {!!prompts?.length && <small>{ui('提示模板 · 填写参数后获取')}</small>}
            {prompts?.map((item) => (
              <button key={item.name} type="button" onClick={() => setPrompt(item)}>
                <span>
                  {item.name}
                  <small>{item.description}</small>
                </span>
                <ChevronRight size={16} />
              </button>
            ))}
            {catalog && !prompts?.length && !tools?.length && <p>{ui('暂无匹配的工具或提示模板。')}</p>}
          </div>
        </>
      )}
      {!pending &&
        prompt &&
        source &&
        (result ? (
          <>
            {result.warnings.map((item) => (
              <small key={item}>{item}</small>
            ))}
            <pre>{result.text}</pre>
          </>
        ) : (
          <>
            {prompt.description && <small>{prompt.description}</small>}
            {prompt.args.map((arg, index) => (
              <label key={arg.name}>
                <span>
                  {arg.name}
                  {arg.required ? ' *' : ''}
                  <small>{arg.description}</small>
                </span>
                <textarea
                  rows={2}
                  ref={index === 0 ? firstArg : undefined}
                  required={arg.required}
                  value={Object.hasOwn(args, arg.name) ? args[arg.name] : ''}
                  onChange={(event) => setArgs({ ...args, [arg.name]: event.currentTarget.value })}
                />
              </label>
            ))}
            <small>{ui('获取会把所填参数发送给此服务，可能产生费用。返回资料仅供预览。')}</small>
          </>
        ))}
      <footer>
        {!source && (
          <button
            type="button"
            onClick={() => {
              close()
              onManage()
            }}
          >
            {ui('管理 MCP')}
          </button>
        )}
        {!source && !!error && (
          <button type="button" onClick={back}>
            {ui('重新加载')}
          </button>
        )}
        {source && !pending && (
          <button type="button" onClick={back}>
            {ui('返回')}
          </button>
        )}
        <button type="button" onClick={close}>
          {ui('取消')}
        </button>
        {prompt && !pending && source && (
          <button
            type="button"
            data-mcp-confirm=""
            disabled={invalid}
            ref={primary}
            onClick={() => (result ? insert() : void lookup(source, prompt))}
          >
            {ui(result ? '插入草稿' : '获取模板')}
          </button>
        )}
      </footer>
    </dialog>,
    document.body,
  )
}
