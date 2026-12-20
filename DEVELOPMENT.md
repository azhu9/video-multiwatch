# Development notes

Implementation detail and rationale that doesn't belong in the top-level
README but is worth keeping for anyone working on this. See `SPEC.md` for
the original architecture/feasibility writeup.

## How it works

- **`background.js`** (service worker): tracks which tabs are being watched
  and which one is "hot." Persists to `chrome.storage.session` so it
  survives service-worker restarts. Never touches video itself.
- **`viewer.html` / `viewer.js`**: an extension-owned page you open as a
  regular tab. This is where the actual video lives — it calls
  `chrome.tabCapture` directly to pull a continuous `MediaStream` from each
  tracked tab (this only works from an extension-origin page, which is why
  the UI can't be a normal website). The hot tab's stream plays at full
  quality with audio; all others are muted and constrained down to a low
  resolution/framerate to save CPU, via `MediaStreamTrack.applyConstraints`.
  Swapping which tab is hot just flips those constraints/mute flags and
  moves the existing `<video>` element in the DOM — no stream is torn down
  or restarted, so swaps are instant.
- **Live vs. VOD playback**: each tile has a **LIVE/VOD** badge (click to
  toggle). VOD tabs get their actual source-tab `<video>` paused when
  demoted to a thumbnail and resumed when promoted back — so an on-demand
  video doesn't keep playing (and getting ahead of where you left off)
  while you're not watching it. LIVE tabs are left alone and keep running
  in the background regardless of hot/cold state, since the point is to
  not miss anything live. This is auto-detected on first capture (a
  finite `video.duration` implies VOD, `Infinity`/`NaN` implies live) but
  defaults to LIVE when undetectable, and can always be corrected with the
  badge. Implemented via `chrome.scripting.executeScript` calling
  `.play()`/`.pause()` on the tracked tab's own `<video>` element(s) —
  distinct from the muting used for audio control, since muting doesn't
  stop playback progress.
- **Main-view controls**: the main (hot) tile has a play/pause button, a
  volume slider, and a fullscreen button — hidden on thumbnails. Play/pause
  on a VOD tile also pauses/resumes its real source tab (same mechanism as
  the auto pause-on-demote above); on a live tile it only freezes/resumes
  your local view, since the source is never touched. A manual pause
  survives being swapped away and back — it's not silently overridden by
  the auto-resume-on-promote behavior. Fullscreen calls
  `video.requestFullscreen()` on the `<video>` element itself rather than
  the page, so it shows just the media (scaled/letterboxed to fit), not the
  rest of the viewer UI.
- **Freeform canvas layout**: every tile lives directly in `#stage` at an
  absolute `{x, y, w, h}` (`entry.rect`), applied as inline
  `left`/`top`/`width`/`height`. Dragging a tile's body moves it
  (`startDrag`, Pointer Events with `setPointerCapture`); dragging its
  corner `.resize-handle` resizes it (`startResize`, which
  `stopPropagation`s on its own `pointerdown` so it doesn't also start a
  drag). A 3px movement threshold tells a genuine click (swap audio focus)
  apart from a real drag (suppress the swap). Whichever tile you last
  touched (drag, resize, or click) is brought to front via a monotonically
  increasing `topZ` z-index counter. New tiles are placed in a simple grid
  next to the first one (`defaultRect`); `clampRect` keeps every tile
  within the stage bounds and above a `160×90` minimum size. This
  supersedes the old fixed main-view/thumbnail-strip split and the
  dedicated "split view" toggle entirely — resizing two tiles to sit side
  by side *is* split view, generalized to any number of tiles at any size.
  **Every tile's title bar** (favicon/title/LIVE-VOD badge/remove, plus the
  audio-focused tile's play/pause/volume/fullscreen bar) is still
  hover-revealed — hidden until you hover that tile — so it doesn't sit
  permanently over part of the preview. The resize handle shifts up
  (`bottom: 28px`) while the title bar is visible so the two don't overlap
  and compete for clicks.
- **Collapsible toolbar**: `#toolbar-toggle` is a small always-visible
  button (fixed position, a sibling of `#toolbar` so it stays clickable
  even when the toolbar itself is hidden) that toggles a `.hidden` class on
  the toolbar. State persists via `localStorage`
  (`multiwatch:toolbarHidden`).
- **Thumbnail quality** is a toolbar dropdown (Low/Medium/High —
  resolution+framerate presets, Low = 320×180@8fps default, High =
  640×360@30fps), persisted via `localStorage`. Defaults to Low on
  purpose: running several background captures at once is genuinely
  CPU/GPU-heavy, and that contention is the most likely cause of A/V
  drift on weaker devices (see the resync button below) — cranking this
  up is an explicit opt-in, not a free smoothness win.
- **Audio/video sync**: `resyncVideo()` (shared by the manual button and
  the automatic trigger below) re-attaches `srcObject`, which drops any
  buffered backlog in the video pipeline and snaps it back to the stream's
  current live frame, fixing it up against the audio track (which isn't
  touched by any of this and keeps flowing at full rate regardless). Two
  triggers:
  - **Automatic, on promote.** `applyHotness()` resyncs a tile right after
    it's promoted to hot, once its video track's `applyConstraints` call
    (dropping cold-tier down-scaling and switching it to full
    `HOT_CONSTRAINTS`) resolves. This is the main fix for drift: a cold
    tile's video track gets reconstrained every time hotness flips, and
    under concurrent-decode load that renegotiation is exactly where the
    video pipeline tends to fall behind real time — previously that drift
    would just carry over silently the moment you gave the tile audio.
    Resyncing right there means you always start from a clean sync point
    the instant a tile starts making sound, rather than whatever offset
    had piled up while it sat cold and unwatched. (Re-promoting an
    already-hot tile is a no-op — nothing changed, so nothing resyncs.)
    `resyncVideo()` only resumes playback if the tile was already playing
    before the reattach — it must not silently un-pause a tile the user,
    or auto-pause-on-demote, deliberately paused, since `togglePlayPause()`
    decides which way to toggle from `video.paused`.
  - **Manual button** (↻, next to fullscreen on the main view), for drift
    that accumulates during a long stretch of staying on the same hot
    tile — something that hasn't been promoted recently never gets the
    automatic trigger above. There's still no clean way to detect drift
    from JS itself (no way to compare audio vs. video presentation
    position across an arbitrary `tabCapture` stream), so this remains a
    manual "fix it now" click rather than something continuously
    self-correcting. If it keeps recurring, lowering thumbnail quality
    (above) or the number of concurrently tracked tabs is the more durable
    fix, since the root cause is almost always resource contention on that
    specific device.
- **Number-key hotkeys**: press `1`-`9` anywhere in the viewer to jump
  straight to that tracked tab's slot, shown as a small number badge in
  each tile's top-left corner. Slots are assigned by **track order**
  (first tab tracked is always `1`, etc.) and stay stable regardless of
  which tile is currently hot — think channel numbers, not "current
  position in the thumbnail strip." Only works once a tile's stream has
  attached (same "Connecting…" gate as clicking it), and is ignored while
  a dropdown/input has focus or a modifier key (Ctrl/Alt/Cmd/Shift) is
  held, so it doesn't fight the browser's own shortcuts. Tabs beyond the
  9th don't get a hotkey. `ArrowRight`/`ArrowLeft` cycle audio focus to the
  next/previous tab in that same order, wrapping around and skipping
  anything not attached yet. Hotkey slots are fixed at track order and
  aren't currently reorderable — slot order is independent of a tile's
  on-screen position, which you're now free to drag anywhere.
- **Stale-capture detection**: a navigation on a tracked tab invalidates
  `tabCapture`'s per-tab grant for it — the capture just dies. Previously
  this left a frozen/stale frame with no indication anything was wrong.
  Now `background.js` watches `chrome.tabs.onUpdated` for a real
  navigation (`changeInfo.url` is only set on one) on a tracked tab and
  tells the viewer immediately; separately, every stream's tracks also get
  an `ended` listener as a catch-all for any other way a capture can die
  (crash, an unexpected grant lapse). Either path shows a "Capture lost —
  click to retry" overlay. Retrying works again automatically if the
  underlying grant is actually still intact; for a real navigation it
  isn't, and you'll need to switch to that tab and re-invoke the toolbar
  icon/context menu, same as tracking it the first time.
- **Tracked tabs are marked non-discardable**
  (`chrome.tabs.update({autoDiscardable: false})`). Chrome can discard a
  backgrounded tab under memory pressure to free RAM — exactly the state
  every tracked tab sits in — which would silently kill its capture. This
  trades a bit more memory pressure for not losing a stream you're
  actively watching. Reverted back to discardable when a tab is untracked.
- **No Picture-in-Picture, on either side.** Our own viewer `<video>`
  elements set `disablePictureInPicture`. Separately, a tracked site's
  *own* player can auto-engage PiP on its source tab once it detects it
  isn't focused (which it never is here, by design) — some players treat a
  backgrounded tab as "user stepped away, offer PiP as a courtesy."
  `disablePiPOnTab()` neutralizes that directly on the tracked tab: it
  disables PiP on every `<video>` there (including ones created later, via
  a `MutationObserver`, since some players swap/recreate their video
  element) and force-exits anything that still manages to enter PiP. Runs
  once per tab right after capture starts.
- **Capture starts automatically**: as soon as a tab is tracked, it starts
  capturing immediately — there's no per-tile "Start capture" click. This
  relies on the toolbar/context-menu click that tracked the tab having
  already granted `tabCapture`'s per-tab authorization (which persists
  until that tab navigates), so no fresh gesture should be needed for the
  capture call itself. Each tile shows a "Connecting…" overlay until its
  stream attaches; clicking it manually retries, which doubles as a
  fallback gesture-backed trigger if the automatic attempt ever hits a
  permission wall the toolbar click didn't already clear.
- **Untracking pauses the source tab.** Stopping our capture of a tab
  restores its native audio output (tab-audio capture mutes the source
  while active), so without an explicit pause, removing a tracked tab used
  to leave it quietly playing — then audibly playing — in the background.
  `untrackTab()` pauses the real source video first, regardless of
  live/VOD: the point here isn't preserving a resume position, it's "I'm
  done watching this." This must actually finish before the capture
  session is torn down — firing the pause and immediately stopping the
  capture risked invalidating whatever grant the scripting call needs
  mid-flight, silently dropping the pause. `untrackTab()` `await`s it
  first.

## Phone remote

Click "📱 Phone remote" in the toolbar for a QR code; scanning it with a
phone links it as a remote that can switch which tile has audio. This needed
two things the extension itself can't provide on its own:

- **Somewhere for the phone to load a page from.** A Chrome extension can't
  run a server, and `chrome-extension://` URLs aren't reachable outside the
  browser that installed it — so the phone side has to be a separately
  hosted page. That's `remote/` in this repo: a small, generic static site
  (no build step) meant to be deployed once (e.g. to Vercel) and shared by
  every install of the extension, not redeployed per person. The specific
  pairing is carried entirely in the URL's `?peer=` query param, not in
  anything server-side.
- **A way for the phone and the desktop viewer to talk in real time**, across
  two different devices/networks. That's WebRTC (via the vendored
  [PeerJS](https://peerjs.com) client, `libs/peerjs.min.js`), signaled
  through PeerJS's free public broker at `0.peerjs.com`. Once connected, the
  actual switch-hot messages go peer-to-peer — the broker only ever sees the
  handshake. A restrictive NAT can fall back to relaying through PeerJS's
  public TURN server (`turn.peerjs.com`); either way, nothing routed through
  either server is video/audio, just a handful of small JSON messages (which
  tab is in which numbered slot, which one is hot). This is disclosed in the
  privacy policy as a third-party service the extension talks to when (and
  only when) you open the pairing panel.

**Flow**: clicking the toolbar button (`openRemotePairing()` in viewer.js)
creates a `Peer()` lazily — not eagerly on every viewer load, so nothing
reaches out to the broker unless you actually open the panel. Once PeerJS
hands back an id (`peer.on("open")`), that id becomes the `?peer=` query
param in a QR code (rendered locally via the vendored
[qrcode-generator](https://github.com/kazuhikoarase/qrcode-generator),
`libs/qrcode.js`, as an inline SVG — no network round-trip to generate it).
`remote/app.js` reads that same param, calls `peer.connect(id)`, and once
the resulting `DataConnection` is open, the desktop pushes
`{type: "tabs", tabs: [{slot, title, hot, connected}, …]}` — the same
track-order slot numbers the `1`-`9` hotkeys use — and listens for
`{type: "switchHot", slot}` coming back, which maps straight onto the
existing `tabOrder[slot - 1]` lookup and `promoteToHot()`, same as a hotkey
press. `applyHotness()` re-pushes the tab list on every hot-state or
tracked-tab-list change, so a connected phone stays in sync without polling.
Only one phone is accepted at a time for now — a second pairing attempt
while one's already connected is turned away.

Closing the panel (✕) only hides it; the connection (and the `Peer`) stays
alive in the background so you don't have to re-pair every time you glance
at the panel. "Disconnect phone" actually tears down the connection and
`Peer`, then immediately starts a fresh pairing (a new QR code) so the panel
is never left in a dead state.

**No new `manifest.json` permissions were needed** — the Chrome permission
system (`permissions`/`host_permissions`) doesn't gate this; the browser's
own Content-Security-Policy does. `manifest.json`'s
`content_security_policy.extension_pages` has an explicit `connect-src`
allowing `0.peerjs.com` (https + wss) and the `stun:`/`turn:`/`turns:`
schemes — MV3's default extension-page CSP otherwise only restricts
`script-src`/`object-src` to `'self'`, which is also why both libraries are
vendored locally rather than loaded from a CDN (an MV3 extension page can't
load a remote-hosted script at all, regardless of CSP).

**Deploying your own `remote/`**: push it to any static host (Vercel's
zero-config static import works with no `vercel.json` needed — just point
the project root at `remote/`), then paste that URL into "Remote app URL" in
the pairing panel (persisted via `localStorage`, so you only do this once).
`DEFAULT_REMOTE_APP_URL` in viewer.js is a placeholder for whichever
deployment this project ends up using as its shared default.

**Testing**: real pairing can't be exercised by the automated suite any more
than real `tabCapture` can — it needs two real devices and a real reachable
broker. `window.Peer` is a classic-script global (same pattern as
`resyncVideo`), so `test/smoke.mjs` stubs it with a fake `Peer`/
`DataConnection` pair that drives the same `on("open")`/`on("connection")`/
`on("data")` callback shape the real PeerJS gives, which verifies the
pairing *logic* (what gets sent, what a `switchHot` message does) without
needing real WebRTC/network access.

## Why this has to be a Chrome extension, not a web page

`chrome.tabCapture` only works from an extension-origin page. A normal
website has no path to that API at all — this is the entire reason
`viewer.html` is bundled inside the extension rather than hosted anywhere.
See `SPEC.md` for the fuller architecture rationale (why a plain `<iframe>`
grid doesn't work, etc.).

## Testing

`test/smoke.mjs` is a Playwright-driven regression test for the
tab-tracking and click-to-swap DOM mechanics (tile rendering, mute-flag
flipping, promotion/demotion, drag/resize, toolbar collapse, hotkeys,
etc). Run with `npm install && npm test`.

It intentionally can't verify a real `chrome.tabCapture` success end-to-end
— that requires an actual user gesture on real browser UI (the toolbar icon
or the context-menu item), which no automated test can produce. It confirms
that path fails with the expected permission error rather than crashing, and
separately verifies the swap mechanics by attaching a fake local
`canvas.captureStream()` stream through the same code path real captures
use. Loading the extension in a real browser and clicking through the flow
is still required to confirm real capture actually works end to end.

## Status

This has been smoke-tested against a real Chromium instance (headed, via
Playwright). What's confirmed working: the extension loads cleanly under
Manifest V3, tab tracking/removal, the click-to-swap DOM/mute mechanics,
freeform drag/resize, toolbar collapse, hotkeys, and the LIVE/VOD
pause-on-demote logic all behave correctly (see `test/smoke.mjs`). Several
of these are verified by
stubbing `chrome.scripting.executeScript` to record calls, since real
script injection hits the same real-gesture permission wall as
`tabCapture` in an automated harness — so those confirm *our* decision
logic, not that Chrome will actually grant the script injection
end-to-end.

What's still only verified by hand in a real browser, because it requires
an actual user click on real browser UI that no automated test here can
produce: that the toolbar-icon/context-menu invocation actually grants
`tabCapture` access end-to-end, and the actual video quality/smoothness of
the resulting stream. If a tile ever sits stuck on "Connecting…", check
both the extension's service worker console (`chrome://extensions` →
Media Multiwatch → "service worker") and the viewer tab's DevTools console —
clicking the "Connecting…" overlay manually retries with a real click.

## Publishing to the Chrome Web Store

Icons (`icons/icon{16,32,48,128}.png`) and `manifest.json`'s `icons`/
`action.default_icon` entries exist specifically for this — a Web Store
listing requires at least the 128px icon. The permission list (`tabs`,
`tabCapture`, `activeTab`, `storage`, `contextMenus`, `scripting`) is
deliberately minimal — no `host_permissions` at all, since every
capability (capture, script injection, etc.) only ever acts on a tab the
user explicitly invoked the extension on. That's worth keeping true going
forward: it's both the right design and makes store review meaningfully
less friction-prone.

**The submission package should contain only the runtime files** —
`manifest.json`, `background.js`, `viewer.html`, `viewer.css`, `viewer.js`,
`icons/`, `libs/` — not `README.md`, `SPEC.md`, `DEVELOPMENT.md`, `test/`,
`package.json`, or `remote/`. None of those are needed for the extension to
run — `remote/` in particular is the separate phone-remote companion site
(see "Phone remote" above), deployed on its own, not bundled into the
extension.
