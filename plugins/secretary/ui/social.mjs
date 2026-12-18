// SPDX-License-Identifier: MPL-2.0
import { button, el, hub, icon, request, showError, t, tool } from './view.mjs';
import { openContext, confirmAction, dialog, editMemory, openChaptersModal } from './forms.mjs';
import { customize } from './identity.mjs';

const reactions=[['ok','收到','OK'],['happy','开心','Happy'],['cheer','加油','Cheer'],['pat','安慰','Comfort'],['question','疑惑','Question']];
const reactionIcon = symbol => {
  const img=el('img');img.src='stickers/'+symbol+'.svg';const item=reactions.find(([id])=>id===symbol);img.alt=item?t(item[1],item[2]):symbol;
  return img;
};
export const summary = msg => msg.text || msg.voice?.transcript || msg.sticker?.name || msg.attachments?.[0]?.name || (msg.uiArtifacts?.[0] ? [msg.uiArtifacts[0].title, msg.uiArtifacts[0].summaryText].filter(Boolean).join(' · ') : '') || t('语音通话','Voice call');
let openPicker;
function closePicker() {
  if (!openPicker) return;
  openPicker.panel.hidden=true;
  delete openPicker.row.dataset.pickerOpen;
  openPicker=undefined;
}
document.addEventListener('pointerdown',e=>{if(openPicker && !openPicker.panel.contains(e.target) && !openPicker.trigger.contains(e.target))closePicker()},true);
document.addEventListener('keydown',e=>{if(e.key==='Escape')closePicker()});
export function messageActions(row,msg,thread,{presentMenu,quote,locate,hidden,notificationActions,predictionActions}) {
  const body=row.querySelector('.message-body'),bubble=row.querySelector('.bubble');
  const act=(action,extra={})=>hub('socialMessage',{sessionId:thread.sessionId,id:msg.id,action,...extra});
  row.onpointerenter=()=>{if(openPicker?.row!==row)closePicker()};
  if(msg.quote) bubble.prepend(button(msg.quote.text,()=>locate(msg.quote.id),'quoted-message'));
  const picker=el('div',null,'reaction-picker');picker.hidden=true;
  const ensurePicker=()=>{
    if(picker.childElementCount) return;
    const frag=document.createDocumentFragment();
    for(const [id,zh,en] of reactions) {
      const b=button('',async()=>{closePicker();await act('reaction',{symbol:id})});
      b.title=t(zh,en);b.setAttribute('aria-label',b.title);b.append(reactionIcon(id));frag.append(b);
    }
    picker.append(frag);
  };
  const react=tool('smile',t('贴表情','React'),()=>{const opening=picker.hidden; closePicker(); if(opening){ensurePicker();picker.hidden=false;row.dataset.pickerOpen='true';openPicker={row,panel:picker,trigger:react};picker.querySelector('button')?.focus()}});
  const reply=()=>quote({id:msg.id,text:summary(msg)});
  const items=(notices=[])=>[
    [t('引用回复','Quote reply'),reply],
    ...notices,
    ...(msg.role === 'assistant' ? predictionActions?.(msg, thread) ?? [] : []),
    [t('复制文本','Copy text'),()=>request('assistant-hub:copy',{text:summary(msg)})],
    ...(msg.attachments ?? []).flatMap((f,index)=>f.type==='image'||f.mimeType?.startsWith('image/')?[[t('添加到表情包','Save sticker')+' · '+f.name,()=>act('saveSticker',{index,name:f.name})]]:[]),
    [t('查看本次请求','View requests'),()=>openContext(thread,{messageId:msg.id})],
    [t('记入个人记忆','Save to memory'),()=>editMemory({text:summary(msg),topic:'about',source:{sessionId:thread.sessionId,messageId:msg.id}})],
    ...(msg.voice?[[t('转文字','Transcript'),()=>row.querySelector('.transcribe')?.click()]]:[]),
    [t('删除消息','Delete message'),()=>confirmAction(t('从此聊天中隐藏这条消息？','Hide this message from this chat?'),async()=>{await act('hide');hidden(msg.id)})]
  ];
  const openMenu=event=>{
    const notices=msg.role==='assistant'?notificationActions(msg):[];
    presentMenu(more, Array.isArray(notices) ? items(notices) : notices.then(items,error=>{
      showError(error);
      return items();
    }), event);
  };
  const more=tool('more',t('更多消息操作','More message actions'),()=>openMenu());
  more.setAttribute('aria-haspopup','menu');
  more.setAttribute('aria-expanded','false');
  row.oncontextmenu=e=>{
    if(e.defaultPrevented)return;
    e.preventDefault();
    openMenu(e);
  };
  row.onkeydown=e=>{
    if(e.key==='ContextMenu'||(e.key==='F10' && e.shiftKey)){
      e.preventDefault();
      openMenu();
    }
  };
  const bar=el('div',null,'message-actions');bar.append(react,tool('reply',t('引用回复','Quote reply'),reply),more);
  body.append(bar,picker);
  row.addEventListener('focusout',e=>{if(openPicker?.row===row && !row.contains(e.relatedTarget))closePicker()});
  if(msg.reactions?.length) {
    const badges=el('div',null,'reaction-badges');
    for(const symbol of new Set(msg.reactions.map(r=>r.symbol))) {
      const group=msg.reactions.filter(r=>r.symbol===symbol),b=button('',()=>act('reaction',{symbol}));
      b.setAttribute('aria-pressed',String(group.some(r=>r.actor==='user')));b.append(reactionIcon(symbol),String(group.length));badges.append(b);
    }
    body.append(badges);
  }
}
export function contactMenu(contact,refresh,select) {
  const sessionId=contact.sessionId;
  return [
    [contact.pinned?t('取消置顶','Unpin'):t('置顶','Pin'),()=>hub('contactAction',{sessionId,action:'pin',enabled:!contact.pinned})],
    [contact.unreadCount?t('标为已读','Mark as read'):t('标为未读','Mark as unread'),async()=>{
      if(contact.unreadCount) await hub('markRead',{sessionId});else await hub('contactAction',{sessionId,action:'unread',enabled:true});
      await refresh();
    }],
    [t('修改昵称与头像','Edit name and avatar'),()=>customize(contact,refresh)],
    ...(contact.kind==='topic'?[
      [t('移除事项','Remove topic'),()=>confirmAction(t('移除此事项对话？记录将移入「归档与回收站」，可随时恢复。','Remove this topic? Its chat moves to Archive & Trash.'),async()=>{
        await hub('contactAction',{sessionId,action:'remove'});
        await refresh();
      })]
    ]:[
      [t('归档并开启新篇章','Archive & new chapter'),()=>confirmAction(t('归档当前对话并开启新篇章？历史记录可在「归档」中回看。','Archive this chat and start a fresh chapter?'),async()=>{
        const out=await hub(contact.kind==='chief'?'newChapter':'resetSpecialist',{id:contact.id});
        await refresh();
        await select(out.sessionId);
      })],
      [t('查看历史篇章','View chapters'),()=>openChaptersModal(contact)],
      ...(contact.kind==='specialist'?[
        [t('删除分身','Delete specialist'),()=>confirmAction(t('删除分身「'+contact.name+'」？其历史会话将移入「归档与回收站」。','Delete specialist "'+contact.name+'"? Its history moves to Archive & Trash.'),async()=>{
          await hub('deleteSpecialist',{id:contact.id});
          await refresh();
        })]
      ]:[])
    ])
  ];
}
