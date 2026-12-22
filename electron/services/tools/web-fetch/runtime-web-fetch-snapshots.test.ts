// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import ReactMarkdown from 'react-markdown'
import TurndownService from 'turndown'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { safeRuntimeWebFetchCapabilityDataForModel } from '../../providers/direct-api/runtime-tool-loop/runtime-capability-provider-projection'
import {
  runWebFetchObservation,
  type RuntimeWebFetchInput,
  type RuntimeWebFetchResult,
  type RuntimeWebFetchTransport,
} from './runtime-web-fetch-runner'
import {
  clearAllRuntimeWebFetchSnapshots,
  clearRuntimeWebFetchSnapshotsForSession,
  prepareRuntimeWebFetchSnapshot,
  readRuntimeWebFetchSnapshot,
} from './runtime-web-fetch-snapshots'

function createFetchHarness(body: string, options: { contentType?: string; truncated?: boolean; url?: string; sessionId?: string; maxChars?: number } = {}) {
  const fetch = vi.fn<RuntimeWebFetchTransport['fetch']>().mockImplementation(async () => ({
    ok: true, status: 200, text: body, bodyBytes: Buffer.from(body), bytes: Buffer.byteLength(body), truncated: options.truncated ?? false,
    headers: new Headers({ 'content-type': options.contentType ?? 'text/plain' }),
  }))
  const resolver = vi.fn(async () => [{ address: '93.184.216.34', family: 4 }])
  const observe = (args: Partial<RuntimeWebFetchInput> = {}) => runWebFetchObservation({
    sessionId: options.sessionId ?? 'session-web-a',
    url: options.url ?? 'https://example.org/document',
    maxChars: options.maxChars ?? 8,
    resolver,
    transport: { id: 'test', fetch },
    ...args,
  })
  return { observe, fetch, resolver }
}

describe('web fetch retained content and HTML extraction', () => {
  afterEach(() => clearAllRuntimeWebFetchSnapshots())

  it('reconstructs complete JSON including quoted error reports from one network response', async () => {
    const original = { items: [{ id: 1, body: 'A reported API error: chat content is empty (2013). ' + '正文😀'.repeat(80) }, { id: 2, value: 123 }] }
    const { observe, fetch } = createFetchHarness(JSON.stringify(original), { contentType: 'application/json' })
    let page = await observe({ maxChars: 90 })
    const version = page.sourceVersion, observation = page.observation
    expect(page.hasMore).toBe(true)
    expect(() => JSON.parse(page.excerpt!)).toThrow()
    let body = page.excerpt!
    while (page.nextFetch) {
      page = await observe(page.nextFetch)
      expect(page.sourceVersion).toBe(version)
      expect(page.observation).toEqual(observation)
      body += page.excerpt
    }
    expect(page).toMatchObject({ status: 'completed', statusCode: 200, sourceTruncated: false, hasMore: false })
    expect(JSON.parse(body)).toEqual(original)
    expect(fetch).toHaveBeenCalledOnce()
  })

  it('keeps long locators intact through request, projection, continuation, and transport rejection', async () => {
    const url = 'https://example.org/document?q=' + 'x'.repeat(5000) + 'TAIL'
    const { observe, fetch } = createFetchHarness('first page then the rest')
    const first = await observe({ url })
    expect(fetch.mock.calls[0]?.[0]).toMatchObject({ inputUrl: url })
    expect(fetch.mock.calls[0]?.[0].currentUrl.toString()).toBe(url)
    expect(first).toMatchObject({ status: 'completed', url, finalUrl: url })
    expect(safeRuntimeWebFetchCapabilityDataForModel({ toolName: 'web_fetch', data: first })).toMatchObject({ url, finalUrl: url, nextFetch: { url } })
    expect(await observe(first.nextFetch)).toMatchObject({ status: 'completed', url })
    expect(fetch).toHaveBeenCalledOnce()

    const { observe: failObserve, fetch: failFetch } = createFetchHarness('')
    failFetch.mockRejectedValue(new Error('URI too long'))
    expect(await failObserve({ url })).toMatchObject({ status: 'failed', url })
    expect(failFetch.mock.calls[0]?.[0].inputUrl).toBe(url)
    expect(failFetch).toHaveBeenCalledOnce()
  })

  it('reads Unicode windows from one immutable response without further DNS or network access', async () => {
    const body = 'prefix😀中文\n' + 'content '.repeat(20) + 'TAIL'
    const { observe, fetch, resolver } = createFetchHarness(body)
    const first = await observe()
    const pages = [first]
    let current = first
    while (current.nextFetch) {
      current = await observe(current.nextFetch)
      pages.push(current)
    }
    expect(pages.map(page => page.excerpt).join('')).toBe(body)
    expect(pages.every(page => page.sourceVersion === first.sourceVersion && page.fetchedAt === first.fetchedAt)).toBe(true)
    expect(pages.every(page => JSON.stringify(page.observation) === JSON.stringify(first.observation))).toBe(true)
    expect(pages.every(page => !/[\uD800-\uDFFF]/u.test(page.excerpt!))).toBe(true)
    expect(pages.at(-1)).toMatchObject({
      hasMore: false, truncated: false, sourceTruncated: false,
      contentRange: { end: Array.from(body).length, total: Array.from(body).length },
    })
    expect(fetch).toHaveBeenCalledOnce()
    expect(resolver).toHaveBeenCalledOnce()
  })

  it('retains a requested window beyond 4000 characters in model projection and preserves JSON indentation', async () => {
    const body = 'x'.repeat(6000) + ' TAIL'
    const result = await createFetchHarness(body).observe({ maxChars: 12_000 })
    expect(safeRuntimeWebFetchCapabilityDataForModel({ toolName: 'web_fetch', data: result }))
      .toMatchObject({ excerpt: body, truncated: false, hasMore: false, contentRange: { total: body.length } })

    const indented = '{\n  "name": "example",\n  "nested": {\n    "value": 1\n  }\n}\n'
    expect((await createFetchHarness(indented, { contentType: 'application/json' }).observe({ maxChars: 12_000 })).excerpt).toBe(indented)
  })

  it('isolates snapshot versions, sessions, URLs, malformed cursors, truncation, and in-flight session retirement', async () => {
    const { observe, fetch } = createFetchHarness('old content from one capture')
    const first = await observe()
    fetch.mockResolvedValue({
      ok: true, status: 200, text: 'new content', bodyBytes: Buffer.from('new content'), bytes: 11,
      headers: new Headers({ 'content-type': 'text/plain' }), truncated: false,
    })
    const fresh = await observe()
    const oldTail = await observe(first.nextFetch!)
    expect(fresh.sourceVersion).not.toBe(first.sourceVersion)
    expect(oldTail.sourceVersion).toBe(first.sourceVersion)
    expect(first.excerpt! + oldTail.excerpt!).toBe('old content from')
    expect(fetch).toHaveBeenCalledTimes(2)

    expect(await observe({ ...first.nextFetch, sessionId: 'session-web-b' })).toMatchObject({ status: 'failed', reasonCode: 'web_fetch_snapshot_unavailable' })
    expect(await observe({ ...first.nextFetch, url: 'https://example.org/other' })).toMatchObject({ status: 'failed', reasonCode: 'web_fetch_snapshot_url_mismatch' })
    expect(await observe({ cursor: 'invalid' })).toMatchObject({ status: 'failed', reasonCode: 'web_fetch_cursor_invalid' })
    clearRuntimeWebFetchSnapshotsForSession('session-web-b')
    expect((await observe(first.nextFetch!)).sourceVersion).toBe(first.sourceVersion)
    clearAllRuntimeWebFetchSnapshots()
    expect(await observe(first.nextFetch!)).toMatchObject({ status: 'failed', reasonCode: 'web_fetch_snapshot_unavailable', message: expect.stringMatching(/app restart.*previously returned ranges.*Unread pages/u) })
    expect(fetch).toHaveBeenCalledTimes(2)

    const partial = await createFetchHarness('partial', { truncated: true }).observe({ maxChars: 12_000 })
    expect(partial).toMatchObject({ excerpt: 'partial', sourceTruncated: true, truncated: true, hasMore: false })
    expect(partial.nextFetch).toBeUndefined()

    const inflight = createFetchHarness('old in-flight document content')
    let release!: (value: Awaited<ReturnType<RuntimeWebFetchTransport['fetch']>>) => void
    let started!: () => void
    const dispatched = new Promise<void>(resolve => { started = resolve })
    const pendingResponse = new Promise<Awaited<ReturnType<RuntimeWebFetchTransport['fetch']>>>(resolve => { release = resolve })
    inflight.fetch.mockImplementationOnce(async () => { started(); return pendingResponse })
    const pending = inflight.observe()
    await dispatched
    clearRuntimeWebFetchSnapshotsForSession('session-web-a')
    release({ ok: true, status: 200, text: 'old in-flight document content', bodyBytes: Buffer.from('old in-flight document content'), bytes: 30, headers: new Headers({ 'content-type': 'text/plain' }), truncated: false })
    const retired = await pending
    expect(retired.status).toBe('completed')
    expect(retired.nextFetch).toBeUndefined()
    expect(retired.sourceVersion).toBeUndefined()
    expect((await inflight.observe()).nextFetch).toBeDefined()
  })

  it('removes navigation and noise around content, preserves main siblings and base href, and provides raw HTML from one capture', async () => {
    const html = '<title>Plans</title><body><header>Site navigation</header><nav>Global menu</nav>'
      + '<div role="navigation">Account menu</div><div id="cookie-consent">Consent controls</div>'
      + '<p>Introductory offer</p><main><nav>Repo menu</nav><section><header><h1>Pricing</h1></header>'
      + '<table><tr><th>Plan</th><th>Price</th></tr><tr><td>Basic</td><td>$9</td></tr></table></section>'
      + '<article><header><h2>Customer review</h2></header><p>Useful review <a href="/docs">documentation</a></p><footer>Reviewed in 2026</footer></article></main>'
      + '<div role="main"><header><h2>Terms</h2></header><p>Cancel any time</p></div><p>Regional availability</p>'
      + '<div class="sidebar">Unrelated suggestions</div><div class="ad-slot"><iframe src="https://ads.example.net"></iframe>Paid promotion</div>'
      + '<div role="complementary">Account shortcuts</div><div role="banner">Site branding</div>'
      + '<footer>Site links</footer><div role="contentinfo">Global legal links</div></body>'
    const { observe, fetch } = createFetchHarness(html, { contentType: 'text/html' })
    const result = await observe({ maxChars: 12_000 })
    expect(result.status).toBe('completed')
    const expected = ['Introductory offer', '# Pricing', '| Basic | $9 |', '## Customer review', '[documentation](https://example.org/docs)', 'Reviewed in 2026', '## Terms', 'Cancel any time', 'Regional availability']
    for (const text of expected) expect(result.excerpt).toContain(text)
    expect(expected.map(text => result.excerpt!.indexOf(text))).toEqual(expected.map(text => result.excerpt!.indexOf(text)).sort((a, b) => a - b))
    expect(result.excerpt).not.toMatch(/Site navigation|Global menu|Repo menu|Account menu|Consent controls|Unrelated suggestions|Paid promotion|Account shortcuts|Site branding|Site links|Global legal links/)
    expect(result.browserRecovery).toBeUndefined()
    expect(result.observation).toMatchObject({ source: 'http_response', representation: 'extracted_html', capturedAt: result.fetchedAt, url: result.finalUrl })
    expect(Date.parse(result.observation!.localTime)).toBe(Date.parse(result.fetchedAt))
    expect(safeRuntimeWebFetchCapabilityDataForModel({ toolName: 'web_fetch', data: result })).toMatchObject({ excerpt: result.excerpt, observation: result.observation })
    const raw = await observe({ ...result.sourceFetch!, maxChars: 12_000 })
    expect(raw).toMatchObject({ excerpt: html, format: 'source', sourceVersion: result.sourceVersion, observation: { ...result.observation, representation: 'response_body' } })
    expect(fetch).toHaveBeenCalledOnce()

    expect((await createFetchHarness('<p>Eligibility requirements</p><article><h1>Application</h1><p>Application steps</p></article><p>Submission deadline</p>', { contentType: 'text/html' }).observe({ maxChars: 12_000 })).excerpt)
      .toBe('Eligibility requirements\n\n# Application\n\nApplication steps\n\nSubmission deadline')

    const base = createFetchHarness('<head><base href="https://docs.example.net/reference/"></head><main><a href="guide">Guide</a></main>', { contentType: 'text/html' })
    expect((await base.observe({ maxChars: 12_000 })).excerpt).toContain('[Guide](https://docs.example.net/reference/guide)')
    expect(base.resolver).toHaveBeenCalledOnce()
  })

  it('uses explicit noise identifiers without matching ordinary words, prose, or the page root', async () => {
    const html = '<body class="cookie-banner"><div class="download-panel"><p>Download instructions</p></div>'
      + '<div id="cookie-recipe"><p>Cookie recipe</p></div><div class="advertising-guide"><p>Advertising guide</p></div>'
      + '<div class="load-state"><p>Loading state documentation</p></div><div id="sidebar-explanation"><p>Sidebar documentation</p></div>'
      + '<h2 id="cookie-consent">Cookie consent API</h2><p id="sidebar">Sidebar usage</p>'
      + '<pre class="ad-container"><code>const ad = loadAd();</code></pre>'
      + '<pre><code>.cookie-banner { display: block; }</code></pre>'
      + '<div class="CookieBanner">Cookie controls</div><div id="site_sidebar">Unrelated sidebar</div>'
      + '<div class="advertisement">Sponsored promotion</div><div id="ad-container">Paid advertising</div></body>'
    const result = await createFetchHarness(html, { contentType: 'text/html' }).observe({ maxChars: 12_000 })
    for (const text of ['Download instructions', 'Cookie recipe', 'Advertising guide', 'Loading state documentation', 'Sidebar documentation', 'Cookie consent API', 'Sidebar usage', 'const ad = loadAd();', '.cookie-banner { display: block; }']) {
      expect(result.excerpt).toContain(text)
    }
    expect(result.excerpt).not.toMatch(/Cookie controls|Unrelated sidebar|Sponsored promotion|Paid advertising/)
  })

  it('pages retained HTML sections in order and reports empty cleaned or client-rendered HTML with recovery hints', async () => {
    const html = '<header>Site menu</header><p>Intro 😀</p><main><h1>Pricing</h1><p>$9 per month</p>'
      + '<article><p>A review</p></article></main><section><p>Terms</p></section><div class="cookie-notice">Accept cookies</div>'
    const { observe, fetch, resolver } = createFetchHarness(html, { contentType: 'text/html' })
    const first = await observe({ maxChars: 9 })
    const pages = [first]
    let current = first
    while (current.nextFetch) { current = await observe(current.nextFetch); pages.push(current) }
    expect(pages.map(page => page.excerpt).join('')).toBe('Intro 😀\n\n# Pricing\n\n$9 per month\n\nA review\n\nTerms')
    expect(await observe({ ...first.sourceFetch, maxChars: 12_000 })).toMatchObject({ excerpt: html, format: 'source' })
    expect(fetch).toHaveBeenCalledOnce()
    expect(resolver).toHaveBeenCalledOnce()

    const noiseOnly = '<header>Site menu</header><nav>Navigation</nav><div class="cookie-banner">Accept cookies</div><footer>Site links</footer>'
    const noiseHarness = createFetchHarness(noiseOnly, { contentType: 'text/html' })
    const emptyResult = await noiseHarness.observe({ maxChars: 12_000 })
    expect(emptyResult).toMatchObject({ status: 'failed', reasonCode: 'web_fetch_no_readable_content', browserRecovery: { reason: 'empty_html' } })
    expect(await noiseHarness.observe({ ...emptyResult.sourceFetch, maxChars: 12_000 })).toMatchObject({ excerpt: noiseOnly, format: 'source' })

    const nextRedirect = '<title>Roadmap</title><body><script>self.__next_f.push([1,"NEXT_REDIRECT;replace;https://roadmap.example.net/board;307;"])</script></body>'
    const nextHarness = createFetchHarness(nextRedirect, { contentType: 'text/html' })
    const redirectResult = await nextHarness.observe({ maxChars: 12_000 })
    expect(redirectResult).toMatchObject({
      ok: false, status: 'failed', reasonCode: 'web_fetch_no_readable_content', statusCode: 200,
      browserRecovery: { reason: 'empty_html', url: 'https://example.org/document', clientRedirectUrl: 'https://roadmap.example.net/board' },
    })
    expect(redirectResult.message).toContain('browser')
    expect(await nextHarness.observe(redirectResult.sourceFetch!)).toMatchObject({ ok: true, format: 'source', excerpt: nextRedirect, sourceVersion: redirectResult.sourceVersion })
  })

  it('preserves table columns, ARIA/native tables, icon labels, unlabeled SVG hints, and hidden exclusions', async () => {
    const html = '<main><table><tr><th>Feature</th><th>Free</th><th>Pro</th></tr>'
      + '<tr><td>Sync</td><td><svg aria-label="Not included"><path/></svg></td><td><svg><title>Included</title><path/></svg></td></tr>'
      + '<tr><td>OCR</td><td><svg aria-hidden="true"><path/></svg></td><td><img alt="Included"></td></tr>'
      + '<tr><td colspan="2">Shared note</td><td>Value</td></tr></table></main>'
    const result = await createFetchHarness(html, { contentType: 'text/html' }).observe({ maxChars: 12_000 })
    expect(result.excerpt).toContain('| Feature | Free | Pro |')
    expect(result.excerpt).toContain('| Sync | \\[Icon: Not included\\] | \\[Icon: Included\\] |')
    expect(result.excerpt).toContain('\\[Unlabeled icon; state unknown\\]')
    expect(result.excerpt).toContain('\\[colspan=2\\]')
    expect(result.excerpt).toContain('\\[Image: Included\\]')
    expect(result.title).toBeUndefined()
    expect(result.browserRecovery?.reason).toBe('layout_dependent')

    const linked = '<nav><article>Navigation article</article></nav><div hidden><main>Hidden body</main></div>'
      + '<main><span id="included-label" hidden>Included</span><table><tr><th>Free</th><th>Pro</th></tr>'
      + '<tr><td><a href="/plans"><svg aria-labelledby="included-label"><path/></svg></a></td>'
      + '<td><span aria-hidden="true"><svg><title>Not included</title><path/></svg></span></td></tr></table>'
      + '<div role="table"><div role="row"><div role="cell">Sync</div><div role="cell"><a href="/plans"><img alt="Included"></a></div></div></div>'
      + '<a href="/more"><svg aria-hidden="true"><path/></svg></a><a href="/hidden"><span hidden>Hidden label</span>Visible label</a>'
      + '<svg style="display:none"><path/></svg><svg><defs><text>Unused definition</text></defs><text>Available</text></svg></main>'
    const linkedRes = await createFetchHarness(linked, { contentType: 'text/html' }).observe({ maxChars: 12_000 })
    expect(linkedRes.excerpt).not.toMatch(/Navigation article|Hidden body|Unused definition|Hidden label/)
    expect(linkedRes.excerpt).toContain('[\\[Image: Included\\]](https://example.org/plans)')
    expect(linkedRes.excerpt).toContain('[\\[Icon: Included\\]](https://example.org/plans)')
    expect(linkedRes.excerpt).toContain('\\[Icon: Not included\\]')
    expect(linkedRes.excerpt).toContain('[\\[Unlabeled graphic; meaning unknown\\]](https://example.org/more)')
    expect(linkedRes.excerpt).toContain('\\[Icon: Available\\]')
    expect(linkedRes.excerpt).toContain('[Visible label](https://example.org/hidden)')

    const unlabeled = await createFetchHarness('<main><h2>Plans</h2><div>Sync<svg><path/></svg></div></main>', { contentType: 'text/html' }).observe({ maxChars: 12_000 })
    expect(unlabeled).toMatchObject({ ok: true, browserRecovery: { reason: 'unlabeled_graphics', url: 'https://example.org/document' } })
    expect(safeRuntimeWebFetchCapabilityDataForModel({ toolName: 'web_fetch', data: unlabeled })).toMatchObject({ browserRecovery: unlabeled.browserRecovery })
  })

  it('joins inline character animation runs while keeping independent blocks, controls, stylesheets, and graphemes intact', async () => {
    const letters = Array.from('Seamless Sync').map(letter => '<div class="inline-block">' + (letter === ' ' ? '&nbsp;' : letter) + '</div>').join('')
    const html = '<main><div>' + letters + '</div><div style="display:inline-block">More</div><div style="display:inline-block"> text</div><p>A</p><p>B</p><pre>a\n  b</pre></main>'
    const { observe, fetch } = createFetchHarness(html, { contentType: 'text/html' })
    const result = await observe({ maxChars: 12_000 })
    expect(result).toMatchObject({ ok: true, browserRecovery: { reason: 'layout_dependent', url: 'https://example.org/document' } })
    expect(result.excerpt).toContain('Seamless\u00a0Sync')
    expect(result.excerpt).not.toContain('S\n\ne\n\na')
    expect(result.excerpt).toContain('A\n\nB')
    expect(result.excerpt).toContain('```\na\n  b\n```')
    expect(await observe(result.sourceFetch!)).toMatchObject({ excerpt: html, format: 'source', sourceVersion: result.sourceVersion })
    expect(fetch).toHaveBeenCalledOnce()

    const units = ['无', '缝', '同', '步', ' ', 'e\u0301', '😀', '!']
    const animated = '<h1><div>' + units.map(value => '<div style="display:inline-block"><span>' + value + '</span></div>').join('') + '</div></h1>'
    const animHarness = createFetchHarness(animated, { contentType: 'text/html' })
    let cur = await animHarness.observe({ maxChars: 5 }), text = cur.excerpt ?? ''
    while (cur.nextFetch) { cur = await animHarness.observe(cur.nextFetch); text += cur.excerpt }
    expect(text).toBe('# 无缝同步 e\u0301😀!')

    const nonAnimated = '<div>A</div><div>B</div><div class="inline-block">2024</div><div class="inline-block">2025</div>'
      + '<div><div class="inline-block" style="display:block">X</div><div class="inline-block" style="display:block">Y</div></div>'
      + '<div><div class="inline-block"><button>C</button></div><div class="inline-block"><button>D</button></div></div>'
      + '<pre><div class="inline-block">E</div><div class="inline-block">F</div></pre>'
      + '<table><tr><td><div class="inline-block">G</div><div class="inline-block">H</div></td><td>I</td></tr></table>'
    const nonAnimRes = await createFetchHarness(nonAnimated, { contentType: 'text/html' }).observe({ maxChars: 12_000 })
    expect(nonAnimRes.excerpt).toContain('A\n\nB')
    expect(nonAnimRes.excerpt).toContain('2024\n\n2025')
    expect(nonAnimRes.excerpt).toContain('X\n\nY')
    expect(nonAnimRes.excerpt).toContain('C\n\nD')
    expect(nonAnimRes.excerpt).toContain('G<br>H')

    const override = await createFetchHarness('<style>.inline-block{display:block}</style><main><div class="inline-block">2024</div><div class="inline-block">2025</div></main>', { contentType: 'text/html' }).observe({ maxChars: 12_000 })
    expect(override.excerpt).toBe('2024\n\n2025')
    expect(override.browserRecovery?.reason).toBe('layout_dependent')
  })

  it('keeps table sections together and treats unknown alignments as ordinary columns', async () => {
    const html = '<main><p>Plans</p><table><thead><tr><td align="LEFT">Plan</td><th align="center">Status</th>'
      + '<th align="right">Cost</th><th align="constructor">Notes</th></tr></thead>'
      + '<tbody><tr><td>A</td><td><s>Old</s></td><td>2</td><td></td></tr></tbody>'
      + '<tfoot><tr><td>Total</td><td></td><td>2</td><td><strike>Ended</strike></td></tr></tfoot></table><p>End</p></main>'
    const result = await createFetchHarness(html, { contentType: 'text/html' }).observe({ maxChars: 12_000 })
    expect(result.excerpt).toBe('Plans\n\n| Plan | Status | Cost | Notes |\n| :-- | :-: | --: | --- |\n'
      + '| A | ~Old~ | 2 |  |\n| Total |  | 2 | ~Ended~ |\n\nEnd')
  })

  it('keeps nested list checkboxes distinct from standalone checked states', async () => {
    const html = '<main><ul><li><input type="CHECKBOX" disabled checked>Done'
      + '<ul><li><input type="checkbox">Next</li></ul></li>'
      + '<li><label><input type="checkbox" checked>Label</label></li></ul></main>'
    const result = await createFetchHarness(html, { contentType: 'text/html' }).observe({ maxChars: 12_000 })
    expect(result.excerpt).toBe('-   [x] Done\n    -   [ ] Next\n-   \\[checked\\]Label')
  })

  it('converts lists, emphasis, quotes, code fences, tables, checkboxes, and ARIA states to Markdown', async () => {
    const rich = '<main><ol start="3"><li>Third</li><li>Fourth<ul><li>Nested</li></ul></li></ol>'
      + '<p>Use <strong>bold</strong>, <em>emphasis</em> and <code>code</code>.</p>'
      + '<blockquote><p>Quoted <del>old</del> text</p></blockquote><pre><code class="language-ts">const x = 1;\n  x++;</code></pre></main>'
    const richRes = await createFetchHarness(rich, { contentType: 'text/html' }).observe({ maxChars: 12_000 })
    expect(richRes.excerpt).toContain('3.  Third\n4.  Fourth\n    -   Nested')
    expect(richRes.excerpt).toContain('Use **bold**, _emphasis_ and `code`.')
    expect(richRes.excerpt).toContain('> Quoted ~old~ text')
    expect(richRes.excerpt).toContain('```ts\nconst x = 1;\n  x++;\n```')
    expect(richRes.browserRecovery).toBeUndefined()

    const ariaTable = '<main><div role="table"><div role="rowgroup"><div role="row">'
      + '<div role="cell">Name | code</div><div role="cell">Line 1<br>Line 2</div></div>'
      + '<div role="row"><div role="cell">Sync</div><div role="cell"><strong>Included</strong></div></div></div></div></main>'
    expect((await createFetchHarness(ariaTable, { contentType: 'text/html' }).observe({ maxChars: 12_000 })).excerpt)
      .toBe('|  |  |\n| --- | --- |\n| Name \\| code | Line 1<br>Line 2 |\n| Sync | **Included** |')

    expect((await createFetchHarness('<main><div class="highlight-source-md"><pre>```js\nexample\n```\nafter</pre></div></main>', { contentType: 'text/html' }).observe({ maxChars: 12_000 })).excerpt)
      .toBe('````\n```js\nexample\n```\nafter\n````')

    const emptyCaption = await createFetchHarness('<main><table><caption>No data yet</caption></table><p>Other information</p></main>', { contentType: 'text/html' }).observe({ maxChars: 12_000 })
    expect(emptyCaption.ok).toBe(true)
    expect(emptyCaption.excerpt).toContain('No data yet')
    expect(emptyCaption.excerpt).toContain('Other information')

    expect((await createFetchHarness('<main><table><caption>Prices</caption><colgroup><col><col></colgroup>\n<tr>\n<th>Plan</th>\n<th align="right">Cost</th>\n</tr>\n<tr>\n<td>Free</td>\n<td>0</td>\n</tr></table></main>', { contentType: 'text/html' }).observe({ maxChars: 12_000 })).excerpt)
      .toBe('Prices\n\n| Plan | Cost |\n| --- | --: |\n| Free | 0 |')

    const tasks = await createFetchHarness('<main><ul><li><input type="checkbox" checked>Done</li><li><input type="checkbox">Pending</li></ul>'
      + '<p><input type="CHECKBOX" checked>Standalone</p><span role="checkbox" aria-checked="mixed">Partial</span>'
      + '<p><input type="radio" aria-checked="true">Selected option</p></main>', { contentType: 'text/html' }).observe({ maxChars: 12_000 })
    expect(tasks.excerpt).toContain('-   [x] Done\n-   [ ] Pending')
    expect(tasks.excerpt).toContain('\\[checked\\]Standalone')
    expect(tasks.excerpt).toContain('\\[aria-checked=mixed\\] Partial')
    expect(tasks.excerpt).toContain('\\[aria-checked=true\\] Selected option')

    const links = await createFetchHarness('<main><a href="/guide" aria-label="Guide"><span hidden>Hidden</span></a><span role="constructor">Unrecognized role</span>'
      + '<p><a href="javascript:alert(1)">Plain label</a></p><script>throw new Error("must not run")</script></main>', { contentType: 'text/html' }).observe({ maxChars: 12_000 })
    expect(links.excerpt).toContain('[Guide](https://example.org/guide)')
    expect(links.excerpt).toContain('Plain label')
    expect(links.excerpt).toContain('Unrecognized role')
    expect(links.excerpt).not.toMatch(/javascript:|must not run|Hidden/)
  })

  it.each([
    ['<ol reversed><li>Bronze</li><li>Silver</li><li>Gold</li></ol>', ['[3] Bronze', '[2] Silver', '[1] Gold']],
    ['<ol start="3"><li>Third</li><li value="10">Tenth</li><li>Eleventh</li></ol>', ['[3] Third', '[10] Tenth', '[11] Eleventh']],
    ['<ol reversed start="0"><li>Zero</li><li value="-2">Minus two</li><li>Minus three</li></ol>', ['[0] Zero', '[-2] Minus two', '[-3] Minus three']],
  ])('preserves explicit HTML list ordinals in model text and rendered Markdown: %s', async (list, labels) => {
    const source = `<main>${list}</main>`
    const { observe, fetch } = createFetchHarness(source, { contentType: 'text/html' })
    const result = await observe({ maxChars: 12_000 })
    expect(result.status).toBe('completed')
    expect(safeRuntimeWebFetchCapabilityDataForModel({ toolName: 'web_fetch', data: result })).toMatchObject({ excerpt: result.excerpt })
    for (const label of labels) expect(result.excerpt).toContain(label.replaceAll('[', '\\[').replaceAll(']', '\\]'))
    const rendered = renderToStaticMarkup(createElement(ReactMarkdown, { children: result.excerpt }))
    for (const label of labels) expect(rendered).toContain(`<li>${label}</li>`)
    expect(rendered).not.toContain('<ol')
    expect(await observe(result.sourceFetch)).toMatchObject({ excerpt: source, format: 'source' })
    expect(fetch).toHaveBeenCalledOnce()
  })

  it('keeps independent nested list counters when the outer list is reversed', async () => {
    const result = await createFetchHarness('<main><ol reversed><li>Outer<ol><li>Nested</li></ol></li><li>Last</li></ol></main>', { contentType: 'text/html' }).observe({ maxChars: 12_000 })
    const rendered = renderToStaticMarkup(createElement(ReactMarkdown, { children: result.excerpt }))
    expect(rendered).toContain('[2] Outer')
    expect(rendered).toContain('<ol>')
    expect(rendered).toContain('<li>Nested</li>')
    expect(rendered).toContain('<li>[1] Last</li>')
  })

  it.each([
    '<main aria-busy="true">Loading current data</main>',
    '<main><p>Chart</p><canvas>Fallback data</canvas></main>',
    '<main><p>Embedded report</p><iframe src="https://reports.example.net"></iframe></main>',
    '<main><article>Report introduction</article></main><section><canvas>Chart fallback values</canvas></section><div class="ad-slot">Advertisement</div>',
  ])('returns model-visible browser recovery for explicit dynamic content: %s', async html => {
    const { observe, fetch } = createFetchHarness(html, { contentType: 'text/html' })
    const result = await observe({ maxChars: 12_000 })
    expect(result).toMatchObject({ ok: true, browserRecovery: { reason: 'dynamic_content' } })
    expect(safeRuntimeWebFetchCapabilityDataForModel({ toolName: 'web_fetch', data: result })).toMatchObject({
      browserRecovery: { reason: 'dynamic_content', url: 'https://example.org/document' },
    })
    expect(fetch).toHaveBeenCalledOnce()
  })
})

describe('web fetch comparison matrices and SVG symbols', () => {
  afterEach(() => clearAllRuntimeWebFetchSnapshots())

  const check = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M9.9997 15.1709L19.1921 5.97852L20.6063 7.39273L9.9997 17.9993L3.63574 11.6354L5.04996 10.2212L9.9997 15.1709Z"/></svg>'
  const plus = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M11 11V5H13V11H19V13H13V19H11V13H5V11H11Z"/></svg>'
  const cross = plus.replace('<svg ', '<svg style="transform:rotate(45deg)" ')
  const cell = (text: string) => '<div class="w-1/3">' + text + '</div>'
  const row = (name: string, free: string, pro: string) => '<div><hr><div class="flex items-center">' + [name, free, pro].map(cell).join('') + '</div></div>'
  const comparison = '<div class="comparison"><div class="flex justify-end">' + cell('Free') + cell('Pro') + '</div><hr>'
    + '<div class="flex justify-end">' + cell('$0') + cell('$25 / year') + '</div>'
    + row('Reading', check, check) + row('Device library limit', '20', 'Unlimited')
    + row('Cloud sync<span>Across your devices</span>', cross, check) + '</div>'

  const pricing = (body: string) => createFetchHarness(body, {
    contentType: 'text/html', sessionId: 'comparison-test', url: 'https://example.org/pricing', maxChars: 12_000,
  })

  it('returns a feature-to-plan matrix with actual SVG symbols, rotated plus, empty leading header, and pagination', async () => {
    const html = '<h1>Plans</h1>' + comparison + '<p>After the comparison</p>'
    const { observe, fetch } = pricing(html)
    const result = await observe()
    expect(result.excerpt).toContain('|  | Free | Pro |')
    expect(result.excerpt).toContain('| Reading | ✓ | ✓ |')
    expect(result.excerpt).toContain('| Device library limit | 20 | Unlimited |')
    expect(result.excerpt).toMatch(/\| Cloud sync.*Across your devices \| × \| ✓ \|/)
    expect(result.excerpt).toContain('$25 / year')
    expect(result.excerpt).toContain('After the comparison')
    expect(result.excerpt).not.toContain('Unlabeled')
    expect(await observe(result.sourceFetch)).toMatchObject({ excerpt: html, format: 'source' })
    expect(fetch).toHaveBeenCalledOnce()

    const emptyLeading = await pricing(comparison.replace('<div class="flex justify-end">', '<div class="flex">' + cell(''))).observe()
    expect(emptyLeading.excerpt).toContain('|  | Free | Pro |')
    expect(emptyLeading.excerpt).toContain('| Reading | ✓ | ✓ |')

    const paged = pricing(comparison)
    let cur = await paged.observe({ maxChars: 13 }), text = cur.excerpt ?? ''
    const version = cur.sourceVersion
    while (cur.nextFetch) { cur = await paged.observe(cur.nextFetch); expect(cur.sourceVersion).toBe(version); text += cur.excerpt }
    expect(text).toContain('| Reading | ✓ | ✓ |')
    expect(text).toContain('× | ✓ |')
    expect(paged.fetch).toHaveBeenCalledOnce()
  })

  it('recognizes plus vs rotated cross, line-based transforms, and deeply nested SVG groups', async () => {
    expect((await pricing('<table><tr><th>Expand</th><th>Unavailable</th></tr><tr><td>' + plus + '</td><td>' + cross + '</td></tr></table>').observe()).excerpt)
      .toContain('| + | × |')

    const glyphs = '<svg fill="none" stroke="currentColor"><path d="m4 11 5 5 11-11"/></svg>'
      + '<svg stroke="black"><line x1="6" y1="6" x2="18" y2="18"/><line x1="18" y1="6" x2="6" y2="18"/></svg>'
      + '<svg fill="none" stroke="black"><g transform="translate(4 3) scale(2)"><polyline points="4,11 9,16 20,5"/></g></svg>'
    expect((await pricing('<p>' + glyphs + '</p>').observe()).excerpt).toContain('✓×✓')

    const nested = '<p>Before</p><svg fill="none" stroke="black">' + '<g>'.repeat(5000) + '<path d="M4 11L9 16L20 5"/>' + '</g>'.repeat(5000) + '</svg><p>After</p>'
    const nestedRes = await pricing(nested).observe()
    expect(nestedRes.excerpt).toContain('Before')
    expect(nestedRes.excerpt).toContain('✓')
    expect(nestedRes.excerpt).toContain('After')
  })

  it('rejects unsupported paths, invalid transforms, self-intersecting polygons, and transparent geometry while keeping accessible labels', async () => {
    const bad = '<svg class="check success available"><path d="M0 0C3 4 7 8 9 9"/></svg>'
      + check.replace('</svg>', '<circle cx="12" cy="12" r="10"/></svg>')
      + '<svg fill="black"><path d="M4 11L9 16L20 5Z"/></svg>'
    const badRes = await pricing('<p>' + bad + '</p>').observe()
    expect(badRes.excerpt).not.toMatch(/[✓×]/)
    expect(badRes.excerpt?.match(/Unlabeled graphic/g)).toHaveLength(3)
    expect(badRes.browserRecovery).toBeDefined()

    const invalid = plus.replace('<svg ', '<svg transform="rotate(45px)" ')
    const crossed = '<svg><polygon points="11,5 13,11 13,5 19,11 19,13 13,13 13,19 11,19 11,13 5,13 5,11 11,11"/></svg>'
    const invalidRes = await pricing('<p>' + invalid + crossed + '</p>').observe()
    expect(invalidRes.excerpt).not.toContain('×')
    expect(invalidRes.excerpt?.match(/Unlabeled graphic/g)).toHaveLength(2)

    const transparent = check.replace('fill="currentColor"', 'fill="transparent"')
      + check.replace('fill="currentColor"', 'fill="currentColor" fill-opacity="0"')
      + '<svg stroke="black" stroke-opacity="0"><path d="M4 11L9 16L20 5"/></svg>'
    const transpRes = await pricing(transparent).observe()
    expect(transpRes.excerpt).not.toContain('✓')
    expect(transpRes.excerpt?.match(/Unlabeled graphic/g)).toHaveLength(3)

    expect((await pricing(check.replace('<svg ', '<svg aria-label="Verified identity" ')).observe()).excerpt).toContain('[Icon: Verified identity')
    const labeled = await pricing(comparison.replaceAll(check, check.replace('<svg ', '<svg aria-label="Included by the publisher" '))).observe()
    expect(labeled.excerpt).toContain('|  | Free | Pro |')
    expect(labeled.excerpt).toContain('[Icon: Included by the publisher')
  })

  it.each([
    '<div><p>Features</p><div>' + check + 'One</div><div>' + check + 'Two</div></div>' + comparison.replaceAll('flex items-center', 'flex flex-row-reverse items-center'),
    comparison.replaceAll('justify-end', 'justify-start'),
    comparison.replaceAll('class="flex items-center"', 'class="flex items-center" style="display:block"'),
    comparison.replaceAll('w-1/3', 'w-1/2'),
  ])('keeps ambiguous or reversed column alignment as source text without misassigning headers', async html => {
    const result = await pricing(html).observe()
    expect(result.excerpt).not.toContain('| Free | Pro |')
    expect(result.excerpt).toContain('Cloud sync')
    expect(result.sourceFetch).toBeDefined()
  })
})

describe('web fetch page structure, dynamic shells, and responsive tables', () => {
  afterEach(() => clearAllRuntimeWebFetchSnapshots())

  const page = (body: string) => createFetchHarness(body, {
    contentType: 'text/html', sessionId: 'page-structure', url: 'https://example.org/page', maxChars: 12_000,
  })

  it.each(['Loading...', '正在加载…'])('identifies a complete HTTP loading shell: %s', async placeholder => {
    const html = '<div class="flex items-center"><div class="text-center"><div class="animate-spin"></div><p>'
      + placeholder + '</p></div></div><script src="/app.js"></script>'
    const { observe, fetch } = page(html)
    const result = await observe()
    expect(result).toMatchObject({ status: 'completed', statusCode: 200, excerpt: placeholder, hasMore: false, sourceTruncated: false, browserRecovery: { reason: 'dynamic_content', signals: ['loading_shell'] } })
    expect(safeRuntimeWebFetchCapabilityDataForModel({ toolName: 'web_fetch', data: result })).toMatchObject({ browserRecovery: result.browserRecovery })
    expect(await observe(result.sourceFetch)).toMatchObject({ format: 'source', excerpt: html })
    expect(fetch).toHaveBeenCalledOnce()
  })

  it('detects scripted controls, empty scripted regions, and ARIA disclosures while avoiding static false positives', async () => {
    const downloadShell = '<h1>Downloads</h1><div class="flex"><button>Stable</button><button>Preview</button></div><div class="flex flex-col gap-8"></div><script src="/page.js"></script>'
    const downloadRes = await page(downloadShell).observe()
    expect(downloadRes).toMatchObject({ ok: true, hasMore: false, sourceTruncated: false, browserRecovery: { reason: 'dynamic_content', signals: ['scripted_controls', 'empty_scripted_regions'] } })

    const accordion = await page('<section><h2>Questions</h2><header class="cursor-pointer">Which payment methods?</header></section><script src="/accordion.js"></script>').observe()
    expect(accordion.excerpt).toContain('Which payment methods?')
    expect(accordion.browserRecovery).toMatchObject({ reason: 'dynamic_content', signals: ['scripted_controls'] })

    const ariaLinked = '<button aria-expanded="false" aria-controls="answer">Can I export?</button>'
      + '<div id="answer" hidden><p>Export to EPUB and PDF.</p><span hidden>Internal draft</span></div>'
      + '<div hidden>Unrelated hidden data</div><button hidden aria-expanded="false" aria-controls="draft">Hidden controller</button>'
      + '<div id="draft" hidden>Unpublished panel</div><script type="application/ld+json">{"name":"metadata"}</script>'
    const ariaRes = await page(ariaLinked).observe()
    expect(ariaRes.excerpt).toContain('Can I export?')
    expect(ariaRes.excerpt).toContain('[Collapsed content')
    expect(ariaRes.excerpt).toContain('Export to EPUB and PDF.')
    expect(ariaRes.excerpt).not.toMatch(/Internal draft|Unrelated hidden data|Unpublished panel/)

    const missingPanel = await page('<p>Basic reading is free.</p><button aria-expanded="false" aria-controls="missing">Payment options</button>').observe()
    expect(missingPanel.excerpt).toContain('Basic reading is free.')
    expect(missingPanel.browserRecovery).toMatchObject({ reason: 'dynamic_content', signals: ['collapsed_controls'] })

    for (const staticHtml of [
      '<p>Loading...</p>',
      '<h1>Loading...</h1><p>An article about startup performance.</p><script src="/analytics.js"></script>',
      '<h1>Static page</h1><div class="flex"></div>',
      '<h1>Article</h1><button>Print</button><script type="application/ld+json">{}</script>',
      '<h1>Article</h1><div aria-hidden="true" class="flex"></div><script src="/analytics.js"></script>',
      '<h1>Article</h1><a href="/next" class="cursor-pointer">Next</a><script src="/analytics.js"></script>',
    ]) {
      expect((await page(staticHtml).observe()).browserRecovery?.reason).not.toBe('dynamic_content')
    }
  })

  it('separates flex/button items without splitting inline text or code, deduplicates responsive columns, and preserves Turndown output for plain articles', async () => {
    const inlineHtml = '<div class="flex"><button class="flex"><span>Stable Version</span><span>v<!-- -->2.4.6</span></button>'
      + '<button class="flex"><span>Developer Version</span><span class="flex"><span>v2.4.7</span><span>Early Access</span></span></button></div>'
      + '<p>inter<strong>oper</strong>ability 28,<span>597</span></p><pre><code>left<span>right</span></code></pre>'
      + '<p><a href="/a">Alpha</a><a href="/b">Beta</a></p><p>Sync library<span class="block">Across devices</span></p>'
    const inlineRes = await page(inlineHtml).observe()
    expect(inlineRes.excerpt).toMatch(/Stable Version\s+v2\.4\.6\s+Developer Version\s+v2\.4\.7\s+Early Access/)
    expect(inlineRes.excerpt).toContain('inter**oper**ability 28,597')
    expect(inlineRes.excerpt).toContain('```\nleftright\n```')
    expect(inlineRes.excerpt).toContain('[Alpha](https://example.org/a) [Beta](https://example.org/b)')
    expect(inlineRes.excerpt).toContain('Sync library Across devices')

    const directory = '<svg aria-hidden="true"><path d="M0 0C1 2 3 4 5 6"/></svg>'
    const nameCell = '<div>' + directory + '<div><a href="/src" aria-label="src, (Directory)">src</a></div></div>'
    const table = '<table><tr><th class="name-small-screen" colspan="2">Name</th><th class="name-large-screen">Name</th><th>Updated</th></tr>'
      + '<tr><td class="name-small-screen" colspan="2">' + nameCell + '</td><td class="name-large-screen">' + nameCell + '</td><td>Today</td></tr></table>'
    const tableRes = await page(table).observe()
    expect(tableRes.excerpt).toContain('| Name | Updated |')
    expect(tableRes.excerpt?.match(/\[src, \(Directory\)\]/g)).toHaveLength(1)
    expect(tableRes.excerpt).not.toMatch(/Unlabeled|colspan/)

    const distinctCells = '<table><tr><th>Free</th><th>Pro</th></tr><tr><td>20</td><td>20</td></tr></table>'
      + table.replace('class="name-large-screen">' + nameCell, 'class="name-large-screen">' + nameCell.replace('href="/src"', 'href="/other"'))
    const distinctRes = await page(distinctCells).observe()
    expect(distinctRes.excerpt).toContain('| 20 | 20 |')
    expect(distinctRes.excerpt).toContain('https://example.org/src')
    expect(distinctRes.excerpt).toContain('https://example.org/other')

    const footerTable = table.replace('class="name-small-screen"', 'class="generated-a"')
      .replace('class="name-large-screen"', 'class="generated-b"')
      .replace('</table>', '<tr><td colspan="2"><a href="/all">View all files</a></td></tr></table>')
    const footerRes = await page(footerTable).observe()
    expect(footerRes.excerpt?.split('\n')[0]).toBe('| Name | Updated |')
    expect(footerRes.excerpt?.match(/\[src, \(Directory\)\]/g)).toHaveLength(1)
    expect(footerRes.excerpt).toContain('[View all files](https://example.org/all)')

    const decorativeHtml = '<a href="/docs" aria-label="Documentation">' + directory + 'Documentation</a><button aria-label="Copy">' + directory + 'Copy</button>'
      + '<table><tr><th>Free</th><th>Pro</th></tr><tr><td>' + directory + '</td><td>Included</td></tr></table>'
      + '<p><svg aria-hidden="true" aria-label="Offline"><path/></svg></p>'
      + '<p>Feature' + directory + '</p><button>Unknown feature state' + directory + '</button>'
    const decoRes = await page(decorativeHtml).observe()
    expect(decoRes.excerpt).toContain('[Documentation](https://example.org/docs)')
    expect(decoRes.excerpt?.match(/Unlabeled/g)).toHaveLength(3)
    expect(decoRes.excerpt).toContain('[Icon: Offline')

    const article = '<article><h2>工作笔记 A_B</h2>\n<section><p>  1. [Test]  &amp;  &lt;fix&gt;  </p><p>text\t with\r\nspaces *and* \u00a0inside</p></section><!-- end --></article>'
    expect((await page(article).observe()).excerpt).toBe(new TurndownService({ headingStyle: 'atx' }).turndown(article))
  })
})

describe('web fetch snapshot disk storage and fault isolation', () => {
  let root = ''
  const result: RuntimeWebFetchResult = { ok: true, status: 'completed', url: 'https://example.com/page', fetchedAt: '2026-11-08', format: 'markdown' }

  beforeEach(() => {
    const parent = path.resolve('.tmp/test-artifacts')
    fs.mkdirSync(parent, { recursive: true })
    root = fs.mkdtempSync(path.join(parent, 'web-fetch-snapshot-'))
    vi.spyOn(os, 'tmpdir').mockReturnValue(root)
  })

  afterEach(() => {
    vi.restoreAllMocks()
    clearAllRuntimeWebFetchSnapshots()
    if (path.dirname(root) === path.resolve('.tmp/test-artifacts')) fs.rmSync(root, { recursive: true, force: true })
  })

  const capture = (source: string, content = source) =>
    prepareRuntimeWebFetchSnapshot('session')({ result, source, content, sourceTruncated: false, maxChars: 12000 })

  function readAll(first: RuntimeWebFetchResult) {
    let page = first, text = page.excerpt ?? ''
    while (page.nextFetch) {
      page = readRuntimeWebFetchSnapshot({ sessionId: 'session', ...page.nextFetch })
      expect(page.ok).toBe(true)
      text += page.excerpt ?? ''
    }
    return text
  }

  it('pages exact Unicode content and source from disk files and reclaims them with the session', () => {
    const source = 'a'.repeat(32767) + '😀' + '中文𠀀\r\n'.repeat(20000) + '\ud800tail'
    const content = '# Body\n' + source
    const first = capture(source, content)
    expect(first.sourceVersion).toBe('sha256:' + createHash('sha256').update(source).digest('hex'))
    expect(readAll(first)).toBe(content)
    expect(readAll(readRuntimeWebFetchSnapshot({ sessionId: 'session', ...first.sourceFetch! }))).toBe(source)
    expect(fs.readdirSync(root)).toHaveLength(1)
    expect(readRuntimeWebFetchSnapshot({ sessionId: 'other', ...first.nextFetch! })).toMatchObject({ ok: false })
    clearRuntimeWebFetchSnapshotsForSession('session')
    expect(fs.readdirSync(root)).toEqual([])
    expect(readRuntimeWebFetchSnapshot({ sessionId: 'session', ...first.nextFetch! })).toMatchObject({ ok: false })
  })

  it('falls back gracefully on disk write/read failure, rejects tampered captures, and ignores retired sessions', () => {
    const mkdtempSpy = vi.spyOn(fs, 'mkdtempSync').mockImplementation(() => { throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }) })
    const enospcSource = 'readable😀'.repeat(20000)
    expect(readAll(capture(enospcSource))).toBe(enospcSource)
    mkdtempSpy.mockRestore()

    const readSpy = vi.spyOn(fs, 'readSync').mockImplementation(() => { throw Object.assign(new Error('unreadable cache'), { code: 'EACCES' }) })
    const eaccesSource = 'saved response😀'.repeat(2000)
    expect(readAll(capture(eaccesSource))).toBe(eaccesSource)
    readSpy.mockRestore()
    clearAllRuntimeWebFetchSnapshots()

    const first = capture('first'.repeat(10000))
    const directory = path.join(root, fs.readdirSync(root)[0]!)
    const second = capture('second'.repeat(10000))
    fs.writeFileSync(path.join(directory, 'source'), 'replaced')
    expect(readRuntimeWebFetchSnapshot({ sessionId: 'session', ...first.nextFetch! })).toMatchObject({ ok: false, reasonCode: 'web_fetch_snapshot_unavailable' })
    expect(readAll(second)).toBe('second'.repeat(10000))

    clearRuntimeWebFetchSnapshotsForSession('session')
    const retain = prepareRuntimeWebFetchSnapshot('session')
    clearRuntimeWebFetchSnapshotsForSession('session')
    expect(retain({ result, source: 'full', content: 'full', sourceTruncated: false, maxChars: 1 })).toBe(result)
    expect(fs.readdirSync(root)).toEqual([])
  })
})
