# AgentManifest — WASP (Web Agent Semantic Protocol)

Firefox browser extension that makes any webpage instantly queryable by an AI agent. Instead of scraping the full DOM or sending raw HTML to an LLM, WASP generates a lightweight structural index (the manifest) and fetches live content for only the sections relevant to a query. The result is fast, token-efficient, structure-aware retrieval over arbitrary webpages.

**Hackathon:** LAHACKS 2026 / Cognition AI Challenge — "Smarter context retrieval" track.

---

## Project Vision

The core insight is that webpages have two layers of useful information:

1. **Structure** — headings, sections, and anchors that form a table of contents. This is cheap to index and small enough to pass to an LLM as context.
2. **Content** — the actual text under each heading. This is expensive to send in full, and most of it is irrelevant to any given query.

WASP exploits this by making the structure the primary artifact (the manifest) and treating content as a lazy resource fetched only when needed. An agent can read the manifest, decide which sections are relevant, and request only those. This is an index, not a copy.

A secondary goal is a standard protocol: if a site publishes its own `/.well-known/wasp.json`, agents can skip DOM parsing entirely and trust the site's own semantic description of itself. Client-generated fallback handles every other site.

---

## Loading the Extension

`about:debugging` → This Firefox → Load Temporary Add-on → select `manifest.json`

After loading, click the **W** toolbar icon to open the sidebar. The extension auto-injects into already-open tabs via `browser.scripting.executeScript` — no manual page reload needed. Content scripts declared in `manifest.json` auto-inject into new tabs.

---

## File Map

```
manifest.json            Firefox MV3 declaration
content.js               DOM interface — runs in every page context
background.js            Service worker — coordinator, LLM proxy, state store
providers.js             ES module — claude / openai / ollama / devin adapters
sidebar/
  sidebar.html           Extension sidebar UI (dark theme, inline CSS)
  sidebar.js             Sidebar logic — port messaging, streaming render, citations
styles/
  highlight.css          .agent-manifest-highlight — injected into every page
icons/
  icon-48.png
  icon-96.png
```

---

## WASP Protocol

### Tier 1 — The Manifest (Structural Index)

The manifest is a JSON document describing a page's semantic structure. It is **not** a copy of page content — it is an index. Every chunk entry contains only a heading, an anchor, metadata, and a token estimate. Content is absent at index time and fetched on demand.

#### Discovery order

1. `GET /.well-known/wasp.json` (3 s `AbortController` timeout). If the response is valid JSON with a top-level `"wasp"` field, use it as-is.
2. If that fails (404, timeout, non-WASP JSON), generate a client manifest from the live DOM.

#### Native manifest (`wasp.json`) advantages

- Site authors control the description, summary, keywords, and chunk boundaries.
- Can include semantic chunk types (e.g. `"type": "faq"`, `"type": "pricing"`) that DOM scanning can't infer.
- Chunk content can be pre-baked — no lazy fetch needed.
- Stable anchors that survive DOM refactors.

#### Client-generated manifest

Built entirely from DOM queries in `content.js`. Reliable for any public webpage. Less semantically rich — section types are inferred (`"nav"` for headings inside `<nav>`, `"heading"` otherwise). Anchors are stamped onto headings that lack `id` attributes.

### Manifest Schema (every field)

```jsonc
{
  // Protocol version. Always "1.0" for this implementation.
  "wasp": "1.0",

  // Canonical URL of the page.
  "url": "https://example.com/page",

  // Human-readable page title. Inferred from og:title → h1 → document.title.
  "title": "Example Page — example.com",

  // Short description of the page. Inferred from meta[name=description].
  // Empty string if absent.
  "summary": "An example page demonstrating WASP.",

  // Up to 10 keywords. From meta[name=keywords] if present, else unique heading texts.
  "keywords": ["example", "demo"],

  // BCP-47 language tag from <html lang="...">, default "en".
  "language": "en",

  // ISO 8601 timestamp of manifest generation.
  "generatedAt": "2026-04-25T00:00:00.000Z",

  // "native" if served from /.well-known/wasp.json, "client" if DOM-generated.
  "generated": "client",

  // Array of content sections. Each maps to a heading element on the page.
  "chunks": [
    {
      // Stable unique ID within this manifest. Format: "chunk_NNN" (zero-padded).
      "id": "chunk_001",

      // The heading text exactly as it appears on the page (innerText).
      "heading": "Introduction",

      // CSS anchor for the heading element. Either the element's existing id
      // prefixed with "#", or a synthetic "#wasp-NNN" id stamped by content.js.
      // Never null after manifest generation — every heading gets an anchor.
      "anchor": "#introduction",

      // Semantic type. "nav" if the heading is inside a <nav> element, else "heading".
      // Native manifests may use richer types: "faq", "pricing", "bio", etc.
      "type": "heading",

      // Heading depth: 1 for h1, 2 for h2, 3 for h3, 4 for h4.
      "depth": 2,

      // Approximate token count for the heading text only (length / 4).
      // Does NOT include the section body — that is fetched lazily.
      "tokens": 12,

      // Position in document order, 1-indexed.
      "order": 1
    }
  ],

  // Up to 10 interactive elements on the page (inputs, forms, buttons, links).
  "actions": [
    {
      // Stable unique ID. Format: "action_NNN".
      "id": "action_001",

      // "fill" for input/form, "click" for button, "navigate" for anchor.
      "type": "navigate",

      // Human-readable label. From aria-label → placeholder → innerText → name → id → tagName.
      "label": "Home",

      // CSS selector to target the element. Prefers #id, then [name=...], then tagName.
      "selector": "#home-link",

      // Reserved for future use. Always "" in client-generated manifests.
      "description": ""
    }
  ]
}
```

### Tier 2 — Lazy Content Fetch

When an agent (or the LLM) needs the actual text of a section, it requests it by anchor. The extension sends a `FETCH_CHUNK` message to the content script, which uses the Range API to extract the text.

**Range API approach** (in `content.js::collectSectionText`):

```
1. Find the heading element by anchor.
2. Find the next heading of equal or higher depth in document order.
3. Create a Range from setStartAfter(heading) to setEndBefore(nextStop).
4. Call range.toString() — returns all visible text in the range, regardless
   of DOM nesting depth. Structure-agnostic.
```

This works correctly for arbitrarily nested content (content in `<section>`, `<div>`, `<article>`, etc. under the heading). The alternative — walking child nodes — breaks on complex layouts.

---

## Anchor Mapping Function

The `getChunkContent(anchor)` function in `content.js` resolves an anchor string to a DOM element using a three-stage fallback:

1. **`document.getElementById(id)`** — fastest; handles IDs with CSS-special characters (colons, dots, leading digits, brackets) that would break `querySelector`.
2. **`document.querySelector(anchor)`** — handles non-id selectors in native manifests.
3. **`fuzzyFindHeading(anchor)`** — slugifies all heading `innerText` values and compares against the anchor string. Handles cases where a synthetic `wasp-NNN` anchor from a previous page visit no longer exists (e.g. after a soft navigation).

The function returns the `collectSectionText` result, or `""` if no element is found.

**Synthetic anchor stamping:** During `generateManifest()`, any heading without an `id` gets `el.id = "wasp-" + String(i+1).padStart(3,"0")` written directly to the DOM. This guarantees every chunk has a non-null anchor before the manifest is sent to the background.

---

## Two-Tier Architecture Flow

```
Query arrives
     │
     ▼
[Tier 1] background.js has manifest in memory
  • findRelevantChunks(query, manifest)
    – Score non-nav chunks by keyword match against heading text
    – If total non-nav chunks ≤ MAX_CHUNKS (6): return all
    – If keyword match ≥ 2 hits: return top MAX_CHUNKS scored chunks
    – Fallback: spreadSample() — evenly distributed across the manifest
  • Returns up to 6 chunk descriptors (id, heading, anchor, depth — no content yet)
     │
     ▼
[Tier 2] background.js fetches content for each selected chunk
  • fetchChunkContent(tabId, chunk)
    – browser.tabs.sendMessage → FETCH_CHUNK → content.js
    – content.js::getChunkContent(anchor) → Range API text extraction
    – Returns { ...chunk, content: "..." }
     │
     ▼
LLM call
  • provider.format(query, enrichedChunks, manifest)
    – Builds numbered section context: [1. Heading]\ncontent\n---\n[2. Heading]...
    – System prompt instructs LLM to cite inline as [1], [2], etc.
  • Streaming response forwarded token-by-token to sidebar
     │
     ▼
Sidebar render
  • Tokens accumulated in fullResponseText during streaming
  • At STREAM_DONE: renderResponseWithCitations()
    – HTML-escape the full text
    – Replace [N] markers with <button class="inline-jump"> elements
    – Wire click → HIGHLIGHT_ANCHOR → content.js scrolls + highlights heading
```

---

## Extension Components

### `content.js`

Runs in the page context (sandboxed). Responsible for:

- **Manifest generation**: `generateManifest()` scans `h1–h4`, stamps synthetic IDs, infers title/summary/keywords/actions, builds the manifest object.
- **Native manifest check**: `checkNativeManifest()` fetches `/.well-known/wasp.json` with a 3 s timeout. Returns the object if valid, `null` otherwise.
- **Content extraction**: `getChunkContent(anchor)` → `collectSectionText(el)` using the Range API.
- **Highlight**: `highlightAnchor(anchor)` — adds `.agent-manifest-highlight` CSS class, scrolls into view, removes the class after 3 s.
- **IIFE + guard**: Wrapped in `(function(){ if(globalThis.__waspLoaded) return; globalThis.__waspLoaded = true; ... })()` so safe to inject twice (background.js calls `executeScript` for already-open tabs).

Listens for:
| Message type | Action |
|---|---|
| `FETCH_CHUNK` | Returns `{ content: getChunkContent(anchor) }` |
| `HIGHLIGHT_ANCHOR` | Calls `highlightAnchor(anchor)` |
| `GET_MANIFEST` | Returns `{ manifest, source }` from module-scope variables |

### `background.js`

Service worker (MV3 module). The central coordinator. All LLM calls, state, and tab→port mapping live here.

**In-memory state:**

| Map | Key | Value | Lifetime |
|---|---|---|---|
| `manifests` | tabId (number) | `{ manifest, source }` | Until tab closes or navigates |
| `sidebarPorts` | tabId (number) | `Port` | Until sidebar disconnects |

**Key functions:**

- `getManifestForTab(tabId)` — checks `manifests` cache first; on miss, sends `GET_MANIFEST` to the content script directly. This handles service worker restart recovery: the content script may already have a manifest in its module scope from before the worker died.
- `injectContentScript(tabId)` — `insertCSS` + `executeScript`. Called when `SIDEBAR_INIT` arrives for a tab whose manifest is absent and `GET_MANIFEST` returned nothing (tab was open before extension loaded).
- `findRelevantChunks(query, manifest)` — keyword scoring with nav-chunk filtering and `spreadSample` fallback.
- `spreadSample(chunks, n)` — returns `n` evenly-distributed items from an array. Used when keyword matching fails, to give the LLM a representative cross-section instead of the first N chunks.
- `fetchChunkContent(tabId, chunk)` — sends `FETCH_CHUNK` to content script.
- `streamQuery(tabId, port, query)` — full query pipeline: storage read → manifest → chunk selection → content fetch → LLM stream → port forwarding.
- `streamResponseTokens(provider, apiKey, body)` — async generator over SSE/NDJSON stream using `fetch` + `response.body.getReader()` + `TextDecoder`. `EventSource` is not available in service workers.
- `pollDevinSession(sessionId, apiKey, port)` — Devin-specific polling loop. Polls `GET /sessions/{id}` every 2 s, emits new characters as they appear.

**Handles `browser.runtime.onConnect`** — sidebar connects once on load. Background registers `port.onDisconnect` to clean up `sidebarPorts`.

**Handles `browser.runtime.onMessage`** — receives `MANIFEST_READY` from content scripts; stores manifest and forwards to sidebar port if connected.

### `sidebar/sidebar.html` + `sidebar/sidebar.js`

The sidebar UI. Runs in the extension's own context (not page context).

**State variables:**
- `port` — long-lived `Port` to background. May disconnect if service worker is terminated.
- `currentTabId` — the tab the sidebar is currently bound to.
- `fullResponseText` — accumulates streamed tokens for post-processing inline citations.

**Port lifecycle:** On every service worker termination, Firefox disconnects all open ports. `connectPort()` registers an `onDisconnect` listener that immediately reconnects and re-sends `SIDEBAR_INIT` with `currentTabId` so the background re-binds without user intervention.

```js
function connectPort() {
  port = browser.runtime.connect({ name: "sidebar" });
  port.onMessage.addListener(handlePortMessage);
  port.onDisconnect.addListener(() => {
    connectPort();                                         // reconnect
    if (currentTabId !== null)
      port.postMessage({ type: "SIDEBAR_INIT", tabId: currentTabId }); // re-bind
  });
}
```

**Tab switching:** `browser.tabs.onActivated` and `browser.tabs.onUpdated` (status `"complete"`) both call `resetSidebarForTab(tabId)`, which clears the display and sends `SIDEBAR_INIT` to re-fetch the manifest for the new tab.

**Inline citation rendering:** During streaming, tokens are accumulated in `fullResponseText` and shown via `elResponse.textContent` (live preview). At `STREAM_DONE`, `renderResponseWithCitations(text, sources)` HTML-escapes the full text, replaces `[N]` citation markers with clickable `<button class="inline-jump">` elements, and sets `elResponse.innerHTML`. Clicking a button sends `HIGHLIGHT_ANCHOR` which scrolls and highlights the source heading on the page.

---

## Message Passing Flow

### Port vs sendMessage

- **content.js → background**: `browser.runtime.sendMessage` (one-shot, fire-and-forget with `.catch`)
- **background → content**: `browser.tabs.sendMessage(tabId, ...)` (request/response via return value)
- **sidebar ↔ background**: long-lived `Port` via `browser.runtime.connect({ name: "sidebar" })`

### Full message catalog

| Message | Direction | Transport | Payload | Purpose |
|---|---|---|---|---|
| `MANIFEST_READY` | content → background | sendMessage | `{ manifest, source }` | Notify background that page manifest is ready |
| `GET_MANIFEST` | background → content | tabs.sendMessage | — | Pull manifest from content script cold cache |
| `FETCH_CHUNK` | background → content | tabs.sendMessage | `{ anchor }` | Fetch section body text for a given anchor |
| `HIGHLIGHT_ANCHOR` | background → content | tabs.sendMessage | `{ anchor }` | Scroll to + highlight a section heading |
| `SIDEBAR_INIT` | sidebar → background | Port | `{ tabId }` | Bind sidebar port to a tab; triggers manifest push or inject |
| `MANIFEST_INFO` | background → sidebar | Port | `{ manifest, source }` | Push manifest metadata to sidebar display |
| `QUERY` | sidebar → background | Port | `{ tabId, query }` | Start a query; background runs full pipeline |
| `STREAM_TOKEN` | background → sidebar | Port | `{ token }` | One SSE/poll delta from the LLM |
| `STREAM_DONE` | background → sidebar | Port | `{ sources }` | Query complete; sources = array of `{ heading, anchor }` |
| `HIGHLIGHT_ANCHOR` | sidebar → background | Port | `{ tabId, anchor }` | User clicked a citation button; proxy to content script |
| `SAVE_SETTINGS` | sidebar → background | Port | `{ apiKey, provider }` | Persist API key and provider to `browser.storage.sync` |
| `SETTINGS_SAVED` | background → sidebar | Port | — | Confirm settings write |

---

## Provider-Agnostic LLM Interface

All providers in `providers.js` share a single interface:

```ts
interface Provider {
  endpoint: string;
  model: string;
  headers(apiKey: string): Record<string, string>;
  format(query: string, chunks: EnrichedChunk[], manifest: Manifest): object;
  parseStreamChunk(line: string): string | null;
}
```

`buildContext(chunks, manifest)` is a shared helper that constructs the numbered section prompt used by all providers. Sections are rendered as:

```
[1. Section Heading] (anchor: #anchor-id)
...section body text...
---
[2. Next Section] (anchor: #next-anchor)
...
```

The system prompt instructs the LLM to insert `[1]`, `[2]`, etc. inline immediately after claims drawn from each section.

### Provider table

| Provider | Streaming format | Auth | Notes |
|---|---|---|---|
| `claude` | SSE — `data: {...}`, `type === "content_block_delta"` | `x-api-key` + `anthropic-dangerous-direct-browser-access: true` | The CORS bypass header is required for direct browser calls |
| `openai` | SSE — `data: {...}`, `choices[0].delta.content` | `Authorization: Bearer` | |
| `ollama` | NDJSON — one JSON object per line, `message.content` | none | Assumes local server at `http://localhost:11434` |
| `devin` | Polling — `GET /sessions/{id}` every 2 s | `Authorization: Bearer` | `parseStreamChunk` is unused; `background.js::pollDevinSession` handles it |

The streaming loop in `background.js::streamResponseTokens` is a `fetch` + `response.body.getReader()` + `TextDecoder` async generator. `EventSource` is not available in MV3 service workers.

---

## Known Limitations

### Multi-page / SPA scope
The manifest is generated per page load. If a site uses client-side routing (React Router, Next.js, etc.), navigating between pages without a full reload does not re-trigger `init()` in content.js. The stale manifest from the previous route stays active until the extension detects a `tabs.onUpdated` status `"complete"` event, which some SPAs never fire.

**Workaround:** `background.js::injectContentScript` can be called manually; the IIFE guard in content.js must be removed or the guard variable reset to allow re-initialization on soft nav. This is not yet implemented.

### Heading-only scoring
`findRelevantChunks` scores chunks by keyword overlap against heading text only. Content under a heading is not available at scoring time (it hasn't been fetched yet). A section titled "Overview" will score zero for almost any query even if its content is highly relevant. The `spreadSample` fallback mitigates this for general queries, but precision retrieval on content-dense pages requires a two-pass approach (fetch all content, score, re-rank).

### Nav chunk contamination
Headings inside `<nav>` elements are tagged `"type": "nav"` and excluded from chunk selection. This correctly skips navigation menus, but some sites place real content inside `<nav>` (e.g., sidebar articles). The heuristic is correct for the majority of pages.

### Token budget
`MAX_CHUNKS = 6` is a fixed limit. No token counting is done against provider context windows. A chunk with a very long section body (e.g., an article with 5,000 words under one heading) is sent in full and may exceed limits.

### Actions are shallow
The `actions` array captures at most 10 interactive elements and does not model form structure, required fields, or multi-step flows. It is informational only — the extension does not yet execute actions.

### No cross-tab manifest sharing
Each tab maintains its own manifest. If the same URL is open in two tabs, manifests are generated twice and stored separately.

### Firefox only
The extension uses `browser.sidebarAction` (Firefox-specific). Chrome uses `chrome.sidePanel` with a different API. Porting requires a small shim but is not implemented.

---

## MCP Server — What It Should Do

The `wasp-mcp` server is a Model Context Protocol server that exposes WASP retrieval as MCP tools. It allows Claude Desktop (or any MCP client) to query webpages using the same two-tier protocol without needing the browser extension.

### Relationship to the extension

The browser extension is the runtime implementation inside Firefox. The MCP server is a standalone process that replicates the retrieval logic outside a browser context for use with Claude API / Claude Desktop.

They share the same protocol, manifest schema, and provider interface but differ in how they access page content:

| | Browser extension | MCP server |
|---|---|---|
| Page access | Live DOM via content.js | HTTP fetch + HTML parse (JSDOM/Cheerio) or Playwright |
| Anchor resolution | `document.getElementById` in page context | JSDOM `getElementById` on fetched HTML |
| Range-based extraction | Browser Range API | JSDOM Range API or heading-sibling traversal |
| Native manifest | `fetch(/.well-known/wasp.json)` | Same — direct HTTP |
| Streaming LLM | `fetch` in service worker | `fetch` in Node.js process |

### MCP tools to expose

```
get_manifest(url: string) -> Manifest
  • GET /.well-known/wasp.json (3s timeout)
  • On failure: fetch URL, parse HTML with JSDOM, run generateManifest() equivalent
  • Returns the full manifest object

fetch_chunk(url: string, anchor: string) -> string
  • If manifest is cached: use cached page HTML
  • Find element by anchor (getElementById → querySelector → fuzzyFindHeading)
  • Run collectSectionText() equivalent using JSDOM Range or sibling-walk
  • Returns plain text content of the section

query_page(url: string, query: string) -> { answer: string, sources: Source[] }
  • Calls get_manifest internally
  • Runs findRelevantChunks(query, manifest)
  • Calls fetch_chunk for each selected chunk
  • Builds numbered context via buildContext()
  • Calls Claude API (or configured provider) with inline citation instruction
  • Returns { answer, sources: [{ heading, anchor }] }
```

### Implementation notes for wasp-mcp

- **HTML fetching**: Use `node-fetch` or `undici`. Pass a realistic `User-Agent` header. Handle redirects.
- **HTML parsing**: `jsdom` gives the closest DOM API parity to the browser. `cheerio` is faster but lacks Range API — requires a sibling-walk implementation of `collectSectionText`.
- **Anchor stamping**: JSDOM allows direct DOM mutation, so the same `el.id = "wasp-NNN"` approach works.
- **Range API in JSDOM**: Available but occasionally inconsistent with browser behavior on complex layouts. A fallback sibling-walk (collect text nodes until next same-or-higher heading) should be implemented alongside it.
- **Caching**: Manifests should be cached by URL + `ETag`/`Last-Modified`. Page fetches are expensive and redundant if the same URL is queried twice in a session.
- **SPA support**: SPAs render content via JavaScript — static HTML fetch returns an empty shell. Use Playwright/Puppeteer with `waitUntil: 'networkidle'` for SPA URLs. Detect SPAs by checking if `document.querySelectorAll("h1,h2,h3,h4").length === 0` after static parse.
- **MCP transport**: Use stdio transport for Claude Desktop. Use HTTP/SSE transport for server deployments.
- **Provider config**: Mirror `providers.js` — the same `buildContext` format string and citation instruction should be used verbatim so response quality is consistent between the extension and the MCP server.

### Suggested MCP server file layout

```
wasp-mcp/
  index.ts            Entry point — registers MCP server + tools
  manifest.ts         get_manifest() — discovery + DOM generation
  chunks.ts           fetch_chunk() — anchor resolution + Range extraction
  retrieval.ts        query_page() — scoring, enrichment, LLM call
  providers.ts        Provider interface (port of providers.js)
  cache.ts            In-memory URL → { manifest, html } cache with TTL
  types.ts            Shared TypeScript types (Manifest, Chunk, Action, Source)
```

---

## Bugs Fixed and How

### 1. Disconnected port after service worker restart

**Symptom:** `Uncaught Error: Attempt to postMessage on disconnected port` after browsing several tabs. All sidebar interactions broken.

**Root cause:** MV3 service workers in Firefox are terminated after ~30 s of inactivity. On restart, all `Port` objects created during the previous instance are permanently invalidated. `sidebar.js` held a `const port` from module load — dead after the first worker restart.

**Fix:** Replaced `const port` with `let port` and introduced `connectPort()`:
```js
function connectPort() {
  port = browser.runtime.connect({ name: "sidebar" });
  port.onMessage.addListener(handlePortMessage);
  port.onDisconnect.addListener(() => {
    connectPort();  // transparent reconnect
    if (currentTabId !== null)
      port.postMessage({ type: "SIDEBAR_INIT", tabId: currentTabId });
  });
}
```

### 2. Poor chunk coverage on profile / structured pages

**Symptom:** Query about a faculty profile returned contact info instead of education, research, or publications. LLM reported it couldn't see the relevant sections.

**Root cause:** `MAX_CHUNKS = 3` was too small. Fallback for zero keyword matches was `manifest.chunks.slice(0, 2)` which returned the first two chunks (often page header or nav). Nav chunks were included in scoring.

**Fix:**
- `MAX_CHUNKS` raised from 3 to 6.
- Nav chunks (`type === "nav"`) excluded from selection pool.
- If total non-nav chunks ≤ `MAX_CHUNKS`, return all of them (small manifests include everything).
- Fallback changed from `slice(0,2)` to `spreadSample(pool, MAX_CHUNKS)` — evenly distributed across the manifest.

### 3. Citations appended at the bottom instead of inline

**Symptom:** Source "Jump →" buttons appeared as a list below the LLM response, not at the point in the text where the section was referenced.

**Fix (three parts):**
- `providers.js` `buildContext`: sections numbered `[1. Heading]`, `[2. Heading]`; system prompt updated to instruct inline `[N]` citations.
- `sidebar.js`: tokens accumulated in `fullResponseText` during streaming; `textContent` used for live preview.
- At `STREAM_DONE`: `renderResponseWithCitations()` HTML-escapes the full text, replaces `[N]` with `<button class="inline-jump" data-anchor="...">` via regex, wires click handlers, sets `elResponse.innerHTML`.

### 4. Empty chunk content (early version)

**Symptom:** LLM reported "(content not available)" for all sections despite content being present on the page.

**Root cause:** Headings without `id` attributes produced `anchor: null` in the manifest. `getChunkContent(null)` returned `""` immediately.

**Fix:** Synthetic ID stamping in `generateManifest()`:
```js
if (!el.id) el.id = "wasp-" + String(i + 1).padStart(3, "0");
```
Applied to the live DOM element — the `id` persists for the page session, so subsequent `getElementById` calls succeed.

### 5. API 401 CORS error (Claude provider)

**Symptom:** Claude API calls failed with 401 in browser context.

**Root cause:** Anthropic's API requires `anthropic-dangerous-direct-browser-access: true` header for calls originating from a browser (not a server). This header explicitly opts in to direct browser access and is required even with a valid API key.

**Fix:** Added header to `providers.js::claude.headers()`:
```js
"anthropic-dangerous-direct-browser-access": "true"
```

### 6. Wrong Claude model ID

**Symptom:** 404 from Claude API.

**Root cause:** Model string was incorrect.

**Fix:** Updated to `"claude-sonnet-4-6"` in `providers.js`.

### 7. Sidebar not updating on tab switch

**Symptom:** Switching tabs left the sidebar showing the previous tab's title and manifest.

**Root cause:** No tab switch listener existed.

**Fix:** Added `browser.tabs.onActivated` and `browser.tabs.onUpdated` (status `"complete"`) listeners in `sidebar.js`, both calling `resetSidebarForTab(tabId)`.

### 8. Content script double-injection

**Symptom:** Duplicate manifest generation and duplicate `MANIFEST_READY` messages when `injectContentScript` was called for a tab that already had the script running.

**Fix:** IIFE + `globalThis.__waspLoaded` guard at the top of `content.js`. Re-injection is a no-op.

---

## Debugging

### Consoles to check

- **Page console** (F12 on the page): `[WASP] content script loaded`, `[WASP] manifest ready: client N chunks`, `[WASP] fetchChunk: #anchor → N chars`
- **Background console** (`about:debugging` → Inspect extension): `[WASP] MANIFEST_READY from tab N`, `[WASP] injected content script into tab N`
- **Sidebar console** (right-click sidebar → Inspect Element): port lifecycle events, render errors

### Common issues

| Symptom | Cause | Fix |
|---|---|---|
| Sidebar shows "No manifest" | Content script not injected yet | Extension auto-injects; if persistent, check tab is not `about:` or `moz-extension:` page |
| Sidebar stuck on "Loading…" | Service worker terminated before MANIFEST_READY arrived | Port auto-reconnects; reload the sidebar or click toolbar button |
| Chunk content empty | Anchor resolved to no element | Check background console for `fetchChunk: no element found for anchor` |
| API error in response | Wrong key, wrong provider, or CORS header missing | Open Settings panel; check background console for the full error |
| Jump buttons not scrolling | `highlightAnchor` can't find element | The anchor may have been re-stamped with a different `wasp-NNN` id on re-injection; reload the page |
