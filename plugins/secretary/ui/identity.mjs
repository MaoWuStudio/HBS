// SPDX-License-Identifier: MPL-2.0
import { avatar, button, cropAvatar, el, hub, icon, presets, readFile, t, tool } from './view.mjs';
import { closeEditor } from './forms.mjs';
export function customize(thread, refresh) {
  const modal = document.querySelector('#editor');
  modal.className = 'identity-modal';
  modal.replaceChildren();
  let chosen = thread.avatar,
    alive = true;
  const name = el('input', null, 'rename');
  name.value = thread.name;
  name.setAttribute('aria-label', t('昵称', 'Name'));
  const preview = el('div', null, 'preview'),
    options = new Map(),
    notice = el('p', null, 'notice'),
    custom = el('div', null, 'custom-controls');
  const choose = value => {
    if (chosen !== value) modal.dispatchEvent(new Event('input'));
    chosen = value;
    preview.replaceChildren(avatar(value, 88));
    for (const [id, b] of options) b.setAttribute('aria-pressed', String(id === value));
  };
  modal.append(tool('close', t('关闭', 'Close'), closeEditor, 'modal-close'), preview, name);
  const grid = (ids, withCustom) => {
    const group = el('div', null, 'presets ' + (withCustom ? 'custom' : 'featured'));
    if (withCustom) group.append(tool('plus', t('自定义形象', 'Customize portrait'), () => {
      custom.hidden = !custom.hidden;
    }, 'custom-add'));
    for (const id of ids) {
      const value = 'preset:' + id,
        b = button('', () => choose(value));
      b.setAttribute('aria-label', t('形象', 'Portrait') + ' ' + id);
      b.append(avatar(value, 48));
      options.set(value, b);
      group.append(b);
    }
    modal.append(group);
  };
  grid(presets.slice(0, 4), false);
  modal.append(el('h2', t('自定义', 'Custom')));
  grid(presets.slice(4), true);
  const file = el('input');
  file.type = 'file';
  file.accept = 'image/png,image/jpeg,image/webp';
  file.hidden = true;
  file.onchange = async () => {
    try {
      if (file.files[0]) {
        const image = await cropAvatar(await readFile(file.files[0]));
        if (alive) choose(image);
      }
    } catch {
      notice.textContent = t('无法读取该图片。', 'Cannot read this image.');
    }
  };
  const prompt = el('input');
  prompt.placeholder = t('描述你想要的形象', 'Describe your portrait');
  const generate = button(t('生成', 'Generate'), async () => {
    if (!prompt.value.trim()) return prompt.focus();
    generate.disabled = true;
    notice.textContent = t('正在生成形象…', 'Generating portrait…');
    try {
      const {
        avatar: image
      } = await hub('generateAvatar', {
        prompt: prompt.value.trim()
      });
      const cropped = await cropAvatar(image);
      if (alive) {
        choose(cropped);
        notice.textContent = '';
      }
    } catch (error) {
      notice.textContent = error.message;
    } finally {
      generate.disabled = false;
    }
  });
  const upload = button('', () => file.click());
  upload.append(icon('image'), t('上传本地图片', 'Upload an image'));
  custom.append(upload, file, prompt, generate);
  custom.hidden = true;
  const save = button(t('保存', 'Save'), async () => {
    if (!name.value.trim()) return name.focus();
    save.disabled = true;
    try {
      await hub('updateContact', {
        sessionId: thread.sessionId,
        avatar: chosen?.startsWith('data:image/') || chosen?.startsWith('preset:') ? chosen : 'preset:frog',
        name: name.value.trim()
      });
      modal.close();
      await refresh();
    } finally {
      save.disabled = false;
    }
  }, 'save');
  modal.append(custom, notice, save);
  choose(chosen);
  modal.addEventListener('close', () => {
    alive = false;
  }, {
    once: true
  });
  if (!modal.open) modal.showModal();
}
