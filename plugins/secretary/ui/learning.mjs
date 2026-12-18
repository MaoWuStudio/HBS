// SPDX-License-Identifier: MPL-2.0
import { button, el, hub, t, showError, showNotice } from './view.mjs';
import { timeZoneField } from './time-zone.mjs';

export async function openLearning(dialog, refresh, snapshot, initial = 'chief') {
  const editor = document.querySelector('#editor');
  const line = value => editor.append(el('small', value, 'memory-note'));
  const add = (label, click, cls = 'secondary-action') => {
    const node = button(label, click, cls);
    editor.append(node);
    return node;
  };
  const modelField = (d, label, selected) => {
    const options = [['', t('跟随上级', 'Inherit')], ...snapshot.models.map(m => [m.id, m.name + ' · ' + m.channel])];
    if (!options.some(([id]) => id === selected)) options.push([selected, selected + t('（不可用）', ' (unavailable)')]);
    return d.field(label, selected, 'text', options);
  };
  const render = async (role, replace = false) => {
    const d = dialog(t('角色学习与人格', 'Role learning & persona'), replace ? 'replace' : false);
    const state = await hub('learning', { action:'inspect', role });
    if (!d.heading.isConnected) return;
    const request = (action, data) => hub('learning', { action, role:state.role, ...data });
    const reload = async () => { await refresh(); if (d.heading.isConnected) await render(state.role, true); };
    const submit = async (form, action, data) => {
      await request(action, data);
      await form.back();
      await reload();
    };
    const target = d.field(t('角色', 'Role'), state.role, 'text', state.roles.map(r => [r.id, r.name]));
    target.onchange = () => render(target.value, true).catch(showError);
    const { policy, route, defaults } = state;
    const source = { role:t('角色指定','Role'), plugin:t('秘书默认','Secretary'), task:t('全局 Dream','Dream task'),
      global:t('全局辅助模型','Global auxiliary'), chat:t('角色聊天模型','Role chat model') }[route.source];
    line([source, route.localOnly && t('仅本机','Local only'), !route.available && t('模型不可用','Model unavailable')].filter(Boolean).join(' · '));
    for (const m of route.models) line([m.id, m.reason || (m.local ? t('本机','Local') : t('远程','Remote'))].join(' · '));
    add(t('秘书默认整理模型','Secretary default model'), () => {
      const f = dialog(t('秘书默认整理模型','Secretary default model'));
      const model = modelField(f,t('整理模型','Model'),defaults.model);
      const local = f.field(t('仅在本机整理','Local only'),defaults.localOnly,'checkbox');
      line(t('所有跟随秘书默认的角色都将使用此设置。上级的仅本机限制始终有效。','Applies to all inheriting roles. Parent local-only restrictions always apply.'));
      f.finish(button(t('保存','Save'), () => submit(f,'defaults',{ model:model.value,localOnly:local.checked,expectedRevision:defaults.revision }), 'primary'));
    });
    add(t('角色模型与学习范围','Role model & learning scope'), () => {
      const f = dialog(t('角色模型与学习范围','Role model & learning scope'));
      const model = modelField(f,t('角色整理模型','Role model'),policy.model);
      const schedule = f.field(t('空闲时整理','While idle'),policy.schedule,'text',[
        ['daily',t('每日一次','Daily')],['clock',t('指定时间','Scheduled time')],['idle',t('每次活动结束','After activity')],
        ['threshold',t('累积有效素材','After enough evidence')],['manual',t('仅手动','Manual only')],
      ]);
      const time = f.field(t('每日时间','Time'),policy.time,'time');
      const zone = timeZoneField(t('时区','Time zone'),policy,f.registerCleanup);
      editor.append(zone.wrap);
      const minimum = f.field(t('有效素材数量','Minimum samples'),policy.minimum,'number');
      minimum.min = '1';
      const paint = () => {
        time.parentElement.hidden = zone.wrap.hidden = schedule.value !== 'clock';
        minimum.parentElement.hidden = schedule.value !== 'threshold';
      };
      schedule.onchange = paint;
      paint();
      const controls = [
        ['localOnly',t('仅在本机整理','Local only')],['chat',t('学习本角色的用户原话','Learn from this role’s user messages')],
        ['prediction',t('允许使用本角色的预测改写','Use this role’s prediction edits')],
        ['facts',t('整理私有事实','Private facts')],['preferences',t('学习服务偏好','Learn service preferences')],
        ['modules',t('学习人格模块','Learn persona modules')],['mountNew',t('自动启用新学习模块','Activate new modules automatically')],
        ['skills',t('生成 Skill 候选','Suggest skills')],
      ].map(([key,label]) => [key,f.field(label,policy[key],'checkbox')]);
      line(t('只使用本角色实际发出的改写。原样采纳、仅本机预测以及其他工作区和角色的画像均排除。','Only sent edits for this role qualify. Unchanged suggestions, local-only prediction data and other profiles are excluded.'));
      if (!state.prediction) line(t('当前预测设置不允许跨用途学习。','Current prediction settings prevent reuse.'));
      const prompt = f.field(t('角色整理准则（留空跟随秘书）','Role instructions (blank to inherit)'),policy.prompt,'textarea');
      f.finish(button(t('保存','Save'), () => {
        if (!minimum.value || !minimum.checkValidity()) return minimum.reportValidity();
        const setting = zone.read();
        return submit(f,'configure',{ expectedRevision:state.revision,policy:{
          model:model.value,schedule:schedule.value,time:time.value,timeZone:setting.timeZoneMode === 'system' ? '' : setting.timeZone,
          minimum:Number(minimum.value),prompt:prompt.value,...Object.fromEntries(controls.map(([key,c]) => [key,c.checked])),
        } });
      },'primary'));
    });
    if (!state.allowed) line(t('角色私有记忆或学习目标已关闭。','Private memory or learning targets are disabled.'));
    if (!state.automatic) line(t('秘书自动整理总开关已关闭。','Automatic consolidation is off for all roles.'));
    line([t('待整理','Pending') + ' · ' + state.rounds, state.next && new Date(state.next).toLocaleString()].filter(Boolean).join(' · '));
    const run = add(state.running ? t('正在整理…','Running…') : t('立即整理','Run now'), async () => {
      const result = await request('run');
      if (!result.started) showNotice(t('暂无可整理的新素材。','No eligible new material.'));
      await reload();
    });
    run.disabled = state.running || !state.allowed || !route.available || !state.rounds;
    add(t('刷新记录','Refresh'),reload,'inline-link-btn');
    editor.append(el('h3',t('人格与学习结果','Persona and learning results')));
    line(t('手写模块优先。自动更新会在下次活动或压缩重建时使用，恢复旧版本后会自动锁定。','Handwritten modules take priority. Automatic changes apply at the next activity or compaction rebuild. Restored versions are locked.'));
    add(t('新建手写人格模块','New handwritten persona module'), () => {
      const f = dialog(t('手写人格','Handwritten persona'));
      const preset = state.presets?.length && f.field(t('从人格预设复制表达内容','Copy expression from a preset'),'','text',
        [['',t('自行填写','Write my own')],...state.presets.map(p => [p.id,p.name])]);
      const title = f.field(t('名称','Name'));
      const text = f.field(t('风格和表达','Voice and style'),'','textarea');
      if (preset) {
        line(t('先预览再保存。只复制角色正文和引用的自定义表达模块，原预设、工具和模型设置保持不变。','Review before saving. Copies persona text and custom referenced modules only. The preset, tools and models stay unchanged.'));
        const original = { title:'',text:'' };
        preset.onchange = async () => {
          const id = preset.value;
          try {
            const chosen = id ? await request('preview_preset',{ id }) : original;
            if (!f.heading.isConnected || id !== preset.value) return;
            title.value = chosen.title;
            text.value = chosen.text;
            if (id && !chosen.text) showNotice(t('此预设没有可复制的表达内容。','No expression text to copy.'));
          } catch (error) { showError(error); }
        };
      }
      f.finish(button(t('保存并启用','Save and enable'), () => submit(f,'persona',{ title:title.value,text:text.value }),'primary'));
    });
    const kinds = { phrasing:t('预测画像','Prediction style'),persona:t('手写人格','Handwritten persona'),preference:t('服务偏好','Service preference'),module:t('学习模块','Learned module'),skill:t('Skill 候选','Skill candidate') };
    const details = item => {
      const meta = item.learning;
      const f = dialog(meta?.title || item.id);
      const base = { key:item.key, expectedVersion:item.version };
      const command = (action,data) => submit(f,action,{ ...base,...data });
      if (meta?.kind === 'skill') line(t('仅供检查。请通过技能管理流程审核和启用，候选不会被执行。','For review only. Use skill management to review and enable. Candidates cannot run.'));
      if (item.status === 'active') {
        const text = f.field(t('内容','Content'),item.text,'textarea');
        add(t('保存修改并锁定','Save and lock'),() => command('edit',{ text:text.value }));
        if (meta && meta.kind !== 'skill') add(meta.enabled ? t('停用','Disable') : t('启用','Enable'), () => command(meta.enabled ? 'disable' : 'enable'));
        if (meta?.kind !== 'persona') add(item.pinned ? t('解除锁定','Unlock') : t('锁定','Lock'),() => command(item.pinned ? 'unlock' : 'lock'));
      }
      for (const v of item.versions) {
        editor.append(el('strong','V' + v.version),el('p',v.text,'learning-body'));
        for (const ref of v.sourceRefs) line(ref.sessionId + ' · ' + ref.turnId);
        if (item.status !== 'review' && (v.version !== item.version || item.status === 'removed')) add(t('恢复版本 ','Restore ') + v.version,() => command('restore',{ version:v.version }));
      }
      add(t('彻底遗忘…','Forget…'),async () => {
        const plan = await request('preview_forget',base);
        const confirm = dialog(t('确认遗忘','Confirm forgetting'));
        line(t('将清理关联条目和版本，原始聊天和独立备份仍保留。','Linked entries and revisions will be erased. Chat and independent backups remain.'));
        if (plan.review) line(t('同源条目待复核', 'Related entries to review') + ' · ' + plan.review);
        line(t('条目 / 来源 / 使用记录','Entries / sources / uses') + ' · ' + [plan.entries,plan.sources,plan.turns].join(' / '));
        confirm.finish(button(t('确认遗忘','Forget'),async () => {
          await request('forget',{ ...base,preview:plan.preview });
          await confirm.back();
          await f.back();
          await reload();
        },'danger-btn'));
      },'inline-link-btn');
    };
    for (const item of state.entries) {
      const meta = item.learning;
      const row = add('',() => details(item),'settings-row');
      row.append(el('strong',meta?.title || item.id),el('small',[
        kinds[meta?.kind] || t('事实','Fact'), 'V' + item.version, item.pinned && t('已锁定','Locked'),
        item.status !== 'active' ? item.status : meta && !meta.enabled && t('未启用','Inactive'),
      ].filter(Boolean).join(' · ')));
    }
    editor.append(el('h3',t('整理记录','Consolidation history')));
    for (const record of state.history) {
      const row = el('details',null,'memory-entry');
      row.append(el('summary',new Date(record.at).toLocaleString() + ' · ' + record.trigger + ' · ' + record.changes.length));
      row.append(el('p',[record.model, record.usage.totalTokens != null && record.usage.totalTokens + ' tokens',
        record.usage.credits != null && record.usage.credits + ' credits',record.error].filter(Boolean).join(' · ')));
      row.append(el('small',t('素材序号','Evidence') + ' · ' + record.refs.join(', ')));
      for (const reason of record.skipped) row.append(el('p',reason));
      for (const change of record.changes) {
        const item = state.entries.find(entry => entry.key === change.key);
        if (item) row.append(button([item.learning?.title || item.id,'V' + change.before + ' → V' + change.after].join(' · '),() => details(item),'secondary-action'));
      }
      editor.append(row);
    }
  };
  await render(initial);
}
