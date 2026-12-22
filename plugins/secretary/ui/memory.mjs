// SPDX-License-Identifier: MPL-2.0
import { button, el, hub, icon, newId, t, showError, showNotice } from './view.mjs';

const request = input => hub('memory', input);
const title = () => t('记忆与共享', 'Memory and sharing');
export async function openMemory(dialog, refresh, initial = 'chief') {
  const editor = document.querySelector('#editor');
  let serial = 0;
  const line = text => editor.append(el('small', text, 'memory-note'));
  const action = (label, fn, cls = 'settings-row') => {
    const control = button(label, fn, cls);
    editor.append(control);
    return control;
  };
  const render = async (role, replace = false) => {
    const stamp = ++serial;
    const d = dialog(title(), replace ? 'replace' : false);
    const state = await request({ action: 'inspect', role });
    if (stamp !== serial || !d.heading.isConnected) return;
    const selected = state.roles.find(r => r.id === state.role);
    const roleId = selected.id;
    const target = d.field(t('使用者', 'Recipient'), roleId, 'text', state.roles.map(r => [r.id, r.name]));
    target.onchange = () => render(target.value, true).catch(showError);
    const reload = async () => {
      await refresh();
      await render(roleId, true);
    };
    const commit = async input => {
      await request(input);
      await reload();
    };
    const policy = state.policy;
    const summaryCard = el('section', null, 'hub-summary-card');
    if (policy) {
      const labels = {
        mixed: t('私有和已共享', 'Private and shared'), private: t('仅私有', 'Private only'),
        shared: t('仅共享', 'Shared only'), off: t('关闭长期记忆', 'Long-term memory off'),
      };
      const policyBtn = button('', () => {
        const form = dialog(selected.name);
        const mode = form.field(t('记忆范围', 'Memory access'), policy.mode, 'text', Object.entries(labels));
        const budget = form.field(t('记忆预算（tokens）', 'Memory budget (tokens)'), String(policy.budget), 'number');
        budget.min = '0';
        const profile = form.field(t('使用称呼与回复语言', 'Use name and reply language'), policy.profile, 'checkbox');
        const occupation = form.field(t('使用职业', 'Use occupation'), policy.occupation, 'checkbox');
        const instructions = form.field(t('使用通用说明', 'Use general instructions'), policy.instructions, 'checkbox');
        if (roleId !== 'chief') line(t('职业和通用说明也需要主秘书已获授权。', 'Occupation and instructions require access for the chief as well.'));
        const name = form.field(t('单独称呼（可选）', 'Name override (optional)'), policy.name);
        const replyLanguage = form.field(t('单独回复语言（可选）', 'Reply language override (optional)'), policy.replyLanguage);
        form.finish(button(t('保存', 'Save'), async () => {
          if (!budget.value || !budget.checkValidity()) return budget.reportValidity();
          await request({ action: 'configure', role: roleId, policy: { mode: mode.value, budget: Number(budget.value),
            profile: profile.checked, occupation: occupation.checked, instructions: instructions.checked,
            name: name.value, replyLanguage: replyLanguage.value } });
          await form.back();
          await reload();
        }, 'primary'));
      }, 'settings-row');
      policyBtn.append(
        el('strong', t('使用范围与资料', 'Memory and profile') + ' · ' + labels[policy.mode]),
        el('small', Object.values(state.fields).join(' · ') || t('未使用个人资料', 'No personal profile in use')),
        icon('chevron', 14),
      );
      summaryCard.append(policyBtn);
    }
    const { tokens, budget, selected: included, excluded } = state.selection;
    summaryCard.append(el('small', t('下次装配', 'Next assembly') + ' · ' + included.length + t(' 条', ' entries') + ' · ' + tokens + ' / ' + budget + ' tokens', 'memory-note'));
    if (excluded.length) summaryCard.append(el('small', t('超出预算的条目本次不装配。', 'Entries over budget are omitted from this assembly.'), 'memory-note'));
    editor.append(summaryCard);
    const local = state.collections.find(c => !c.personal);
    const edit = (collection, item) => {
      const form = dialog(item ? collection.title : t('添加记忆', 'Add memory'));
      const topic = form.field(t('主题', 'Topic'), item?.topic ?? 'about', 'text', [
        ['about', t('关于我', 'About me')], ['people', t('人物', 'People')],
        ['preferences', t('偏好', 'Preferences')], ['routines', t('惯例', 'Routines')],
      ]);
      const text = form.field(t('记忆正文', 'Memory text'), item?.text, 'textarea');
      const layer = form.field(t('保留方式', 'Retention'), item?.layer ?? 'long', 'text',
        [['long', t('长期', 'Long-term')], ['recent', t('近期', 'Recent')]]);
      const pinned = form.field(t('固定条目', 'Pin entry'), item?.pinned, 'checkbox');
      const end = item?.expiresAt ? new Date(item.expiresAt) : null;
      const expiry = form.field(t('有效期至（可选）', 'Expires (optional)'),
        end ? new Date(+end - end.getTimezoneOffset() * 60000).toISOString().slice(0,16) : '', 'datetime-local');
      const base = { collection: collection.id, id: item?.id, expectedVersion: item?.version };
      const done = async () => { await form.back(); await reload(); };
      if (item) {
        if (item.status && item.status !== 'active') line(t('当前未参与装配，保存后重新启用。', 'Not in use. Saving reactivates this entry.'));
        for (const ref of item.sourceRefs ?? []) line([t('来源记录','Source'),ref.sessionId,ref.turnId].join(' · '));
        for (const ref of item.derivedFrom ?? []) line([t('派生依据','Derived from'),ref.key,'V'+ref.version].join(' · '));
        if (item.copyOf) line(t('独立副本', 'Independent copy') + ' · V' + item.copyOf.version);
        line('V' + item.version + ' · ' + new Date(item.updatedAt).toLocaleString());
        const destinations = state.collections.filter(c => c.id !== collection.id);
        if (destinations.length) {
          const destination = form.field(t('独立副本目标', 'Independent copy destination'), '', 'text',
            [['', t('选择集合', 'Select a collection')], ...destinations.map(c => [c.id, c.title])]);
          action(t('复制到所选集合', 'Copy to selected collection'), async () => {
            if (!destination.value) return destination.focus();
            await request({ ...base, action:'copy', destination: destination.value });
            await done();
          });
        }
        const confirm = async forget => {
          const plan = forget ? await request({ ...base, action: 'preview_forget' }) : null;
          const check = dialog(forget ? t('彻底遗忘', 'Forget') : t('移出记忆库', 'Remove from memory'));
          line(item.text);
          if (plan) {
            if (plan.review) line(t('同源条目待复核', 'Related entries to review') + ' · ' + plan.review);
            line(t('历史版本', 'Versions') + ' · ' + plan.versions + '   ' + t('原文匹配轮次', 'Matching turns') + ' · ' + plan.matchingTurns);
            line(t('将刷新本机记忆文件，旧整理任务须重新核对授权。', 'Local memory files will be refreshed and pending learning will be rechecked.'));
            line(t('受影响的使用者', 'Affected recipients') + ' · ' + plan.affected.join('、'));
            line(t('含副本和派生记录', 'Including copies and derivatives') + ' · ' + plan.entries);
            line(t('来源记录', 'Source records') + ' · ' + plan.sources + '   ' + t('关联对话轮次', 'Related turns') + ' · ' + plan.turns);
            line(t('清除关联记忆与版本，停用已识别的回放、摘要和学习来源。聊天原文保留。无法撤回外部请求或清理独立备份与第三方存储。',
              'Remove linked entries and versions. Known replay, summary and learning sources will be disabled. Original chats remain. External requests, separate backups and third-party storage cannot be erased here.'));
          } else line(t('停止使用这条记忆，保留原文和独立副本。', 'Stop using this entry. Keep original conversations and independent copies.'));
          check.finish(button(t('确认', 'Confirm'), async () => {
            const result = await request({ ...base, action: forget ? 'forget' : 'remove', preview: plan?.preview });
            await check.back();
            await done();
            if (result.pending?.length) showNotice(result.pending.join(' · '));
            else if (forget) showNotice(t('已遗忘关联记忆', 'Linked memories forgotten') + ' · ' + result.entries);
          }, 'danger-btn'));
        };
        if (item.status !== 'removed') action(t('移出记忆库', 'Remove from memory'), () => confirm(false));
        action(t('彻底遗忘…', 'Forget…'), () => confirm(true));
      }
      form.finish(button(t('保存', 'Save'), async () => {
        await request({ action: 'save', collection: collection.id, entry: {
          id: item?.id ?? newId(), expectedVersion: item?.version ?? 0, topic: topic.value,
          text: text.value, layer: layer.value, pinned: pinned.checked, expiresAt: expiry.value ? +new Date(expiry.value) : null,
        } });
        await done();
      }, 'primary'));
    };
    for (const collection of state.collections) {
      editor.append(el('h3', (collection.personal ? t('个人集合', 'Personal collection') : t('角色私有', 'Private')) + ' · ' + collection.title, 'hub-section-heading'));
      const grants = collection.grants.filter(g => g.role === roleId);
      const full = grants.find(g => !g.entry);
      const share = async (enabled, item, fixedVersion, recipient = selected) => {
        const form = dialog(enabled ? t('共享只读记忆', 'Share read-only memory') : t('取消共享', 'Revoke access'));
        line(recipient.name + ' · ' + collection.title + (item ? ' · ' + item.text : ''));
        line(enabled ? t('允许使用者读取所选内容。共享整个集合会替换已有的单条授权，并包含将来新增的条目。', 'The recipient can read selected content. Sharing a collection replaces individual grants and includes future entries.')
          : t('撤销这项授权，其他使用者不受影响。独立副本保留。', 'Revoke this grant without affecting other recipients. Independent copies remain.'));
        if (item && !enabled && collection.grants.some(g => g.role === recipient.id && !g.entry)) {
          line(t('仅排除此条。该集合的其他记忆和将来新增的条目仍然共享。','Exclude just this entry. Other and future entries remain shared.'));
        }
        if (enabled && recipient.kind === 'app') line(t('插件可能自行保存已读取的内容。', 'The plugin may keep its own copy.'));
        form.finish(button(t('确认', 'Confirm'), async () => {
          await request({ action: 'share', role: recipient.id, collection: collection.id, enabled, entry: item?.id, fixedVersion });
          await form.back();
          await reload();
        }, 'primary'));
      };
      if (collection.personal) {
        const users = state.roles.filter(r => collection.grants.some(g => g.role === r.id)).map(r => r.name);
        if (users.length) line(t('已授权', 'Authorized') + ' · ' + users.join('、'));
        action(full ? t('取消集合共享', 'Revoke collection') : t('共享整个集合', 'Share collection'), () => share(!full));
      }
      for (const entry of collection.entries) {
        const row = el('section', null, 'memory-entry');
        const grant = grants.find(g => g.entry === entry.id) ?? (full && !full.except?.includes(entry.id) ? full : undefined);
        const reason = excluded.find(r => r.key === entry.key)?.reason;
        const inactive = { removed:t('已移出','Removed'), review:t('待复核','Needs review'), expired:t('已过期','Expired') }[entry.status];
        const status = inactive || (reason === 'pinned_conflict' ? t('固定项超出预算', 'Pinned entry exceeds budget')
          : reason === 'oversized' ? t('单条超过预算','Entry too large') : reason ? t('超出预算', 'Over budget') : included.some(r => r.key === entry.key) ? t('已选入', 'Included') : '');
        const body = button('', () => edit(collection, entry), 'settings-row');
        body.append(el('strong', entry.text), el('small', [entry.pinned && t('固定', 'Pinned'), status, grant?.fixed && 'V' + grant.fixed].filter(Boolean).join(' · ')));
        row.append(body);
        if (collection.personal && (!inactive || grant)) {
          row.append(button(grant ? t('取消单条授权', 'Revoke entry') : t('共享此条', 'Share entry'), () => share(!grant, entry), 'inline-link-btn'));
          if (!grant) row.append(button(t('固定共享当前版本', 'Share fixed version'), () => share(true, entry, entry.version), 'inline-link-btn'));
        }
        const users = state.roles.flatMap(user => {
          const matches = collection.grants.filter(g => g.role === user.id);
          const access = matches.find(g => g.entry === entry.id) ?? matches.find(g => !g.entry && !g.except?.includes(entry.id));
          return access ? [{user,access}] : [];
        });
        if (users.length || entry.usage?.length) {
          const detail = el('details', null, 'ledger-fold');
          const sum = el('summary');
          sum.append(
            el('span', t('授权与使用记录', 'Access and usage'), 'ledger-fold-title'),
            el('span', String(users.length), 'ledger-fold-meta'),
          );
          const arrow = el('span', null, 'ledger-fold-arrow');
          arrow.append(icon('chevron', 12));
          sum.append(arrow);
          detail.append(sum);
          const detailBody = el('div', null, 'ledger-fold-list');
          for (const { user, access } of users) {
            const type = !access.entry ? t('整个集合', 'Collection') : access.fixed ? 'V' + access.fixed : t('跟随更新', 'Live');
            detailBody.append(button([user.name, type, t('撤销此条', 'Revoke entry')].join(' · '), () => share(false, entry, undefined, user), 'settings-row is-action'));
          }
          for (const use of entry.usage ?? []) {
            const user = state.roles.find(r => r.id === use.role);
            detailBody.append(el('small', [user?.name, 'V' + use.version, use.activities + t(' 次活动曾使用', ' activities')].join(' · '), 'memory-note'));
          }
          detail.append(detailBody);
          row.append(detail);
        }
        editor.append(row);
      }
      action(t('添加记忆', 'Add memory'), () => edit(collection));
    }
    if (local && policy.mode === 'off') line(t('已关闭自动装配，私有记忆仍保留。', 'Automatic inclusion is off. Private entries are retained.'));
    action(t('新建个人集合', 'New personal collection'), () => {
      const form = dialog(t('新建个人集合', 'New personal collection'));
      const name = form.field(t('集合名称', 'Collection name'));
      form.finish(button(t('创建', 'Create'), async () => {
        const value = name.value;
        if (!value.trim()) return name.focus();
        await form.back();
        await commit({ action:'create_collection', title:value });
      }, 'primary'));
    });
  };
  await render(initial);
}
