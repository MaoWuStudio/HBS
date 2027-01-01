// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs/promises'
import path from 'node:path'
import { importSecretaryTone,secretaryTone } from '../../services/secretary/secretary-tone-media'
import { subscribeExtensionDecisions } from '../../services/secretary/secretary-extension-events'
import { pluginProposalDatabase } from '../../services/extensions/plugin-proposal-database'
import { subscribeSecretaryIM } from '../../services/secretary/secretary-im'
import { randomUUID } from 'node:crypto'
import { app, dialog, Notification, type BrowserWindow } from 'electron'
import { EXTENSION_CHANNELS, type SecretaryHostEvent } from '@shared/extensions/extensionContracts'
import { WORKBENCH_NOTIFICATION_OPEN_CHANNEL } from '@shared/contracts/workbenchNotifications'
import { SecretaryDesktopCallWindow } from '../../main/secretary-desktop-call'
import { readDesktopCall } from '@shared/secretary/secretaryDesktopCall'
import { loadConfig, loadLocalePreference } from '../../services/config/config-store'
import { inQuietHours, readWorkbenchNotificationPreferences } from '../../services/notifications/workbench-notification-service'
import { installExtensionWorkbenchDomain } from '../../services/extensions/extension-workbench-domain'
import { getExtensionManager } from '../../services/extensions/extension-manager-instance'
import { SecretaryLineOccupiedError, recordSecretaryInvitation, secretaryLineBusy, occupySecretaryLine, releaseSecretaryLine, voiceLineBusy } from '../../services/secretary/secretary-calls'
import { IncomingCallService } from '../../services/secretary/incoming-call-service'
import { liveVoiceSessionManager } from '../../services/voice/live-voice-session-service'
import { subscribeWorkbenchAttention, onWorkbenchDecisionSettled } from '../../services/notifications/workbench-notification-events'
import { shareWithSecretary, secretaryConversationModels, secretaryExtensionRequest, secretaryDecision, bindSecretaryCalls, chiefSession, missedSecretaryCall, secretaryRequest, secretaryStore, subscribeSecretary, subscribeSecretaryBrowserPane, settleSecretaryInvitation } from '../../services/secretary/secretary-runtime'
import { record, required } from '../../services/secretary/secretary-store'
import { getMainTranslator } from '../../i18n/main-locale'
import { liveDocumentSignal } from '../runtime/live-video-grant'
import { acquireBackgroundThrottlingBypass } from '../runtime/window-background-throttling'

interface CallPage {
  contents: Electron.WebContents
  signal: AbortSignal
  invitationId?: string
  mirror?: { id: string; state: ReturnType<typeof readDesktopCall>; release: () => void }
  disconnect(): void
}

export function installSecretaryHandler(window: () => BrowserWindow | null, trayChanged?: () => void) {
  const activeNotifications = new Set<Notification>()
  const deliveries = new Set<Promise<void>>()
  let closing = false
  const send = (event: SecretaryHostEvent) => window()?.webContents.send(EXTENSION_CHANNELS.secretaryEvent, event)
  const desktop = new SecretaryDesktopCallWindow((id,action)=>{
    const win=window()
    if(action==='settings'||action==='reply'||action==='video'){win?.show();win?.focus()}
    send({type:'desktop-action',id,action})
  })
  let page: CallPage | undefined
  function abandonInvitation(id: string) {
    const invite = calls.release(id)
    if (!invite) return
    releaseSecretaryLine(invite.sessionId, id)
    desktop.close(id)
  }
  function observeHost() {
    const contents = window()?.webContents
    if (closing || !contents || contents.isDestroyed()) return
    const signal = liveDocumentSignal(contents)
    if (page?.signal === signal) return page
    page?.disconnect()
    const current: CallPage = {
      contents, signal,
      disconnect() {
        if (page !== current) return
        page = undefined
        signal.removeEventListener('abort', current.disconnect)
        current.mirror?.release()
        if (current.invitationId) abandonInvitation(current.invitationId)
        if (current.mirror && current.mirror.id !== current.invitationId) desktop.close(current.mirror.id)
      },
    }
    page = current
    signal.addEventListener('abort', current.disconnect, { once: true })
    return current
  }
  getExtensionManager().onInstallationsChanged(() => send({type:'settings'}))
  subscribeWorkbenchAttention(event => {
    if (event.kind === 'approval' || event.kind === 'question') secretaryDecision(event.id, event.sessionId, event.kind)
  })
  onWorkbenchDecisionSettled(id => secretaryDecision(id))
  subscribeSecretary(sessionId => { if (sessionId) send({ type: 'report', sessionId }) })
  const prefs = () => readWorkbenchNotificationPreferences(loadConfig(['workbenchNotifications']).workbenchNotifications)
  const calls = new IncomingCallService({
    isBusy: (session,id) => secretaryLineBusy(session,id) || voiceLineBusy(),
    isQuiet: () => inQuietHours(prefs().quietHours, new Date()),
    accept(id) {
      // The popup owns a ringing invitation until a live page takes it.
      const current = observeHost()
      if (!current) return false
      current.invitationId = id
      return true
    },
    changed(invitation) {
      if (invitation.state === 'ringing') {
        occupySecretaryLine(invitation.sessionId,{reason:'user_call',owner:invitation.id,peer:'user'})
        desktop.ring(invitation,accepted=>calls.resolve(invitation.id,accepted?'connected':'declined'))
      } else if (invitation.state !== 'connected') {
        releaseSecretaryLine(invitation.sessionId,invitation.id)
        desktop.close(invitation.id)
      }
      if (invitation.state !== 'ringing') {
        try { settleSecretaryInvitation(invitation.id, invitation.state) }
        catch (error) { console.warn('[Secretary] Call receipt:', error) }
      }
      send({ type:'call',call:invitation })
    },
    message(invitation) {
      recordSecretaryInvitation(invitation.sessionId,invitation.id,invitation.state === 'declined'?'declined':'missed',[invitation.reason,invitation.openingMessage].join('\n'),invitation.startedAt)
      const delivery = missedSecretaryCall(invitation.reason, invitation.openingMessage, invitation.id)
        .catch(error => console.error('[Secretary] Voicemail:', error))
      deliveries.add(delivery)
      void delivery.then(() => deliveries.delete(delivery))
      if (!closing && prefs().system && Notification.isSupported()) {
        const reason = invitation.reason.trim()
        const extra = invitation.openingMessage.trim()
        const body = extra && extra !== reason ? `${reason} — ${extra}` : reason
        const notice = new Notification({ title: getMainTranslator()('electronUi.missedCall', { name: invitation.name }), body, silent: true })
        activeNotifications.add(notice)
        notice.on('click', () => {
          const host = window()
          if (!host || host.isDestroyed()) return
          if (host.isMinimized()) host.restore()
          host.show()
          host.focus()
          host.webContents.send(WORKBENCH_NOTIFICATION_OPEN_CHANNEL, { sessionId: invitation.sessionId })
        })
        notice.once('close', () => activeNotifications.delete(notice))
        notice.once('failed', () => activeNotifications.delete(notice))
        notice.show()
      }
    },
  })
  const unbindCalls = bindSecretaryCalls((reason, openingMessage, urgent) => {
    const sessionId = chiefSession(), profile = secretaryStore().profile()
    const preference = loadLocalePreference()
    const id=randomUUID()
    const result = calls.ring({ startedAt:Date.now(),ringtone:secretaryTone(secretaryStore(),'ringtone'), language: preference === 'system' ? app.getLocale() : preference, id, sessionId, reason, openingMessage, name: profile.nickname, avatar: /^data:image\/(png|jpeg|webp);base64,/u.test(profile.avatar) ? profile.avatar : getExtensionManager().readSecretaryPortrait(profile.avatar) ?? '', voice: profile.voice,
      desktop: true, sound: prefs().sound }, urgent)
    if (result.status === 'busy') recordSecretaryInvitation(sessionId,id,'busy',reason)
    return result
  })
  installExtensionWorkbenchDomain('assistantHubV1', {
    async request(scope, value) {
      if (!record(value)) throw new Error('Invalid assistant hub request')
      const method = required(value.method)
      if (method === 'enqueueExtensionEvent' || method === 'proposeExtensionAction') {
        if (scope.access !== 'read-write') throw new Error('投递事件与提案需读写权限。')
        scope.assertCurrent()
        return secretaryExtensionRequest(scope.installationId,method,value.input)
      }
      if (method === 'memory' || method === 'learning' || method === 'context') {
        if (!scope.bundledSecretary || scope.access !== 'read-write') throw new Error('仅内置秘书管理页可以访问记忆与运行详情。')
        scope.assertCurrent()
        const result = await secretaryRequest(method, value.input, undefined, scope.assertCurrent)
        scope.assertCurrent()
        return result
      }
      if (!scope.bundledSecretary && (method === 'saveMemory' || method === 'dream')) throw new Error('仅内置秘书可访问私人资料。')
      if (method === 'conversationModels') {
        if (!scope.bundledSecretary || scope.access !== 'read-write') throw new Error('仅内置秘书可以管理会话模型。')
        scope.assertCurrent()
        const result = secretaryConversationModels(value.input)
        scope.assertCurrent()
        return result
      }
      if (method==='followUp' || method==='discovery') {
        if(!scope.bundledSecretary || scope.access!=='read-write') throw new Error('仅内置秘书可以管理持续事项或主动发现。')
        scope.assertCurrent()
        const result=await secretaryRequest(method,value.input,undefined,scope.assertCurrent)
        scope.assertCurrent()
        return result
      }
      if (![ 'acknowledgeSleepNotice','intentSuggestions','dryRunIntent','proactiveFeedback','settings','browserCompanion','browserSites','listActivities','clearActivities','listLifecycleSessions','restoreLifecycleSession','deleteLifecycleSession','emptyLifecycleTrash','restoreContributedSpecialist','chapters','searchHistory','socialMessage','contactAction','deleteSticker','setSkill','callContact','capabilityChoices','skillShortcuts','resolveUiArtifact','resolveFileReferences','actOnFileReference','media','played','sendSticker','importSticker','callDetails','readCallLine','resolveHandoff','listThreads','readMessages','sendMessage','stopGeneration','generateAvatar','markRead','setDevice','openBrowser','workAccount','resolveWorkProposal','updateContact','snapshot','activate','removeActivity','newChapter','openChapter','newTopic','saveMemory','updateProfile','enableTray','dream','saveSpecialist','saveTopicConfig','deleteSpecialist','openSpecialist','resetSpecialist','routine'].includes(method)) throw new Error('Unsupported assistant hub method')
      if (!['intentSuggestions','dryRunIntent','settings','listActivities','listLifecycleSessions','chapters','searchHistory','snapshot','listThreads','readMessages','capabilityChoices','skillShortcuts','resolveUiArtifact','resolveFileReferences','actOnFileReference','media','callDetails'].includes(method) && scope.access !== 'read-write' && !(method==='browserCompanion' && record(value.input) && value.input.action==='status') && !(method==='browserSites' && record(value.input) && value.input.action==='inspect_import_sources')) throw new Error('此页面只有读取权限。')
      if ((method === 'setDevice' || method === 'openBrowser' || method === 'workAccount' || method === 'resolveWorkProposal' || method === 'setSkill' || ['saveTopicConfig','deleteSpecialist','saveSpecialist'].includes(method) || method === 'updateProfile' && record(value.input) && ('approvalMode' in value.input || 'diagnosticsEnabled' in value.input || 'enabledSkills' in value.input || 'allowedTools' in value.input || 'mcpServers' in value.input || 'defaultWorkspacePath' in value.input)) && !scope.bundledSecretary) throw new Error('设备控制仅供内置秘书页面使用。')
      if ([ 'routine','intentSuggestions','dryRunIntent','proactiveFeedback','acknowledgeSleepNotice','settings','browserCompanion','browserSites','listActivities','clearActivities','listLifecycleSessions','restoreLifecycleSession','deleteLifecycleSession','emptyLifecycleTrash','restoreContributedSpecialist','chapters','searchHistory','socialMessage','contactAction','deleteSticker','resolveUiArtifact','resolveFileReferences','actOnFileReference','media','callDetails','readCallLine','importSticker','sendSticker','played'].includes(method) && !scope.bundledSecretary) throw new Error('媒体操作仅供内置秘书页面使用。')
      if (method === 'actOnFileReference' && record(value.input) && value.input.action === 'reveal' && scope.access !== 'read-write') throw new Error('定位文件需要读写权限。')
      scope.assertCurrent()
      let result: unknown
      try { result = await secretaryRequest(method, value.input, undefined, scope.assertCurrent, scope.openFileLease) }
      catch(error) {
        if (error instanceof SecretaryLineOccupiedError) send({type:'busy-tone'})
        if(method==='workAccount' || method==='resolveWorkProposal') {
          const {redactWorkValue}=await import('../../services/connections/account-oauth')
          const input=record(value.input)?value.input:{}
          throw new Error(redactWorkValue(error instanceof Error?error.message:String(error),[input.password,input.token,input.clientSecret]))
        }
        throw error
      }
      if (!scope.bundledSecretary && method === 'snapshot' && record(result)) result = { ...result, memory:[] }
      if(['workAccount','resolveWorkProposal','snapshot','readMessages','dryRunIntent','listActivities','routine'].includes(method)) {
        const {redactWorkValue}=await import('../../services/connections/account-oauth')
        result=redactWorkValue(result)
      }
      if (['updateProfile','setDevice','enableTray'].includes(method)) send({ type: 'settings' })
      if (method === 'enableTray' || method === 'setDevice') trayChanged?.()
      return result
    },
    subscribe(scope, listener) {
      const invalidate = () => { if (!scope.signal.aborted) listener({ changed: true }) }
      const releases = [subscribeSecretary(invalidate), subscribeSecretaryIM(event => {
        if (scope.signal.aborted) return
        listener(event)
      }), ...(scope.bundledSecretary ? [subscribeSecretaryBrowserPane(event => {
        if (scope.signal.aborted) return
        listener({ type: 'open-browser-pane', ...event })
      })] : []), getExtensionManager().onInstallationsChanged(invalidate)]
      if (scope.access === 'read-write') releases.push(subscribeExtensionDecisions(pluginProposalDatabase(),scope.installationId,event => {
        if (scope.signal.aborted) return false
        scope.assertCurrent()
        listener(event)
        return true
      }))
      return () => releases.forEach(release => release())
    },
  })
  const intent = async (input: unknown) => {
    if (!record(input)) throw new Error('Invalid secretary intent')
    if(input.action==='share') return shareWithSecretary(input)
    if (input.action === 'settings') {
      const change = input.request
      if (change !== undefined) {
        if (!record(change)) throw new Error('无效的秘书设置。')
        if(change.method==='uploadTone'){
          if(!record(change.input) || (change.input.slot!=='ringback' && change.input.slot!=='ringtone'))throw new Error('无效的铃声类型。')
          const options:Electron.OpenDialogOptions={properties:['openFile'],filters:[{name:getMainTranslator()('electronUi.audioFiles'),extensions:['mp3','wav','ogg','webm']}]}
          const win=window(), choice=win?await dialog.showOpenDialog(win,options):await dialog.showOpenDialog(options)
          const file=choice.filePaths[0]
          if(!choice.canceled && file)importSecretaryTone(secretaryStore(),change.input.slot,await fs.readFile(file),path.extname(file).toLowerCase())
        } else {
          if(change.method!=='setDevice' && change.method!=='updateProfile')throw new Error('无效的秘书设置。')
          await secretaryRequest(change.method,change.input)
        }
        if (change.method === 'setDevice') trayChanged?.()
        send({ type: 'settings' })
      }
      return secretaryRequest('settings', {})
    }
    if (input.action === 'desktop-call') {
      const id=required(input.id)
      if(input.patch===null) {
        desktop.close(id)
        if (page?.mirror?.id === id) {
          page.mirror.release()
          page.mirror = undefined
        }
      } else {
        if(!record(input.patch)) throw new Error('无效的通话显示状态。')
        const current = observeHost()
        if (!current) return false
        const mirror = current.mirror
        const state=readDesktopCall({...(mirror?.id === id ? mirror.state : {}), ...input.patch})
        current.mirror = { id, state, release: mirror?.release ?? acquireBackgroundThrottlingBypass(current.contents) }
        desktop.update(id,state)
      }
      return true
    }
    if (input.action === 'current-call') return calls.snapshot() ?? null
    if (input.action === 'activate') return secretaryRequest('activate', {})
    const id = required(input.id)
    if (input.action === 'release') {
      const invite = calls.release(id)
      if (page?.invitationId === id) page.invitationId = undefined
      if (invite && !liveVoiceSessionManager.hasActiveCall()) releaseSecretaryLine(invite.sessionId, id)
      return null
    }
    if (input.action !== 'accept' && input.action !== 'decline') throw new Error('Invalid call action')
    return calls.resolve(id, input.action === 'accept' ? 'connected' : 'declined')
  }
  async function shutdown() {
    closing = true
    unbindCalls()
    const invite = calls.snapshot()
    try {
      if (invite?.state === 'ringing') calls.resolve(invite.id, 'missed')
    } finally {
      page?.disconnect()
      desktop.close()
      for (const notice of activeNotifications) notice.close()
      await Promise.all(deliveries)
    }
  }
  return Object.assign(intent, { shutdown })
}
