// SPDX-License-Identifier: MPL-2.0
// Non-React page. Playback receives only a player's view, never the world state or an actor lease.
const $ = id => document.getElementById(id);
const draft = $('draft'), options = $('options'), status = $('status'), suggest = $('suggest');
const state = { surface: '游玩', saves: '雨夜', actors: '阿舟' };
const views = {
  雨夜: { 阿舟: '你在渡口等朋友小禾，听见河对岸传来两声船笛。', 小禾: '你划船靠近渡口，看见朋友阿舟撑着一盏灯。' },
  初晴: { 阿舟: '雨停了，朋友小禾将一封信交给你。', 小禾: '朋友阿舟收下了信，却迟迟没有拆开。' },
};
// First 24 hex digits of SHA-256("boat") and SHA-256("letter"), matching the stage actor key.
const actors = { 阿舟: '25cdb46d8d2115a24eb15c3c', 小禾: 'f80105efab6d863fd8fc243d' };
const uid = () => [...crypto.getRandomValues(new Uint32Array(4))].join('-');
const savedDrafts = new Map(), requests = new Map();
const timelines = new Map(Object.keys(views).map(save => [save, uid()]));
let revision = 0, current, composing = false;
function request(type, fields) {
  const requestId = uid();
  return new Promise((resolve, reject) => {
    requests.set(requestId, { resolve, reject });
    parent.postMessage({ channel: 'hbs:app', type, requestId, ...fields }, '*');
  });
}
window.addEventListener('message', ({ source, data }) => {
  if (source !== parent || !data) return;
  if (data.channel === 'hbs:app-ready') {
    suggest.disabled = !data.capabilities?.predictionV1;
    if (suggest.disabled) clear();
  } else if (data.channel === 'hbs:ui-environment') {
    document.documentElement.dataset.theme = data.theme;
    for (const [key, value] of Object.entries(data.tokens ?? {})) document.documentElement.style.setProperty(key, value);
  } else if (data.channel === 'hbs:app-result') {
    const pending = requests.get(data.requestId);
    requests.delete(data.requestId);
    if (data.result.ok) pending?.resolve(data.result.value);
    else pending?.reject(data.result.error);
  } else if (data.channel === 'hbs:app-context' && data.context?.active === false) clear();
  else if (data.channel === 'hbs:workbench-changed' && data.capability === 'predictionV1'
    && data.value?.type === 'expired' && current?.receiptId === data.value.receiptId) clear();
});
function action(label, run) {
  const button = document.createElement('button');
  button.textContent = label;
  button.onclick = run;
  return button;
}
function playback() { return state.surface === '游玩'; }
function scope() { return playback() ? JSON.stringify([state.saves, timelines.get(state.saves), state.actors]) : state.surface; }
function perspective() {
  if (state.surface === '商店') return '这是一部关于渡口和来信的互动小说。你正在了解作品。';
  if (state.surface === '工坊') return '你在设计一段雨夜重逢的开场，正考虑场景的音效和叙事节奏。';
  return '你是' + state.actors + '。' + views[state.saves][state.actors];
}
function clear() {
  if (current) void request('prediction:cancel', { predictionRequestId: current.id }).catch(() => {});
  current = undefined;
  status.textContent = '';
  options.replaceChildren();
}
function refresh() {
  clear();
  $('play').hidden = !playback();
  $('observation').textContent = perspective();
  for (const group of Object.keys(state)) {
    for (const button of $(group).children) button.setAttribute('aria-pressed', String(button.textContent === state[group]));
  }
  draft.value = savedDrafts.get(scope()) ?? '';
}
function switchers(group, names) {
  $(group).replaceChildren(...names.map(name => action(name, () => {
    state[group] = name;
    refresh();
  })));
}
switchers('surface', ['商店', '工坊', '游玩']);
switchers('saves', Object.keys(views));
switchers('actors', Object.keys(actors));
$('restore').onclick = () => {
  for (const actor of Object.keys(actors)) savedDrafts.delete(JSON.stringify([state.saves,timelines.get(state.saves),actor]));
  timelines.set(state.saves, uid());
  revision++;
  refresh();
  status.textContent = '已读档';
};
refresh();
draft.addEventListener('input', () => { clear(); savedDrafts.set(scope(), draft.value); });
draft.addEventListener('compositionstart', () => { composing = true; clear(); });
draft.addEventListener('compositionend', () => { composing = false; });
window.addEventListener('pagehide', clear);
async function observe(run, event) {
  if (run.receiptId) await request('prediction:observe', { receiptId: run.receiptId, event });
}
function expired(run) {
  return run !== current || composing || draft.value !== run.text || run.scope !== scope() || run.revision !== revision;
}
suggest.onclick = async () => {
  if (composing || draft.selectionStart !== draft.value.length) return;
  clear();
  const run = { id: uid(), text: draft.value, scope: scope(), revision };
  current = run;
  status.textContent = '正在生成…';
  const scene = {
    objectId: 'ferry', inputTarget: 'draft', stateVersion: String(revision),
    ...(playback() ? { instanceId: state.saves, timelineId: timelines.get(state.saves), participantId: actors[state.actors], rolePlay: true,
      sessionProfileId: 'stage-actor', stateVersion: 'scene:' + timelines.get(state.saves) + ':' + actors[state.actors] + ':' + revision } : {}),
  };
  try {
    const result = await request('prediction:suggest', { request: {
      scene, predictionRequestId: run.id, profileScopeKey: state.surface,
      mode: run.text.trim() ? 'completion' : 'next_turn', draftText: run.text, count: 4,
      sceneContext: perspective(),
      contextBlocks: playback() ? [{ visibility: 'user', id: 'weather', title: '天气', content: state.saves }] : undefined,
      directionHint: playback() ? '从这个角色看到的事实出发，给出不同意图的第一人称行动或对白。' : '提出针对当前页面的不同问题。',
    } });
    if (expired(run) || result.predictionRequestId !== run.id) return;
    run.receiptId = result.receiptId;
    status.textContent = result.candidates.length ? '选择后可继续编辑' : '本轮没有建议';
    for (const text of result.candidates) options.append(action(text, async () => {
      if (expired(run) || run.accepting || draft.selectionStart !== draft.value.length) return;
      run.accepting = true;
      try { await observe(run, 'accepted'); }
      catch { if (!expired(run)) clear(); return; }
      if (expired(run)) return;
      draft.value += text;
      savedDrafts.set(scope(), draft.value);
      clear();
      draft.focus();
    }));
    if (result.candidates.length) await observe(run, 'shown');
  } catch {
    if (expired(run)) return;
    clear();
    status.textContent = '请检查预测权限、模型和用量限制。';
  }
};
