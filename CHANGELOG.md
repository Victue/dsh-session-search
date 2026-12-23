# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and this project adheres to
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.5.1] — 2026-12-23

### Changed

- The default filter is now **Prompts + final replies** (`kinds: ['user', 'final']`) on both the
  global search page and the in-session dialog. *All* remains one click away.

## [0.5.0] — 2026-12-23

### Added

- **Final replies are their own kind.** Assistant messages are split by what a reader
  actually wants: `final` (the message ends the turn — it carries text and no tool call) and
  `assistant` (the working narration inside a tool-using step). The kind chips are now
  *All* / *Prompts + final replies* / *My prompts* / *Final replies* / *Working text* / *Tool
  output*; *Prompts + final replies* is the reader's view and sends `kinds: ['user', 'final']`.
- Reasoning blocks are never indexed (they were already ignored as block type `reasoning`,
  and a test now pins it).

### Changed

- Assistant records no longer fold `tool-call` name/arguments into their text — those are
  already indexed as `tool/call`, and repeating them was the bulk of the noise. A message
  that has no text block (reasoning + tool calls only) produces no searchable record.
  On the 0.4.2 corpus this drops 158,601 noisy records to 103,127: 11,102 prompts, 4,105
  final replies, 6,190 working-text records and 81,059 tool records.
- Example on the same corpus: `centos` 275 hits → 12 final replies → 20 with prompts;
  `FBG` 1,817 hits → 176 final replies → 390 with prompts.

## [0.4.2] — 2026-12-23

### Fixed

- **Only part of the history was searchable on DSH 0.3.0-rc.4 (`centos` / `FBG` → 0 hits).** The
  bundled runtime is now Node 24.22, whose `zlib.zstdDecompressSync` decodes *every* concatenated
  frame it is handed (older runtimes stopped after the first). `decodeFrames` scanned for each
  frame's magic and decompressed from that offset to the end of the file, so every frame
  re-expanded the remainder of the transcript: quadratic duplication, hundreds of MB, and finally
  `RangeError: Invalid string length` on large sessions — which the index then skipped, leaving
  only the smaller sessions searchable. Each frame is now measured from its zstd header and block
  table and decompressed on its own; the resume offset is the frame boundary.
  - Measured on this machine's corpus: the newest session is 3.9 MB / 2,562 frames and expanded to
    16.7 billion characters before the fix; after it the index covers all 375 sessions / 158,601
    records in ~12 s, `centos` finds 473 hits in 16 sessions and `FBG` 3,013 hits in 42.
  - `refresh()` now records a decode error instead of letting it escape the index pass.

## [0.4.1] — 2026-12-14

### Fixed

- **`HTTP 405` after a cold start on DSH 0.3.** 0.4.0 dropped `webServer` from the plugin's
  `inject` list, but `connection.rpc.handle()` registers its HTTP route on the reading context and
  throws `connection: RPC channels require a WebServer` unless the web server is already active.
  On a fresh boot the plugin could therefore activate before the web server, the registration threw,
  and `POST /session-search/search` fell through to the static resource, which only answers
  GET/HEAD — hence 405. Only a hot re-enable (where the previously cached entry still waited for
  `webServer`) masked it.
  - `webServer` is back in `inject`.
  - The registration is additionally wrapped in `ctx.inject(['webServer'], …)` so it waits for the
    web server even if activated through a cached entry.

## [0.4.0] — 2026-12-14

### Fixed — DSH 0.3.0-rc.1 compatibility

- **Search failed with `transport failure for /session-search/search: HTTP 400` after upgrading to
  DSH 0.3.** The host half hand-rolled the channel's HTTP route because 0.2.x's
  `connection.rpc.handle()` was unusable from a plugin. 0.3 changed the request lifecycle, so that
  handler threw while reading the request body — and `dsh-host-webserver` answers *any* handler
  throw with a bare `HTTP 400`. The host half now serves the channel through
  `ctx.connection.rpc.handle(channel, handler)`, the supported façade that owns the route, the
  envelope, admission and response correlation. `webServer` is no longer injected, and the
  hand-rolled body parsing, envelope validation and admission code are gone.
- Tests now drive the registered RPC channel directly (endpoint + payload in, result envelope out)
  instead of simulating HTTP requests.

## [0.3.2] — 2026-10-19

### Fixed

- **The find bar highlighted nothing.** Painting relied on the CSS Custom Highlight API, which
  failed silently on this build. Matches are now drawn as rectangles on the plugin's own overlay
  layer, positioned from each range's client rects: no optional API to be missing, and the
  transcript's DOM is still never mutated. The layer repaints on transcript scroll, window resize
  and virtualizer changes.
- The bar now reports *there is no conversation content to search* when the transcript container
  cannot be found, instead of claiming "no matches", so a future container rename is diagnosable
  instead of silent.

## [0.3.1] — 2026-10-19

### Fixed

- **The find bar overlapped the desktop window controls.** It was anchored to the viewport's
  top-right corner, which in the desktop app is where minimize / maximize / close live. The bar is
  now positioned from the conversation scroller's rectangle — inside the conversation column and
  below the header — and re-anchors on window resize and layout changes (`ResizeObserver`).

## [0.3.0] — 2026-10-19

### Added

- **Browser-style find bar in the conversation (`Ctrl/Cmd+F`).** A small floating bar searches the
  rendered transcript, paints every match with the CSS Custom Highlight API — no DOM mutation — and
  scrolls the active match into view. `Enter` / `Shift+Enter` (or the ‹ › buttons) cycle matches,
  `Esc` closes. The session header's magnifier now opens this bar as well.
  - DSH exposes no public "scroll to seq" API and the chat virtualizer decides what is in the DOM,
    so matches come from the text the transcript has rendered — the same boundary a browser's
    find-in-page works under. *Search all history* hands the query to the indexed dialog, which
    sees every stored record including history the chat has not rendered yet.
  - Strictly additive: the transcript DOM is never mutated, and the bar degrades to "no matches"
    when the Custom Highlight API or the transcript container is unavailable.
- The `Ctrl/Cmd+F` shortcut is declared on desktop profiles only and registered behind the same
  guard as the existing one, so a future conflicting default can never fail activation.

## [0.2.1] — 2026-10-19

### Fixed

- **No highlight in the hit context view when it was opened from the global page.** The dialog
  carried the hit but not the query terms, so the context renderer had nothing to mark. The query
  and its terms now travel with the hit, the dialog seeds its search box with that query, and the
  match marker itself was made clearly visible (stronger fill, ring, bold).
- **The session scope picker listed every indexed session** instead of the sessions that actually
  matched. The host now returns per-session match facets from the same scan — counted across all
  sessions even when the hits are scoped — and the picker shows only those sessions, with hit
  counts (`title (12)`). With no active query it still lists recent sessions.

## [0.2.0] — 2026-10-19

### Added

- **Session-scoped search.** Search the content of one session instead of every session:
  - a search button in the conversation header's right-aligned utilities
    (`conversation.session.header.utilities`), opening a dialog already scoped to the
    current session;
  - a session scope picker on the global search page, listing indexed sessions by title,
    so a query can be narrowed to one session.
- **Hit context view.** A hit expands into the records around it (four before, four after),
  with the matched record highlighted and untruncated, plus previous/next hit navigation
  and an "open session" action. DSH exposes no public "scroll to seq" API, so this is how a
  hit is located: the match is shown in its own context rather than scrolling the transcript.
- Host endpoints `sessions` (scope-picker rows) and `context` (records around a hit), and
  `sessionIds` scoping enforced end to end. A caller that names explicit sessions bypasses
  the subagent default, so an in-session search inside a subagent session works.

### Changed

- Clicking a hit on the global search page now opens the hit's context view; opening the
  session itself is one click further, through "Open session" in that view.

## [0.1.1] — 2026-10-19

### Fixed

- **A conflicting default shortcut could fail the whole application boot.** Version 0.1.0 also
  registered `Ctrl/Cmd+Shift+F` on the Web profiles. DeepSeek Harness 0.2.1-rc.2 ships
  `session.fork` (`dsh-client-ui-workspace`) bound to `KeyF + primary+shift` on Web, and
  `dsh-client-shortcuts` validates a definition's defaults across every *declared* profile,
  throwing `Conflicting shortcut defaults` from whichever plugin registers second. That was
  `ui-workspace`: its failure left 16 client entries pending on the `uiWorkspace` service and
  turned the renderer boot into a fatal `web boot: 17 entries did not activate`, after which
  DSH's crash recovery sanitized the profile back to its default bundle list.
  The shortcut is now declared on **desktop profiles only**, and its registration is guarded so a
  future conflict degrades to "no shortcut" instead of failing plugin activation.

- Dropped the unused `@deepseek-ai/cordis` peer dependency. The plugin imports no Harness package,
  so the peer only produced a pnpm warning on `link:` installs and could trip a future peer-range
  compatibility gate. The plugin now declares no dependencies at all.

### Added

- Regression test: a rejected shortcut registration must not break plugin activation.

## [0.1.0] — 2026-10-16

### Added

- Host-side incremental index over DSH session transcripts (`session.v*.jsonl.zstd`), decoding the
  concatenated Zstandard frames that Node's zstd stream stops short of.
- A Connection RPC channel exposing content search where every hit carries the matched record's own
  `time`, so results are ordered by content time — which the shipped `session.search` remote cannot
  do, because it drops `bestMatch.time`.
- A sidebar search panel: a `sidebar.panellist` icon (between *Plugins* and *Schedules*) with the
  matching full-width `main` panel, kind filters, subagent toggle and highlighted snippets.
- `Ctrl/Cmd+Shift+F` shortcut (desktop profiles).
- 18 tests covering the host round trip over a real corpus and the browser half's module, slot and
  render behaviour.

[0.1.1]: https://github.com/Victue/dsh-session-search/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/Victue/dsh-session-search/releases/tag/v0.1.0
