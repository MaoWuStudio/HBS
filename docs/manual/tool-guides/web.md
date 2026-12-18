# Web observations and continuation

Read this page when HTTP extraction lacks a requested fact or when processing a windowed response. Host network rules and current browser/tool availability still apply.

## Extracted content and browser recovery

`web_fetch` returns an HTTP observation, not a browser visibility check. HTML is denoised into Markdown retaining headings, lists, links, formatting, GFM tables and recognized comparison rows. Accessible labels and supported SVG check/cross/plus geometry are retained; symbols stay literal and unknown graphics stay unknown. Use sufficient extracted facts and comparison columns directly.

`browserRecovery` signals potential gaps such as scripted controls, empty layout regions, missing disclosure panels or a loading shell. These signals do not prove extraction loss and do not require an automatic browser reread or screenshot. A completed fetch or `hasMore:false` covers captured HTML/text, not the completeness of the rendered page.

If requested information is missing, inspect `sourceFetch` for authored content or the admitted browser DOM/accessibility snapshot. Wait for relevant scripted content, expand observed disclosure controls and read a fresh snapshot. Use screenshots only for remaining visual questions. Report concrete recovery failures or unavailable browser control before leaving facts unverified. Empty extraction is recoverable, not evidence of an empty page. Initial loading/payment placeholders in saved HTML do not establish that the live page is stuck.

`observation` labels the representation and capture time in UTC and the local time zone. Keep conflicting HTTP/DOM observations attributed and verify the relevant claim in the current DOM or FAQ instead of guessing which observation is wrong.

## Immutable windows and JSON

`excerpt` is a window; `contentRange` gives zero-based Unicode `start`/`end` (end exclusive) and `total`. `hasMore` reports retained remainder. Copy `nextFetch` exactly to read the next window; `sourceFetch` reads original HTML. Cursors reuse one immutable session snapshot without another network request, with fixed `sourceVersion` and `fetchedAt`. Changing `maxChars` without a cursor starts a new fetch. `sourceTruncated` means the response itself ended early: no cursor can recover its missing tail.

For JSON, concatenate every excerpt from the same capture before parsing. Do not parse a partial window, refetch the prefix repeatedly or use regex to guess missing fields. When `run_tool_script` is available, obtain the exact programmatic output contract with `tools.catalog.get({name:"web_fetch"})`; its `outputDescription` includes this pattern:

```javascript
let page = (await tools.hbs.web_fetch({url:"https://example.org/api/items", maxChars:12000})).data;
const version = page.sourceVersion, chunks = [];
for (;;) {
  if (page.sourceTruncated) throw new Error("The response tail was not captured");
  if (page.sourceVersion !== version) throw new Error("Capture changed");
  chunks.push(page.excerpt);
  if (!page.hasMore) break;
  if (!page.nextFetch) throw new Error("Continuation unavailable");
  page = (await tools.hbs.web_fetch(page.nextFetch)).data;
}
const document = JSON.parse(chunks.join(""));
return {count:document.items.length};
```

Quoted errors inside JSON fields are source data, not a failed `web_fetch`: inspect outer `status` and `statusCode`. GitHub API `authentication` reports `github_cli` or `anonymous`, without secret bytes. `retryable`, `retryAfterSeconds` and `rateLimit` describe HTTP recovery; respect available timing instead of repeatedly resending unchanged requests. Snapshots expire on app restart or session removal; omit the cursor to capture a new version.

[Back to manual home](../en-US/index.md)
