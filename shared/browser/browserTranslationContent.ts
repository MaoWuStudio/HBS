// SPDX-License-Identifier: MPL-2.0
/** Execute a synchronous observation with original text and DOM identities. */
export const ORIGINAL_PAGE_TEXT = `(read => {
    const state = window.__hbsUserPageContent;
    const appliedItems = [];
    const displays = [];
    for (const { host } of state?.bilingual?.values() || []) {
      if (host.parentNode) { displays.push([host,host.parentNode,host.nextSibling]); host.remove(); }
    }
    if (state?.nodes) {
      for (const item of state.nodes.values()) {
        if (item?.node?.isConnected && item.applied !== null && item.node.textContent === item.applied) {
          appliedItems.push(item);
          item.node.textContent = item.source;
        }
      }
    }
    try {
      return read();
    } finally {
      for (const [host,parent,next] of displays) parent.insertBefore(host,next?.parentNode === parent ? next : null);
      for (const item of appliedItems) {
        item.node.textContent = item.applied;
      }
    }
  })`

/** Runs inside the document-scoped translation world, alongside the text registry. */
export const TRANSLATION_CONTENT = String.raw`
  const injected = '[data-hbs-bilingual-block],[data-hbs-translation-tooltip]';
  const excluded = 'script,style,noscript,code,pre,kbd,samp,var,svg,math,canvas,input,textarea,select,[contenteditable]:not([contenteditable="false"]),[translate="no"],.notranslate,[hidden],[aria-hidden="true"],[data-hbs-autofill-badge],[data-hbs-agent-pointer],' + injected;
  const reading = 'p,li,blockquote,dd,figcaption,h1,h2,h3,h4,h5,h6';
  const mainContentSelector = 'main,article,[role="main"],#mw-content-text,.mw-parser-output,#content,.page__main';
  const compact = 'nav,header,footer,button,[role="button"],[role="menuitem"],[role="tab"],th,label';
  const blockSelector = reading + ',td,th,dt,summary,label,caption,article,section,div,nav,header,footer,button,[role="button"]';
  state.bilingual ||= new Map();
  state.members ||= new WeakMap();
  state.deferredBlocks ||= new Set();
  const forgetNode = (node, id, item) => {
    state.members.get(item.block)?.delete(id);
    const display = state.bilingual.get(item.block);
    if (display) {
      display.slots.get(id)?.remove();
      display.slots.delete(id);
      if (!item.block.isConnected || !display.slots.size) { display.host.remove(); state.bilingual.delete(item.block); }
    }
    state.ids.delete(node);
    state.nodes.delete(id);
  };
  const registerBilingualSlot = (id, item) => {
    if (!item.reading || !item.node.isConnected) return;
    const block = item.block;
    let display = state.bilingual.get(block);
    if (!display) {
      const host = document.createElement('span');
      host.dataset.hbsBilingualBlock = '1';
      host.setAttribute('aria-hidden','true');
      host.style.cssText = 'display:block;color:inherit;opacity:.85;border-inline-start:2px solid currentColor;padding-inline-start:.65em;margin-block:.25em;line-height:1.55;font-weight:normal;';
      state.bilingual.set(block, display = { host, slots: new Map(), last: null });
    }
    if (display.slots.has(id)) return;
    const slot = document.createTextNode('');
    let before = null;
    if (display.last && !(display.last.compareDocumentPosition(item.node) & Node.DOCUMENT_POSITION_FOLLOWING)) {
      for (const [key, candidate] of display.slots) {
        const other = state.nodes.get(key)?.node;
        if (other && (item.node.compareDocumentPosition(other) & Node.DOCUMENT_POSITION_FOLLOWING) &&
            (!before || (candidate.compareDocumentPosition(before) & Node.DOCUMENT_POSITION_FOLLOWING))) before = candidate;
      }
    }
    display.host.insertBefore(slot,before);
    display.slots.set(id,slot);
    if (!before) display.last = item.node;
  };
  const scan = (roots, onlyNew = false) => {
    const rows = [], seen = new Set(), metrics = new Map(), styles = new Map();
    const styleOf = el => {
      if (!styles.has(el)) styles.set(el, getComputedStyle(el));
      return styles.get(el);
    };
    const visit = node => {
      const parent = node.parentElement;
      if (seen.has(node) || !node.isConnected || !parent || parent.closest(excluded)) return;
      seen.add(node);
      let id = state.ids.get(node), item = state.nodes.get(id);
      if (item && node.data !== item.source && node.data !== item.applied) {
        forgetNode(node, id, item);
        item = null;
      }
      if (onlyNew && item) return;
      if (!isTranslatableText(item ? item.source : node.data)) return;
      const container = parent.closest(blockSelector);
      const control = parent.closest('a,button,[role="menuitem"],[role="tab"]');
      const block = control && (!container?.matches(reading) || control.closest(compact)) ? control : container || parent;
      let metric = metrics.get(block);
      if (!metric) {
        const style = styleOf(block), rect = block.getBoundingClientRect(), height = innerHeight, width = innerWidth || document.documentElement?.clientWidth || 1280;
        const hidden = style.display === 'none' || style.visibility === 'hidden' ||
          ((!rect.width || !rect.height) && style.display !== 'contents' && !Array.from(block.getClientRects()).some(r => r.width && r.height));
        const inHorizontalBand = !(style.opacity === '0' && style.pointerEvents === 'none') && rect.right >= 0 && rect.left <= width;
        const mainContent = Boolean(block.closest(mainContentSelector));
        const priority = inHorizontalBand && rect.bottom >= 0 && rect.top <= height ? 0 : inHorizontalBand && rect.bottom >= -1.5*height && rect.top <= 2.5*height ? 1 : mainContent ? 2 : 3;
        const onlyLink = block.children.length === 1 && block.firstElementChild.matches('a,button') && block.textContent.trim() === block.firstElementChild.textContent.trim();
        metric = { hidden, priority, mainContent, reading: block.matches(reading) && !block.closest(compact + ',a') && !onlyLink };
        metrics.set(block, metric);
      }
      if (metric.hidden) { state.deferredBlocks.add(block); return; }
      state.deferredBlocks.delete(block);
      for (let el = parent; el && el !== block; el = el.parentElement) {
        const style = styleOf(el);
        if (style.display === 'none' || style.visibility === 'hidden') return;
      }
      if (!item) {
        id = state.nonce + '-p' + (++state.seq);
        state.ids.set(node,id);
        item = { node, source: node.data, applied: null };
        state.nodes.set(id,item);
      }
      if (item.block && item.block !== block) state.members.get(item.block)?.delete(id);
      item.block = block;
      item.reading = metric.reading;
      let members = state.members.get(block);
      if (!members) state.members.set(block, members = new Set());
      members.add(id);
      if (state.shown && state.mode === 'bilingual') registerBilingualSlot(id, item);
      let blockId = state.blocks.get(block);
      if (!blockId) state.blocks.set(block, blockId = state.nonce + '-b' + (++state.seq));
      rows.push({ id, text: item.source, sourceHash: hash(item.source), blockId, priority: metric.priority, mainContent: metric.mainContent });
    };
    for (const root of roots) {
      if (!root.isConnected) continue;
      if (root.nodeType === Node.TEXT_NODE) visit(root);
      else if (root.nodeType === Node.ELEMENT_NODE && !root.closest(excluded)) {
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        while (walker.nextNode()) visit(walker.currentNode);
      }
    }
    return rows;
  };
  const source = () => {
    for (const [id,item] of state.nodes) if (!item.node.isConnected) forgetNode(item.node,id,item);
    for (const block of state.deferredBlocks) if (!block.isConnected) state.deferredBlocks.delete(block);
    const paragraphs = scan([document.body || document.documentElement]);
    return { paragraphs, version: hash(JSON.stringify(paragraphs.map(p => ({ id: p.id, text: p.text, sourceHash: p.sourceHash })))), language: inferPageLanguage(paragraphs), title: document.title, url: location.href };
  };
  const hideTooltip = () => { clearTimeout(state.hoverTimer); state.tooltip?.remove(); state.tooltip = null; };
  const clearDisplay = () => {
    hideTooltip();
    for (const block of state.bilingual.values()) block.host.remove();
    state.bilingual.clear();
    for (const item of state.nodes.values()) {
      if (item.applied !== null && item.node.data === item.applied) item.node.data = item.source;
      item.applied = null;
    }
  };
  const stopWatching = () => {
    state.stopWatch?.();
    state.restoreSnapshot?.();
    state.stopWatch = null;
    state.waiter?.(null);
    state.waiter = null;
    state.changes = null;
    state.shown = null;
  };
  const queueChange = (priorities, paragraphs) => {
    const pending = state.changes ||= { priorities: [], paragraphs: new Map() };
    if (priorities) pending.priorities = priorities;
    for (const p of paragraphs) pending.paragraphs.set(p.id,p);
    if (state.waiter) state.waiter(takeChanges());
  };
  const takeChanges = () => {
    const pending = state.changes;
    state.changes = null;
    return pending ? { ids: pending.priorities, paragraphs: Array.from(pending.paragraphs.values()), language: state.language } : null;
  };
  const watch = () => {
    if (state.stopWatch || !state.shown) return;
    let scrollTimer, mutationTimer;
    let lastVisible = new Set();
    const dirty = new Set();
    const flush = () => {
      const rows = scan(dirty, true);
      dirty.clear();
      if (rows.length) queueChange(null, rows);
    };
    const observer = new MutationObserver(records => {
      for (const entry of records) {
        if (entry.target.parentElement?.closest(injected) || entry.target.closest?.(injected)) continue;
        if (entry.type === 'childList') {
          for (const node of entry.addedNodes) if (!node.closest?.(injected)) dirty.add(node);
          for (const node of entry.removedNodes) {
            if (node.isConnected) continue;
            const forget = text => {
              const id = state.ids.get(text), item = state.nodes.get(id);
              if (item) forgetNode(text, id, item);
            };
            if (node.nodeType === Node.TEXT_NODE) forget(node);
            else if (!node.matches?.(injected)) {
              const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
              while (walker.nextNode()) forget(walker.currentNode);
            }
          }
        } else if (entry.type === 'characterData') {
          const item = state.nodes.get(state.ids.get(entry.target));
          if (!item || (entry.target.data !== item.source && entry.target.data !== item.applied)) dirty.add(entry.target);
        } else dirty.add(entry.target);
      }
      if (dirty.size) { clearTimeout(mutationTimer); mutationTimer = setTimeout(flush,250); }
    });
    observer.observe(document.documentElement,{subtree:true,childList:true,characterData:true,attributes:true,attributeFilter:['hidden','style','class','open','aria-hidden']});
    const scroll = () => {
      hideTooltip();
      if (scrollTimer) return;
      scrollTimer = setTimeout(() => {
        scrollTimer = 0;
        const blocks = new Set(), visible = new Set();
        for (const item of state.nodes.values()) {
          const block = item.block;
          if (!item.node.isConnected || item.applied !== null || blocks.has(block)) continue;
          blocks.add(block);
          const r = block.getBoundingClientRect();
          if (r.bottom >= 0 && r.top <= innerHeight) {
            visible.add(state.blocks.get(block));
            for (const id of state.members.get(block)) if (state.nodes.get(id)?.applied === null) visible.add(id);
          }
        }
        const ids = Array.from(visible).filter(id => !lastVisible.has(id));
        lastVisible = visible;
        const revealed = [];
        for (const block of state.deferredBlocks) {
          if (!block.isConnected) { state.deferredBlocks.delete(block); continue; }
          const r = block.getBoundingClientRect();
          if (r.width && r.height && r.bottom >= 0 && r.top <= innerHeight) revealed.push(block);
        }
        const added = scan(revealed,true);
        if (ids.length || added.length) queueChange(ids, added);
      },150);
    };
    const hover = event => {
      hideTooltip();
      if (!state.hover || state.mode === 'bilingual') return;
      let parent = null;
      for (let el = event.target instanceof Element ? event.target : event.target?.parentElement; el; el = el.parentElement) {
        if (state.members.has(el)) { parent = el; break; }
      }
      const originals = Array.from((parent && state.members.get(parent)) || [], id => state.nodes.get(id)).filter(p => p && p.applied !== null);
      if (!originals.length) return;
      state.hoverTimer = setTimeout(() => {
        const host = document.createElement('div');
        host.dataset.hbsTranslationTooltip = '1';
        host.style.cssText = 'position:fixed;pointer-events:none;z-index:2147483647;max-width:min(28rem,90vw);';
        const bubble = document.createElement('div');
        bubble.style.cssText = 'pointer-events:none;background:#302d29;color:#faf7f1;border-radius:7px;padding:7px 10px;font:13px/1.5 system-ui;overflow-wrap:anywhere;box-shadow:0 2px 10px #0003';
        bubble.textContent = originals.map(p => p.source).join('');
        host.attachShadow({mode:'closed'}).append(bubble);
        document.documentElement.append(host);
        const r = host.getBoundingClientRect();
        host.style.left = Math.max(4,Math.min(event.clientX + 8,innerWidth-r.width-4)) + 'px';
        host.style.top = Math.max(4,Math.min(event.clientY+16,innerHeight-r.height-4)) + 'px';
        state.tooltip = host;
      },220);
    };
    window.addEventListener('scroll',scroll,true);
    document.addEventListener('mouseover',hover);
    document.addEventListener('mouseout',hideTooltip);
    state.stopWatch = () => {
      clearTimeout(scrollTimer); clearTimeout(mutationTimer); hideTooltip(); observer.disconnect();
      window.removeEventListener('scroll',scroll,true);
      document.removeEventListener('mouseover',hover); document.removeEventListener('mouseout',hideTooltip);
    };
  };
  const applyRows = rows => {
    let applied = 0;
    for (const p of rows) {
      const item = state.nodes.get(p.id);
      if (!item?.node.isConnected || item.source !== p.source || typeof p.text !== 'string' || (item.node.data !== item.source && item.node.data !== item.applied)) continue;
      const value = preserveOuterSpacing(item.source,p.text);
      const block = item.block;
      const display = state.bilingual.get(block);
      if (state.mode === 'bilingual' && item.reading && display?.slots.has(p.id)) {
        if (!display.host.isConnected) block.append(display.host);
        display.slots.get(p.id).data = value;
        if (item.node.data !== item.source) item.node.data = item.source;
      } else item.node.data = value;
      item.applied = value;
      applied++;
    }
    return applied;
  };
`
