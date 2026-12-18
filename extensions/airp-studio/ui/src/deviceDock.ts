// SPDX-License-Identifier: MPL-2.0
import type { StudioBridge } from './bridge'
import { el, formatTime, openModalDialog, svgIcon } from './dom'
import type {
  DeviceAccessItem,
  DeviceAppId,
  DeviceDockMode,
  ImMessageRow,
  ImThreadRow,
  NoticeRow,
  ProfileData,
  SocialAccountRow,
  SocialPostCard,
  SocialTrendItem,
  WorldMapData,
} from './types'

export interface DeviceDockCallbacks {
  onWorldMutated: () => Promise<void>
  onBindContext?: (kind: 'device', id: string, label: string) => void
  onToast: (message: string) => void
}

function applySkinSheet(skin: string): void {
  const safe = ['ios', 'android', 'windows', 'macos'].includes(skin) ? skin : 'ios'
  let link = document.querySelector('#device-skin') as HTMLLinkElement | null
  if (!link) {
    link = document.createElement('link')
    link.id = 'device-skin'
    link.rel = 'stylesheet'
    document.head.append(link)
  }
  const href = `skins/${safe}.css`
  if (link.getAttribute('href') !== href) link.setAttribute('href', href)
}

export class DeviceDock {
  readonly root: HTMLElement
  private worldId: string | null = null
  private mode: DeviceDockMode = 'minimized'
  private activeApp: DeviceAppId = 'im'
  private devices: DeviceAccessItem[] = []
  private selectedDeviceId: string | null = null
  private threads: ImThreadRow[] = []
  private activeChannelId: string | null = null
  private messages: ImMessageRow[] = []
  private imDraft = ''
  private socialFeed: 'all' | 'public' | 'following' | 'topic' = 'all'
  private socialTopic = ''
  private posts: SocialPostCard[] = []
  private trends: SocialTrendItem[] = []
  private accounts: SocialAccountRow[] = []
  private activeAccountId: string | undefined = undefined
  private expandedPosts = new Set<string>()
  private postDraft = ''
  private postVisibility: 'public' | 'friends' | 'private' = 'public'
  private mapInfo: ({ position?: { node?: string }; nodes?: WorldMapData['nodes']; edges?: WorldMapData['edges'] }) | null = null
  private profileData: ProfileData | null = null
  private notices: NoticeRow[] = []
  private unreachableError: string | null = null

  constructor(
    private readonly bridge: StudioBridge,
    private readonly callbacks: DeviceDockCallbacks,
  ) {
    this.root = el('div', { 'data-role': 'device-dock-host' })
  }

  getMode(): DeviceDockMode {
    return this.mode
  }

  setMode(mode: DeviceDockMode): void {
    this.mode = mode
    this.render()
    if (mode !== 'minimized') void this.loadActiveApp()
  }

  toggleOpen(): void {
    this.setMode(this.mode === 'minimized' ? 'floating' : 'minimized')
  }

  update(worldId: string, devices: DeviceAccessItem[]): void {
    const changedWorld = this.worldId !== worldId
    this.worldId = worldId
    this.devices = devices
    if (changedWorld) {
      this.activeChannelId = null
      this.messages = []
      this.threads = []
      this.posts = []
      this.trends = []
      this.expandedPosts.clear()
      this.activeAccountId = undefined
      this.unreachableError = null
    }
    const existing = devices.find(d => d.id === this.selectedDeviceId)
    const reachable = devices.find(d => d.access === 'carried') ?? devices.find(d => d.access === 'nearby')
    this.selectedDeviceId = existing?.id ?? reachable?.id ?? devices[0]?.id ?? null
    const cur = this.currentDevice()
    if (cur) applySkinSheet(cur.osSkin)
    this.render()
    if (this.mode !== 'minimized') {
      void this.loadActiveApp()
    }
  }

  private currentDevice(): DeviceAccessItem | null {
    return this.devices.find(d => d.id === this.selectedDeviceId) ?? this.devices[0] ?? null
  }

  private async loadActiveApp(): Promise<void> {
    if (!this.worldId) return
    const dev = this.currentDevice()
    if (!dev) {
      this.unreachableError = '当前世界未配置可使用的电子设备。'
      this.render()
      return
    }
    if (dev.access === 'unreachable' || dev.network === 'offline' || !dev.powerOn || dev.battery <= 0) {
      this.unreachableError = dev.access === 'unreachable'
        ? (dev.placedAtName ? `「${dev.name}」留在「${dev.placedAtName}」，当前不在手边。` : `「${dev.name}」当前不在手边或已关机。`)
        : `「${dev.name}」当前处于离线状态。`
      this.render()
      return
    }
    this.unreachableError = null
    const worldId = this.worldId
    const deviceId = dev.id
    try {
      if (this.activeApp === 'im') {
        const list = await this.bridge.device<ImThreadRow[]>('im.listThreads', worldId, { deviceId })
        this.threads = Array.isArray(list) ? list : []
        if (!this.activeChannelId || !this.threads.some(t => t.id === this.activeChannelId)) {
          this.activeChannelId = this.threads[0]?.id ?? null
        }
        if (this.activeChannelId) {
          const msgs = await this.bridge.device<ImMessageRow[]>('im.read', worldId, { deviceId, channelId: this.activeChannelId, limit: 40 })
          this.messages = Array.isArray(msgs) ? msgs : []
        } else {
          this.messages = []
        }
      } else if (this.activeApp === 'social') {
        const [posts, trends, accounts] = await Promise.all([
          this.bridge.device<SocialPostCard[]>('social.listPosts', worldId, {
            deviceId,
            feed: this.socialFeed,
            ...(this.socialFeed === 'topic' && this.socialTopic ? { topicTag: this.socialTopic } : {}),
            ...(this.activeAccountId ? { asAccountId: this.activeAccountId } : {}),
          }),
          this.bridge.device<SocialTrendItem[]>('social.trends', worldId, {
            deviceId,
            limit: 10,
            ...(this.activeAccountId ? { asAccountId: this.activeAccountId } : {}),
          }),
          this.bridge.device<SocialAccountRow[]>('social.listAccounts', worldId, { deviceId }),
        ])
        this.posts = Array.isArray(posts) ? posts : []
        this.trends = Array.isArray(trends) ? trends : []
        this.accounts = Array.isArray(accounts) ? accounts : []
      } else if (this.activeApp === 'map') {
        this.mapInfo = await this.bridge.device('map.open', worldId, { deviceId })
      } else {
        const [prof, notices] = await Promise.all([
          this.bridge.device<ProfileData>('profile.get', worldId, { deviceId }),
          this.bridge.device<NoticeRow[]>('life.notifications', worldId, { deviceId }),
        ])
        this.profileData = prof
        this.notices = Array.isArray(notices) ? notices : []
      }
      if (this.worldId === worldId) this.render()
    } catch (err) {
      this.unreachableError = err instanceof Error ? err.message : '设备操作不可用。'
      this.render()
    }
  }

  private renderImApp(dev: DeviceAccessItem): HTMLElement {
    const wrap = el('div', { style: 'display:flex;flex-direction:column;gap:8px;' })
    if (!this.worldId) return wrap
    const worldId = this.worldId

    const threadRow = el('div', { style: 'display:flex;gap:5px;flex-wrap:wrap;' })
    for (const th of this.threads) {
      const btn = el(
        'button',
        {
          type: 'button',
          className: th.id === this.activeChannelId ? 'btn btn-soft btn-xs' : 'btn btn-secondary btn-xs',
        },
        th.name,
        th.unread > 0 ? el('span', { className: 'pill pill-accent', style: 'height:16px;padding:0 5px;font-size:10px;' }, String(th.unread)) : null,
      )
      btn.onclick = () => {
        this.activeChannelId = th.id
        void this.loadActiveApp()
      }
      threadRow.append(btn)
    }

    const newDmBtn = el('button', { type: 'button', className: 'btn btn-ghost btn-xs' }, svgIcon('plus', 11), '新对话')
    newDmBtn.onclick = () => {
      const targetInp = el('input', { className: 'field-input', placeholder: '输入联系人句柄或 ID（例如 lin / qiao）' })
      const cancel = el('button', { type: 'button', className: 'btn btn-ghost' }, '取消')
      const ok = el('button', { type: 'button', className: 'btn btn-primary' }, '发起私聊')
      const dlg = openModalDialog({
        title: '发起私聊',
        body: [el('label', { className: 'field-label' }, '目标联系人', targetInp)],
        actions: [cancel, ok],
      })
      cancel.onclick = () => dlg.close()
      ok.onclick = async () => {
        const target = targetInp.value.trim()
        if (!target) return
        try {
          const ch = await this.bridge.device<{ id: string }>('im.openDm', worldId, { deviceId: dev.id, target })
          this.activeChannelId = ch.id
          dlg.close()
          await this.loadActiveApp()
        } catch (err) {
          this.callbacks.onToast(err instanceof Error ? err.message : '无法发起对话。')
        }
      }
    }
    threadRow.append(newDmBtn)
    wrap.append(threadRow)

    const activeThread = this.threads.find(t => t.id === this.activeChannelId)
    if (!activeThread) {
      wrap.append(el('div', { className: 'device-card muted', style: 'font-size:12px;' }, '当前设备尚无聊天会话，点击「新对话」联系好友或群组成员。'))
      return wrap
    }

    const msgBox = el('div', { className: 'device-card', style: 'gap:7px;max-height:240px;overflow-y:auto;' })
    if (!this.messages.length) {
      msgBox.append(el('div', { className: 'muted', style: 'font-size:11.5px;' }, `「${activeThread.name}」暂无消息记录。`))
    } else {
      for (const m of this.messages) {
        const isMine = m.actor === 'self'
        const recallBtn = isMine && !m.recalled
          ? el('button', { type: 'button', className: 'btn btn-ghost btn-xs', style: 'height:18px;font-size:10px;padding:0 5px;' }, '撤回')
          : null
        if (recallBtn) {
          recallBtn.onclick = async () => {
            await this.bridge.device('im.recall', worldId, { deviceId: dev.id, channelId: activeThread.id, seq: m.seq })
            await this.loadActiveApp()
          }
        }
        const text = m.recalled
          ? '（已撤回一条消息）'
          : m.kind === 'location'
            ? `位置共享：${String(m.payload?.label ?? m.payload?.node ?? '')}`
            : (m.body ?? '')
        msgBox.append(
          el('div', { className: isMine ? 'im-bubble is-mine' : 'im-bubble' },
            el('div', { style: 'display:flex;align-items:center;justify-content:space-between;gap:6px;font-size:10.5px;color:var(--text-tertiary);margin-bottom:2px;' },
              el('span', null, m.actor),
              recallBtn,
            ),
            el('div', null, text),
          ),
        )
      }
    }

    const input = el('input', { className: 'field-input', value: this.imDraft, placeholder: `发送消息到 ${activeThread.name}…`, 'aria-label': '消息输入' })
    input.oninput = () => { this.imDraft = input.value }
    const sendNow = async () => {
      const text = this.imDraft.trim()
      if (!text) return
      this.imDraft = ''
      await this.bridge.device('im.send', worldId, { deviceId: dev.id, channelId: activeThread.id, text })
      await this.loadActiveApp()
      await this.callbacks.onWorldMutated()
    }
    input.onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); void sendNow() } }

    const locBtn = el('button', { type: 'button', className: 'btn btn-secondary btn-xs', title: '发送当前位置', 'aria-label': '发送当前位置' }, svgIcon('mapPin', 12))
    locBtn.onclick = async () => {
      await this.bridge.device('im.sendLocation', worldId, { deviceId: dev.id, channelId: activeThread.id })
      this.callbacks.onToast('已在聊天中发送当前位置。')
      await this.loadActiveApp()
    }
    const sendBtn = el('button', { type: 'button', className: 'btn btn-primary btn-xs' }, svgIcon('send', 12), '发送')
    sendBtn.onclick = () => void sendNow()

    wrap.append(msgBox, el('div', { style: 'display:flex;gap:6px;align-items:center;' }, input, locBtn, sendBtn))
    return wrap
  }

  private renderSocialApp(dev: DeviceAccessItem): HTMLElement {
    const wrap = el('div', { style: 'display:flex;flex-direction:column;gap:8px;' })
    if (!this.worldId) return wrap
    const worldId = this.worldId

    // Feed selector + Alt account switcher
    const feedSeg = el('div', { className: 'seg-group' })
    for (const [id, label] of [['all', '全部'], ['public', '公开'], ['following', '关注']] as const) {
      const b = el('button', { type: 'button', className: 'seg-btn', style: 'font-size:11px;padding:0 7px;', 'aria-pressed': String(this.socialFeed === id) }, label)
      b.onclick = () => { this.socialFeed = id; this.socialTopic = ''; void this.loadActiveApp() }
      feedSeg.append(b)
    }

    const acctSelect = el('select', { className: 'field-select', style: 'width:auto;height:26px;padding:0 6px;font-size:11px;', 'aria-label': '发帖账号' })
    for (const a of this.accounts) {
      const opt = el('option', { value: a.id }, `${a.nickname}`)
      if ((this.activeAccountId ?? this.accounts[0]?.id) === a.id) opt.selected = true
      acctSelect.append(opt)
    }
    acctSelect.onchange = () => { this.activeAccountId = acctSelect.value; void this.loadActiveApp() }
    wrap.append(el('div', { style: 'display:flex;align-items:center;justify-content:space-between;gap:6px;flex-wrap:wrap;' }, feedSeg, this.accounts.length ? acctSelect : null))

    // 24h Trending Topics (#hashtag)
    if (this.trends.length) {
      const trendRow = el('div', { style: 'display:flex;gap:5px;flex-wrap:wrap;' })
      for (const t of this.trends.slice(0, 6)) {
        const active = this.socialFeed === 'topic' && this.socialTopic === t.tag
        const chip = el(
          'button',
          { type: 'button', className: active ? 'pill pill-accent' : 'pill' },
          svgIcon('hash', 10),
          `${t.tag}`,
          t.badge === 'boiling' ? el('strong', null, '沸') : t.badge === 'hot' ? el('strong', null, '热') : null,
        )
        chip.onclick = () => {
          this.socialFeed = 'topic'
          this.socialTopic = t.tag
          void this.loadActiveApp()
        }
        trendRow.append(chip)
      }
      wrap.append(trendRow)
    }

    // Composer
    const draft = el('textarea', { className: 'field-textarea', rows: 2, placeholder: '分享动态，使用 #话题# 自动计入 24h 趋势…', style: 'min-height:48px;font-size:12px;' })
    draft.value = this.postDraft
    draft.oninput = () => { this.postDraft = draft.value }
    const visSel = el('select', { className: 'field-select', style: 'width:auto;height:24px;padding:0 6px;font-size:11px;', 'aria-label': '可见范围' })
    for (const [v, l] of [['public', '公开'], ['friends', '仅好友'], ['private', '仅自己']] as const) {
      const o = el('option', { value: v }, l)
      if (this.postVisibility === v) o.selected = true
      visSel.append(o)
    }
    visSel.onchange = () => { this.postVisibility = visSel.value as 'public' | 'friends' | 'private' }
    const postBtn = el('button', { type: 'button', className: 'btn btn-primary btn-xs' }, '发布')
    postBtn.onclick = async () => {
      const text = this.postDraft.trim()
      if (!text) return
      this.postDraft = ''
      await this.bridge.device('social.post', worldId, {
        deviceId: dev.id,
        text,
        visibility: this.postVisibility,
        ...(this.activeAccountId ? { asAccountId: this.activeAccountId } : {}),
      })
      await this.loadActiveApp()
      await this.callbacks.onWorldMutated()
    }
    wrap.append(
      el('div', { className: 'device-card' },
        draft,
        el('div', { style: 'display:flex;align-items:center;justify-content:space-between;' }, visSel, postBtn),
      ),
    )

    // Posts list with long-post fold & >3 comments fold + thread modal
    if (!this.posts.length) {
      wrap.append(el('div', { className: 'device-card muted', style: 'font-size:12px;' }, '当前信息流暂无动态。'))
    } else {
      for (const p of this.posts) {
        const expanded = this.expandedPosts.has(p.id)
        const shownText = p.isLongText && !expanded ? `${p.excerptText}…` : p.text
        const foldBtn = p.isLongText
          ? el('button', { type: 'button', className: 'btn btn-ghost btn-xs', style: 'align-self:flex-start;color:var(--accent);padding:0;' }, expanded ? '收起长文' : '展开全文')
          : null
        if (foldBtn) {
          foldBtn.onclick = () => {
            if (expanded) this.expandedPosts.delete(p.id)
            else this.expandedPosts.add(p.id)
            this.render()
          }
        }

        const likeBtn = el('button', { type: 'button', className: 'btn btn-ghost btn-xs', style: p.liked ? 'color:var(--accent);' : undefined }, svgIcon('heart', 12, p.liked), String(p.likes))
        likeBtn.onclick = async () => {
          await this.bridge.device('social.like', worldId, { deviceId: dev.id, postId: p.id, ...(this.activeAccountId ? { asAccountId: this.activeAccountId } : {}) })
          await this.loadActiveApp()
        }
        const markBtn = el('button', { type: 'button', className: 'btn btn-ghost btn-xs', style: p.bookmarked ? 'color:var(--warning);' : undefined }, svgIcon('bookmark', 12, p.bookmarked), String(p.bookmarks))
        markBtn.onclick = async () => {
          await this.bridge.device('social.bookmark', worldId, { deviceId: dev.id, postId: p.id, ...(this.activeAccountId ? { asAccountId: this.activeAccountId } : {}) })
          await this.loadActiveApp()
        }
        const threadBtn = el('button', { type: 'button', className: 'btn btn-ghost btn-xs' }, svgIcon('message', 12), String(p.commentTotalCount))
        threadBtn.onclick = () => void this.openPostThreadDialog(dev, p.id)

        const previewList = p.previewComments.length
          ? el('div', { style: 'border-top:1px solid var(--border-subtle);padding-top:6px;display:flex;flex-direction:column;gap:4px;' },
              ...p.previewComments.map(c => el('div', { style: 'font-size:11.5px;color:var(--text-secondary);' }, el('strong', null, `${c.authorName}：`), c.text)),
              p.commentTotalCount > 3
                ? el('button', {
                    type: 'button',
                    className: 'btn btn-ghost btn-xs',
                    style: 'align-self:flex-start;color:var(--accent);padding:0;',
                  }, `查看全部 ${p.commentTotalCount} 条评论`)
                : null,
            )
          : null
        const moreCommentsBtn = previewList?.querySelector('button')
        if (moreCommentsBtn) moreCommentsBtn.onclick = () => void this.openPostThreadDialog(dev, p.id)

        wrap.append(
          el('article', { className: 'social-post' },
            el('div', { style: 'display:flex;align-items:center;justify-content:space-between;font-size:11.5px;' },
              el('strong', null, p.account?.nickname ?? p.author),
              el('span', { className: 'muted' }, formatTime(p.at)),
            ),
            el('div', { className: 'social-post-text' }, shownText),
            foldBtn,
            el('div', { style: 'display:flex;align-items:center;gap:6px;' }, likeBtn, markBtn, threadBtn),
            previewList,
          ),
        )
      }
    }
    return wrap
  }

  private async openPostThreadDialog(dev: DeviceAccessItem, postId: string): Promise<void> {
    if (!this.worldId) return
    const worldId = this.worldId
    const res = await this.bridge.device<{ post: SocialPostCard; comments: SocialPostCard['previewComments'] }>('social.getPostThread', worldId, {
      deviceId: dev.id,
      postId,
      limit: 30,
      offset: 0,
      ...(this.activeAccountId ? { asAccountId: this.activeAccountId } : {}),
    })
    const replyInp = el('input', { className: 'field-input', placeholder: '写下评论…' })
    const sendBtn = el('button', { type: 'button', className: 'btn btn-primary btn-sm' }, '回复')
    const closeBtn = el('button', { type: 'button', className: 'btn btn-ghost' }, '关闭')
    const list = el('div', { style: 'display:flex;flex-direction:column;gap:6px;' },
      ...res.comments.map(c =>
        el('div', { className: 'list-row', style: 'flex-direction:column;align-items:stretch;gap:3px;' },
          el('div', { style: 'font-size:11.5px;display:flex;justify-content:space-between;' },
            el('strong', null, c.replyToAuthorName ? `${c.authorName} 回复 ${c.replyToAuthorName}` : c.authorName),
            el('span', { className: 'muted' }, formatTime(c.at)),
          ),
          el('div', { style: 'font-size:12.5px;' }, c.text),
        ),
      ),
    )
    const dlg = openModalDialog({
      title: `动态评论（${res.comments.length}）`,
      body: [
        el('div', { className: 'device-card' }, el('strong', null, res.post.account?.nickname ?? res.post.author), el('div', { className: 'social-post-text' }, res.post.text)),
        list,
        el('div', { style: 'display:flex;gap:8px;' }, replyInp, sendBtn),
      ],
      actions: [closeBtn],
    })
    closeBtn.onclick = () => dlg.close()
    sendBtn.onclick = async () => {
      const text = replyInp.value.trim()
      if (!text) return
      await this.bridge.device('social.comment', worldId, {
        deviceId: dev.id,
        postId,
        text,
        ...(this.activeAccountId ? { asAccountId: this.activeAccountId } : {}),
      })
      dlg.close()
      await this.loadActiveApp()
    }
  }

  private renderMapApp(dev: DeviceAccessItem): HTMLElement {
    const wrap = el('div', { style: 'display:flex;flex-direction:column;gap:8px;' })
    if (!this.worldId) return wrap
    const worldId = this.worldId
    const nodes = this.mapInfo?.nodes ?? []
    const currentNode = this.mapInfo?.position?.node ?? ''

    const recipientInp = el('input', { className: 'field-input', placeholder: '共享给角色 ID（如 lin）', style: 'height:26px;font-size:11.5px;' })
    const shareOnce = el('button', { type: 'button', className: 'btn btn-secondary btn-xs' }, '发送位置')
    shareOnce.onclick = async () => {
      const recipient = recipientInp.value.trim()
      if (!recipient) return
      await this.bridge.device('profile.shareLocation', worldId, { deviceId: dev.id, recipient, mode: 'send_location' })
      this.callbacks.onToast(`已向 ${recipient} 发送一次当前位置。`)
    }
    const sharePersist = el('button', { type: 'button', className: 'btn btn-soft btn-xs' }, '持续共享')
    sharePersist.onclick = async () => {
      const recipient = recipientInp.value.trim()
      if (!recipient) return
      await this.bridge.device('profile.shareLocation', worldId, { deviceId: dev.id, recipient, mode: 'voluntary_persistent' })
      this.callbacks.onToast(`已开启对 ${recipient} 的持续位置共享。`)
    }

    wrap.append(
      el('div', { className: 'device-card' },
        el('div', { style: 'font-size:12px;font-weight:600;' }, '定位与位置共享'),
        el('div', { className: 'muted', style: 'font-size:11.5px;' }, `当前位置节点：${nodes.find(n => n.id === currentNode)?.name ?? (currentNode || '未知')}`),
        el('div', { style: 'display:flex;gap:6px;align-items:center;' }, recipientInp, shareOnce, sharePersist),
      ),
    )

    const nodeList = el('div', { className: 'device-card' }, el('div', { style: 'font-size:12px;font-weight:600;' }, '附近可达地点'))
    for (const n of nodes.slice(0, 8)) {
      const goBtn = el('button', { type: 'button', className: 'btn btn-ghost btn-xs' }, n.id === currentNode ? '当前位置' : '规划前往')
      goBtn.disabled = n.id === currentNode
      goBtn.onclick = async () => {
        await this.bridge.stage('move', worldId, { destination: n.id })
        this.callbacks.onToast(`已出发前往「${n.name}」。`)
        await this.callbacks.onWorldMutated()
      }
      nodeList.append(
        el('div', { style: 'display:flex;align-items:center;justify-content:space-between;gap:6px;font-size:12px;' },
          el('span', null, `${n.name} (L${n.level})`),
          goBtn,
        ),
      )
    }
    wrap.append(nodeList)
    return wrap
  }

  private renderLifeApp(dev: DeviceAccessItem): HTMLElement {
    const wrap = el('div', { style: 'display:flex;flex-direction:column;gap:8px;' })
    if (!this.worldId) return wrap
    const worldId = this.worldId

    const skinSeg = el('div', { className: 'seg-group' })
    for (const sk of ['ios', 'android', 'windows', 'macos'] as const) {
      const b = el('button', { type: 'button', className: 'seg-btn', style: 'font-size:11px;padding:0 7px;', 'aria-pressed': String(dev.osSkin === sk) }, sk.toUpperCase())
      b.onclick = async () => {
        await this.bridge.device('configureDevice', worldId, { deviceId: dev.id, osSkin: sk })
        applySkinSheet(sk)
        this.callbacks.onToast(`设备外壳已切换为 ${sk.toUpperCase()}。`)
        await this.callbacks.onWorldMutated()
      }
      skinSeg.append(b)
    }

    const netSeg = el('div', { className: 'seg-group' })
    for (const net of ['5G', 'Wi-Fi', 'offline'] as const) {
      const b = el('button', { type: 'button', className: 'seg-btn', style: 'font-size:11px;padding:0 7px;', 'aria-pressed': String(dev.network === net) }, net === 'offline' ? '离线' : net)
      b.onclick = async () => {
        await this.bridge.device('configureDevice', worldId, { deviceId: dev.id, network: net })
        await this.callbacks.onWorldMutated()
      }
      netSeg.append(b)
    }

    const nickInp = el('input', { className: 'field-input', value: this.profileData?.nickname ?? '', placeholder: '昵称' })
    const sigInp = el('input', { className: 'field-input', value: this.profileData?.signature ?? '', placeholder: '个性签名' })
    const saveProfBtn = el('button', { type: 'button', className: 'btn btn-primary btn-xs' }, '保存资料')
    saveProfBtn.onclick = async () => {
      await this.bridge.device('profile.update', worldId, {
        deviceId: dev.id,
        patch: {
          ...(nickInp.value.trim() ? { nickname: nickInp.value.trim() } : {}),
          signature: sigInp.value.trim(),
        },
      })
      this.callbacks.onToast('个人资料已更新。')
      await this.loadActiveApp()
    }

    wrap.append(
      el('div', { className: 'device-card' },
        el('div', { style: 'font-size:12px;font-weight:600;' }, '系统外壳与网络'),
        skinSeg,
        netSeg,
      ),
      el('div', { className: 'device-card' },
        el('div', { style: 'font-size:12px;font-weight:600;' }, '角色个人名片'),
        nickInp,
        sigInp,
        el('div', { style: 'display:flex;justify-content:flex-end;' }, saveProfBtn),
      ),
      el('div', { className: 'device-card' },
        el('div', { style: 'font-size:12px;font-weight:600;' }, `近期通知（${this.notices.length}）`),
        ...(this.notices.length
          ? this.notices.slice(0, 5).map(n => el('div', { style: 'font-size:11.5px;color:var(--text-secondary);' }, `${n.detail} · ${formatTime(n.at)}`))
          : [el('div', { className: 'muted', style: 'font-size:11.5px;' }, '暂无新通知。')]),
      ),
    )
    return wrap
  }

  render(): void {
    if (this.devices.length === 0 || this.mode === 'minimized') {
      this.root.hidden = true
      this.root.className = ''
      this.root.replaceChildren()
      return
    }

    this.root.hidden = false
    this.root.className = this.mode === 'floating' ? 'device-dock-floating device-shell' : 'device-dock-panel'
    const dev = this.currentDevice()
    const skin = dev?.osSkin && ['ios', 'android', 'windows', 'macos'].includes(dev.osSkin) ? dev.osSkin : 'ios'
    this.root.dataset.osSkin = skin

    const frame = el('section', { className: 'device-frame', 'data-os-skin': skin, 'aria-label': '随身设备模拟壳' })

    // Top Device Status & Switch Bar
    const devSelect = el('select', { className: 'field-select', style: 'width:auto;height:22px;padding:0 6px;font-size:11px;', 'aria-label': '切换随身设备' })
    for (const d of this.devices) {
      const accessTag = d.access === 'carried' ? '随身' : d.access === 'nearby' ? '附近' : '未携带'
      const opt = el('option', { value: d.id }, `${d.name} (${accessTag})`)
      if (d.id === dev?.id) opt.selected = true
      devSelect.append(opt)
    }
    devSelect.onchange = () => {
      this.selectedDeviceId = devSelect.value
      const next = this.currentDevice()
      if (next) applySkinSheet(next.osSkin)
      void this.loadActiveApp()
    }

    const dockToggleBtn = el(
      'button',
      { type: 'button', className: 'btn btn-icon', style: 'width:22px;height:22px;', title: this.mode === 'floating' ? '停靠到右侧分屏' : '转为悬浮窗', 'aria-label': this.mode === 'floating' ? '停靠到右侧' : '悬浮显示' },
      svgIcon('split', 12),
    )
    dockToggleBtn.onclick = () => this.setMode(this.mode === 'floating' ? 'docked' : 'floating')

    const bindBtn = dev && this.callbacks.onBindContext
      ? el('button', { type: 'button', className: 'btn btn-icon', style: 'width:22px;height:22px;', title: '绑定设备界面到 Agent 会话', 'aria-label': '绑定设备到会话' }, svgIcon('edit', 12))
      : null
    if (bindBtn && dev) {
      bindBtn.onclick = () => this.callbacks.onBindContext?.('device', dev.id, `${dev.name} (${this.activeApp.toUpperCase()})`)
    }

    const minBtn = el('button', { type: 'button', className: 'btn btn-icon', style: 'width:22px;height:22px;', title: '收起为胶囊', 'aria-label': '收起设备' }, svgIcon('close', 12))
    minBtn.onclick = () => this.setMode('minimized')

    const chromeBar = el(
      'div',
      { className: 'device-chrome-bar' },
      this.devices.length ? devSelect : el('span', { style: 'font-weight:500;' }, '随身设备'),
      el('div', { style: 'display:flex;align-items:center;gap:4px;' },
        dev ? el('span', { className: 'mono muted', style: 'font-size:10.5px;' }, `${dev.network} · ${dev.battery}%`) : null,
        bindBtn,
        dockToggleBtn,
        minBtn,
      ),
    )

    // Physical Reachability Bar (Pick up / Place at current node)
    let physBar: HTMLElement | null = null
    if (dev && this.worldId && dev.access !== 'unreachable') {
      const worldId = this.worldId
      const physBtn = el('button', { type: 'button', className: 'btn btn-ghost btn-xs', style: 'font-size:11px;' },
        dev.access === 'carried' ? '放置于当前地点' : '拿起随身携带',
      )
      physBtn.onclick = async () => {
        const action = dev.access === 'carried' ? 'placeDeviceAtCurrentNode' : 'pickUpDevice'
        await this.bridge.device(action, worldId, { deviceId: dev.id })
        this.callbacks.onToast(dev.access === 'carried' ? `已将「${dev.name}」放在当前地点。` : `已随身拿起「${dev.name}」。`)
        await this.callbacks.onWorldMutated()
      }
      physBar = el('div', { style: 'display:flex;align-items:center;justify-content:space-between;padding:4px 10px;border-bottom:1px solid var(--border-subtle);font-size:11px;' },
        el('span', { className: 'muted' }, dev.access === 'carried' ? '状态：随身携带' : `状态：放置在手边 (${dev.placedAtName ?? '当前位置'})`),
        physBtn,
      )
    }

    // 4 Micro-App Switcher Bar
    const appBar = el('div', { className: 'device-app-bar', role: 'tablist', 'aria-label': '随身设备应用' })
    const apps: Array<{ id: DeviceAppId; label: string; icon: 'message' | 'hash' | 'map' | 'settings' }> = [
      { id: 'im', label: '通讯', icon: 'message' },
      { id: 'social', label: '动态', icon: 'hash' },
      { id: 'map', label: '地图', icon: 'map' },
      { id: 'life', label: '生活', icon: 'settings' },
    ]
    for (const a of apps) {
      const btn = el(
        'button',
        { type: 'button', className: 'device-app-tab', role: 'tab', 'aria-selected': String(this.activeApp === a.id) },
        svgIcon(a.icon, 12),
        a.label,
      )
      btn.onclick = () => {
        this.activeApp = a.id
        this.render()
        void this.loadActiveApp()
      }
      appBar.append(btn)
    }

    const body = el('div', { className: 'device-body' })
    if (!dev) {
      body.append(el('div', { className: 'empty-state', style: 'padding:28px 12px;' },
        svgIcon('smartphone', 22),
        el('div', { className: 'card-title', style: 'font-size:13px;' }, '零设备世界'),
        el('div', { style: 'font-size:11.5px;' }, '当前世界未配置随身电子设备，适合纯面对面叙事与空间探索。'),
      ))
    } else if (this.unreachableError) {
      body.append(el('div', { className: 'device-card' },
        el('div', { style: 'font-weight:600;color:var(--warning);font-size:12.5px;' }, '设备当前不可达'),
        el('div', { style: 'font-size:12px;color:var(--text-secondary);line-height:1.6;' }, this.unreachableError),
        dev.access === 'nearby' && this.worldId
          ? (() => {
              const btn = el('button', { type: 'button', className: 'btn btn-soft btn-xs' }, '开启 Wi-Fi 并重连')
              btn.onclick = async () => {
                await this.bridge.device('configureDevice', this.worldId!, { deviceId: dev.id, network: 'Wi-Fi', powerOn: true })
                await this.callbacks.onWorldMutated()
              }
              return btn
            })()
          : null,
      ))
    } else if (this.activeApp === 'im') {
      body.append(this.renderImApp(dev))
    } else if (this.activeApp === 'social') {
      body.append(this.renderSocialApp(dev))
    } else if (this.activeApp === 'map') {
      body.append(this.renderMapApp(dev))
    } else {
      body.append(this.renderLifeApp(dev))
    }

    frame.append(chromeBar, physBar ?? el('span', { hidden: true }), appBar, body)
    this.root.replaceChildren(frame)
  }
}
