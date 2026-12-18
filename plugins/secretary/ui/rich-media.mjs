// SPDX-License-Identifier: MPL-2.0
import { mountTranscript } from './transcript-player.mjs';
import { button, el, hub, icon, mediaPreviewAccess, navigate, newId, readFile, request, showError, t, tool, voiceWidth } from './view.mjs';
import { confirmAction, dialog } from './forms.mjs';
import {
  FILE_CATEGORY_ICONS,
  classifyFileCategory,
  formatFileBytes,
  isPlayableMediaCategory,
  splitFileName,
} from '../../shared/file-format-primitives.mjs';

let playing;
const stop = () => { window.speechSynthesis?.cancel(); playing?.pause(); playing = undefined; };
window.addEventListener('secretary-thread-switch', stop);
window.addEventListener('secretary-host', ({ detail }) => {
  if (detail.channel === 'hbs:stop-playback' || detail.channel === 'hbs:app-context' && detail.context?.active === false) stop();
});
function exclusive(media) {
  media.addEventListener('play', () => {
    if (playing !== media) stop();
    playing = media;
    void request('assistant-hub:playback').catch(showError);
  });
}
function loadWhenVisible(node, load) {
  const observer = new IntersectionObserver(entries => {
    if (entries.some(item => item.isIntersecting)) {
      observer.disconnect();
      void load().catch(error => { node.title = error.message; });
    }
  });
  observer.observe(node);
}
export function stickerImage(sessionId, sticker) {
  const img = el('img', null, 'sticker');
  img.alt = sticker.name;
  if (/^[a-z]+$/u.test(sticker.id)) img.src = 'stickers/' + sticker.id + '.svg';
  else loadWhenVisible(img, async () => { img.src = await hub('media', { sessionId, id: sticker.id, sticker: true }); });
  return img;
}
export function stickerPicker(thread, snapshot, refresh) {
  dialog(t('表情', 'Stickers'));
  const grid = el('div', null, 'sticker-grid');
  function render(item) {
    const send = button('', async () => {
      await hub('sendSticker', { sessionId: thread.sessionId, id: item.id, requestId: newId() });
      document.querySelector('#editor').close();
    });
    send.title = item.name; send.append(stickerImage(thread.sessionId, item));
    const cell=el('div',null,'sticker-cell');cell.append(send);
    if(item.id.startsWith('local:')) cell.append(tool('close',t('移出收藏','Remove sticker'),()=>confirmAction(t('移出收藏？已发送的表情会保留。','Remove from the collection and retain sent stickers?'),()=>hub('deleteSticker',{id:item.id}))));
    return cell;
  }
  for (const item of snapshot.stickers ?? []) grid.append(render(item));
  const file = el('input'); file.type = 'file'; file.accept = 'image/png,image/webp,image/gif'; file.hidden = true;
  file.onchange = async () => {
    if (!file.files.length) return;
    try {
      const item = await hub('importSticker', { name: file.files[0].name, data: await readFile(file.files[0]) });
      await refresh();
      grid.prepend(render(item));
    } catch (error) { showError(error); }
  };
  grid.append(tool('plus', t('导入表情', 'Import sticker'), () => file.click()), file);
  document.querySelector('#editor').append(grid);
}
export function voiceBubble(message, sessionId, thread) {
  const voice = message.voice, audio = el('audio'), wrap = el('div', null, 'voice-wrap');
  const seconds = el('span'), waveform = icon('waveform');
  const label = () => {
    const duration = Number.isFinite(audio.duration) ? audio.duration * 1000 : voice.durationMs;
    seconds.textContent = duration ? Math.max(1, Math.round(duration / 1000)) + '″' : t('语音', 'Voice');
    wrap.style.setProperty('--voice-width', voiceWidth(duration));
  };
  label();
  const control = button('', async () => {
    if (!audio.paused) return audio.pause();
    if (!audio.src || audio.error) audio.src = await hub('media', { sessionId, id: message.id });
    await audio.play();
    wrap.classList.remove('unplayed');
    await hub('played', { sessionId, id: message.id, durationMs: audio.duration * 1000 });
  }, 'voice-bar');
  control.setAttribute('aria-label', t('播放或暂停语音', 'Play or pause voice'));
  const sync = () => { control.replaceChildren(icon(audio.paused ? 'play' : 'pause', 16), waveform, seconds); control.dataset.playing = String(!audio.paused); };
  audio.onloadedmetadata = label; audio.onpause = audio.onplay = sync; sync(); exclusive(audio);
  const transcript = el('div', voice.transcript, 'transcript'); transcript.hidden = true;
  const convert = button(t('转文字', 'Transcript'), () => { transcript.hidden = !transcript.hidden; convert.setAttribute('aria-expanded', String(!transcript.hidden)); }, 'transcribe');
  if (!voice.played) wrap.classList.add('unplayed');
  wrap.append(control, convert, audio, transcript); return wrap;
}

function formatAudioClock(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '';
  const total = Math.round(seconds);
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function resolveAttachmentCategory(file) {
  if (file?.kind === 'image' || file?.kind === 'video' || file?.kind === 'audio') return file.kind;
  return classifyFileCategory(file?.name, file?.mimeType);
}

function attachmentMediaLoader(file, index, message, thread) {
  let pending;
  return () => {
    pending ??= (async () => {
      if (file.content) {
        return { url: 'data:' + (file.mimeType || 'application/octet-stream') + ';base64,' + file.content };
      }
      if (file.streamUrl) {
        return { url: file.streamUrl };
      }
      const res = await hub('media', { sessionId: thread.sessionId, historyOf: thread.historyOf, id: message.id, index });
      return typeof res === 'string' ? { url: res } : (res ?? {});
    })();
    return pending;
  };
}

function renderMediaMarkers(markers, onJump) {
  if (!Array.isArray(markers) || !markers.length) return null;
  const bar = el('div', null, 'im-media-markers');
  for (const marker of markers) {
    if (!marker || !Number.isFinite(marker.timeSec) || typeof marker.label !== 'string' || !marker.label.trim()) continue;
    const chip = button('', () => onJump(Math.max(0, marker.timeSec)), 'im-media-marker-chip');
    chip.append(el('span', formatAudioClock(marker.timeSec), 'im-marker-time'), el('span', marker.label.trim(), 'im-marker-label'));
    bar.append(chip);
  }
  return bar.childElementCount ? bar : null;
}

function buildPreviewRequestItem(entry, message, thread) {
  const { file, index, category } = entry;
  const canWrite = mediaPreviewAccess() === 'read-write';
  const source = file.content
    ? { kind: 'base64', base64: file.content, mimeType: file.mimeType || 'application/octet-stream' }
    : file.streamUrl
      ? { kind: 'extension-url', url: file.streamUrl, mimeType: file.mimeType || 'application/octet-stream' }
      : {
          kind: 'assistant-attachment',
          sessionId: thread.sessionId,
          ...(thread.historyOf ? { historyOf: thread.historyOf } : {}),
          messageId: message.id,
          index,
        };
  return {
    id: `${message.id}:${index}`,
    name: file.name || t('附件', 'Attachment'),
    ...(file.mimeType ? { mimeType: file.mimeType } : {}),
    ...(file.size ? { byteLength: file.size } : {}),
    ...(Number.isFinite(file.durationSec) ? { durationSec: file.durationSec } : {}),
    ...(Array.isArray(file.markers) && file.markers.length ? { markers: file.markers } : {}),
    source,
    allowAnnotate: category === 'image' && canWrite && !thread.archived,
    allowQuote: !thread.archived,
  };
}

async function openAttachmentGroupPreview(entries, clickedIndex, message, thread) {
  const target = entries[clickedIndex] ?? entries[0];
  if (!target) return;
  if (!mediaPreviewAccess()) {
    await request('assistant-hub:attachment', {
      sessionId: thread.sessionId,
      historyOf: thread.historyOf,
      id: message.id,
      index: target.index,
      messageId: message.id,
      name: target.file.name,
      mimeType: target.file.mimeType,
    });
    return;
  }
  const items = entries.map((entry) => buildPreviewRequestItem(entry, message, thread));
  const result = await request('media-preview:open', {
    items,
    initialIndex: Math.max(0, Math.min(clickedIndex, items.length - 1)),
  });
  if (result?.sessionId) {
    window.dispatchEvent(new CustomEvent('secretary-preview-opened', {
      detail: { sessionId: result.sessionId, kind: 'message', thread, message, items },
    }));
  }
}

function buildInlineVideoCard(entry, playableEntries, message, thread) {
  const { file, index } = entry;
  const playableIdx = Math.max(0, playableEntries.indexOf(entry));
  const loadMedia = attachmentMediaLoader(file, index, message, thread);
  const card = el('div', null, 'im-video-player-card');
  const stage = el('div', null, 'im-video-player-stage');
  const video = el('video');
  video.playsInline = true;
  video.preload = 'metadata';
  exclusive(video);

  const ensureLoaded = async () => {
    const info = await loadMedia();
    if (info.posterUrl && !video.poster) video.poster = info.posterUrl;
    if (info.url && (!video.src || video.error)) video.src = info.url;
    return info;
  };
  loadWhenVisible(video, ensureLoaded);

  const playOverlay = button('', async () => {
    await ensureLoaded();
    video.controls = true;
    await video.play();
  }, 'im-video-play interactive');
  playOverlay.setAttribute('aria-label', t('播放视频 ', 'Play video ') + (file.name || ''));
  playOverlay.append(icon('play', 16));

  const syncPlay = () => {
    const running = !video.paused && !video.ended;
    playOverlay.hidden = running;
    card.dataset.playing = String(running);
  };
  video.onplay = video.onpause = video.onended = syncPlay;

  const { extBadge } = splitFileName(file.name);
  const badgeText = [formatAudioClock(file.durationSec), extBadge || 'VIDEO'].filter(Boolean).join(' · ');
  const badge = el('span', badgeText, 'im-media-badge');
  video.onloadedmetadata = () => {
    const dur = formatAudioClock(video.duration);
    if (dur) badge.textContent = [dur, extBadge || 'VIDEO'].filter(Boolean).join(' · ');
  };

  const expand = tool('expand', t('打开媒体预览', 'Open in media preview'), () => openAttachmentGroupPreview(playableEntries, playableIdx, message, thread), 'icon-btn im-video-expand');
  const meta = el('div',null,'im-video-overlay');
  const fileLabel = [file.name,formatFileBytes(file.size)].filter(Boolean).join(' · ');
  video.setAttribute('aria-label',fileLabel || t('视频','Video'));
  meta.append(el('span',fileLabel,'im-video-player-title'),badge,expand);
  stage.append(video, playOverlay, meta);
  card.append(stage);

  const markersRow = renderMediaMarkers(file.markers, async timeSec => {
    await ensureLoaded();
    video.controls = true;
    video.currentTime = timeSec;
    await video.play();
  });
  if (markersRow) card.append(markersRow);
  return card;
}

function buildVisualTile(entry, playableEntries, message, thread, overflowCount = 0) {
  const { file, index, category } = entry;
  const playableIdx = Math.max(0, playableEntries.indexOf(entry));
  const loadMedia = attachmentMediaLoader(file, index, message, thread);
  if (category === 'video') {
    const tile = button('', () => openAttachmentGroupPreview(playableEntries, playableIdx, message, thread), 'im-video-card');
    tile.title = file.name || t('视频', 'Video');
    tile.setAttribute('aria-label', t('预览视频 ', 'Preview video ') + (file.name || ''));
    const video = el('video');
    video.muted = true;
    video.playsInline = true;
    video.preload = 'metadata';
    loadWhenVisible(video, async () => {
      const info = await loadMedia();
      if (info.posterUrl) video.poster = info.posterUrl;
      if (info.url) video.src = info.url;
    });
    const playOverlay = el('span', null, 'im-video-play');
    playOverlay.append(icon('play', 16));
    const { extBadge } = splitFileName(file.name);
    const badgeText = [formatAudioClock(file.durationSec), extBadge || 'VIDEO'].filter(Boolean).join(' · ');
    const badge = el('span', badgeText, 'im-media-badge');
    tile.append(video, playOverlay, badge);
    if (overflowCount > 0) tile.append(el('span', '+' + overflowCount, 'im-media-more'));
    return tile;
  }
  const tile = button('', () => openAttachmentGroupPreview(playableEntries, playableIdx, message, thread), 'im-photo-card photo');
  tile.title = file.name || t('图片', 'Image');
  tile.setAttribute('aria-label', t('预览图片 ', 'Preview image ') + (file.name || ''));
  const photo = el('img');
  photo.alt = file.name || '';
  photo.loading = 'lazy';
  loadWhenVisible(photo, async () => {
    const info = await loadMedia();
    if (info.url) photo.src = info.url;
  });
  tile.append(photo);
  if (overflowCount > 0) tile.append(el('span', '+' + overflowCount, 'im-media-more'));
  return tile;
}

function buildAudioCard(entry, playableEntries, message, thread) {
  const { file, index } = entry;
  const playableIdx = Math.max(0, playableEntries.indexOf(entry));
  const loadMedia = attachmentMediaLoader(file, index, message, thread);
  const card = el('div', null, 'im-audio-card');
  const main = el('div', null, 'im-audio-main');
  const audio = el('audio');
  audio.preload = 'metadata';
  audio.hidden = true;
  exclusive(audio);

  const ensureLoaded = async () => {
    const info = await loadMedia();
    if (info.url && (!audio.src || audio.error)) audio.src = info.url;
    return info;
  };

  const playBtn = button('', async () => {
    if (!audio.paused) {
      audio.pause();
      return;
    }
    await ensureLoaded();
    await audio.play();
  }, 'im-audio-play');
  playBtn.setAttribute('aria-label', t('播放或暂停音频', 'Play or pause audio'));
  const syncPlay = () => {
    playBtn.replaceChildren(icon(audio.paused ? 'play' : 'pause', 15));
    card.dataset.playing = String(!audio.paused);
  };
  syncPlay();

  const { stem, ext, extBadge } = splitFileName(file.name);
  const info = el('div', null, 'im-audio-info');
  const nameRow = el('div', null, 'im-file-name');
  nameRow.append(el('span', stem, 'im-file-stem'));
  if (ext) nameRow.append(el('span', ext, 'im-file-ext'));
  const initialDur = formatAudioClock(file.durationSec);
  const baseSub = [initialDur, extBadge || t('音频', 'AUDIO'), formatFileBytes(file.size)].filter(Boolean).join(' · ');
  const sub = el('small', baseSub, 'im-audio-sub');
  audio.onloadedmetadata = () => {
    const dur = formatAudioClock(audio.duration) || initialDur;
    sub.textContent = [dur, extBadge || t('音频', 'AUDIO'), formatFileBytes(file.size)].filter(Boolean).join(' · ');
  };
  audio.onplay = audio.onpause = audio.onended = syncPlay;
  info.append(nameRow, sub);

  if (file.hasPoster) {
    const cover = el('img', null, 'im-audio-poster');
    cover.alt = '';
    cover.hidden = true;
    loadWhenVisible(card, async () => {
      const media = await loadMedia();
      if (media.posterUrl) {
        cover.src = media.posterUrl;
        cover.hidden = false;
      }
    });
    main.append(cover);
  }

  const expand = tool('expand', t('打开媒体预览', 'Open in media preview'), () => openAttachmentGroupPreview(playableEntries, playableIdx, message, thread), 'icon-btn im-audio-expand');
  main.append(playBtn, info, expand, audio);
  card.append(main);

  const markersRow = renderMediaMarkers(file.markers, async timeSec => {
    await ensureLoaded();
    audio.currentTime = timeSec;
    await audio.play();
  });
  if (markersRow) card.append(markersRow);
  return card;
}

function buildDocumentCard(entry, docEntries, message, thread) {
  const { file, category } = entry;
  const docIdx = Math.max(0, docEntries.indexOf(entry));
  const meta = FILE_CATEGORY_ICONS[category] ?? FILE_CATEGORY_ICONS.generic;
  const { stem, ext, extBadge } = splitFileName(file.name);
  const card = button('', () => openAttachmentGroupPreview(docEntries, docIdx, message, thread), 'im-file-card');
  card.title = file.name || '';
  const iconBox = el('span', null, 'im-file-icon');
  iconBox.dataset.tone = meta.tone;
  iconBox.append(icon(meta.icon, 18));
  const body = el('span', null, 'im-file-meta');
  const titleRow = el('span', null, 'im-file-name');
  titleRow.append(el('span', stem, 'im-file-stem'));
  if (ext) titleRow.append(el('span', ext, 'im-file-ext'));
  const subtitle = [extBadge || t('文件', 'FILE'), formatFileBytes(file.size)].filter(Boolean).join(' · ');
  body.append(titleRow, el('small', subtitle, 'im-file-sub'));
  card.append(iconBox, body);
  return card;
}

export function renderMessageAttachments(message, thread) {
  const frag = document.createDocumentFragment();
  const entries = (message.attachments ?? []).map((file, index) => ({
    file,
    index,
    category: resolveAttachmentCategory(file),
  }));
  const playable = entries.filter((entry) => isPlayableMediaCategory(entry.category));
  const richVideos = playable.filter((entry) => (
    entry.category === 'video'
    && (Boolean(entry.file.artifactId) || Boolean(entry.file.markers?.length) || Number.isFinite(entry.file.durationSec) || Boolean(entry.file.hasPoster))
  ));
  const richVideoSet = new Set(richVideos);
  const visual = playable.filter((entry) => (entry.category === 'image' || entry.category === 'video') && !richVideoSet.has(entry));
  const audios = playable.filter((entry) => entry.category === 'audio');
  const docs = entries.filter((entry) => !isPlayableMediaCategory(entry.category));

  if (visual.length) {
    const visible = visual.slice(0, 9);
    const grid = el('div', null, 'im-media-grid');
    grid.dataset.count = String(visible.length);
    grid.dataset.columns = visible.length === 1 ? '1' : [2, 4].includes(visible.length) ? '2' : '3';
    for (let i = 0; i < visible.length; i += 1) {
      const overflow = i === 8 && visual.length > 9 ? visual.length - 9 : 0;
      grid.append(buildVisualTile(visible[i], playable, message, thread, overflow));
    }
    frag.append(grid);
  }

  for (const videoEntry of richVideos) {
    frag.append(buildInlineVideoCard(videoEntry, playable, message, thread));
  }

  for (const audioEntry of audios) {
    frag.append(buildAudioCard(audioEntry, playable, message, thread));
  }

  if (docs.length) {
    const list = el('div', null, 'im-file-list');
    for (const docEntry of docs) {
      list.append(buildDocumentCard(docEntry, docs, message, thread));
    }
    frag.append(list);
  }
  return frag;
}

export function attachmentCard(file, index, message, thread) {
  const entry = { file, index, category: resolveAttachmentCategory(file) };
  if (entry.category === 'video' && (Boolean(file.markers?.length) || Number.isFinite(file.durationSec) || Boolean(file.hasPoster))) {
    return buildInlineVideoCard(entry, [entry], message, thread);
  }
  if (entry.category === 'image' || entry.category === 'video') {
    return buildVisualTile(entry, [entry], message, thread);
  }
  if (entry.category === 'audio') {
    return buildAudioCard(entry, [entry], message, thread);
  }
  return buildDocumentCard(entry, [entry], message, thread);
}

export function callBubble(message, thread) {
  const call = message.call, complete = call.outcome ? call.outcome === 'completed' : !call.missed;
  const seconds = Math.round((call.durationMs ?? Math.max(0, message.at - call.start)) / 1000);
  const duration = String(Math.floor(seconds / 60)).padStart(2, '0') + ':' + String(seconds % 60).padStart(2, '0');
  const labels = { missed: t('未接来电', 'Missed call'), cancelled: t('已取消', 'Cancelled'), busy: t('对方忙线中', 'Busy'), declined: t('对方已拒绝', 'Declined'), failed: t('连接失败', 'Connection failed') };
  const card = button('', () => !complete ? navigate('call') : window.dispatchEvent(new CustomEvent('secretary-call-transcript',{
    detail:{id:call.id,sessionId:thread.sessionId}
  })),'call-record');
  const ended=call.endedBy==='assistant'?t('对方已挂断','Contact hung up'):t('通话已结束','Call ended');
  let label=labels[call.outcome] ?? labels.missed;
  if(call.direction==='incoming' && call.outcome==='declined')label=t('已拒接','Declined');
  if(call.direction==='outgoing' && call.outcome==='missed')label=t('对方未接听','No answer');
  if(call.direction==='incoming' && call.outcome==='busy')label=t('忙线未接','Missed while busy');
  card.title=complete?t('查看通话转录','View transcript'):t('回拨','Call back');
  card.setAttribute('aria-label', card.title);
  card.append(icon('phone'),el('strong',complete?ended+' · '+duration:label));
  if (complete) card.append(icon('chevron',16));
  return card;
}
export function transcriptPanel(pane,call,thread,back) {
  const heading=el('header');
  heading.append(tool('back',t('返回资料卡','Back to profile'),back),el('strong',t('通话转录文本','Call transcript')));
  const body=el('div',null,'call-transcript');
  pane.replaceChildren(heading,body);
  let dispose, closed=false;
  hub('callDetails',call).then(details=>{
    if (!closed && body.isConnected) dispose=mountTranscript(heading,body,details,thread,call,exclusive,stop);
  }).catch(error=>{if(body.isConnected)body.textContent=String(error)});
  return ()=>{closed=true;dispose?.()};
}
