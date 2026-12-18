// SPDX-License-Identifier: MPL-2.0
import { button, el, hub, icon, request, showError, t, tool, voiceWidth } from './view.mjs';
import { clusterRows, mountSender, senderFor, timeBreak } from './speakers.mjs';

function clock(ms) {
  const seconds = Math.floor(Math.max(0, ms) / 1000);
  return [Math.floor(seconds / 60), seconds % 60].map(v => String(v).padStart(2, '0')).join(':');
}

function clipWave(span, seek) {
  const wave = el('span',null,'peaks'), slider = el('input');
  const length = span.endMs-span.startMs;
  const peaks = span.peaks ?? [], count = Math.min(32,peaks.length);
  const bars = Array.from({length:count},(_,i)=>{
    const samples = peaks.slice(Math.floor(i*peaks.length/count),Math.floor((i+1)*peaks.length/count));
    const bar = el('i'); bar.style.height = Math.max(2,18*Math.max(...samples)/100)+'px';
    wave.append(bar);
    return bar;
  });
  slider.type='range'; slider.min='0'; slider.max=String(length); slider.step='1'; slider.value='0';
  slider.setAttribute('aria-label',t('单句播放进度','Clip position'));
  slider.oninput=()=>seek(Number(slider.value));
  slider.onkeydown=event=>{
    const step={ArrowLeft:-1000,ArrowDown:-1000,ArrowRight:1000,ArrowUp:1000}[event.key];
    if (step) {event.preventDefault();seek(Math.max(0,Math.min(length,Number(slider.value)+step)))}
  };
  let pointer;
  function scrub(event) {
    const rect=wave.getBoundingClientRect();
    if (rect.width) seek(Math.round(length*Math.min(1,Math.max(0,(event.clientX-rect.left)/rect.width))));
  }
  slider.onpointerdown=event=>{
    if (event.button!==0 || pointer!==undefined) return;
    event.preventDefault(); pointer=event.pointerId; slider.focus({preventScroll:true});
    slider.setPointerCapture(pointer); scrub(event);
  };
  slider.onpointermove=event=>{if (event.pointerId===pointer) scrub(event)};
  slider.onpointerup=event=>{if(event.pointerId===pointer){scrub(event);slider.releasePointerCapture(pointer);pointer=undefined}};
  slider.onlostpointercapture=slider.onpointercancel=()=>{pointer=undefined};
  wave.append(slider);
  return {wave,bars,slider};
}

function textControl(text, play) {
  const bubble=el('div',text,'bubble utterance-text');
  bubble.tabIndex=0; bubble.setAttribute('role','button');
  let origin, dragged=false;
  bubble.onpointerdown=event=>{origin=[event.clientX,event.clientY];dragged=false};
  const track=event=>{if(origin && Math.hypot(event.clientX-origin[0],event.clientY-origin[1])>5) dragged=true};
  bubble.onpointermove=track;
  bubble.onpointerup=event=>{track(event);origin=undefined};
  bubble.onpointercancel=()=>{origin=undefined;dragged=true};
  bubble.onclick=()=>{if (!dragged && !window.getSelection()?.toString()) Promise.resolve(play()).catch(showError)};
  bubble.onkeydown=event=>{
    if (event.key==='Enter' || event.key===' ') {event.preventDefault();Promise.resolve(play()).catch(showError)}
  };
  return bubble;
}

export function mountTranscript(heading, body, details, thread, call, exclusive, stopPlayback) {
  const recording = details.audio;
  const audio = el('audio'), speech = el('audio'), bar = el('div', null, 'transcript-controls');
  const url = recording?.bytes && URL.createObjectURL(new Blob([recording.bytes], { type: recording.mimeType }));
  const duration = () => details.durationMs || (Number.isFinite(audio.duration) ? audio.duration * 1000 : 0);
  const rows = [], speeds = [1, 1.25, 1.5, 2];
  let until, frame, activeRow, lastClip, speechRow, nativeSpeech, closed = false, speechRequest = 0;
  exclusive(audio); exclusive(speech);
  const play = tool('play', t('播放或暂停通话', 'Play or pause call'), () => {
    speechRequest++; speechRow = undefined; speech.pause(); window.speechSynthesis?.cancel(); until = undefined;
    if (!audio.paused) return audio.pause();
    if (audio.ended) audio.currentTime = 0;
    return audio.play();
  });
  const time = el('small'), seek = el('input');
  seek.type = 'range'; seek.step = '1'; seek.min = '0';
  seek.setAttribute('aria-label', t('通话进度', 'Playback position'));
  seek.oninput = () => { until = undefined; audio.currentTime = Number(seek.value) / 1000; sync(); };
  const rate = button('1x', () => {
    audio.playbackRate = speeds[(speeds.indexOf(audio.playbackRate) + 1) % speeds.length];
    rate.textContent = audio.playbackRate + 'x';
  });
  rate.className = 'transcript-rate';
  rate.title = t('播放速度', 'Playback speed');
  const volume = el('div', null, 'transcript-volume'), slider = el('input');
  const speaker = tool('volume', t('静音或恢复', 'Toggle mute'), () => { audio.muted = !audio.muted; });
  slider.type = 'range'; slider.min = '0'; slider.max = '1'; slider.step = '.05'; slider.value = '1';
  slider.setAttribute('aria-label', t('音量','Volume'));
  const adjust = value => { audio.volume = Math.max(0, Math.min(1, value)); audio.muted = audio.volume === 0; };
  slider.oninput = () => adjust(Number(slider.value));
  volume.onwheel = e => { e.preventDefault(); adjust(audio.volume - Math.sign(e.deltaY) * .05); };
  audio.onvolumechange = () => { slider.value = audio.muted ? 0 : audio.volume; speaker.replaceChildren(icon(audio.muted ? 'muted' : 'volume')); };
  const popup = el('label'); popup.append(slider); volume.append(speaker,popup);
  if (recording) {
    audio.src = url || recording.url; audio.preload = 'metadata';
    bar.append(play,time,seek,rate,volume,audio); heading.after(bar);
  }
  function sync() {
    cancelAnimationFrame(frame);
    const now = audio.currentTime * 1000, end = duration();
    if (until !== undefined && now >= until) { audio.pause(); until = undefined; }
    seek.max = String(end); seek.value = String(now);
    time.textContent = clock(now) + ' / ' + clock(end);
    const playback=audio.paused?'play':'pause';
    if (play.dataset.icon!==playback) {play.dataset.icon=playback;play.replaceChildren(icon(playback))}

    let current;
    for (const item of rows) {
      const {row,span,clip,control}=item;
      const inside = span && now >= span.startMs && now < span.endMs;
      const voicing = speechRow === row && (!speech.paused || nativeSpeech);
      const state = voicing || inside && !audio.paused ? 'playing' : inside && (now > 0 || lastClip === row) ? 'paused' : 'idle';
      if (row.dataset.playbackState!==state) row.dataset.playbackState=state;
      if (control.dataset.playing!==String(state==='playing')) {
        control.dataset.playing=String(state==='playing');
        control.replaceChildren(icon(state==='playing'?'pause':'play',16));
      }
      if (state === 'playing') current = row;
      const progress = span && span.endMs>span.startMs ? Math.max(0,Math.min(1,(now-span.startMs)/(span.endMs-span.startMs))) : 0;
      if (progress!==item.progress) {
        item.progress=progress;
        row.style.setProperty('--wave-progress',progress*100+'%');
        if (clip) {
          clip.slider.value=String(Math.round(progress*(span.endMs-span.startMs)));
          clip.slider.setAttribute('aria-valuetext',clock(Number(clip.slider.value))+' / '+clock(span.endMs-span.startMs));
          clip.bars.forEach((bar,i)=>bar.classList.toggle('heard',progress>i/clip.bars.length));
        }
      }
    }
    if (current && activeRow !== current) current.scrollIntoView({behavior:matchMedia('(prefers-reduced-motion: reduce)').matches?'instant':'smooth',block:'nearest'});
    activeRow = current;
    if (!audio.paused && !closed) frame = requestAnimationFrame(sync);
  }
  for (const event of ['play','pause','ended','timeupdate','loadedmetadata','seeked']) audio.addEventListener(event,sync);
  const spans = details.spans ?? [];
  for (const event of ['play','pause','ended']) speech.addEventListener(event,sync);
  async function readLine(entry,index,row) {
    const generation = ++speechRequest;
    const stopping = speechRow === row && (!speech.paused || nativeSpeech);
    audio.pause(); speech.pause(); window.speechSynthesis?.cancel(); nativeSpeech=false;
    speechRow = stopping ? undefined : row;
    sync();
    if (stopping) return;
    try {
      const result = await hub('readCallLine',{...call,index});
      if (generation !== speechRequest || closed) return;
      speech.src = result;
      await speech.play();
    } catch (error) {
      if (closed || generation !== speechRequest) return;
      if (!window.speechSynthesis) throw error;
      await request('assistant-hub:playback');
      if (closed || generation !== speechRequest) return;
      stopPlayback();
      const utterance=new SpeechSynthesisUtterance(entry.text);
      utterance.onstart=()=>{if (generation===speechRequest) {nativeSpeech=true;sync()}};
      utterance.onend=utterance.onerror=()=>{if (generation===speechRequest) {nativeSpeech=false;sync()}};
      window.speechSynthesis.speak(utterance);
    }
  }
  let previousAt;
  for (const [index,entry] of (details.transcript ?? []).entries()) {
    const row = el('article',null,'message transcript-utterance '+entry.role);
    const column = el('div',null,'message-body');
    const content = el('div',null,'utterance-content');
    const span = spans[entry.spanIndex];
    const segment = recording && span && span.endMs > span.startMs;
    row.dataset.role=entry.role;
    mountSender(row,column,senderFor(entry,thread),thread,30);
    const stopLine = () => {
      speechRequest++; nativeSpeech=false; speechRow=undefined;
      speech.pause(); window.speechSynthesis?.cancel();
    };
    const start = () => {
      if (!segment) return readLine(entry,index,row);
      stopLine();
      const within = audio.currentTime*1000 >= span.startMs && audio.currentTime*1000 < span.endMs;
      if (within && !audio.paused) { lastClip=row; return audio.pause(); }
      if (!within || lastClip!==row) audio.currentTime=span.startMs/1000;
      lastClip=row; until=span.endMs; return audio.play();
    };
    const wrap=el('div',null,'voice-wrap'), bar=el('div',null,'voice-bar bubble');
    const control=tool('play',segment?t('播放或暂停这句原声','Play or pause clip'):t('朗读这句','Read this line'),start,'clip-toggle');
    const clip=segment ? clipWave(span,offset=>{
      stopLine(); lastClip=row; until=span.endMs;
      audio.currentTime=(span.startMs+offset)/1000;
      sync();
    }) : undefined;
    bar.style.setProperty('--voice-width',voiceWidth(segment ? span.endMs-span.startMs : 0));
    bar.append(control,clip?.wave ?? icon('waveform'),el('small',segment ? Math.max(1,Math.round((span.endMs-span.startMs)/1000))+'″' : t('朗读','Read'),'slice-time'));
    const transcript=el('div',entry.text,'transcript');
    transcript.hidden=true;
    const convert=button(t('转文字','Transcript'),()=>{
      transcript.hidden=!transcript.hidden; convert.setAttribute('aria-expanded',String(!transcript.hidden));
    },'transcribe');
    convert.setAttribute('aria-expanded','false');
    wrap.append(bar,convert,transcript);
    content.append(wrap); column.append(content); row.append(column);
    const at=entry.startMs!==undefined ? (details.startedAt ?? 0)+entry.startMs : entry.timestamp;
    if (timeBreak(previousAt,at)) body.append(el('time',entry.startMs!==undefined ? clock(entry.startMs) : new Date(at).toLocaleTimeString(), 'timestamp'));
    previousAt=at;
    body.append(row);
    rows.push({row,span,clip,control,at,content,wrap,text:textControl(entry.text,start)});
  }
  clusterRows(rows);
  let textView=false;
  const view=tool('text',t('切换为纯文字视图','Switch to text view'),()=>{
    textView=!textView;
    for (const item of rows) item.content.replaceChildren(textView?item.text:item.wrap);
    const label=textView?t('切换为语音气泡视图','Switch to voice bubbles'):t('切换为纯文字视图','Switch to text view');
    view.replaceChildren(icon(textView?'waveform':'text'));
    view.title=label; view.setAttribute('aria-label',label); view.setAttribute('aria-pressed',String(textView));
    activeRow?.scrollIntoView({block:'nearest'});
  });
  view.setAttribute('aria-pressed','false'); heading.append(view);
  if (!rows.length) body.append(el('p',t('本次通话没有转写。','No transcript for this call.')));
  sync();
  return () => { closed=true; speechRequest++; audio.pause(); speech.pause(); window.speechSynthesis?.cancel(); cancelAnimationFrame(frame); if(url) URL.revokeObjectURL(url); };
}
