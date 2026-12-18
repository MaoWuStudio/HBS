// SPDX-License-Identifier: MPL-2.0
// This source runs only in the card's browser document.
export const sdkShim = `(() => {
  let controller;
  let config = {params: {}, tokens: {}, viewport: {}};
  let time = 0;
  let pending = Promise.resolve();
  function sequence(op) {
    const next = pending.then(op);
    pending = next.catch(() => {});
    return next;
  }
  function applyTokens(tokens) {
    for (const [key, value] of Object.entries(tokens)) {
      if (/^--motion-[a-z0-9-]+$/.test(key)) document.documentElement.style.setProperty(key, value);
    }
  }
  function syncCssAnimations(t) {
    for (const animation of document.getAnimations()) {
      animation.pause();
      animation.currentTime = t * 1000;
    }
  }
  function random(seed) {
    let state = Number(seed) >>> 0;
    return () => {
      state = (state + 0x6D2B79F5) >>> 0;
      let n = state;
      n = Math.imul(n ^ (n >>> 15), n | 1);
      n ^= n + Math.imul(n ^ (n >>> 7), n | 61);
      return ((n ^ (n >>> 14)) >>> 0) / 4294967296;
    };
  }
  async function draw(t) {
    if (!Number.isFinite(t) || t < 0) throw Error('无效的播放时间');
    time = t;
    await controller.seek(t);
    syncCssAnimations(t);
  }
  function seek(t) { return sequence(() => draw(t)); }
  function configure(next) {
    return sequence(async () => {
      config = next;
      applyTokens(next.tokens);
      await controller.configure(next);
      await draw(time);
    });
  }
  window.__hbsStudio = Object.freeze({
    random, seek, configure, applyTokens, syncCssAnimations,
    get schema() { return controller && controller.schema; },
    register(card) {
      if (controller || !card || typeof card.seek !== 'function' || typeof card.configure !== 'function') throw Error('注册动效卡失败');
      controller = card;
      const defaults = Object.fromEntries(card.schema.fields.map(f => [f.key, f.default ?? f.defaultToken]));
      return configure({ ...config, params: defaults });
    }
  });
})();`

export function inlineJson(value: unknown): string {
  return JSON.stringify(value).replaceAll('<', '\\u003c').replaceAll('>', '\\u003e').replaceAll('&', '\\u0026')
}
