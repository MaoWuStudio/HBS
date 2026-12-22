// SPDX-License-Identifier: MPL-2.0
import assert from 'node:assert/strict'
import type { WebContents } from 'electron'
import type { BrowserWorkbenchActionRequest } from '@shared/browser/browserWorkbench'
import type { BrowserWorkbenchService } from './browser-workbench-service'

/** Real Chromium DOM, via the public Host action entry, without screenshots. */
export async function verifyBrowserSemantics(service: BrowserWorkbenchService, tabId: string, contents: WebContents): Promise<void> {
  const act = async (input: Omit<BrowserWorkbenchActionRequest, 'tabId'>) => {
    const result = await service.performAction({ tabId, timeoutMs: 8000, ...input })
    assert.equal(result.ok, true, JSON.stringify(result))
    return result
  }
  const setHtml = async (html: string) => { await contents.executeJavaScript(`document.body.innerHTML = ${JSON.stringify(html)}; void 0`) }
  const check = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 12 L9 17 L20 6"/></svg>'
  const cross = '<svg viewBox="0 0 24 24"><path d="M6 6 L18 18"/><path d="M6 18 L18 6"/></svg>'
  const unknown = '<svg viewBox="0 0 24 24"><path d="M0 0 Q10 20 20 0"/></svg>'
  await setHtml(`<style>.comparison{width:600px}.row{display:flex}.row>div{width:33.333333%}svg{width:24px;height:24px;stroke:black;fill:none}.mobile,.concealed{display:none}.inactive{opacity:0}</style>
    <div class="comparison"><div class="row"><div>Feature</div><div>Free</div><div>Pro</div></div>
    <div class="row"><div>Read books</div><div>${check}</div><div>${check}</div></div>
    <div class="row"><div>Cloud sync</div><div>${cross}</div><div>${check}</div></div></div>
    <div class="mobile">Hidden mobile duplicate</div><div class="inactive">Invisible price</div>
    <table><tr><th>Feature</th><th>State</th></tr><tr><td>Complex</td><td>${unknown}</td></tr>
    <tr><td>Labeled</td><td><svg aria-label="Available on request">${unknown}</svg></td></tr></table>
    <button aria-controls="answer" aria-expanded="false">Closed answer</button><div id="answer" class="concealed">Hidden answer</div>
    <input type="password" value="password-source"><textarea>private-draft</textarea><div contenteditable>editable-draft</div>
    <label>Selection<input type="checkbox" id="checked" checked></label><div id="shadow"></div>`)
  await contents.executeJavaScript(`document.querySelector('#checked').checked=false;document.querySelector('#shadow').attachShadow({mode:'open'}).innerHTML='<p>Visible shadow text</p>';void 0`)
  await contents.executeJavaScript(`customElements.define('hbs-observation-fixture',class extends HTMLElement{constructor(){super();window.customConstructions=(window.customConstructions||0)+1}});document.body.append(document.createElement('hbs-observation-fixture'));void 0`)
  const observation = await act({ action: 'snapshot' })
  const markdown = observation.content!.text
  assert.equal(observation.content!.observation.source, 'rendered_dom')
  assert.equal(observation.content!.observation.url, observation.currentUrl)
  assert.equal(Date.parse(observation.content!.observation.localTime), Date.parse(observation.content!.observation.capturedAt))
  assert.match(markdown, /\| Feature \| Free \| Pro \|/)
  assert.match(markdown, /\| Cloud sync \| × \| ✓ \|/)
  assert.match(markdown, /\| Read books \| ✓ \| ✓ \|/)
  assert.match(markdown, /state unknown/)
  assert.match(markdown, /Available on request/)
  assert.match(markdown, /Visible shadow text/)
  assert.match(markdown, /unchecked/)
  assert.doesNotMatch(markdown, /Hidden mobile|Invisible price|Hidden answer|password-source|private-draft|editable-draft/)
  assert.match(observation.snapshot!, /button "Closed answer"/, 'The existing locator surface remains usable')
  assert.equal(await contents.executeJavaScript('document.querySelectorAll(".comparison table").length'), 0, 'Semantic extraction must not mutate the page')
  assert.equal(await contents.executeJavaScript('window.customConstructions'), 1, 'Reading must not invoke page custom-element constructors')
  const hiddenScope = await service.performAction({ tabId, action: 'snapshot', locator: { selector: '#answer' } })
  assert.equal(hiddenScope.ok, false)
  assert.equal(hiddenScope.reasonCode, 'browser_action_target_unavailable')
  assert.equal(hiddenScope.content, undefined)

  await setHtml('<div id="outside">Outside scoped content</div><iframe></iframe>')
  await contents.executeJavaScript(`document.querySelector('iframe').srcdoc=${JSON.stringify('<table><tr><th>Frame feature</th><th>Free</th><th>Pro</th></tr><tr><td>Sync</td><td>×</td><td>✓</td></tr></table>')};void 0`)
  await act({ action: 'wait', locator: { frames: ['iframe'], text: 'Frame feature' } })
  const frame = await act({ action: 'snapshot', locator: { frames: ['iframe'], selector: 'body' } })
  assert.match(frame.content!.text, /Frame feature.*Free.*Pro/)
  assert.equal(frame.content!.observation.url, 'about:srcdoc', 'Observation identifies the captured frame, not the link base or parent page')
  assert.doesNotMatch(frame.content!.text, /Outside scoped/)

  await setHtml(`<section><header style="cursor:pointer" onclick="window.faqClicks=(window.faqClicks||0)+1;document.querySelector('#answer').hidden=false"><span>Is a trial available?</span></header>
    <div id="answer" hidden>Seven day trial</div><header hidden>Is a trial available?</header></section>`)
  const mismatch = await service.performAction({ tabId, action: 'click', locator: { role: 'button', name: 'Is a trial available?' } })
  assert.equal(mismatch.outcome, 'not-started')
  assert.equal(mismatch.locatorDiagnostics?.matchedBy, 'text')
  assert.equal(mismatch.locatorDiagnostics?.candidateCount, 1)
  assert.match(JSON.stringify(mismatch.locatorDiagnostics), /Is a trial available/)
  assert.equal(await contents.executeJavaScript('window.faqClicks||0'), 0)
  const opened = await act({ action: 'click', locator: { text: 'Is a trial available?' } })
  assert.equal(opened.feedback?.status, 'observed')
  assert.equal(opened.feedback?.pageTextChanged, true)
  assert.match((await act({ action: 'snapshot' })).content!.text, /Seven day trial/)
  assert.equal(await contents.executeJavaScript('window.faqClicks'), 1)

  await setHtml(`<button id="open">Open animated answer</button><section id="animated" hidden style="opacity:0">Your data remains compatible.</section>
    <div id="permanent" style="opacity:0">Permanent hidden price</div>
    <div id="paused" style="opacity:0">Paused hidden text</div><div id="infinite" style="opacity:0">Infinite hidden text</div>
    <div id="closed" hidden style="opacity:0">Closed animated panel</div>`)
  await contents.executeJavaScript(`document.querySelector('#open').onclick=()=>{window.animatedClicks=(window.animatedClicks||0)+1;const panel=document.querySelector('#animated');panel.hidden=false;window.answerAnimation=panel.animate([{opacity:0},{opacity:1}],{duration:60000,delay:60000,fill:'both'})};
    document.querySelector('#paused').animate([{opacity:0},{opacity:1}],{duration:60000,fill:'both'}).pause();
    document.querySelector('#infinite').animate([{opacity:0},{opacity:1}],{duration:60000,delay:60000,iterations:Infinity,fill:'both'});
    document.querySelector('#closed').animate([{opacity:0},{opacity:1}],{duration:60000,delay:60000,fill:'both'});void 0`)
  await act({ action: 'click', locator: { role: 'button', name: 'Open animated answer' } })
  const animated = await act({ action: 'snapshot' })
  assert.match(animated.snapshot!, /Your data remains compatible/)
  assert.match(animated.content!.text, /Your data remains compatible/)
  assert.equal(animated.content!.pendingVisualTransitions, 1)
  assert.doesNotMatch(animated.content!.text, /Permanent hidden|Paused hidden|Infinite hidden|Closed animated/)
  assert.equal(await contents.executeJavaScript('window.animatedClicks'), 1)
  assert.notEqual(await contents.executeJavaScript('window.answerAnimation.playState'), 'finished', 'Observation must not finish or replay page animations')
  const scopedAnimated = await act({ action: 'snapshot', locator: { selector: '#animated' } })
  assert.match(scopedAnimated.content!.text, /Your data remains compatible/)
  await contents.executeJavaScript('window.answerAnimation.finish();void 0')
  const settled = await act({ action: 'snapshot' })
  assert.match(settled.content!.text, /Your data remains compatible/)
  assert.equal(settled.content!.pendingVisualTransitions, 0)

  await setHtml(`<button id="noop" onclick="window.noopClicks=(window.noopClicks||0)+1">Pricing / Offer</button>
    <button id="toggle" aria-pressed="false" onclick="this.setAttribute('aria-pressed','true');this.style.backgroundColor='blue';document.querySelector('#price').textContent='25 per year'">Yearly</button><p id="price">Loading price</p>
    <button id="remove" onclick="this.remove()">Remove this control</button><button onclick="alert('Observe later')">Show dialog</button>`)
  const noop = await act({ action: 'click', locator: { role: 'button', name: 'Pricing / Offer' } })
  assert.equal(noop.outcome, 'completed')
  assert.equal(noop.feedback?.status, 'observed')
  assert.equal(noop.feedback?.targetChanged, false)
  assert.equal(noop.feedback?.pageTextChanged, false)
  assert.equal(noop.feedback?.before.target?.text, 'Pricing / Offer')
  assert.equal(await contents.executeJavaScript('window.noopClicks'), 1, 'Unchanged feedback must not replay input')
  const toggle = await act({ action: 'click', locator: { role: 'button', name: 'Yearly' } })
  assert.equal(toggle.feedback?.before.target?.states['aria-pressed'], 'false')
  assert.equal(toggle.feedback?.after?.target?.states['aria-pressed'], 'true')
  assert.equal(toggle.feedback?.targetChanged, true)
  assert.equal(toggle.feedback?.pageTextChanged, true)
  const removed = await act({ action: 'click', locator: { role: 'button', name: 'Remove this control' } })
  assert.equal(removed.feedback?.after?.target?.connected, false)
  await contents.executeJavaScript(`document.body.insertAdjacentHTML('beforeend',
    '<button id="later">Apply</button><p id="state">Previous price</p>');
    document.querySelector('#later').onclick=()=>{
      const state=document.querySelector('#state'); state.textContent='Calculating';
      setTimeout(()=>{state.textContent='Updated price'},160)
    };void 0`)
  const changed = await act({action:'click',locator:{selector:'#later'},postSnapshot:{selector:'#state'}})
  assert.ok(changed.postSnapshot && 'content' in changed.postSnapshot)
  assert.equal(changed.postSnapshot.content.text.trim(), 'Updated price')
  assert.equal(changed.feedback?.pageTextChanged, undefined)
  const dialog = await act({ action: 'click', locator: { role: 'button', name: 'Show dialog' } })
  assert.equal(dialog.outcome, 'pending')
  assert.equal(dialog.feedback?.status, 'unavailable')
  assert.equal(dialog.feedback?.reason, 'interaction_pending')
  await act({ action: 'handle_dialog', accept: true })
}
