// SPDX-License-Identifier: MPL-2.0
import { renderMessageAttachments, voiceBubble, stickerImage, callBubble } from './rich-media.mjs';
import { el, hub, icon, t, locale, mediaPreviewAccess, request, showError, button } from './view.mjs';
import { mountSender, senderFor } from './speakers.mjs';
import { renderRichMarkdown, hasRichBlockSyntax, isPlainTextParagraphs } from './secretary-markdown.mjs';

function extractSignInUrl(text) {
  if (typeof text !== 'string') return '';
  const match = /https?:\/\/[^\s)）\]】>》"'`]+/iu.exec(text);
  return match ? match[0].replace(/[.,;!?。，；！？]+$/u, '') : '';
}

function markdown(text, { message, thread, handlers }) {
  return renderRichMarkdown(text, {
    sources: message.sources,
    citations: message.citations,
    t,
    cacheKey: thread.sessionId + ':' + message.id,
    onCopy: value => request('assistant-hub:copy', { text: value }),
    onNotice: msg => showError(new Error(msg)),
    onOpenLink: (url, meta) => (
      handlers?.onOpenLink
        ? handlers.onOpenLink(url, Boolean(meta?.preferBuiltin))
        : request('assistant-hub:link', { url })
    ),
    onLinkContextMenu: (anchor, url, event) => handlers?.onLinkContextMenu?.(anchor, url, event),
    onOpenInlineImage: async (dest, alt) => {
      if (!mediaPreviewAccess()) return;
      const name = (alt || 'image').replace(/[\\/:*?"<>|]+/gu, '_') + '.png';
      const item = {
        id: 'md-img:' + (message?.id ?? 'inline'),
        name,
        source: { kind: 'extension-url', url: dest },
        allowAnnotate: mediaPreviewAccess() === 'read-write' && !thread?.archived,
        allowQuote: Boolean(message && !thread?.archived),
      };
      const opened = await request('media-preview:open', { items: [item], initialIndex: 0 });
      if (opened?.sessionId && message && thread) {
        window.dispatchEvent(new CustomEvent('secretary-preview-opened', {
          detail: { sessionId: opened.sessionId, kind: 'message', thread, message, items: [item] },
        }));
      }
    },
    resolveFileReferences: thread?.sessionId && message?.id && !String(message.id).endsWith(':input')
      ? candidates => hub('resolveFileReferences', {
          sessionId: thread.sessionId,
          ...(thread.historyOf ? { historyOf: thread.historyOf } : {}),
          messageId: message.id,
          candidates,
        })
      : undefined,
    onActFileReference: (ref, action, range) => handlers?.onActFileReference?.(message, thread, ref, action, range),
    onFileContextMenu: (anchor, ref, range, event) => handlers?.onFileContextMenu?.(anchor, message, thread, ref, range, event),
    onShowAllSources: sources => handlers?.onShowAllSources?.(sources),
  });
}
const contactTimeFormatters = new Map();
function formatContactTime(date) {
  const loc = locale();
  let fmt = contactTimeFormatters.get(loc);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat(loc, {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false
    });
    contactTimeFormatters.set(loc, fmt);
  }
  return fmt.format(date);
}
export function contactDate(at) {
  const d = new Date(at),
    now = new Date(),
    yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (d.toDateString() === now.toDateString()) return formatContactTime(d);
  if (d.toDateString() === yesterday.toDateString()) return t('昨天', 'Yesterday');
  return String(d.getMonth() + 1).padStart(2, '0') + '/' + String(d.getDate()).padStart(2, '0');
}
export function toolLabel(name) {
  for (const [match,zh,en] of [
    [/web_search|search_news/u,'正在检索资讯…','Searching…'], [/browser|web_fetch/u,'正在浏览网页…','Browsing…'],
    [/command|bash|stdin|task_output/u,'正在检查本机环境…','Checking the system…'], [/computer|desktop/u,'正在操作桌面窗口…','Using the desktop…'],
    [/memory|skills_read/u,'正在查阅记忆…','Checking memory…'], [/schedule|routine/u,'正在安排提醒…','Scheduling…'],
    [/secretary_github|secretary_email|work_accounts/u,'正在核查工作账号…','Checking work accounts…'],
    [/secretary_calendar|secretary_drive/u,'正在查阅日程与文档…','Checking calendar & docs…'],
    [/voice/u,'正在录制语音…','Recording voice…'], [/generate_image/u,'正在生成图片…','Creating an image…'],
    [/deliver_artifact/u,'正在准备交付文件…','Preparing a file…'],
    [/publish_ui/u,'正在构建交互视图…','Building interactive view…'],
    [/specialist/u,'正在协调专职分身…','Coordinating specialists…'],
  ]) if (match.test(name)) return t(zh,en);
  return t('对方正在输入…','Typing…');
}
const segmentCache = new WeakMap();
export function segments(message, habit) {
  habit = message.replyHabit ?? habit;
  const cached = segmentCache.get(message);
  if (cached && cached.habit === habit && cached.text === message.text) return cached.parts;
  let result;
  if (
    !habit
    || habit === 'assistant'
    || message.role !== 'assistant'
    || message.call
    || message.voice
    || message.sticker
    || message.attachments?.length
    || message.uiArtifacts?.length
    || message.delegations?.length
    || message.handoffs?.length
    || message.proposals?.length
    || message.proactiveMeta
    || message.followUp
    || message.sources?.length
    || message.citations?.length
    || hasRichBlockSyntax(message.text)
  ) {
    result = [message.text];
  } else {
    const parts = message.text.trim().split(/\n\s*\n/u);
    result = parts.length >= 2 && parts.length <= 3 && parts.every(part => part.length <= 160 && !part.includes('\n'))
      && isPlainTextParagraphs(message.text, parts.length) ? parts : [message.text];
  }
  segmentCache.set(message, { habit, text: message.text, parts: result });
  return result;
}
function proposalCard(proposal, handlers) {
  const card = el('section', null, 'proposal-card ' + proposal.status);
  card.dataset.proposalId = proposal.id;
  const isCompose = proposal.kind === 'email_compose';
  const isExtension = proposal.kind === 'extension_action' || String(proposal.channel ?? '').startsWith('extension:');
  const extPackage = String(proposal.channel ?? '').startsWith('extension:') ? proposal.channel.slice('extension:'.length) : '';
  const head = el('div', null, 'proposal-head');
  const channelLabel = el('span', null, 'proposal-channel');
  if (proposal.channel === 'github') {
    channelLabel.append(icon('branch', 15), t('专属 GitHub PR', 'GitHub PR'));
  } else if (isExtension) {
    channelLabel.append(icon('layers', 15), extPackage ? t('扩展动作 · ', 'Extension · ') + extPackage : t('扩展待决动作', 'Extension action'));
  } else if (isCompose) {
    const mailTag = proposal.email?.accountLabel || proposal.email?.accountEmail;
    const baseComposeLabel = proposal.status === 'executed'
      ? t('外发新邮件', 'Outbound email')
      : t('新建邮件草稿', 'New email draft');
    channelLabel.append(icon('mail', 15), mailTag ? baseComposeLabel + ' · ' + mailTag : baseComposeLabel);
  } else {
    const mailTag = proposal.email?.accountLabel || proposal.email?.accountEmail;
    channelLabel.append(icon('mail', 15), mailTag ? t('专属工作邮箱', 'Work email') + ' · ' + mailTag : t('专属工作邮箱', 'Work email'));
  }
  const statusText = proposal.status === 'pending'
    ? t('待你确认', 'Pending')
    : proposal.status === 'confirmed'
      ? t('已确认', 'Confirmed')
      : proposal.status === 'executed'
        ? (proposal.decisionMode === 'autonomous' ? t('秘书已代决', 'Auto-decided') : t('已执行', 'Executed'))
        : proposal.status === 'dismissed'
          ? t('已忽略', 'Dismissed')
          : t('执行失败', 'Failed');
  head.append(channelLabel, el('small', statusText, 'proposal-badge'));
  card.append(head);
  if (proposal.github?.htmlUrl) {
    card.append(button(proposal.title, () => request('assistant-hub:link', { url: proposal.github.htmlUrl }), 'proposal-title link'));
  } else {
    card.append(el('strong', proposal.title, 'proposal-title'));
  }
  if (proposal.summary) card.append(el('p', proposal.summary, 'proposal-summary'));

  const draft = proposal.editableDraft;
  if (draft && typeof draft === 'object') {
    const metaLines = [];
    if (draft.to) metaLines.push(t('收件人：', 'To: ') + draft.to);
    if (draft.cc) metaLines.push(t('抄送：', 'CC: ') + draft.cc);
    if (draft.subject) metaLines.push(t('主题：', 'Subject: ') + draft.subject);
    if (metaLines.length) {
      const metaBox = el('div', null, 'proposal-draft-meta');
      for (const line of metaLines) metaBox.append(el('small', line));
      card.append(metaBox);
    }
    if (draft.body) {
      card.append(el('pre', draft.body, 'proposal-draft'));
    } else if (Array.isArray(draft.fields) && draft.fields.length) {
      card.append(el('pre', draft.fields.map(f => f.label + ': ' + f.value).join('\n'), 'proposal-draft'));
    }
  } else {
    const previewText = proposal.channel === 'email' ? proposal.email?.draftBody : proposal.github?.commentBody;
    if (previewText) card.append(el('pre', previewText, 'proposal-draft'));
  }

  const batchCheckboxes = [];
  const readSelectedBatchIds = () => batchCheckboxes.filter(cb => cb.checked).map(cb => cb.dataset.batchItem);
  if (Array.isArray(proposal.batchItems) && proposal.batchItems.length) {
    const initialSet = new Set(
      Array.isArray(proposal.selectedItemIds)
        ? proposal.selectedItemIds
        : proposal.batchItems.filter(it => it.defaultSelected !== false).map(it => it.id)
    );
    const editableBatch = proposal.status === 'pending' || proposal.status === 'failed';
    const batchList = el('div', null, 'proposal-batch-list');
    for (const item of proposal.batchItems) {
      const row = el('label', null, 'proposal-batch-row');
      const cb = el('input');
      cb.type = 'checkbox';
      cb.checked = initialSet.has(item.id);
      cb.disabled = !editableBatch;
      cb.dataset.batchItem = item.id;
      batchCheckboxes.push(cb);
      const textWrap = el('span', null, 'proposal-batch-meta');
      textWrap.append(el('strong', item.label));
      if (item.detail) textWrap.append(el('small', item.detail));
      row.append(cb, textWrap);
      batchList.append(row);
    }
    card.append(batchList);
  }

  if (proposal.requiresScopeUpgrade && (proposal.status === 'pending' || proposal.status === 'failed')) {
    const warnBox = el('div', null, 'proposal-scope-warn');
    warnBox.append(icon('alertTriangle', 14), el('span', t('当前连接仅授予只读权限，发送前需追加发信授权。', 'Current connection is read-only; grant send permission before sending.')));
    if (handlers?.onUpgradeEmailScope) {
      const upBtn = button(t('追加发信授权', 'Grant send scope'), () => handlers.onUpgradeEmailScope(proposal), 'inline-link-btn');
      upBtn.dataset.proposalUpgradeScope = '';
      warnBox.append(upBtn);
    }
    card.append(warnBox);
  }

  if (proposal.outcomeText) card.append(el('small', proposal.outcomeText, 'proposal-outcome'));
  if ((proposal.status === 'pending' || proposal.status === 'failed') && handlers?.onResolveProposal) {
    const bar = el('div', null, 'proposal-actions');
    const batchExtras = () => (batchCheckboxes.length ? { selectedItemIds: readSelectedBatchIds() } : {});
    const runAction = (action, cls = '') => button(action.label, () => handlers.onResolveProposal(proposal, action.id, batchExtras()), cls);
    if (proposal.channel === 'github') {
      for (const item of [
        { id: 'merge', label: t('同意合并', 'Merge') },
        { id: 'approve', label: t('Approve', 'Approve') },
        { id: 'close', label: t('关闭 PR', 'Close PR') },
      ]) {
        bar.append(runAction(item, proposal.recommendedAction === item.id ? 'primary' : ''));
      }
      if (handlers.onEditProposal) {
        bar.append(button(t('留评或修改', 'Comment / Edit'), () => handlers.onEditProposal(proposal)));
      }
      bar.append(runAction({ id: 'dismiss', label: t('忽略', 'Dismiss') }));
    } else if (isCompose) {
      bar.append(runAction({ id: 'confirm', label: proposal.actionLabel || t('确认发送', 'Send email') }, 'primary'));
      if (handlers.onEditProposal) {
        bar.append(button(t('编辑草稿', 'Edit draft'), () => handlers.onEditProposal(proposal, batchCheckboxes.length ? readSelectedBatchIds() : undefined)));
      }
      bar.append(runAction({ id: 'dismiss', label: t('忽略', 'Dismiss') }));
    } else if (isExtension) {
      bar.append(runAction({ id: 'confirm', label: proposal.actionLabel || t('确认执行', 'Confirm') }, 'primary'));
      if ((proposal.editableDraft || proposal.batchItems?.length) && handlers.onEditProposal) {
        bar.append(button(t('编辑草稿', 'Edit draft'), () => handlers.onEditProposal(proposal, batchCheckboxes.length ? readSelectedBatchIds() : undefined)));
      }
      bar.append(runAction({ id: 'dismiss', label: t('忽略', 'Dismiss') }));
    } else {
      const hasReplyDraft = Boolean(proposal.email?.draftBody || proposal.editableDraft?.body);
      if (hasReplyDraft) {
        bar.append(runAction({ id: 'reply', label: t('按草稿回复', 'Send reply') }, 'primary'));
      }
      if (handlers.onEditProposal) {
        bar.append(button(hasReplyDraft ? t('编辑草稿', 'Edit draft') : t('拟信回复', 'Write reply'), () => handlers.onEditProposal(proposal, batchCheckboxes.length ? readSelectedBatchIds() : undefined), !hasReplyDraft && proposal.recommendedAction === 'reply' ? 'primary' : ''));
      }
      bar.append(runAction({ id: 'archive', label: t('归档已读', 'Archive') }, !hasReplyDraft && proposal.recommendedAction === 'archive' ? 'primary' : ''));
      bar.append(runAction({ id: 'dismiss', label: t('忽略', 'Dismiss') }));
    }
    card.append(bar);
  }
  return card;
}
function uiArtifactCard(item, message, thread) {
  const card = el('section', null, 'ui-artifact-card');
  card.dataset.uiArtifact = item.artifactId;
  card.dataset.uiRevision = String(item.revision);
  card.dataset.expanded = 'false';
  const head = el('div', null, 'ui-artifact-head');
  const kindLabel = el('span', null, 'ui-artifact-kind');
  kindLabel.append(
    icon('sliders', 15),
    item.bridgeProtocol === 'mcp-apps' ? t('交互应用', 'Interactive app') : t('交互视图', 'Interactive view'),
  );
  head.append(kindLabel, el('small', 'v' + item.revision, 'ui-artifact-version'));
  card.append(head, el('strong', item.title, 'ui-artifact-title'));
  if (item.summaryText) {
    card.append(el('p', item.summaryText, 'ui-artifact-summary'));
    if (item.summaryText.includes('\n') || item.summaryText.length > 72) {
      const toggleLabel = el('span', t('展开摘要', 'Show summary'));
      const toggle = button('', () => {
        const expanded = card.dataset.expanded !== 'true';
        card.dataset.expanded = String(expanded);
        toggle.setAttribute('aria-expanded', String(expanded));
        toggleLabel.textContent = expanded ? t('收起摘要', 'Hide summary') : t('展开摘要', 'Show summary');
      }, 'ui-artifact-toggle');
      toggle.setAttribute('aria-expanded', 'false');
      toggle.append(toggleLabel, icon('down', 13));
      card.append(toggle);
    }
  }
  const bar = el('div', null, 'ui-artifact-actions');
  const openBtn = button('', () => request('assistant-hub:ui-artifact', {
    sessionId: thread.sessionId,
    ...(thread.historyOf ? { historyOf: thread.historyOf } : {}),
    messageId: message.id,
    artifactId: item.artifactId,
    revision: item.revision,
  }), 'primary');
  openBtn.append(icon('expand', 13), el('span', t('打开交互视图', 'Open interactive view')));
  bar.append(openBtn);
  if (item.canJumpToCodingSession && item.sourceSessionId) {
    const jumpBtn = button('', () => request('assistant-hub:navigate', {
      target: 'coding',
      sessionId: item.sourceSessionId,
    }));
    jumpBtn.append(icon('layers', 13), el('span', t('打开源会话', 'Open source chat')));
    bar.append(jumpBtn);
  }
  card.append(bar);
  return card;
}
export function messageNode(message, thread, handlers) {
  const role = message.call?.direction === 'outgoing' ? 'user' : message.call?.direction === 'incoming' ? 'assistant' : message.role;
  const row = el('article', null, 'message ' + role);
  row.dataset.message = message.id;
  if(message.kind==='system'){row.className='system-message';row.append(el('span',message.text,'bubble'));return row}
  const column = el('div', null, 'message-body'),
    bubble = el('div', null, 'bubble');
  if (message.call) {
    column.classList.add('call-message');
    bubble.append(callBubble(message,thread));
  }
  else if (message.voice) bubble.append(voiceBubble(message,thread.sessionId,thread));
  else if (message.sticker) bubble.append(stickerImage(thread.sessionId,message.sticker));
  else if (message.text) bubble.append(markdown(message.text, { message, thread, handlers }));
  // Only a host-issued reference can add an internal action. Markdown stays ordinary text and links.
  const ref = message.followUp;
  if (role === 'assistant' && ref?.eventId && handlers?.onOpenFollowUp) {
    const link = button(ref.label || t('查看详情', 'View details'), () => handlers.onOpenFollowUp(ref.eventId, link), 'follow-up-link');
    (bubble.lastElementChild?.matches('p') ? bubble.lastElementChild : bubble).append(' ', link);
  }
  if (role === 'assistant' && typeof message.text === 'string' && message.text.trimStart().startsWith('[需登录核验]')) {
    const extractedUrl = extractSignInUrl(message.text);
    const matchedRoutine = handlers?.findSignInRoutine?.(message.text, extractedUrl);
    const targetUrl = extractedUrl || matchedRoutine?.signInRequired?.url || '';
    if (targetUrl || matchedRoutine) {
      const bar = el('div', null, 'signin-actions');
      if (targetUrl) {
        const loginBtn = button('', () => handlers?.onOpenLink?.(targetUrl, true), 'primary');
        loginBtn.append(icon('globe', 13), el('span', t('在右侧浏览器登录', 'Sign in in browser')));
        bar.append(loginBtn);
      }
      if (matchedRoutine && handlers?.onClearRoutineSignIn) {
        const retryBtn = button('', () => handlers.onClearRoutineSignIn(matchedRoutine.id));
        retryBtn.append(icon('refresh', 13), el('span', t('已登录并重跑', 'Signed in · Retry')));
        bar.append(retryBtn);
      }
      bubble.append(bar);
    }
  }
  if (message.attachments?.length) bubble.append(renderMessageAttachments(message, thread));
  for (const item of message.uiArtifacts ?? []) {
    bubble.append(uiArtifactCard(item, message, thread));
  }
  if (message.sticker || message.voice || (!message.text && (message.attachments?.length || message.uiArtifacts?.length) && !message.proposals?.length && !message.proactiveMeta && !message.delegations?.length && !message.handoffs?.length)) bubble.classList.add('media-only');
  for (const entry of message.delegations ?? []) {
    const status = entry.status || 'running';
    const statusLabel = status === 'completed'
      ? t('已完成 · 查看分身对话', 'Completed · View specialist chat')
      : status === 'failed'
        ? t('未完成 · 查看分身对话', 'Failed · View specialist chat')
        : t('执行中 · 查看分身对话', 'Running · View specialist chat');
    const card = button('', () => handlers?.onSelectThread?.(entry.sessionId), 'handoff delegation-card ' + status);
    card.dataset.delegationSession = entry.sessionId;
    card.dataset.delegationStatus = status;
    const label = el('span');
    label.append(el('strong', entry.name), el('small', statusLabel));
    card.append(icon('people', 16), label, icon('chevron', 16));
    bubble.append(card);
  }
  for (const entry of message.handoffs ?? []) {
    const card = button('', () => request('assistant-hub:navigate', { target: 'coding', sessionId: entry.sessionId }), 'handoff');
    const label = el('span');
    label.append(el('strong', entry.title), el('small', [t('打开工程会话', 'Open engineering chat'), entry.workspace].filter(Boolean).join(' · ')));
    card.append(icon('layers'), label, icon('chevron', 16));
    bubble.append(card);
  }
  for (const proposal of message.proposals ?? []) {
    bubble.append(proposalCard(proposal, handlers));
  }
  column.append(bubble);
  const sender = senderFor(message, thread, role);
  if (role === 'user') row.dataset.speaker = sender.senderId;
  else mountSender(row, column, sender, thread, 36);
  row.append(column);
  return row;
}
export function groupCalls(messages) {
  const cards = new Map(),
    result = [];
  for (const msg of messages) {
    if (!msg.call || msg.call.outcome || msg.call.missed) {
      result.push(msg);
      continue;
    }
    let item = cards.get(msg.call.id);
    if (!item) {
      item = {
        ...msg,
        role: 'assistant',
        text: ''
      };
      cards.set(msg.call.id, item);
      result.push(item);
    }
    item.at = Math.max(item.at, msg.at);
    if (msg.text) item.text += (item.text ? '\n' : '') + (msg.role === 'user' ? t('我', 'Me') : t('对方', 'Assistant')) + ' · ' + msg.text;
  }
  return result;
}
