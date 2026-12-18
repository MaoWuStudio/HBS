// SPDX-License-Identifier: MPL-2.0
import { attachUi, avatar, button, el, hub, icon, locale, showError, t, tool } from './view.mjs';
import { dialog } from './forms.mjs';
import { attachmentCard, stickerImage, voiceBubble } from './rich-media.mjs';
import { messageNode } from './messages.mjs';

function highlight(node,query) {
  if (!query) return;
  const walker=document.createTreeWalker(node,NodeFilter.SHOW_TEXT), matches=[];
  while (walker.nextNode()) if (walker.currentNode.textContent.toLocaleLowerCase().includes(query)) matches.push(walker.currentNode);
  for (const text of matches) {
    const value=text.data, lower=value.toLocaleLowerCase(), fragment=document.createDocumentFragment();
    let start=0, index;
    while ((index=lower.indexOf(query,start))!==-1) {
      fragment.append(value.slice(start,index),el('mark',value.slice(index,index+query.length))); start=index+query.length;
    }
    fragment.append(value.slice(start)); text.replaceWith(fragment);
  }
}
function resultRow(msg,thread,query,locate,onOpenFollowUp) {
  const contact={...thread,sessionId:msg.sessionId,historyOf:thread.sessionId}, row=el('article',null,'history-result'), content=el('div');
  const user=(msg.call?.direction==='outgoing' || !msg.call?.direction && msg.role==='user');
  row.append(avatar(msg.senderAvatar??(user?'preset:mint':thread.avatar),32));
  const head=el('header');head.append(el('strong',msg.senderName??(user?t('我','Me'):thread.name)),el('time',new Date(msg.at).toLocaleString(locale(),{hour12:false})));
  content.append(head);
  if (msg.kind==='system')content.append(el('p',msg.text));
  else if (msg.call) {
    const duration=Math.floor((msg.call.durationMs ?? 0)/1000);
    const label=el('div',null,'history-call');
    label.append(icon('phone',16),t('语音通话','Voice call')+' · '+Math.floor(duration/60)+':'+String(duration%60).padStart(2,'0'));
    content.append(label);
    if(msg.text || msg.call.summary) content.append(el('p',msg.text || msg.call.summary));
  } else if (msg.sticker) content.append(stickerImage(msg.sessionId,msg.sticker));
  else if (msg.voice) content.append(voiceBubble(msg,msg.sessionId,thread));
  else if (msg.text || msg.handoffs?.length || msg.uiArtifacts?.length) {
    const bubble=messageNode({...msg,attachments:[]},contact,{onOpenFollowUp}).querySelector('.bubble');
    while (bubble.firstChild) content.append(bubble.firstChild);
  }
  for (const [i,file] of (msg.attachments ?? []).entries()) content.append(attachmentCard(file,i,msg,contact));
  highlight(content,query);
  row.append(content,tool('locate',t('定位到聊天位置','Locate in chat'),()=>locate(msg)));
  return row;
}
export function openChatHistory(thread,locate,onOpenFollowUp) {
  const editor=document.querySelector('#editor');
  const page=dialog(thread.name+t(' 的聊天记录',' · Chat history'));
  editor.classList.add('history-dialog');
  const search=el('input');search.type='search';search.placeholder=t('搜索聊天记录','Search chat history');search.setAttribute('aria-label',search.placeholder);
  const tabs=el('div',null,'history-filters'),dates=el('div',null,'history-dates'), list=el('div',null,'history-results');
  const from=el('input'), to=el('input');
  for (const [field,label] of [[from,t('开始日期','From')],[to,t('结束日期','To')]]) {
    field.type='date';const wrap=el('label',label);wrap.append(field);dates.append(wrap);
  }
  dates.hidden=true;
  const foot=el('div',null,'history-footer');
  let category='all',generation=0,timer,cursor;
  const alive=key=>key===generation && editor.open && list.isConnected;
  const more=button(t('显示更多','Load more'),()=>load(generation,true));
  foot.append(more);
  const reset=delay=>{
    const key=++generation;
    clearTimeout(timer);list.setAttribute('aria-busy','true');more.hidden=true;
    timer=setTimeout(()=>load(key,false).catch(showError),delay);
  };
  async function load(key,append) {
    if (!alive(key)) return;
    const stamp=(field,end)=>field.value?new Date(field.value+(end?'T23:59:59.999':'T00:00:00')).getTime():undefined;
    const query=search.value.trim();
    more.disabled=true;list.setAttribute('aria-busy','true');
    try {
      const page=await hub('searchHistory',{sessionId:thread.sessionId,query,category,dateFrom:stamp(from,false),dateTo:stamp(to,true),cursor:append?cursor:undefined});
      if (!alive(key)) return;
      const nodes=page.results.map(msg=>resultRow(msg,thread,query.toLocaleLowerCase(),async item=>{
        editor.close(); await locate(item);
      },onOpenFollowUp));
      if (append) list.append(...nodes);
      else list.replaceChildren(...(nodes.length?nodes:[el('p',t('没有匹配的聊天记录','No matching messages'),'empty-note')]));
      cursor=page.cursor;more.hidden=!cursor;
    } finally {if(alive(key)){more.disabled=false;list.setAttribute('aria-busy','false')}}
  }
  for (const [id,zh,en] of [['all','全部','All'],['media','图片与视频','Photos & videos'],['files','文件','Files'],
    ['stickers','表情','Stickers'],['voice_calls','语音与通话','Voice & calls'],['links','链接','Links']]) {
    const tab=button(t(zh,en),()=>{
      category=id;
      for (const child of tabs.querySelectorAll('[data-category]')) child.setAttribute('aria-pressed',String(child===tab));
      reset(0);
    });
    tab.dataset.category=id;tab.setAttribute('aria-pressed',String(id===category));tabs.append(tab);
  }
  const date=button(t('日期','Dates'),()=>{dates.hidden=!dates.hidden;date.setAttribute('aria-expanded',String(!dates.hidden));if(!dates.hidden)from.focus()});
  date.setAttribute('aria-expanded','false');tabs.append(date);
  for (const field of [search,from,to]) {field.dataset.immediate='true';field.oninput=()=>reset(field===search?180:0)}
  editor.append(search,tabs,dates,list,foot);
  attachUi('controls',page.registerCleanup,ui=>ui.enhanceSearch(search,{clearLabel:t('清空输入','Clear input')}));
  attachUi('calendar',page.registerCleanup,ui=>ui.enhanceDateField(from,{end:to}));
  more.hidden=true;search.focus();reset(0);
}
