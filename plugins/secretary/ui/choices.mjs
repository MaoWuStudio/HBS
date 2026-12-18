// SPDX-License-Identifier: MPL-2.0
import { el, icon, newId, t } from './view.mjs';

export function roundedPicker(select, label) {
  select.hidden = true;
  const trigger = el('button', null, 'choice-trigger');
  trigger.type = 'button';
  trigger.setAttribute('role','combobox');
  trigger.setAttribute('aria-label',label);
  trigger.setAttribute('aria-haspopup','listbox');
  const list = el('div',null,'choice-list');
  list.popover='auto';
  list.id='choice-'+newId();
  list.setAttribute('role','listbox');
  trigger.setAttribute('aria-controls',list.id);
  const sync=()=>trigger.replaceChildren(select.selectedOptions[0]?.text ?? '',icon('down',16));
  const close=()=>{list.hidePopover();trigger.focus()};
  const open=()=>{
    if(list.matches(':popover-open')) return close();
    const rect=trigger.getBoundingClientRect();
    const frag=document.createDocumentFragment();
    let group;
    for(const option of select.options) {
      const parent=option.parentElement;
      if(parent.tagName==='OPTGROUP' && parent!==group) frag.append(el('small',parent.label));
      group=parent;
      const choice=el('button',option.text);
      choice.type='button';choice.disabled=option.disabled;
      choice.setAttribute('role','option');choice.setAttribute('aria-selected',String(option.selected));
      choice.onclick=()=>{select.value=option.value;select.dispatchEvent(new Event('input',{bubbles:true}));select.dispatchEvent(new Event('change'));sync();close()};
      frag.append(choice);
    }
    list.replaceChildren(frag);
    list.style.width=rect.width+'px';
    list.showPopover();
    const listHeight=list.offsetHeight;
    list.style.left=rect.left+'px';
    list.style.top=Math.max(6,rect.bottom+listHeight<innerHeight?rect.bottom+3:rect.top-listHeight-3)+'px';
    (list.querySelector('[aria-selected=true]:enabled')??list.querySelector('button:enabled'))?.focus();
  };
  list.ontoggle=e=>trigger.setAttribute('aria-expanded',String(e.newState==='open'));
  trigger.setAttribute('aria-expanded','false');
  trigger.onclick=open;
  trigger.onkeydown=e=>{if(['ArrowDown','ArrowUp'].includes(e.key)){e.preventDefault();open()}};
  list.onkeydown=e=>{
    const options=[...list.querySelectorAll('button:enabled')],index=options.indexOf(document.activeElement);
    if(e.key==='Escape'){e.preventDefault();e.stopPropagation();close();return}
    const dest={ArrowDown:(index+1)%options.length,ArrowUp:(index-1+options.length)%options.length,Home:0,End:options.length-1}[e.key];
    if(dest!==undefined){e.preventDefault();options[dest]?.focus()}
  };
  select.addEventListener('change',sync);
  select.after(trigger,list);queueMicrotask(sync);
}
export function capabilityChecks(container, groups, saved = [], options = {}) {
  const selected = new Set(saved);
  for (const group of groups) {
    const panel = el('details', null, 'capability-pack');
    const summary = el('summary');
    const list = el('fieldset', null, 'checks');
    const head = el('span', null, 'pack-head');
    head.append(el('strong', group.name));
    if (group.description) head.append(el('small', group.description, 'pack-desc'));
    const badge = el('small', '', 'mini-badge pack-count');
    const master = el('input');
    master.type = 'checkbox';
    master.setAttribute('aria-label', group.name);
    summary.append(icon('down', 14), head, badge, master);
    const controls = [];
    const sync = () => {
      const count = controls.filter(c => c.checked).length;
      master.checked = count > 0 && count === controls.length;
      master.indeterminate = count > 0 && count < controls.length;
      badge.textContent = controls.length
        ? t('已启用 ' + count + ' / ' + controls.length, count + ' / ' + controls.length)
        : t('暂无可选项', 'None');
      badge.classList.toggle('accent', count > 0);
    };
    for (const item of group.tools ?? []) {
      const row = el('label', null, 'pack-item');
      const copy = el('span', null, 'pack-item-copy');
      copy.append(el('span', item.name));
      if (item.description) copy.append(el('small', item.description));
      const check = el('input');
      check.type = 'checkbox';
      check.value = item.id;
      check.checked = selected.has(item.id);
      check.onchange = () => {
        if (check.checked) selected.add(item.id);
        else selected.delete(item.id);
        sync();
        options.onChange?.([...selected]);
      };
      row.title = item.description || item.id;
      row.append(copy, check);
      list.append(row);
      controls.push(check);
    }
    if (!controls.length) {
      list.append(el('p', t('暂无可用条目', 'No available items'), 'empty-note pack-empty'));
    }
    master.disabled = !controls.length;
    master.onclick = e => e.stopPropagation();
    master.onchange = () => {
      const on = master.checked;
      for (const c of controls) {
        c.checked = on;
        if (on) selected.add(c.value);
        else selected.delete(c.value);
      }
      sync();
      master.dispatchEvent(new Event('input', { bubbles: true }));
      options.onChange?.([...selected]);
    };
    sync();
    if (options.defaultOpen || (groups.length <= 3 && controls.some(c => c.checked))) panel.open = true;
    panel.append(summary, list);
    container.append(panel);
  }
  return () => [...selected];
}
