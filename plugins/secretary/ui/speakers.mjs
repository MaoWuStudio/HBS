// SPDX-License-Identifier: MPL-2.0
import { avatar, t } from './view.mjs';

export function senderFor(entry, thread, role = entry.role) {
  const self = role === 'user';
  return {
    senderId: entry.senderId ?? entry.speaker ?? (self ? 'user' : thread.id ?? thread.sessionId),
    senderName: entry.senderName ?? (self ? t('我','Me') : thread.name),
    senderAvatar: entry.senderAvatar ?? (self ? 'preset:mint' : thread.avatar),
  };
}

export function mountSender(row, column, sender, thread, size) {
  row.dataset.speaker = sender.senderId;
  const portrait = avatar(sender.senderAvatar, size);
  portrait.title = sender.senderName;
  row.prepend(portrait);
}

export function timeBreak(previous, current) {
  return previous !== undefined && current - previous >= 5 * 60_000;
}

// Called on the visible rows so a new message, a revealed paragraph or a page
// prepended to history can change the adjacent cap without replacing its DOM.
export function clusterRows(items) {
  const joins = (a,b) => a && b && a.row.dataset.speaker === b.row.dataset.speaker && !timeBreak(a.at,b.at);
  items.forEach((item,index)=>{
    const before=joins(items[index-1],item), after=joins(item,items[index+1]);
    item.row.dataset.cluster = before ? (after ? 'middle' : 'tail') : (after ? 'head' : 'single');
  });
}
