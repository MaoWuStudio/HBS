// SPDX-License-Identifier: MPL-2.0
import { attachUi, el, locale, t } from './view.mjs';
import { roundedPicker } from './choices.mjs';

const localZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
const system = 'system';

function describe(zone, date) {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: zone, timeZoneName: 'longOffset' }).formatToParts(date);
  const offset = parts.find(part => part.type === 'timeZoneName')?.value.replace('GMT', 'UTC') ?? '';
  const [, sign, hours, minutes] = /([+-])(\d+):(\d+)/.exec(offset) ?? [];
  const order = sign ? (sign === '-' ? -1 : 1) * (Number(hours) * 60 + Number(minutes)) : 0;
  const name = new Intl.DateTimeFormat(locale(), { timeZone: zone, timeZoneName: 'longGeneric' })
    .formatToParts(date).find(part => part.type === 'timeZoneName')?.value;
  const title = name && !/^(?:GMT|UTC)/.test(name) ? name + ' · ' + zone : zone;
  return { zone, order, title, offset, name };
}

// Keep legacy identifiers even if the current ICU lists only their canonical alias.
// Build the complete regional list on demand, including the fallback picker.
export function timeZoneField(label, preference, registerCleanup) {
  const wrap = el('div', label, 'choice-field time-zone-field');
  const select = el('select');
  select.setAttribute('aria-label', label);
  wrap.append(select);
  const initial = preference?.timeZoneMode === system || !preference?.timeZone ? system : preference.timeZone;
  let listed;
  function populate(all) {
    const date = new Date();
    const local = localZone();
    const selected = select.value || initial;
    const stamp = JSON.stringify([locale(), local, date.getFullYear(), date.getMonth(), date.getDate(), date.getHours()]);
    if (listed === stamp) return;
    const localInfo = describe(local, date);
    const options = document.createDocumentFragment();
    const follow = new Option(t('跟随系统', 'Follow system') + ' · ' + localInfo.offset + ' · ' + local, system);
    follow.dataset.hbsLabel = t('跟随系统', 'Follow system');
    follow.dataset.hbsDetail = localInfo.offset + ' · ' + local;
    options.append(follow);
    const identifiers = new Set([local, 'UTC']);
    if (initial !== system) identifiers.add(initial);
    if (all) {
      for (const id of Intl.supportedValuesOf?.('timeZone') ?? []) identifiers.add(id);
      listed = stamp;
    }
    const zones = [...identifiers].map(zone => describe(zone, date));
    zones.sort((a, b) => a.order - b.order || a.zone.localeCompare(b.zone));
    for (const item of zones) {
      const name = item.offset === item.title ? item.title : item.offset + ' · ' + item.title;
      const choice = new Option(name, item.zone);
      choice.dataset.hbsLabel = item.zone;
      choice.dataset.hbsDetail = item.offset + (item.name && !/^(?:GMT|UTC)/.test(item.name) ? ' · ' + item.name : '');
      choice.dataset.hbsKeywords = item.offset.replace(/([+-])0/, '$1') + ' ' + item.offset.replace(':', '');
      options.append(choice);
    }
    select.querySelectorAll('option').forEach(option => option.remove());
    select.append(options);
    select.value = selected;
  }
  populate(false);
  for (const name of ['pointerdown', 'focusin', 'keydown', 'click']) wrap.addEventListener(name, () => populate(true), true);
  if (!attachUi('controls', registerCleanup, ui => ui.enhanceSelect(select, {
    searchLabel: t('搜索地区、时区或 UTC 偏移', 'Search region, time zone or UTC offset'),
    emptyLabel: t('没有匹配的时区', 'No matching time zones'),
  }))) roundedPicker(select, label);
  const resolve = () => select.value === system ? localZone() : select.value;
  const read = () => ({ timeZoneMode: select.value === system ? system : 'fixed', timeZone: resolve() });
  return { wrap, select, resolve, read };
}
