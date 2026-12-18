// SPDX-License-Identifier: MPL-2.0
import { useId, useState, type KeyboardEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { FileDiff, Film, Globe, Image, Wrench } from 'lucide-react'
import type { RuntimeToolCatalogEntry } from '@shared/runtime/runtimeToolCatalog'
import { getCanonicalToolRegistryEntry } from '@shared/tools/canonicalToolRegistry'
import { isComputerUseToolName } from '@shared/computer-use/computerUseTools'
import { localizeTool } from '@shared/tools/toolUserPresentation'
import { mediaReadImplementationKey } from '@shared/tools/mediaRead'
import { ConfigurationTemplate } from '@/frontends/default/templates/ConfigurationTemplate'
import { useI18n } from '@/i18n/I18nProvider'
import { useInstalledExtensions } from '@/features/extensions/ExtensionRegistry'
import { agentToolContributionName } from './agentToolContributionName'
import type { PrototypeAgentSection } from './prototypeAgentModelNavigation'
import type { PrototypeAgentResources } from './prototypeAgentResources'
import { useAgentToolsText } from './useAgentToolsText'
import { MediaChannels, ToolSwitch, WebSearchChannels } from './ToolChannelPanel'
import { ToolDefinitionPanel } from './ToolDefinitionPanel'
import { CapabilitySurfaceSettings, useCapabilitySurfaceEditor } from './components/CapabilitySurfaceSettings'
import '@/frontends/default/plugins/prototypePlugins.css'
import './AgentToolDetailDialog.css'

const mediaAliases = ['video_read', 'input_audio', 'videoMetadata', 'audioMetadata', 'content_layers']
const searchAliases = ['google_search', 'deepseek_web_search']

/** Search hints only. These names never register a second model-facing function. */
export function toolProtocolAlias(name: string, query: string) {
  if (!query || name.includes(query)) return
  const aliases = name === 'media_read' ? mediaAliases : name === 'web_search' ? searchAliases : []
  return aliases.find(alias => alias.toLowerCase().includes(query))
}

const sectionTitles = {
  overview: '概览', channels: '渠道与模型', definition: '工具定义', settings: '设置', source: '权限与来源',
}
type Section = keyof typeof sectionTitles
const actions = { read: '读取', write: '写入', command: '执行命令', network: '访问网络', mcp: 'MCP' }

interface ToolDetailProps {
  owner: PrototypeAgentResources
  entry: RuntimeToolCatalogEntry
  selected: boolean
  alias?: string
  toggle?: () => void
  restoreAuto?: () => void
  close: () => void
  onSectionChange: (section: PrototypeAgentSection) => void
}

function Fact({ title, children }: { title: string; children: ReactNode }) {
  return <div className="hbs-tool-fact"><dt>{title}</dt><dd>{children}</dd></div>
}

export function AgentToolDetailDialog({ owner, entry, selected, alias, toggle, restoreAuto, close, onSectionChange }: ToolDetailProps) {
  const text = useAgentToolsText()
  const { t } = useI18n()
  const id = useId()
  const name = entry.logicalName
  const surfaces = useCapabilitySurfaceEditor('tool', [name], { active: !!toggle })
  const tool = localizeTool(name, t)
  const registry = getCanonicalToolRegistryEntry(name)
  const { extensions } = useInstalledExtensions()
  const pluginTool = isComputerUseToolName(name) || name === 'browser' || name === 'present_browser'
  const plugin = pluginTool ? extensions.find(extension =>
    extension.contributes.tools?.some(tool => agentToolContributionName(tool) === name)) : undefined
  const media = name === 'media_read'
  const search = name === 'web_search'
  const patch = name === 'apply_patch'
  const image = name === 'view_image'
  const Icon = media ? Film : image ? Image : search ? Globe : patch ? FileDiff : Wrench
  const manual = owner.profile?.tools[mediaReadImplementationKey('openai')] !== false
  const followsModel = patch && owner.profile?.tools.apply_patch === undefined
  const tabs: Section[] = ['overview']
  if (media || search) tabs.push('channels')
  tabs.push('definition')
  if (search) tabs.push('settings')
  tabs.push('source')
  const [section, setSection] = useState<Section>(alias ? 'channels' : 'overview')
  const navigate = (target: PrototypeAgentSection) => { void surfaces.requestClose(() => { close(); onSectionChange(target) }) }
  const changeTab = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const target = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1
      : event.key === 'ArrowRight' ? (index + 1) % tabs.length
        : event.key === 'ArrowLeft' ? (index + tabs.length - 1) % tabs.length : undefined
    if (target === undefined) return
    event.preventDefault()
    const next = tabs[target]!
    setSection(next)
    document.getElementById(id + next)?.focus()
  }
  const enabled = selected ? text('已分配') : text('未分配')
  const assignment = media ? text('允许 {{name}} 主动读取', { name: owner.profile?.name ?? '' }) : owner.profile?.name ?? ''
  const unavailable = !entry.hbsCoreChat.available && (entry.hbsCoreChat.reason || t('tools.unavailable'))
  const panel = () => {
    if (section === 'definition') return <ToolDefinitionPanel owner={owner} name={name} />
    if (section === 'channels' && media) return <MediaChannels owner={owner} selected={selected} alias={alias} />
    if (section === 'channels' || section === 'settings') {
      return <WebSearchChannels owner={owner} selected={selected} alias={alias}
        settingsOnly={section === 'settings'} configure={() => navigate('route')} />
    }
    if (section === 'source') return <dl className="hbs-tool-facts">
      <Fact title={t('tools.source')}>{pluginTool
        ? (plugin ? <>{plugin.name} · <code>{plugin.id}</code></> : text('插件'))
        : text(registry?.catalog === 'internal' ? '内部工具' : '内置工具')}</Fact>
      <Fact title={text('分配对象')}>{owner.profile?.name}</Fact>
      <Fact title={t('tools.identifier')}><code>{tool.technicalName}</code></Fact>
      {tool.technicalName !== name && <Fact title={text('配置标识')}><code>{name}</code></Fact>}
      {registry?.actionKind && <Fact title={text('操作类型')}>{text(actions[registry.actionKind])}</Fact>}
      {patch && <Fact title={text('操作类型')}>{text('新建、更新、移动与删除文件')}</Fact>}
      {tool.condition && <Fact title={t('tools.condition')}>{tool.condition}</Fact>}
      {unavailable && <Fact title={text('当前限制')}>{unavailable}</Fact>}
    </dl>
    return <>
      <dl className="hbs-tool-facts">
        {toggle && <Fact title={text(media ? '助手主动读取' : '工具分配')}>{enabled}</Fact>}
        {unavailable && <Fact title={text('当前限制')}>{unavailable}</Fact>}
        {tool.condition && <Fact title={t('tools.condition')}>{tool.condition}</Fact>}
        {media && <>
          <Fact title={text('手动复核')}>{text(manual
            ? '可在支持的 OpenAI 渠道上从附件菜单选择，与助手主动读取分开控制。'
            : '当前助手已停用 OpenAI 音视频复核')}</Fact>
          <Fact title={text('分析范围')}>{text('默认读取整份素材。指定片段时，部分渠道仍可能接收整个文件。')}</Fact>
        </>}
        {image && <Fact title={text('使用范围')}>{text('查看图片或已导出的独立画面。按时间查看视频请使用「读取音视频」。')}</Fact>}
        {patch && <Fact title={text('启用方式')}>
          {followsModel ? t('tools.followsProvider') : text('手动指定')}
          {restoreAuto && <button type="button" className="hbs-tool-link" onClick={restoreAuto}>{t('tools.restoreAuto')}</button>}
        </Fact>}
        {patch && <Fact title={text('自动规则')}>{t('tools.applyPatchProviderWhitelist')}</Fact>}
        {search && <Fact title={text('搜索执行方式')}>{text('模型供应商或自备服务。新建默认、助手和会话可分别设置。')}</Fact>}
      </dl>
      {(media || search) && <button type="button" className="hbs-tool-link"
        onClick={() => { setSection('channels'); document.getElementById(id + 'channels')?.focus() }}>
        {text('查看渠道与模型')} ›
      </button>}
      <CapabilitySurfaceSettings editor={surfaces} />
    </>
  }
  return createPortal(<ConfigurationTemplate values={{ v: {
    edShow: true, edLabel: tool.label, edCrumb: text('工具'), edClose: () => { void surfaces.requestClose(close) },
    edBusy: surfaces.saving, edDocumentFill: true, edShowDoc: true,
  } }} slots={{
    EditorTag: () => <span className="hbs-tool-crumb">/　{tool.technicalName}</span>,
    EditorDocument: () => <div className="hbs-plugin-dialog-body hbs-tool-detail">
      <div className="hbs-plugin-detail-content">
        <header className="hbs-plugin-detail-hero">
          <div className="hbs-plugin-detail-identity">
            <div className="hbs-tool-glyph"><Icon size={24} strokeWidth={1.6} aria-hidden="true" /></div>
            <div className="hbs-plugin-detail-heading">
              <h1 className="hbs-plugin-detail-title">{tool.label}</h1>
              <div className="hbs-plugin-detail-meta"><code>{tool.technicalName}</code>{followsModel && <span>{t('tools.followsProvider')}</span>}</div>
            </div>
          </div>
          {toggle && <div className="hbs-plugin-detail-actions">{assignment}
            <ToolSwitch checked={selected} disabled={!owner.profile || owner.saving} onClick={toggle}
              label={media ? assignment : text('为 {{profile}} 分配{{tool}}', { profile: assignment, tool: tool.label })} />
          </div>}
        </header>
        {tool.description && <p className="hbs-plugin-detail-lead">{tool.description}</p>}
        <div role="tablist" className="hbs-plugin-tablist" aria-label={text('工具详情')}>
          {tabs.map((tab, index) => <button type="button" key={tab} className="hbs-plugin-tab" id={id + tab}
            role="tab" aria-selected={section === tab} aria-controls={id + 'panel'} tabIndex={section === tab ? 0 : -1}
            onKeyDown={event => changeTab(event, index)} onClick={() => setSection(tab)}>{text(sectionTitles[tab])}</button>)}
        </div>
        {owner.error && <p role="alert">{owner.error}</p>}
        <div id={id + 'panel'} role="tabpanel" aria-labelledby={id + section} tabIndex={0}>{panel()}</div>
      </div>
    </div>,
  }} />, document.body)
}
