// SPDX-License-Identifier: MPL-2.0
import { renderRichBlock } from '@hongbaoshu/frontend-api/plugin';
import { renderRichMarkdown as renderMarkdown } from '../../shared/rich-markdown.mjs';
import { request } from './view.mjs';

export { hasRichBlockSyntax, isPlainTextParagraphs } from '../../shared/rich-markdown.mjs';

// Repaint just the diagrams. Recreating message rows would interrupt media playback
// and recreating the current document could discard an in-progress edit.
const refreshBlock = new WeakMap();
let environment;
window.addEventListener('secretary-host', ({ detail }) => {
  if (detail.channel !== 'hbs:ui-environment') return;
  const next = JSON.stringify([document.documentElement.dataset.theme, detail.tokens]);
  if (next === environment) return;
  environment = next;
  for (const figure of document.querySelectorAll('.hbs-rich-figure')) refreshBlock.get(figure)?.();
});

async function renderBlock(language, source) {
  const image = await renderRichBlock(({ type, ...input }) => request(type, input), language, source);
  await image.decode();
  return image;
}

export function renderRichMarkdown(text, options) {
  return renderMarkdown(text, {
    ...options,
    renderBlock,
    onRichFigure: (figure, refresh) => refreshBlock.set(figure, refresh),
  });
}
