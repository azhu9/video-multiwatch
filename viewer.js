// This page is the whole point: it's an extension-owned page (not a normal
// website), which is what lets it call chrome.tabCapture directly and hold
// the resulting MediaStreams. The background service worker only tracks
// *which* tabs are being watched and which one is hot — all actual video
// lives here.

const HOT_CONSTRAINTS = { width: 1280, height: 720, frameRate: 30 };

// Thumbnails default to "low" to keep concurrent-decode load down — running
// several background captures at once is genuinely CPU/GPU-heavy, and on
// weaker devices that's the most likely cause of A/V drift (see
// resyncVideo() below). Higher presets are an explicit opt-in since they
// make that contention worse, not better.
const COLD_PRESETS = {
  low: { width: 320, height: 180, frameRate: 8 },
  medium: { width: 480, height: 270, frameRate: 15 },
  high: { width: 640, height: 360, frameRate: 30 },
};
let coldConstraints = COLD_PRESETS.low;

// tabId -> { tab, wrapper, video, connectingOverlay, liveBadge, hotkeyBadge,
//            resizeHandle, stream|null, capturing: a startCapture() call is
//            in flight, isLive: null (unknown) | true (live, never paused) |
//            false (VOD, paused while not audio-focused), appliedHot: last
//            audio-focus state we acted on, userPaused: true once the user
//            hits pause themselves, so an auto-promote doesn't silently
//            override it, rect: {x,y,w,h} — this tile's freeform position
//            and size on #stage, entirely independent of hot/cold (which
//            only controls audio + capture quality, not layout) }
const entries = new Map();
let hotTabId = null; // the one tab with audio
// Canonical tab order: drives hotkey numbering and cycling.
let tabOrder = [];
let topZ = 1;

const stage = document.getElementById("stage");
const toolbar = document.getElementById("toolbar");
const toolbarToggle = document.getElementById("toolbar-toggle");
const thumbQualitySelect = document.getElementById("thumb-quality-select");

const TOOLBAR_HIDDEN_KEY = "multiwatch:toolbarHidden";
function applyToolbarHidden(hidden) {
  toolbar.classList.toggle("hidden", hidden);
  toolbarToggle.textContent = hidden ? "▾" : "▴";
  toolbarToggle.title = hidden ? "Show the toolbar" : "Hide the toolbar";
  try {
    localStorage.setItem(TOOLBAR_HIDDEN_KEY, hidden ? "1" : "0");
  } catch {
    // Private window or blocked storage — fine, just won't persist.
  }
}
toolbarToggle.addEventListener("click", () => {
  applyToolbarHidden(!toolbar.classList.contains("hidden"));
});
let savedToolbarHidden = false;
try {
  savedToolbarHidden = localStorage.getItem(TOOLBAR_HIDDEN_KEY) === "1";
} catch {
  // Ignore — default to shown.
}
applyToolbarHidden(savedToolbarHidden);

const THUMB_QUALITY_KEY = "multiwatch:thumbQuality";
function applyThumbQuality(preset) {
  coldConstraints = COLD_PRESETS[preset] || COLD_PRESETS.low;
  try {
    localStorage.setItem(THUMB_QUALITY_KEY, preset);
  } catch {
    // Ignore — just won't persist.
  }
  // applyHotness() only re-applies constraints when a tile's hot state
  // *changes* — a quality-setting change needs to push to every currently
  // cold tile immediately, regardless of whether that changed.
  for (const [, entry] of entries) {
    if (entry.appliedHot || !entry.stream) continue;
    entry.stream
      .getVideoTracks()[0]
      ?.applyConstraints(coldConstraints)
      .catch(() => {});
  }
}
thumbQualitySelect.addEventListener("change", (e) => applyThumbQuality(e.target.value));
let savedThumbQuality = "low";
try {
  savedThumbQuality = localStorage.getItem(THUMB_QUALITY_KEY) || "low";
} catch {
  // Ignore — default to "low".
}
thumbQualitySelect.value = savedThumbQuality;
applyThumbQuality(savedThumbQuality);

function sendMessage(message) {
  return chrome.runtime.sendMessage(message);
}

// --- Phone remote pairing ---
// A Chrome extension can't run its own server, so the phone side of this
// can't be a page this extension serves — it has to be a separately hosted
// companion site (see remote/ in this repo) that the phone's own browser
// loads. Pairing itself is peer-to-peer WebRTC (PeerJS), signaled through
// PeerJS's free public broker (0.peerjs.com): that broker only ever sees the
// handshake, never the actual switch-hot messages once connected (though a
// restrictive NAT can fall back to relaying the data through PeerJS's public
// TURN server — see the privacy policy). Nothing here ever sends video or
// audio anywhere; it's a handful of small JSON messages (which tab is in
// which numbered slot, which one is hot) each way.
const remotePairBtn = document.getElementById("remote-pair-btn");
const remotePairPanel = document.getElementById("remote-pair-panel");
const remotePairClose = document.getElementById("remote-pair-close");
const remotePairStatus = document.getElementById("remote-pair-status");
const remotePairQr = document.getElementById("remote-pair-qr");
const remotePairUrlInput = document.getElementById("remote-pair-url");
const remotePairCopyBtn = document.getElementById("remote-pair-copy");
const remotePairDisconnectBtn = document.getElementById("remote-pair-disconnect");
const remoteAppUrlInput = document.getElementById("remote-app-url");

const REMOTE_APP_URL_KEY = "multiwatch:remoteAppUrl";
// Placeholder until the companion site (remote/) is deployed somewhere —
// see DEVELOPMENT.md. Anyone can override this to point at their own
// deployment via the "Remote app URL" field; it's one generic static site
// shared by every install, not tied to any one person's pairing.
const DEFAULT_REMOTE_APP_URL = "https://multiwatch-remote.vercel.app/";

function getRemoteAppUrl() {
  try {
    return localStorage.getItem(REMOTE_APP_URL_KEY) || DEFAULT_REMOTE_APP_URL;
  } catch {
    return DEFAULT_REMOTE_APP_URL;
  }
}

let peer = null; // PeerJS Peer, created lazily on first "Phone remote" click
let remoteConn = null; // the active DataConnection to a paired phone, if any
let lastJoinUrl = null;

function buildTabListMessage() {
  return {
    type: "tabs",
    tabs: tabOrder
      .map((tabId, i) => {
        const entry = entries.get(tabId);
        if (!entry) return null;
        return {
          slot: i + 1,
          title: entry.tab.title || entry.tab.url || `Tab ${i + 1}`,
          hot: tabId === hotTabId,
          connected: !!entry.stream,
        };
      })
      .filter(Boolean),
  };
}

function pushRemoteState() {
  if (remoteConn?.open) remoteConn.send(buildTabListMessage());
}

// The only message the phone ever sends back: "give this slot audio."
// Mirrors the number-hotkey logic (tabOrder[slot - 1]) and the same
// "only a tile whose capture has actually attached can be promoted" guard.
function handleRemoteMessage(msg) {
  if (!msg || msg.type !== "switchHot") return;
  const tabId = tabOrder[msg.slot - 1];
  const entry = tabId !== undefined ? entries.get(tabId) : undefined;
  if (entry?.stream) promoteToHot(tabId);
}

function renderPairingQr(joinUrl) {
  const qr = qrcode(0, "M");
  qr.addData(joinUrl);
  qr.make();
  remotePairQr.innerHTML = qr.createSvgTag(4);
  remotePairUrlInput.value = joinUrl;
}

function updateRemotePairUi() {
  if (remoteConn?.open) {
    remotePairStatus.textContent = "Phone connected.";
    remotePairQr.innerHTML = "";
    remotePairUrlInput.value = "";
    remotePairDisconnectBtn.classList.remove("hidden");
    pushRemoteState();
  } else if (lastJoinUrl) {
    remotePairStatus.textContent = "Waiting for phone to connect…";
    renderPairingQr(lastJoinUrl);
    remotePairDisconnectBtn.classList.add("hidden");
  } else {
    remotePairStatus.textContent = "Starting…";
    remotePairDisconnectBtn.classList.add("hidden");
  }
}

function openRemotePairing() {
  remotePairPanel.classList.remove("hidden");
  if (peer) {
    // Already pairing or paired — just show the existing state rather than
    // generating a fresh code (which would orphan a phone mid-scan).
    updateRemotePairUi();
    return;
  }
  remotePairStatus.textContent = "Starting…";
  remotePairQr.innerHTML = "";
  remotePairUrlInput.value = "";

  peer = new Peer();
  peer.on("open", (id) => {
    const base = getRemoteAppUrl().replace(/\/?$/, "/");
    lastJoinUrl = `${base}?peer=${encodeURIComponent(id)}`;
    updateRemotePairUi();
  });
  peer.on("connection", (conn) => {
    if (remoteConn) {
      conn.close(); // one phone at a time, for now
      return;
    }
    remoteConn = conn;
    conn.on("open", updateRemotePairUi);
    conn.on("data", handleRemoteMessage);
    conn.on("close", () => {
      if (remoteConn === conn) remoteConn = null;
      updateRemotePairUi();
    });
  });
  peer.on("error", (err) => {
    console.error("Phone remote pairing error", err);
    remotePairStatus.textContent = "Connection error — check your internet connection and try again.";
  });
}

function disconnectRemote() {
  remoteConn?.close();
  remoteConn = null;
  peer?.destroy();
  peer = null;
  lastJoinUrl = null;
  openRemotePairing(); // immediately offer a fresh pairing code
}

remotePairBtn.addEventListener("click", openRemotePairing);
remotePairClose.addEventListener("click", () => remotePairPanel.classList.add("hidden"));
remotePairCopyBtn.addEventListener("click", () => {
  remotePairUrlInput.select();
  navigator.clipboard?.writeText(remotePairUrlInput.value).catch(() => {});
});
remotePairDisconnectBtn.addEventListener("click", disconnectRemote);
remoteAppUrlInput.addEventListener("change", (e) => {
  const url = e.target.value.trim() || DEFAULT_REMOTE_APP_URL;
  try {
    localStorage.setItem(REMOTE_APP_URL_KEY, url);
  } catch {
    // Ignore — just won't persist.
  }
});
remoteAppUrlInput.value = getRemoteAppUrl();

// --- Freeform layout: drag to move, drag the corner handle to resize ---
// This replaces the old fixed main-stage/thumbnail-strip split and the
// dedicated "split view" toggle entirely. Showing two (or more) tiles large
// side by side was a special-cased single second slot before; now it's just
// a matter of resizing whichever tiles you want big, which generalizes to
// any number/arrangement instead of exactly one audio tile + one partner.

const MIN_TILE_W = 160;
const MIN_TILE_H = 90;

function bringToFront(entry) {
  entry.wrapper.style.zIndex = String(++topZ);
}

function applyRect(entry) {
  entry.wrapper.style.left = `${entry.rect.x}px`;
  entry.wrapper.style.top = `${entry.rect.y}px`;
  entry.wrapper.style.width = `${entry.rect.w}px`;
  entry.wrapper.style.height = `${entry.rect.h}px`;
}

function clampRect(rect) {
  const bounds = stage.getBoundingClientRect();
  const w = Math.max(MIN_TILE_W, Math.min(rect.w, Math.max(MIN_TILE_W, bounds.width)));
  const h = Math.max(MIN_TILE_H, Math.min(rect.h, Math.max(MIN_TILE_H, bounds.height)));
  const x = Math.max(0, Math.min(rect.x, Math.max(0, bounds.width - w)));
  const y = Math.max(0, Math.min(rect.y, Math.max(0, bounds.height - h)));
  return { x, y, w, h };
}

// The first tracked tab gets a large default so there's an immediately
// usable layout with zero manual setup. Every tab after that gets a small
// tile cascaded diagonally (wrapping every 8) — there's no longer a single
// implied "next" slot to auto-arrange into; the user decides what's big by
// resizing it themselves.
const FIRST_TILE_RECT = { x: 24, y: 24, w: 760, h: 428 };

function defaultRect(index) {
  if (index === 0) return { ...FIRST_TILE_RECT };
  // Grid to the right of the first (big) tile's column, not on top of it —
  // an earlier version cascaded diagonally from the same (24,24) origin as
  // the first tile, so the second tracked tab's default tile landed
  // completely hidden underneath it.
  const cols = 3;
  const cellW = 280;
  const cellH = 158;
  const gap = 16;
  const col = (index - 1) % cols;
  const row = Math.floor((index - 1) / cols);
  return {
    x: FIRST_TILE_RECT.x + FIRST_TILE_RECT.w + gap + col * (cellW + gap),
    y: FIRST_TILE_RECT.y + row * (cellH + gap),
    w: cellW,
    h: cellH,
  };
}

function startDrag(entry, e) {
  if (e.button !== 0) return;
  if (e.target.closest(".overlay-bottom, .resize-handle, .connecting-overlay")) return;
  bringToFront(entry);
  const startX = e.clientX;
  const startY = e.clientY;
  const origX = entry.rect.x;
  const origY = entry.rect.y;
  let moved = false;
  entry.wrapper.setPointerCapture(e.pointerId);

  const onMove = (ev) => {
    const dx = ev.clientX - startX;
    const dy = ev.clientY - startY;
    if (Math.abs(dx) > 3 || Math.abs(dy) > 3) moved = true;
    if (!moved) return;
    const bounds = stage.getBoundingClientRect();
    entry.rect.x = Math.max(0, Math.min(origX + dx, Math.max(0, bounds.width - entry.rect.w)));
    entry.rect.y = Math.max(0, Math.min(origY + dy, Math.max(0, bounds.height - entry.rect.h)));
    applyRect(entry);
  };
  const onUp = () => {
    entry.wrapper.removeEventListener("pointermove", onMove);
    entry.wrapper.removeEventListener("pointerup", onUp);
    // A real drag (moved past the threshold) doesn't also promote — only a
    // genuine click (no meaningful movement) switches audio focus here.
    if (!moved && entry.stream) promoteToHot(entry.tab.id);
  };
  entry.wrapper.addEventListener("pointermove", onMove);
  entry.wrapper.addEventListener("pointerup", onUp, { once: true });
}

function startResize(entry, e) {
  if (e.button !== 0) return;
  e.stopPropagation(); // don't also start a drag on the wrapper
  bringToFront(entry);
  const startX = e.clientX;
  const startY = e.clientY;
  const origW = entry.rect.w;
  const origH = entry.rect.h;
  entry.resizeHandle.setPointerCapture(e.pointerId);

  const onMove = (ev) => {
    const dx = ev.clientX - startX;
    const dy = ev.clientY - startY;
    const bounds = stage.getBoundingClientRect();
    entry.rect.w = Math.max(MIN_TILE_W, Math.min(origW + dx, bounds.width - entry.rect.x));
    entry.rect.h = Math.max(MIN_TILE_H, Math.min(origH + dy, bounds.height - entry.rect.y));
    applyRect(entry);
  };
  const onUp = () => {
    entry.resizeHandle.removeEventListener("pointermove", onMove);
    entry.resizeHandle.removeEventListener("pointerup", onUp);
  };
  entry.resizeHandle.addEventListener("pointermove", onMove);
  entry.resizeHandle.addEventListener("pointerup", onUp, { once: true });
}

function buildTile(tab) {
  const wrapper = document.createElement("div");
  wrapper.className = "tile";
  wrapper.dataset.tabId = String(tab.id);
  wrapper.title = "Drag to move, drag the corner to resize, click to switch audio here.";
  wrapper.style.touchAction = "none";

  const video = document.createElement("video");
  video.autoplay = true;
  video.playsInline = true;
  video.disablePictureInPicture = true; // no PiP, including Chrome's automatic on-hide PiP
  wrapper.appendChild(video);

  // Set by renumberHotkeys() — shows which number key (1-9) jumps here.
  const hotkeyBadge = document.createElement("div");
  hotkeyBadge.className = "hotkey-badge hidden";
  wrapper.appendChild(hotkeyBadge);

  const label = document.createElement("div");
  label.className = "label";
  const favicon = document.createElement("img");
  favicon.src = tab.favIconUrl || "";
  favicon.onerror = () => (favicon.style.visibility = "hidden");
  const title = document.createElement("span");
  title.className = "title";
  title.textContent = tab.title;
  const removeBtn = document.createElement("button");
  removeBtn.className = "remove-btn";
  removeBtn.textContent = "✕";
  removeBtn.title = "Stop tracking this tab";
  removeBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    untrackTab(tab.id);
  });
  const liveBadge = document.createElement("button");
  liveBadge.className = "live-badge";
  liveBadge.title = "Click to mark as Live (never paused) or VOD (paused while not audio-focused)";
  liveBadge.addEventListener("click", (e) => {
    e.stopPropagation();
    const entry = entries.get(tab.id);
    entry.isLive = entry.isLive === false ? true : false;
    updateLiveBadge(entry);
    syncPlayback(tab.id);
  });
  label.append(favicon, title, liveBadge, removeBtn);

  // Only shown/usable on the hot (audio-focused) tile — CSS hides this
  // elsewhere.
  const mainControls = document.createElement("div");
  mainControls.className = "main-controls";

  const playPauseBtn = document.createElement("button");
  playPauseBtn.className = "play-pause-btn";
  playPauseBtn.textContent = "⏸";
  playPauseBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    togglePlayPause(tab.id);
  });
  video.addEventListener("play", () => (playPauseBtn.textContent = "⏸"));
  video.addEventListener("pause", () => (playPauseBtn.textContent = "▶"));

  const volumeSlider = document.createElement("input");
  volumeSlider.type = "range";
  volumeSlider.className = "volume-slider";
  volumeSlider.min = "0";
  volumeSlider.max = "1";
  volumeSlider.step = "0.01";
  volumeSlider.value = "1";
  volumeSlider.addEventListener("click", (e) => e.stopPropagation());
  volumeSlider.addEventListener("pointerdown", (e) => e.stopPropagation());
  volumeSlider.addEventListener("input", (e) => {
    video.volume = Number(e.target.value);
  });

  const fullscreenBtn = document.createElement("button");
  fullscreenBtn.className = "fullscreen-btn";
  fullscreenBtn.textContent = "⛶";
  fullscreenBtn.title = "Fullscreen just this video";
  fullscreenBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    video.requestFullscreen().catch((err) => console.error("requestFullscreen failed", err));
  });

  const resyncBtn = document.createElement("button");
  resyncBtn.className = "resync-btn";
  resyncBtn.textContent = "↻";
  resyncBtn.title = "Resync video if it's drifted behind the audio";
  resyncBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    resyncVideo(tab.id);
  });

  mainControls.append(playPauseBtn, volumeSlider, fullscreenBtn, resyncBtn);

  const overlayBottom = document.createElement("div");
  overlayBottom.className = "overlay-bottom";
  overlayBottom.append(mainControls, label);
  wrapper.appendChild(overlayBottom);

  // Capture starts automatically (see reconcile()) — this is just a status
  // overlay while that's in flight, and doubles as a manual retry if it
  // failed (e.g. hit the same gesture/permission requirement tabCapture
  // enforces — see startCapture()).
  const connectingOverlay = document.createElement("div");
  connectingOverlay.className = "connecting-overlay";
  connectingOverlay.textContent = "Connecting…";
  connectingOverlay.addEventListener("click", (e) => {
    e.stopPropagation();
    startCapture(tab.id);
  });
  wrapper.appendChild(connectingOverlay);

  const resizeHandle = document.createElement("div");
  resizeHandle.className = "resize-handle";
  resizeHandle.textContent = "⤡";
  resizeHandle.title = "Drag to resize";
  resizeHandle.style.touchAction = "none";
  wrapper.appendChild(resizeHandle);

  wrapper.addEventListener("pointerdown", (e) => {
    const entry = entries.get(tab.id);
    if (entry) startDrag(entry, e);
  });
  resizeHandle.addEventListener("pointerdown", (e) => {
    const entry = entries.get(tab.id);
    if (entry) startResize(entry, e);
  });

  return { wrapper, video, connectingOverlay, liveBadge, hotkeyBadge, resizeHandle };
}

// Pausing a VOD tile also pauses its real source tab (so playback position
// doesn't keep advancing); pausing a live tile only freezes the local view —
// the source is never touched, matching the never-pause-live policy.
function togglePlayPause(tabId) {
  const entry = entries.get(tabId);
  if (!entry) return;
  if (entry.video.paused) {
    entry.userPaused = false;
    entry.video.play().catch(() => {});
    if (entry.isLive === false) setTabPlayback(tabId, true);
  } else {
    entry.userPaused = true;
    entry.video.pause();
    if (entry.isLive === false) setTabPlayback(tabId, false);
  }
}

// Fix for audio/video drift: on a long-running live MediaStream,
// concurrent-decode load (several background captures at once) can cause
// the video pipeline to fall behind real time, with no automatic catch-up —
// browsers don't aggressively frame-drop a live MediaStream to re-sync it.
// Re-attaching srcObject drops any backlog and snaps the video back to the
// stream's current live frame. We can't reliably *detect* drift from JS
// (no clean way to compare audio vs. video presentation position across an
// arbitrary tabCapture stream), so we can't correct it continuously in the
// background either — this also runs once automatically right as a tile is
// promoted to hot (see applyHotness), since that's the one moment we know
// for certain a fresh sync point is worth the brief reconnect: switching
// audio to a tile that's been sitting cold (and possibly drifting, each
// time its video track got reconstrained) for a while is exactly when
// accumulated drift becomes audible. This button covers everything else —
// drift that accumulates during a long stretch of staying on the same tile.
function resyncVideo(tabId) {
  const entry = entries.get(tabId);
  if (!entry || !entry.stream) return;
  const wasMuted = entry.video.muted;
  // A reattach must not resume a tile the user (or auto-pause-on-demote)
  // deliberately paused — togglePlayPause() decides which way to toggle
  // from entry.video.paused, so forcing playback here would silently flip
  // that state out from under it.
  const wasPlaying = !entry.video.paused;
  entry.video.srcObject = null;
  entry.video.srcObject = entry.stream;
  entry.video.muted = wasMuted;
  if (wasPlaying) entry.video.play().catch(() => {});
}

function updateLiveBadge(entry) {
  if (entry.isLive === false) {
    entry.liveBadge.textContent = "VOD";
    entry.liveBadge.classList.add("vod");
  } else {
    entry.liveBadge.textContent = "LIVE";
    entry.liveBadge.classList.remove("vod");
  }
}

// VOD tabs get paused while not audio-focused and resumed when promoted,
// since you can pick up a recording where you left off. Live tabs are left
// alone — they keep running in the background regardless of hot/cold
// state, since the whole point is to not miss anything live.
function setTabPlayback(tabId, shouldPlay) {
  return chrome.scripting
    .executeScript({
      target: { tabId, allFrames: true },
      func: (play) => {
        document.querySelectorAll("video").forEach((v) => (play ? v.play().catch(() => {}) : v.pause()));
      },
      args: [shouldPlay],
    })
    .catch((err) => console.error("setTabPlayback failed", err));
}

function syncPlayback(tabId) {
  const entry = entries.get(tabId);
  if (!entry || entry.isLive !== false) return;
  // Demoting always pauses; promoting only resumes if the user didn't
  // explicitly pause it themselves (a manual pause survives being demoted
  // and re-promoted, rather than being silently overridden).
  const shouldPlay = entry.appliedHot === true && !entry.userPaused;
  setTabPlayback(tabId, shouldPlay);
}

// Twitch (and likely other players) can auto-engage Picture-in-Picture on
// its own when it detects its tab isn't focused — which is always true here,
// since we deliberately never focus a tracked tab. This neutralizes it on
// the tracked tab itself: disables PiP on every <video> (including ones
// created later, e.g. on an ad/quality transition, via the observer) and
// force-exits anything that still manages to enter it. Run once per tab
// right after capture starts; the injected guard persists for that tab's
// page lifetime since it sets up its own observer/listener.
function disablePiPOnTab(tabId) {
  chrome.scripting
    .executeScript({
      target: { tabId, allFrames: true },
      func: () => {
        if (window.__multiwatchPiPGuardInstalled) return;
        window.__multiwatchPiPGuardInstalled = true;

        const guard = (v) => {
          try {
            v.disablePictureInPicture = true;
          } catch {}
        };
        document.querySelectorAll("video").forEach(guard);

        new MutationObserver((mutations) => {
          for (const m of mutations) {
            for (const node of m.addedNodes) {
              if (node.nodeName === "VIDEO") guard(node);
              else if (node.querySelectorAll) node.querySelectorAll("video").forEach(guard);
            }
          }
        }).observe(document.documentElement, { childList: true, subtree: true });

        document.addEventListener(
          "enterpictureinpicture",
          () => {
            document.exitPictureInPicture().catch(() => {});
          },
          true
        );
        if (document.pictureInPictureElement) {
          document.exitPictureInPicture().catch(() => {});
        }
      },
    })
    .catch((err) => console.error("disablePiPOnTab failed", err));
}

// Heuristic: an on-demand video reports a finite duration; a live stream
// typically reports Infinity/NaN. Defaults to "live" (never auto-paused)
// when undetectable, since that's the safer failure mode for this app's
// primary use case. The live-badge toggle lets the user correct it either way.
async function detectLive(tabId) {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: () => {
        const v = document.querySelector("video");
        if (!v) return null;
        return !Number.isFinite(v.duration) || v.duration <= 0;
      },
    });
    const hit = results.find((r) => r.result !== null && r.result !== undefined);
    return hit ? hit.result : true;
  } catch (err) {
    console.error("live detection failed", err);
    return true;
  }
}

// Starts automatically as soon as a tab is tracked (see reconcile()) rather
// than waiting for a per-tile click — the earlier toolbar/context-menu click
// that tracked the tab already granted tabCapture's per-tab authorization,
// and that grant persists until the tab navigates, so no fresh gesture is
// needed here. If that assumption turns out wrong for some tab, the
// connecting-overlay click handler above provides a manual, gesture-backed
// retry as a fallback.
function startCapture(tabId) {
  const entry = entries.get(tabId);
  if (!entry || entry.stream || entry.capturing) return;
  entry.capturing = true;
  entry.connectingOverlay.textContent = "Connecting…"; // overwrite any earlier "Capture lost" text

  chrome.tabCapture.getMediaStreamId({ targetTabId: tabId }, (streamId) => {
    if (chrome.runtime.lastError || !streamId) {
      console.error("tabCapture failed", chrome.runtime.lastError);
      entry.capturing = false;
      return;
    }
    navigator.mediaDevices
      .getUserMedia({
        audio: { mandatory: { chromeMediaSource: "tab", chromeMediaSourceId: streamId } },
        video: { mandatory: { chromeMediaSource: "tab", chromeMediaSourceId: streamId } },
      })
      .then((stream) => attachStream(tabId, stream))
      .catch((err) => {
        console.error("getUserMedia failed", err);
        entry.capturing = false;
      });
  });
}

async function attachStream(tabId, stream) {
  const entry = entries.get(tabId);
  if (!entry) {
    stream.getTracks().forEach((t) => t.stop());
    return;
  }
  entry.stream = stream;
  entry.capturing = false;
  entry.video.srcObject = stream;
  entry.connectingOverlay.classList.add("hidden");
  applyHotness();

  // A track can end on its own for reasons we don't control — the source
  // tab crashing, Chrome discarding it despite autoDiscardable:false, or
  // the tabCapture grant otherwise lapsing. Catch that generically here, in
  // addition to the more immediate TAB_NAVIGATED signal from background.js.
  stream.getTracks().forEach((track) => {
    track.addEventListener("ended", () => markCaptureLost(tabId));
  });

  disablePiPOnTab(tabId);
  entry.isLive = await detectLive(tabId);
  updateLiveBadge(entry);
  syncPlayback(tabId);
}

// Capture died out from under us (tab navigated, crashed, or was otherwise
// invalidated) — tear down the dead stream and surface it rather than
// leaving a frozen/stale frame on screen. The retry click on
// connectingOverlay reuses startCapture(), which will work again *if* the
// per-tab grant is still somehow intact (e.g. a discard, not a navigation);
// for an actual navigation it won't, and the user needs to switch to that
// tab and re-invoke the toolbar icon/context menu, same as tracking it the
// first time.
function markCaptureLost(tabId) {
  const entry = entries.get(tabId);
  if (!entry || !entry.stream) return; // already cleaned up, or never started
  entry.stream.getTracks().forEach((t) => t.stop());
  entry.stream = null;
  entry.capturing = false;
  entry.video.srcObject = null;
  entry.connectingOverlay.textContent =
    "Capture lost — click to retry (may need to re-track this tab if it navigated)";
  entry.connectingOverlay.classList.remove("hidden");
  applyHotness();
}

async function untrackTab(tabId) {
  const entry = entries.get(tabId);
  // Stopping our capture restores the source tab's native audio output (tab
  // audio capture mutes it while active) — without this, untracking a tab
  // leaves it playing audibly in the background instead of actually
  // stopping. Pause regardless of live/VOD: the point here isn't preserving
  // position to resume later, it's "I'm done watching this." Must actually
  // finish before we stop our own capture tracks below — firing it and
  // immediately tearing down the capture session risked invalidating
  // whatever grant the scripting call needs mid-flight, silently losing
  // the pause.
  await setTabPlayback(tabId, false);
  if (entry?.stream) entry.stream.getTracks().forEach((t) => t.stop());
  entries.delete(tabId);
  entry?.wrapper.remove();
  tabOrder = tabOrder.filter((id) => id !== tabId);
  renumberHotkeys();
  sendMessage({ type: "REMOVE_TAB", tabId });
}

function promoteToHot(tabId) {
  sendMessage({ type: "SET_HOT", tabId });
  // Optimistic local update; STATE_CHANGED will confirm/correct it.
  hotTabId = tabId;
  applyHotness();
}

function applyHotness() {
  for (const tabId of tabOrder) {
    const entry = entries.get(tabId);
    if (!entry) continue;

    const isHot = tabId === hotTabId;
    const changed = entry.appliedHot !== isHot;
    entry.appliedHot = isHot;

    entry.video.muted = !isHot;
    entry.wrapper.classList.toggle("hot", isHot);

    const track = entry.stream?.getVideoTracks()[0];
    const constraintsApplied = track
      ? track.applyConstraints(isHot ? HOT_CONSTRAINTS : coldConstraints).catch(() => {
          // Best-effort — some tab sources ignore constraint changes mid-stream.
        })
      : Promise.resolve();

    // Promoting a tile re-syncs it before handing it audio, rather than
    // resuming whatever drift piled up while it sat cold: a cold tile's
    // video track was just reconfigured to a different resolution/frame
    // rate above, and under concurrent-decode load that renegotiation is
    // exactly where the video pipeline tends to fall behind real time (the
    // audio track isn't touched by it and keeps flowing at full rate
    // regardless) — the same root cause resyncVideo()'s doc comment
    // describes for drift during a long hot stretch, just triggered here
    // instead of waiting for a manual click. Reattaching after the
    // constraints resolve (not before) avoids reattaching to a stream
    // that's still mid-renegotiation. Flipping .muted doesn't reliably
    // resume playback under Chrome's autoplay policy either way — an
    // explicit .play() is what actually works, skipped if the user
    // explicitly paused this tile themselves (see syncPlayback for the
    // source-tab side of that same rule).
    if (isHot && changed) {
      constraintsApplied.then(() => {
        if (entry.appliedHot && entry.stream) resyncVideo(tabId);
        if (!entry.userPaused) entry.video.play().catch(() => {});
      });
    }

    if (changed) syncPlayback(tabId);
  }
  renderEmptyState();
  pushRemoteState();
}

function renderEmptyState() {
  const hasAny = entries.size > 0;
  let empty = stage.querySelector(".empty-state");
  if (!hasAny && !empty) {
    empty = document.createElement("div");
    empty.className = "empty-state";
    empty.textContent =
      'No tracked tabs yet — switch to a tab and click the toolbar icon, or right-click it and choose "Track this tab in Media Multiwatch."';
    stage.appendChild(empty);
  } else if (hasAny && empty) {
    empty.remove();
  }
}

async function reconcile(state) {
  hotTabId = state.hotTabId;
  tabOrder = state.trackedTabs.map((t) => t.id);

  // Remove tiles for tabs no longer tracked.
  for (const tabId of [...entries.keys()]) {
    if (!state.trackedTabs.some((t) => t.id === tabId)) {
      const entry = entries.get(tabId);
      entry?.stream?.getTracks().forEach((t) => t.stop());
      entry?.wrapper.remove();
      entries.delete(tabId);
    }
  }

  // Add tiles for newly tracked tabs, and start capturing immediately so
  // media is already live by the time you click one to switch audio to it.
  for (const tab of state.trackedTabs) {
    if (entries.has(tab.id)) continue;
    const { wrapper, video, connectingOverlay, liveBadge, hotkeyBadge, resizeHandle } = buildTile(tab);
    const entry = {
      tab,
      wrapper,
      video,
      connectingOverlay,
      liveBadge,
      hotkeyBadge,
      resizeHandle,
      rect: clampRect(defaultRect(entries.size)),
      stream: null,
      capturing: false,
      isLive: null,
      appliedHot: undefined,
      userPaused: false,
    };
    entries.set(tab.id, entry);
    updateLiveBadge(entry);
    stage.appendChild(wrapper);
    applyRect(entry);
    bringToFront(entry);
    startCapture(tab.id);
  }

  renumberHotkeys();
  applyHotness();
}

// Assigns 1-9 to tracked tabs in tabOrder (stable per-tab "channel numbers",
// fixed at track order — not tied to which one is currently hot) and
// labels each tile. Tabs beyond the 9th simply get no hotkey — there's no
// 10th digit key by convention here.
function renumberHotkeys() {
  for (const [tabId, entry] of entries) {
    const slot = tabOrder.indexOf(tabId);
    if (slot >= 0 && slot < 9) {
      entry.hotkeyBadge.textContent = String(slot + 1);
      entry.hotkeyBadge.classList.remove("hidden");
    } else {
      entry.hotkeyBadge.classList.add("hidden");
    }
  }
}

function isTypingTarget(el) {
  return el && (el.tagName === "INPUT" || el.tagName === "SELECT" || el.tagName === "TEXTAREA");
}

// Steps audio focus to the next/previous tab in tabOrder, wrapping around
// and skipping any tile whose stream isn't ready yet. Bounded to
// tabOrder.length attempts so an all-not-ready list can't loop forever.
function cycleHot(direction) {
  if (tabOrder.length === 0) return;
  let idx = tabOrder.indexOf(hotTabId);
  for (let i = 0; i < tabOrder.length; i++) {
    idx = (idx + direction + tabOrder.length) % tabOrder.length;
    const candidate = tabOrder[idx];
    if (entries.get(candidate)?.stream) {
      promoteToHot(candidate);
      return;
    }
  }
}

document.addEventListener("keydown", (e) => {
  if (e.ctrlKey || e.altKey || e.metaKey || e.shiftKey) return; // don't fight browser/OS shortcuts
  if (isTypingTarget(e.target) || isTypingTarget(document.activeElement)) return;

  if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
    e.preventDefault();
    cycleHot(e.key === "ArrowRight" ? 1 : -1);
    return;
  }

  if (!/^[1-9]$/.test(e.key)) return;
  const tabId = tabOrder[Number(e.key) - 1];
  const entry = tabId !== undefined ? entries.get(tabId) : undefined;
  if (entry?.stream) {
    e.preventDefault();
    promoteToHot(tabId);
  }
});

async function refreshFromBackground() {
  const state = await sendMessage({ type: "GET_STATE" });
  await reconcile(state);
}

chrome.runtime.onMessage.addListener((message) => {
  if (message.type === "STATE_CHANGED") {
    reconcile(message.state);
  } else if (message.type === "TAB_NAVIGATED") {
    markCaptureLost(message.tabId);
  }
});

refreshFromBackground();
