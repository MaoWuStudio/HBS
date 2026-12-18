// SPDX-License-Identifier: MPL-2.0
import { button, el, hub, locale, t } from './view.mjs';

export function githubRoute(github) {
  if (!github) return '';
  if (github.connection==='public') return t('GitHub 匿名 API · 仅公开仓库','Anonymous GitHub API · public repositories only');
  return github.visibility==='authorized' ? t('秘书托管账号 · 含已授权私有仓库','Managed account · includes authorized private repositories')
    : t('秘书托管账号 · 仅公开仓库','Managed account · public repositories only');
}

export function planFields(d, source, controls, localTime, account) {
  const editor = document.querySelector('#editor');
  const { kind, minutes, readOnly, watch, phone, specialist, at } = controls;
  const current = source.plan ?? {};
  const github = current.github;
  const timing = source.timing ?? {};
  const mode = d.field(t('执行方式','Execution'),current.kind ?? 'agent','text',[
    ['agent',t('独立会话核查','Agent inspection')],['reminder',t('原样发送文字提醒','Send reminder as written')],
    ['github',t('GitHub 只读巡检','Read-only GitHub monitoring')],
  ]);
  const observation = d.field(t('观察来源','Observation source'),current.observation ?? '','text',[
    ['',t('自动识别','Automatic')],['web',t('网页和搜索','Web and search')],['files',t('本地文件','Local files')],
    ['screen',t('屏幕','Screen')],['history',t('聊天历史','Chat history')],['github','GitHub'],
    ['email',t('邮件','Mail')],['calendar',t('日历','Calendar')],['drive',t('云盘','Drive')],
  ]);
  const bound = d.field(t('结束条件','End condition'),timing.maxRuns ? 'count' : timing.endAt ? 'time' : 'none','text',[
    ['none',t('持续执行','Keep running')],['time',t('截至指定时间','End at')],['count',t('执行指定次数','Occurrence count')],
  ]);
  const end = d.field(t('截止时间','End time'),timing.endAt ? localTime(timing.endAt) : '','datetime-local');
  const count = d.field(t('执行次数','Occurrences'),timing.maxRuns ?? 7,'number');
  count.min='1';
  const first = d.field(t('包含开始时刻','Include first occurrence'),timing.includeStart !== false,'checkbox');
  const last = d.field(t('包含截止时刻','Include end time'),timing.includeEnd !== false,'checkbox');
  const info = el('small','','memory-note');
  editor.append(info);
  const startNotice = d.field(t('开始提醒（可选）','Start message (optional)'),current.startNotice ?? '');
  const finalReport = d.field(t('结束后汇报覆盖情况','Report coverage at the end'),current.finalReport !== false,'checkbox');
  const offline = d.field(t('离线后恢复','After downtime'),current.offline ?? 'catch_up','text',[
    ['catch_up',t('合并补查或补报一次','Catch up once')],['skip',t('跳过并记录','Skip and record')],
  ]);
  const connection = d.field(t('GitHub 连接','GitHub connection'),github?.connection ?? 'public','text',[
    ['public',t('公开 API（匿名只读）','Public API (anonymous)')],
    ['github',t('秘书托管账号','Managed account') + ' · ' + (account?.accountLogin || t('未确认','Unverified'))],
  ]);
  const repos = d.field(t('仓库（每行一个 owner/repo）','Repositories (owner/repo per line)'),github?.repos.join('\n') ?? '','textarea');
  const managed = el('small',account?.repos?.length ? t('已托管 · ','Managed · ')+account.repos.join(', ') : t('未选择托管仓库','No managed repositories'),'memory-note');
  editor.append(managed);
  const privateRepos = d.field(t('允许读取所列托管私有仓库','Allow listed managed private repositories'),github?.visibility === 'authorized','checkbox');
  const events = [['pulls','PR'],['issues','Issue'],['comments',t('普通评论','Comments')],['reviews','Review'],['inline',t('行内评论','Inline comments')]]
    .map(([key,label]) => [key,d.field(label,github?.events?.includes(key) ?? true,'checkbox')]);
  const external = d.field(t('关注组织外贡献者，身份不明时标注待核实','External contributors, flag uncertain membership'),github?.externalOnly ?? true,'checkbox');
  const exclude = d.field(t('排除的账号（逗号分隔）','Exclude accounts (comma separated)'),github?.exclude.join(', ') ?? '');
  const summary = d.field(t('只在结束时汇报变化，覆盖故障仍提醒','Summarize changes at end, still flag gaps'),current.notify === 'summary','checkbox');
  const advanced = el('details',null,'routine-baseline');
  advanced.append(el('summary',t('限定工具和来源','Restrict tools and sources')));
  editor.append(advanced);
  const lists = [
    ['allowedTools',t('工具名称','Tool names')],['allowedDomains',t('实际访问域名','Destination domains')],
    ['allowedConnections',t('连接 ID','Connection IDs')],['allowedRepos',t('授权仓库','Authorized repositories')],
  ].map(([key,label])=>{
    const field=d.field(label,source.authority?.[key]?.length === 0 ? '[]' : source.authority?.[key]?.join(', ') ?? '');
    advanced.append(field.parentElement);
    return [key,field];
  });
  advanced.append(el('small',t('逗号分隔。留空沿用角色权限，输入 [] 禁止使用该类来源。GitHub API 域名为 api.github.com。','Comma separated. Blank inherits role access. [] blocks that category. GitHub API uses api.github.com.'),'memory-note'));
  const hide = (control, value) => { control.parentElement.hidden = value; };
  const bounded = () => kind.value==='interval' && bound.value!=='none';
  const paint = () => {
    const interval=kind.value==='interval', git=mode.value==='github', reminder=mode.value==='reminder';
    hide(observation,git || reminder);
    hide(bound,!interval);
    hide(end,!interval || bound.value!=='time');
    hide(count,!interval || bound.value!=='count');
    hide(first,!interval);
    hide(last,!interval || bound.value!=='time');
    hide(startNotice,reminder || !interval);
    hide(finalReport,reminder || !bounded());
    hide(summary,!git || !bounded() || !finalReport.checked);
    managed.hidden=!git || connection.value!=='github';
    hide(privateRepos,managed.hidden);
    for (const control of [repos,connection,external,exclude,...events.map(([,field])=>field)]) hide(control,!git);
    for (const control of [readOnly,watch,phone]) hide(control,git || reminder);
    info.hidden=!bounded();
    const ms=Number(minutes.value)*60000;
    const total=bound.value==='count' ? Number(count.value) : Math.floor((Date.parse(end.value)-Date.parse(at.value)-(last.checked?0:1))/ms)+(first.checked?1:0);
    info.textContent=Number.isSafeInteger(total)&&total>0 ? t('共 '+total+' 次','Occurrences · '+total) : t('此区间没有有效时点','No valid occurrence');
  };
  for (const field of [mode,kind,bound,minutes,at,end,first,last,count,connection,finalReport]) {
    field.addEventListener('change',paint);
    field.addEventListener('input',paint);
  }
  paint();
  const read = () => {
    const git=mode.value==='github', agent=mode.value==='agent';
    const timing={};
    if (kind.value==='interval') {
      timing.include_start=first.checked;
      if (bound.value==='count') timing.max_runs=Number(count.value);
      if (bound.value==='time') {
        if (!Number.isFinite(Date.parse(end.value))) throw new Error(t('请选择截止时间。','Select an end time.'));
        timing.end_at=new Date(end.value).toISOString();
        timing.include_end=last.checked;
      }
    }
    const plan={kind:mode.value,offline:offline.value,
      ...(agent && observation.value && {observation:observation.value}),
      ...(mode.value!=='reminder' && kind.value==='interval' && startNotice.value.trim() && {startNotice:startNotice.value.trim()}),
      ...(bounded() && mode.value!=='reminder' && {finalReport:finalReport.checked}),
      ...(git && { notify:bounded() && finalReport.checked && summary.checked ? 'summary':'changes',github:{
        repos:repos.value.split(/[\s,，]+/u).filter(Boolean),connection:connection.value,
        visibility:connection.value==='github' && privateRepos.checked ? 'authorized':'public',
        events:events.filter(([,c])=>c.checked).map(([id])=>id),externalOnly:external.checked,
        exclude:exclude.value.split(/[\s,，]+/u).filter(Boolean),
      }}),
    };
    const authority={readOnly:!agent || readOnly.checked};
    for (const [key,field] of lists) {
      const value=field.value.trim();
      if (value) authority[key]=value==='[]'?[]:value.split(/[\s,，]+/u).filter(Boolean);
    }
    return { plan,...timing,authority,
      watchMode:agent && watch.checked,callOnTrigger:agent && phone.checked };
  };
  const result=el('p','','memory-note');
  editor.append(button(t('检查后台能力','Check background access'), async () => {
    const params=read();
    const { preflight }=await hub('routine',{action:'preflight',...params,specialistId:specialist.value || null});
    result.textContent=[githubRoute(params.plan.github),
      preflight.ready ? t('本地配置通过','Local checks passed') : t('不可执行，保存后暂停','Blocked, will save paused'),
      preflight.retryAt ? t('限流至 ','Rate limited until ')+new Date(preflight.retryAt).toLocaleString(locale())
        : preflight.ready && params.plan.github && t('仓库访问需实际核验','Repository access still requires verification'),
      preflight.tools.join(', '),...preflight.problems,...preflight.excluded.map(item=>item.name+' · '+item.reason)].filter(Boolean).join('\n');
  },'secondary-action'),result);
  return read;
}
