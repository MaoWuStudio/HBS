// SPDX-License-Identifier: MPL-2.0
import { dialog } from './forms.mjs';
import { button, el, locale, showError, t } from './view.mjs';

export const editor = document.querySelector('#editor');

export function page(title, replace = false) {
  const d = dialog(title, replace ? 'refresh' : false);
  d.heading.backOnCancel = true;
  editor.scrollTop = 0;
  editor.classList.add('follow-up-page');
  d.heading.querySelector('button')?.focus();
  d.current = () => editor.open && d.heading.isConnected;
  d.hint = text => editor.append(el('p', text, 'routine-meta'));
  d.watch = read => {
    const initial = JSON.stringify(read());
    d.heading.hasEdits = () => JSON.stringify(read()) !== initial;
  };
  d.onResume = callback => d.heading.addEventListener('resume', () => Promise.resolve().then(callback).catch(showError));
  d.submit = (label, action, cls = 'primary') => {
    const submit = button(label, async () => {
      if (d.heading.hasAttribute('aria-busy') || !d.current()) return;
      d.heading.setAttribute('aria-busy', 'true');
      submit.disabled = true;
      try {
        await action();
      } finally {
        d.heading.removeAttribute('aria-busy');
        submit.disabled = false;
      }
    }, cls);
    return submit;
  };
  return d;
}

export function fact(label, value, target = editor) {
  if (value == null || value === '') return;
  const line = el('div', null, 'follow-up-fact');
  line.append(el('small', label), el('span', value));
  target.append(line);
}

export function stamp(at, timeZone) {
  const date = new Date(at);
  if (!Number.isFinite(date.getTime())) return '';
  try {
    return date.toLocaleString(locale(), { dateStyle: 'medium', timeStyle: 'short', timeZone });
  } catch {
    return date.toLocaleString(locale());
  }
}

export const sourceLabel = source => ({
  calendar: t('日历', 'Calendar'), reminder: t('提醒', 'Reminder'), handoff: t('委派', 'Delegation'),
  usage: t('用量', 'Usage'), chat: t('会话', 'Chat'), routine: t('例程', 'Routine'),
  user: t('我的委托', 'My request'), mail: t('邮件', 'Mail'), discovery: t('需求识别', 'Discovery'),
})[source] ?? source;

export const deliveryStateLabel = state => ({
  recorded: t('仅记录', 'Recorded'), pending: t('待发送', 'Pending'), sent: t('已发到秘书会话', 'Sent to assistant chat'),
  ignored: t('已忽略', 'Dismissed'), expired: t('已失效', 'Expired'),
})[state] ?? state;

export const statusLabel = status => ({
  active: t('正在跟进', 'Following up'), waiting_user: t('等我决定', 'Waiting for me'),
  waiting_external: t('等待外部变化', 'Waiting for updates'), paused: t('已暂停', 'Paused'),
  completed: t('已完成', 'Completed'), cancelled: t('已取消', 'Cancelled'),
})[status] ?? status;

export const isOpen = matter => !['completed', 'cancelled'].includes(matter.status);

// Localize host status messages without rewriting user text or external evidence.
export function eventSummary(item) {
  if (item.source !== 'user') return item.body || item.title;
  const text = item.body;
  const status = new Map([
    ['跟进已暂停', 'Follow-up paused'], ['已恢复跟进', 'Follow-up resumed'],
    ['已完成', 'Completed'], ['已取消', 'Cancelled'], ['已关联资料', 'Source linked'],
  ]).get(text);
  if (status) return t(text, status);
  const change = '已修改安排。';
  if (text.startsWith(change)) return t(change, 'Plans changed. ') + text.slice(change.length);
  return text || item.title;
}

export function matterChoices(matters) {
  const seen = new Set(), duplicates = new Set();
  for (const { title } of matters) {
    if (seen.has(title)) duplicates.add(title);
    seen.add(title);
  }
  return matters.map(item => [
    item.id,
    duplicates.has(item.title)
      ? [item.title, item.goal, stamp(item.updatedAt), item.id].filter(Boolean).join(' · ')
      : item.title,
  ]);
}
