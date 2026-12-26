// SPDX-License-Identifier: MPL-2.0
import { Suspense, lazy, useRef, useState, type CSSProperties } from 'react'
import {useNativeDialog} from '@/components/ui/useNativeDialog'
import { createPortal } from 'react-dom'
import { ProviderIcon } from '@/components/brand/ProviderIcon'
import { ComposerTemplate, type ComposerTemplateSlots } from '@/frontends/default/templates/ComposerTemplate'
import { usePrototypeComposerModel, type PrototypeComposerOptions, type PrototypeComposerModel } from './prototypeComposerModel'
import { PrototypeComposerSelectionToolbar } from './PrototypeComposerSelectionToolbar'
import { PrototypeComposerPredictionOverlay } from './PrototypeComposerPredictionOverlay'
import { usePredictionReview } from './PredictionReview'
import { PrototypeComposerTurnControl } from './PrototypeComposerTurnControl'
import { ComposerClusteredStrip } from './ComposerClusteredStrip'
import { ComposerAttachmentContextMenu } from './ComposerAttachmentContextMenu'
import { ConversationContextPolicyControls } from '../context/ConversationContextPolicyControls'
import { SessionPromptCache } from '../models/SessionPromptCache'
import { useComposerActions } from './ComposerActions'
import { ModelChannelBar } from '../models/ModelChannelBar'
import { PrototypeInterruptions } from '@/frontends/default/chat/PrototypeInterruptions'
import './PrototypeComposer.css'
import { useI18n } from '@/i18n/I18nProvider'
import { usePrototypeText } from '@/i18n/usePrototypeText'

import { LiveVoiceComposerAttachment } from '@/features/voice/LiveVoiceCallSurface'
import { useLiveCallPicker } from './LiveCallPicker'

// §V1 图片标注编辑器与待发附件预览整块懒加载：不在首次聊天挂载时占启动预算
const ComposerDiscovery = lazy(() => import('./ComposerDiscovery').then(module=>({default:module.ComposerDiscovery})))
const PrototypeImageEditor = lazy(() => import('@/frontends/default/chat/PrototypeImageEditor').then((module) => ({ default: module.PrototypeImageEditor })))
const PrototypeComposerAttachmentPreview = lazy(() => import('./PrototypeComposerAttachmentPreview').then((module) => ({ default: module.PrototypeComposerAttachmentPreview })))
const WindowsCommandIsolationStatus = lazy(() => import('@/features/runtime/WindowsCommandIsolationStatus').then(module => ({ default: module.WindowsCommandIsolationStatus })))
const ContextEstimateTemplate = lazy(() => import('@/frontends/default/templates/ContextEstimateTemplate').then(module => ({ default: module.ContextEstimateTemplate })))
const ImageTransferPermissions = lazy(() => import('./ImageTransferPermissions'))
const PermissionMenuTemplate = lazy(() => import('@/frontends/default/templates/PermissionMenuTemplate').then(module => ({ default: module.PermissionMenuTemplate })))
const ConfiguredModelPicker = lazy(() => import('../models/ConfiguredModelPicker').then(module => ({ default: module.ConfiguredModelPicker })))
const ModelMenuTemplate = lazy(() => import('@/frontends/default/templates/ModelMenuTemplate').then(module => ({ default: module.ModelMenuTemplate })))
const ModelContextWindowSettings = lazy(() => import('../models/ModelContextWindowSettings').then(module => ({ default: module.ModelContextWindowSettings })))
const CapabilitySettings = lazy(() => import('../models/CapabilitySettings').then(module => ({ default: module.CapabilitySettings })))

const fallbackModelMenuIcon = (props: { kind?: unknown; pid?: unknown; model?: unknown; size?: unknown }) => (
  props.kind === 'provider' || props.kind === 'model'
    ? <ProviderIcon provider={typeof props.pid === 'string' ? props.pid : undefined} model={typeof props.model === 'string' ? props.model : undefined} size={typeof props.size === 'number' ? props.size : Number(props.size) || 12} />
    : null
)

function CommandArguments({commands}:{commands:PrototypeComposerModel['commands']}){
  const dialog=useRef<HTMLDialogElement>(null),input=useRef<HTMLInputElement>(null)
  const text=usePrototypeText()
  useNativeDialog(dialog,{initialFocus:input,onDismiss:()=>commands.doneArguments()})
  const state=commands.argumentsFor!
  return <dialog ref={dialog} className="hbs-layout-editor" aria-label={text('命令参数')}>
    <header><strong>{state.title}</strong></header>
    <div className="composer-command-search">
      <input ref={input} aria-label={state.hint} placeholder={state.hint} onKeyDown={event=>{
        if(event.key==='Enter'&&!event.nativeEvent.isComposing&&event.nativeEvent.keyCode!==229){event.preventDefault();commands.doneArguments(event.currentTarget.value)}
      }}/>
    </div>
    <footer><small>{text('用双引号包住包含空格的参数')}</small><button type="button" onClick={()=>commands.doneArguments()}>{text('取消')}</button>
      <button type="button" onClick={()=>commands.doneArguments(input.current?.value)}>{text('继续')}</button></footer>
  </dialog>
}
export function PrototypeComposerSurface({ model, slots }: { model: PrototypeComposerModel; slots?: ComposerTemplateSlots }) {
  const [permissionsFor, setPermissionsFor] = useState<string | null>(null)
  const { t } = useI18n()
  const review = usePredictionReview(model)
  const text = usePrototypeText()
  const actions=useComposerActions(model)
  const callPicker = useLiveCallPicker(model)
  return <>
    {actions.editor}
    {permissionsFor && model.draft.visible && permissionsFor === model.draft.sessionId &&
      <Suspense fallback={null}><ImageTransferPermissions key={permissionsFor} sessionId={permissionsFor} close={() => setPermissionsFor(null)} /></Suspense>}
    {model.commands.argumentsFor&&<CommandArguments commands={model.commands}/>}
    {model.draft.invalidImage && <div role="alert" style={{ fontSize: 12, color: 'var(--danger)', padding: '4px 12px', overflowWrap: 'anywhere' }}>
      {model.draft.invalidImage.message}
    </div>}
    {model.draft.persistenceError && <div role="alert" style={{ fontSize: 12, color: 'var(--danger)', padding: '4px 12px' }}>
      {text('草稿尚未保存，当前输入已保留。')} {model.draft.persistenceError} <button type="button" onClick={model.draft.retryPersistence}>{text('重试')}</button>
    </div>}
    {model.draft.recoveryError && <div role="alert" style={{ fontSize: 12, color: 'var(--text-secondary)', padding: '4px 12px' }}>
      {text('草稿中的部分内容无法读取，其余内容可以继续编辑。')} <button type="button" onClick={model.draft.retryPersistence}>{text('重试')}</button>
    </div>}
    {model.draft.retainedRecovery && <div role="status" style={{ fontSize: 12, color: 'var(--text-secondary)', padding: '4px 12px' }}>
      {text('旧草稿中无法读取的内容已单独保留。')}
    </div>}
    <input type="file" ref={model.draft.fileInputRef} multiple hidden aria-label={text('添加文件或图片')} onChange={(event) => { model.draft.appendFiles(Array.from(event.currentTarget.files ?? [])); event.currentTarget.value = '' }} />
    {callPicker.popup}
    <LiveVoiceComposerAttachment sessionId={model.draft.sessionId} visible={model.draft.visible}><PrototypeInterruptions sessionId={model.draft.sessionId} visible={model.draft.visible} onStop={model.draft.stop}><ComposerTemplate values={{...model.values,...callPicker.trigger,plusAdds:[]}} slots={{ ...slots, Blocks: () => model.preview,
      AttachmentStrip: model.attachmentLayout !== 'collapsed' && model.caps.on
        ? (
          <ComposerClusteredStrip
            clusters={model.caps.clusters}
            iconMode={model.values.iconMode as '' | 'color' | 'mono'}
            FileIcon={slots?.FileIcon}
            onReorderClusterItems={model.caps.handleReorderClusterItems}
            onReorderClusters={model.caps.handleReorderClusters}
            onOpenContextMenu={model.caps.handleOpenStripContextMenu}
          />
        )
        : undefined,
      TurnControl: <>{model.draft.visible && model.commandIsolationEnabled && <Suspense fallback={null}><WindowsCommandIsolationStatus scope={model.commandIsolationScope} enabled /></Suspense>}<PrototypeComposerTurnControl
        control={model.draft.turnControl} onEdit={model.draft.editQueuedMessage}
        queueEditId={model.draft.queueEditId} onReturnQueueEdit={model.draft.returnQueuedMessage}
        editLocked={Boolean(model.draft.editingMessageId)} editingMessageId={model.draft.visible ? model.draft.editingMessageId : null}
        editingStale={model.draft.editingStale} onCancelEdit={model.draft.cancelMessageEdit} onDetachEdit={model.draft.detachMessageEdit} /></>,
      ModelControls: model.draft.visible ? <ConversationContextPolicyControls sessionId={model.draft.sessionId} modelId={model.draft.models.selectedModelId ?? undefined} prepareSession={model.draft.prepareContextSession} /> : null,
      CommandSearch:model.commands.menu && <div className="composer-command-search">
        <input autoFocus type="text" placeholder={text('查找命令或技能')} aria-label={text('查找命令或技能')} value={model.commands.menu.query}
          onChange={event=> model.commands.changeQuery(event.target.value)} onKeyDown={model.commands.onKey}/>
        <button type="button" onClick={model.commands.close}>{text('取消')}</button>
      </div>,
      ComposerWidgets: model.draft.visible ? actions.bar : null,
      ComposerMenuActions: <>{review.menu}{actions.menu}</>,
    }} /></PrototypeInterruptions></LiveVoiceComposerAttachment>
    {model.commands.discovery && <Suspense fallback={null}><ComposerDiscovery draft={model.draft} workspacePath={model.workspacePath} onManage={model.commands.manage} onClose={model.commands.closeDiscovery}/></Suspense>}
    <ComposerAttachmentContextMenu menu={model.caps.contextMenu} onClose={model.caps.closeContextMenu} />
    {review.content}
    <PrototypeComposerPredictionOverlay textareaRef={model.draft.textareaRef} controller={model.prediction} dictation={model.dictation.overlay} />
    <PrototypeComposerSelectionToolbar key={`${model.draft.draftScope}:${model.draft.sessionId ?? ''}`} textareaRef={model.draft.textareaRef} value={model.draft.value} setValue={model.draft.setValue} enabled={model.draft.visible && !model.draft.preview && !model.values.blocked && !model.prediction.ghostVisible && !model.dictation.busy} />
    {model.imageEditor.session && <Suspense fallback={null}><PrototypeImageEditor key={`${model.imageEditor.session.attachment.id}:${model.imageEditor.session.initialTool ?? ''}`} session={model.imageEditor.session} draft={model.draft} onCommit={model.imageEditor.commit} onClose={model.imageEditor.close} /></Suspense>}
    {model.previewTarget && !model.imageEditor.session && <Suspense fallback={null}><PrototypeComposerAttachmentPreview target={model.previewTarget} draft={model.draft} imageEditor={model.imageEditor} workspacePath={model.workspacePath} onClose={model.closePreviewTarget} /></Suspense>}
    {model.menu && createPortal(<div ref={model.menuRoot} className="hbs-composer-menu" style={{ '--hbs-composer-menu-width': model.menuMaxWidth } as CSSProperties}>
      <Suspense fallback={null}>
        {model.menu === 'perm' ? <PermissionMenuTemplate values={{ ...model.getPermissionMenu(),
          ...(model.draft.sessionId && { transferLabel: t('image.transfer.manage'), permMenuLink: () => {
            model.close()
            setPermissionsFor(model.draft.sessionId ?? null)
          } }),
        }} /> : null}
        {model.menu === 'model' ? <ModelMenuTemplate values={model.getModelMenu()} slots={{
          FileIcon: slots?.FileIcon ?? fallbackModelMenuIcon,
          ChannelBar: model.channelBar ? <ModelChannelBar {...model.channelBar} /> : null,
          DrilledPage: model.capabilitySettings && !model.capabilitySettings.dock ? <CapabilitySettings {...model.capabilitySettings} /> : model.contextSettings && <ModelContextWindowSettings {...model.contextSettings}
            sessionId={model.draft.sessionId} generating={model.draft.generating}>
            {model.sessionCache && <SessionPromptCache control={model.sessionCache} />}
          </ModelContextWindowSettings>,
          Content: <>{model.emptyModelCatalog && <div style={{ padding: '6px 9px', fontSize: 12 }}>
            <p style={{ color: 'var(--text-tertiary)' }}>{text('还没有可选模型')}</p>
            <a href="#/agent?section=exec" onClick={model.close} style={{ display: 'inline-block', marginTop: 4 }}>{text('管理模型与渠道')} ›</a>
          </div>}
          {model.presetSettings && <div style={{ padding: '6px 9px', fontSize: 12 }}>
            {model.presetSettings.error && <p role="alert" style={{ color: 'var(--danger)' }}>{model.presetSettings.error}</p>}
            <p style={{ color: 'var(--text-tertiary)' }}>{text('切换预设保留当前模型和推理设置，从下一回合生效。')}</p>
            {model.presetSettings.profile && <a href={`#/agent?section=persona&preset=${encodeURIComponent(model.presetSettings.profile.id)}`} onClick={model.close}>{text('管理此预设')} ›</a>}
            <p style={{ color: 'var(--text-tertiary)' }}>{text('编辑共享预设会影响引用它的会话。')}</p>
          </div>}</>,
        }} /> : null}
        {model.menu === 'model' && model.capabilitySettings?.dock && <CapabilitySettings {...model.capabilitySettings} />}
        {model.menu === 'ctx' ? <><ContextEstimateTemplate values={model.getContextMenu()} slots={{ Footer: model.compaction.error &&
          <p role="alert" style={{ color: 'var(--danger)', fontSize: 12, margin: '6px 14px' }}>{model.compaction.error}</p> }} />
          {model.compaction.anchor && <ConfiguredModelPicker anchor={model.compaction.anchor}
            selection={model.compaction.summary ? { provider: model.compaction.summary.apiProvider ?? '', model: model.compaction.summary.model } : undefined}
            compaction={{ routing: model.compaction.routing, reasoning: model.compaction.reasoning, sessionModel: model.draft.currentModel ?? undefined,
              busy: model.compaction.busy, error: model.compaction.error, onReasoning: value => { void model.compaction.setReasoning(value) } }}
            onClose={() => model.compaction.setAnchor(null)} onPick={choice => { void model.compaction.pick(choice) }} />}</> : null}
      </Suspense>
    </div>, document.body)}
  </>
}

export function PrototypeComposer({ slots, ...options }: PrototypeComposerOptions & { slots?: ComposerTemplateSlots }) {
  const model = usePrototypeComposerModel(options)
  return <PrototypeComposerSurface model={model} slots={slots} />
}
