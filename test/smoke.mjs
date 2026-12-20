// Smoke test for the extension's tab-tracking/UI mechanics.
//
// It deliberately does NOT (and cannot) verify a real successful
// chrome.tabCapture call: that requires the extension to be "invoked" on a
// tab via a genuine user gesture on real browser UI (the toolbar action or
// the right-click context menu item), which only a human clicking a real
// Chrome window can produce — Playwright's synthetic clicks satisfy the
// generic "user activation" requirement for getUserMedia, but not Chrome's
// separate per-tab tabCapture grant. Tracking a tab here via a direct
// runtime message (bypassing that gesture) is expected to make capture
// fail with a tabCapture permission error — that's the correct, secure
// behavior, not a bug. See README.md's Testing section.
//
// What this DOES verify: tiles render for tracked tabs, drag/resize/click
// mechanics on the freeform canvas, and everything else that doesn't
// require a real capture grant.
import { chromium } from "playwright";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXT_DIR = path.resolve(__dirname, "..");
const FIXTURES_DIR = path.join(__dirname, "fixtures");
const PORT = 8791;

function serveStatic() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const file = path.join(FIXTURES_DIR, req.url === "/" ? "stream-a.html" : req.url);
      fs.readFile(file, (err, data) => {
        if (err) {
          res.writeHead(404);
          res.end("not found");
          return;
        }
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end(data);
      });
    });
    server.listen(PORT, () => resolve(server));
  });
}

const errors = [];
function watchConsole(page, label) {
  page.on("console", (msg) => {
    if (msg.type() === "error") errors.push(`[${label}] console.error: ${msg.text()}`);
  });
  page.on("pageerror", (err) => errors.push(`[${label}] pageerror: ${err.message}`));
}

function assert(cond, msg) {
  if (!cond) throw new Error(`ASSERTION FAILED: ${msg}`);
}

async function main() {
  const server = await serveStatic();
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "mw-profile-"));
  const context = await chromium.launchPersistentContext(userDataDir, {
    headless: false,
    args: [`--disable-extensions-except=${EXT_DIR}`, `--load-extension=${EXT_DIR}`],
  });

  let sw = context.serviceWorkers()[0];
  if (!sw) sw = await context.waitForEvent("serviceworker", { timeout: 10000 });
  const extId = new URL(sw.url()).host;
  sw.on("console", (msg) => {
    if (msg.type() === "error") errors.push(`[background] console.error: ${msg.text()}`);
  });

  const tabA = await context.newPage();
  watchConsole(tabA, "tabA");
  await tabA.goto(`http://localhost:${PORT}/stream-a.html`);

  const tabB = await context.newPage();
  watchConsole(tabB, "tabB");
  await tabB.goto(`http://localhost:${PORT}/stream-b.html`);

  const viewer = await context.newPage();
  watchConsole(viewer, "viewer");
  await viewer.goto(`chrome-extension://${extId}/viewer.html`);
  await viewer.waitForSelector("#stage");

  const tabAId = await viewer.evaluate(async (port) => {
    const tabs = await chrome.tabs.query({ url: `http://localhost:${port}/stream-a.html*` });
    return tabs[0].id;
  }, PORT);
  const tabBId = await viewer.evaluate(async (port) => {
    const tabs = await chrome.tabs.query({ url: `http://localhost:${port}/stream-b.html*` });
    return tabs[0].id;
  }, PORT);

  await viewer.evaluate((id) => chrome.runtime.sendMessage({ type: "ADD_TAB", tabId: id }), tabAId);
  await viewer.evaluate((id) => chrome.runtime.sendMessage({ type: "ADD_TAB", tabId: id }), tabBId);
  await viewer.waitForTimeout(500);

  const tileCount = await viewer.locator(".tile").count();
  assert(tileCount === 2, `expected 2 tiles, got ${tileCount}`);

  // Capture starts automatically as soon as a tab is tracked. Real
  // tabCapture can't succeed here (no genuine user gesture on browser
  // chrome), but it should fail cleanly via the expected permission error
  // rather than throwing/crashing the page.
  await viewer.waitForTimeout(500);
  const connectingCount = await viewer.locator(".connecting-overlay:not(.hidden)").count();
  assert(connectingCount === 2, `expected both tiles still showing "Connecting…", got ${connectingCount}`);

  // Swap mechanics are independent of tabCapture succeeding, so exercise them
  // by attaching a fake local stream through the same attachStream() the real
  // capture path uses, rather than depending on a real capture grant.
  await viewer.evaluate((id) => {
    const stream = document.createElement("canvas").captureStream();
    window.attachStream(id, stream);
  }, tabAId);
  await viewer.evaluate((id) => {
    const stream = document.createElement("canvas").captureStream();
    window.attachStream(id, stream);
  }, tabBId);
  await viewer.waitForTimeout(200);

  const readPlacements = () =>
    viewer.evaluate(() =>
      [...document.querySelectorAll(".tile")].map((tile) => ({
        tabId: tile.dataset.tabId,
        hot: tile.classList.contains("hot"),
        muted: tile.querySelector("video")?.muted,
      }))
    );

  // tabA (tracked first) gets the large default rect and is auto-hot
  // (background.js hots the first tracked tab by default).
  let placements = await readPlacements();
  let hotTile = placements.find((p) => p.hot);
  let coldTile = placements.find((p) => !p.hot);
  assert(hotTile?.tabId === String(tabAId), "tabA should be hot by default (first tracked tab)");
  assert(hotTile.muted === false, "hot tile should be unmuted");
  assert(coldTile.muted === true, "cold tile should be muted");

  // Click the cold tile (tabB) — should swap audio to it.
  await viewer.locator(`.tile[data-tab-id="${tabBId}"]`).click();
  await viewer.waitForTimeout(300);
  placements = await readPlacements();
  let bEntry = placements.find((p) => p.tabId === String(tabBId));
  let aEntry = placements.find((p) => p.tabId === String(tabAId));
  assert(bEntry.hot && bEntry.muted === false, "clicking tabB should make it hot/unmuted");
  assert(!aEntry.hot && aEntry.muted === true, "tabA should become cold/muted");

  console.log("Tile/swap mechanics: PASS");

  // --- Auto-resync on promote (A/V drift fix) ---
  // resyncVideo() is a plain top-level function declaration in a classic
  // (non-module) script, so it's reachable as window.resyncVideo — wrap it
  // to record calls without touching its behavior.
  await viewer.evaluate(() => {
    window.__resyncCalls = [];
    const orig = window.resyncVideo;
    window.resyncVideo = (tabId) => {
      window.__resyncCalls.push(tabId);
      return orig(tabId);
    };
  });
  // tabB is hot at this point (promoted above). Promote tabA (currently
  // cold) back to hot — applyHotness() should resync it once its video
  // track's constraints resolve.
  await viewer.locator(`.tile[data-tab-id="${tabAId}"]`).click();
  await viewer.waitForTimeout(300);
  const resyncCalls = await viewer.evaluate(() => window.__resyncCalls);
  assert(
    resyncCalls.includes(String(tabAId)) || resyncCalls.includes(tabAId),
    "promoting a tile to hot should auto-resync it"
  );
  // Promoting the already-hot tile again (no change) should not resync.
  await viewer.evaluate(() => (window.__resyncCalls = []));
  await viewer.locator(`.tile[data-tab-id="${tabAId}"]`).click();
  await viewer.waitForTimeout(300);
  const noopResyncCalls = await viewer.evaluate(() => window.__resyncCalls);
  assert(noopResyncCalls.length === 0, "re-clicking the already-hot tile should not trigger another resync");
  console.log("Auto-resync on promote: PASS");

  // Restore the pre-existing state the tests below assume (tabB hot). The
  // resyncVideo wrapper above still forwards to the real implementation, so
  // leaving it in place is harmless.
  await viewer.locator(`.tile[data-tab-id="${tabBId}"]`).click();
  await viewer.waitForTimeout(300);

  // --- Phone remote pairing ---
  // The real PeerJS public broker isn't reachable from this harness (no
  // network access to it here, and it'd be flaky/slow to depend on even
  // where it is), so stub window.Peer — a classic-script global, same as
  // resyncVideo above — with a fake that never leaves the page, and drive
  // the same "open"/"connection"/"data" callback shape the real PeerJS
  // Peer/DataConnection give viewer.js. This verifies *our* pairing logic
  // (what we send, what we do with what we receive), not that WebRTC itself
  // works end to end.
  await viewer.evaluate(() => {
    class FakeConn {
      constructor() {
        this.open = true;
        this.sent = [];
        this._dataHandlers = [];
      }
      on(event, cb) {
        if (event === "open") cb();
        else if (event === "data") this._dataHandlers.push(cb);
      }
      send(msg) {
        this.sent.push(msg);
      }
      close() {
        this.open = false;
      }
      emitData(msg) {
        this._dataHandlers.forEach((cb) => cb(msg));
      }
    }
    class FakePeer {
      constructor() {
        this._handlers = {};
        window.__fakePeerInstances = window.__fakePeerInstances || [];
        window.__fakePeerInstances.push(this);
        setTimeout(() => this._handlers.open?.("FAKE-PEER-ID"), 0);
      }
      on(event, cb) {
        this._handlers[event] = cb;
      }
      destroy() {
        this.destroyed = true;
      }
      simulateConnection() {
        const conn = new FakeConn();
        this._handlers.connection?.(conn);
        return conn;
      }
    }
    window.Peer = FakePeer;
  });

  await viewer.locator("#remote-pair-btn").click();
  await viewer.waitForTimeout(100);
  const panelVisible = await viewer
    .locator("#remote-pair-panel")
    .evaluate((el) => !el.classList.contains("hidden"));
  assert(panelVisible, "pairing panel should open");
  const joinUrl = await viewer.locator("#remote-pair-url").inputValue();
  assert(joinUrl.includes("?peer=FAKE-PEER-ID"), `expected join url to include fake peer id, got "${joinUrl}"`);
  const qrHtml = await viewer.locator("#remote-pair-qr").innerHTML();
  assert(qrHtml.includes("<svg"), "QR code should render as an svg");

  // Simulate a phone connecting.
  await viewer.evaluate(() => {
    const peerInstance = window.__fakePeerInstances[window.__fakePeerInstances.length - 1];
    window.__fakeConn = peerInstance.simulateConnection();
  });
  await viewer.waitForTimeout(100);
  const connectedStatus = await viewer.locator("#remote-pair-status").textContent();
  assert(connectedStatus.includes("Phone connected"), `expected connected status, got "${connectedStatus}"`);
  let sentMsgs = await viewer.evaluate(() => window.__fakeConn.sent);
  const tabsMsg = sentMsgs.find((m) => m.type === "tabs");
  assert(tabsMsg, "connecting should push the initial tab list");
  const slotA = tabsMsg.tabs.find((t) => t.title === "Test Stream A")?.slot;
  assert(slotA !== undefined, "tabA should be in the pushed tab list");
  assert(
    tabsMsg.tabs.find((t) => t.slot === slotA).hot === false,
    "tabA should be reported as not-hot (tabB is hot at this point)"
  );

  // Simulate the phone tapping tabA's tile.
  await viewer.evaluate((slot) => window.__fakeConn.emitData({ type: "switchHot", slot }), slotA);
  await viewer.waitForTimeout(300);
  const hotAfterRemoteSwitch = await viewer.evaluate(() => document.querySelector(".tile.hot")?.dataset.tabId);
  assert(hotAfterRemoteSwitch === String(tabAId), "a switchHot message from the phone should promote that tile");

  // Disconnecting tears down the old peer and immediately offers a new code.
  await viewer.locator("#remote-pair-disconnect").click();
  await viewer.waitForTimeout(100);
  const oldPeerDestroyed = await viewer.evaluate(
    () => window.__fakePeerInstances[window.__fakePeerInstances.length - 2].destroyed
  );
  assert(oldPeerDestroyed, "disconnecting should destroy the old peer");
  await viewer.waitForTimeout(100);
  const newJoinUrl = await viewer.locator("#remote-pair-url").inputValue();
  assert(newJoinUrl.includes("?peer=FAKE-PEER-ID"), "disconnecting should immediately generate a fresh pairing code");
  await viewer.locator("#remote-pair-close").click();
  console.log("Phone remote pairing: PASS");

  // Restore the pre-existing state the tests below assume (tabB hot).
  await viewer.locator(`.tile[data-tab-id="${tabBId}"]`).click();
  await viewer.waitForTimeout(300);

  // --- Live/VOD pause-on-demote behavior ---
  // chrome.scripting.executeScript would hit the same real-gesture permission
  // wall as tabCapture in this harness, so stub it to record calls and verify
  // *our* call logic (when we decide to pause/resume) independently of
  // whether Chrome would actually grant it in a real browser.
  await viewer.evaluate(() => {
    window.__scriptingCalls = [];
    chrome.scripting.executeScript = async (opts) => {
      window.__scriptingCalls.push({ tabId: opts.target.tabId, shouldPlay: opts.args?.[0] });
      return [];
    };
  });
  const getCalls = () => viewer.evaluate(() => window.__scriptingCalls);
  const clearCalls = () => viewer.evaluate(() => (window.__scriptingCalls = []));

  // tabB is currently hot (promoted above). Mark it VOD via its badge —
  // since it's hot, that should immediately send a "play" call. The label
  // bar is hover-revealed, so hover first.
  const tileB = viewer.locator(`.tile[data-tab-id="${tabBId}"]`);
  const tileA = viewer.locator(`.tile[data-tab-id="${tabAId}"]`);
  await tileB.hover();
  await tileB.locator(".live-badge").click();
  await viewer.waitForTimeout(200);
  let calls = await getCalls();
  assert(
    calls.some((c) => c.tabId === tabBId && c.shouldPlay === true),
    "marking the hot tile as VOD should sync it to playing"
  );

  // Promote the other (still-LIVE) tile, demoting our VOD tile — expect a pause.
  await clearCalls();
  await tileA.click();
  await viewer.waitForTimeout(300);
  calls = await getCalls();
  assert(
    calls.some((c) => c.tabId === tabBId && c.shouldPlay === false),
    "demoting a VOD tile should pause it"
  );
  assert(
    !calls.some((c) => c.tabId === tabAId),
    "a tile still marked LIVE should never receive play/pause calls"
  );

  // Swap back — expect the VOD tile to resume.
  await clearCalls();
  await tileB.click();
  await viewer.waitForTimeout(300);
  calls = await getCalls();
  assert(
    calls.some((c) => c.tabId === tabBId && c.shouldPlay === true),
    "promoting a VOD tile back to hot should resume it"
  );

  console.log("Live/VOD pause-on-demote mechanics: PASS");

  // --- Manual play/pause button, and that a manual pause survives a swap ---
  // main-controls is hover-revealed, so a real .hover() is needed before
  // .click() will see it as interactable — exactly what a real mouse
  // hovering the tile does. tabB is hot at this point.
  await clearCalls();
  await tileB.hover();
  await tileB.locator(".play-pause-btn").click();
  await viewer.waitForTimeout(200);
  calls = await getCalls();
  assert(
    calls.some((c) => c.tabId === tabBId && c.shouldPlay === false),
    "clicking pause should pause the VOD source"
  );
  const paused = await viewer.evaluate(
    (id) => document.querySelector(`.tile[data-tab-id="${id}"] video`).paused,
    tabBId
  );
  assert(paused === true, "local video element should reflect the manual pause");

  // Swap away and back — the manual pause should NOT be auto-resumed.
  await clearCalls();
  await tileA.click();
  await viewer.waitForTimeout(300);
  await tileB.click();
  await viewer.waitForTimeout(300);
  calls = await getCalls();
  assert(
    !calls.some((c) => c.tabId === tabBId && c.shouldPlay === true),
    "a manual pause should survive being swapped away and back"
  );

  // The play button explicitly resumes it.
  await clearCalls();
  await tileB.hover();
  await tileB.locator(".play-pause-btn").click();
  await viewer.waitForTimeout(200);
  calls = await getCalls();
  assert(
    calls.some((c) => c.tabId === tabBId && c.shouldPlay === true),
    "clicking play should resume the VOD source"
  );

  console.log("Manual pause/resume mechanics: PASS");

  // --- Thumbnail quality toggle ---
  // tabA is currently cold. applyConstraints on a real canvas.captureStream()
  // track is a normal WebRTC API call (not gated like tabCapture/scripting),
  // so this checks real effect via getConstraints() rather than stubbing.
  await viewer.locator("#thumb-quality-select").selectOption("high");
  await viewer.waitForTimeout(150);
  let qualityConstraints = await viewer.evaluate((id) => {
    const video = document.querySelector(`.tile[data-tab-id="${id}"] video`);
    return video.srcObject.getVideoTracks()[0].getConstraints();
  }, tabAId);
  assert(qualityConstraints.frameRate === 30, `expected high-quality frameRate 30, got ${qualityConstraints.frameRate}`);

  await viewer.locator("#thumb-quality-select").selectOption("low");
  await viewer.waitForTimeout(150);
  qualityConstraints = await viewer.evaluate((id) => {
    const video = document.querySelector(`.tile[data-tab-id="${id}"] video`);
    return video.srcObject.getVideoTracks()[0].getConstraints();
  }, tabAId);
  assert(qualityConstraints.frameRate === 8, `expected low-quality frameRate 8 after switching back, got ${qualityConstraints.frameRate}`);
  console.log("Thumbnail quality toggle: PASS");

  // --- Resync button ---
  await tileB.hover();
  await tileB.locator(".resync-btn").click();
  await viewer.waitForTimeout(200);
  const hasSrc = await viewer.evaluate(
    (id) => !!document.querySelector(`.tile[data-tab-id="${id}"] video`).srcObject,
    tabBId
  );
  assert(hasSrc, "video should still have a srcObject after resync");
  console.log("Resync button: PASS");

  // --- Number-key hotkeys ---
  // tabOrder is track order: tabA is slot 1, tabB is slot 2 — regardless of
  // which is currently hot. A leftover focused <select> from the toggles
  // above would make our isTypingTarget guard swallow the keypress, so
  // explicitly blur first, matching a real user having clicked elsewhere.
  const readHotTabId = () =>
    viewer.evaluate(() => document.querySelector(".tile.hot")?.dataset.tabId);
  await viewer.evaluate(() => document.activeElement?.blur());
  await viewer.keyboard.press("1");
  await viewer.waitForTimeout(200);
  let hotId = await readHotTabId();
  assert(hotId === String(tabAId), `pressing "1" should promote the first-tracked tab (${tabAId}), got ${hotId}`);

  await viewer.keyboard.press("2");
  await viewer.waitForTimeout(200);
  hotId = await readHotTabId();
  assert(hotId === String(tabBId), `pressing "2" should promote the second-tracked tab (${tabBId}), got ${hotId}`);
  console.log("Number-key hotkeys: PASS");

  // --- Cycle hotkeys (arrow keys) ---
  await viewer.evaluate((id) => window.promoteToHot(id), tabBId);
  await viewer.waitForTimeout(200);
  await viewer.evaluate(() => document.activeElement?.blur());
  await viewer.keyboard.press("ArrowRight");
  await viewer.waitForTimeout(200);
  hotId = await readHotTabId();
  assert(hotId === String(tabAId), `ArrowRight should cycle to tabA, got ${hotId}`);

  await viewer.keyboard.press("ArrowRight");
  await viewer.waitForTimeout(200);
  hotId = await readHotTabId();
  assert(hotId === String(tabBId), `ArrowRight should wrap back to tabB, got ${hotId}`);

  await viewer.keyboard.press("ArrowLeft");
  await viewer.waitForTimeout(200);
  hotId = await readHotTabId();
  assert(hotId === String(tabAId), `ArrowLeft should cycle back to tabA, got ${hotId}`);
  console.log("Cycle hotkeys (arrow keys): PASS");

  // --- Toolbar collapse toggle ---
  const toolbarHiddenBefore = await viewer.evaluate(() =>
    document.getElementById("toolbar").classList.contains("hidden")
  );
  assert(!toolbarHiddenBefore, "toolbar should be visible by default");
  await viewer.locator("#toolbar-toggle").click();
  await viewer.waitForTimeout(100);
  let toolbarHidden = await viewer.evaluate(() =>
    document.getElementById("toolbar").classList.contains("hidden")
  );
  assert(toolbarHidden, "clicking the toggle should hide the toolbar");
  await viewer.locator("#toolbar-toggle").click();
  await viewer.waitForTimeout(100);
  toolbarHidden = await viewer.evaluate(() => document.getElementById("toolbar").classList.contains("hidden"));
  assert(!toolbarHidden, "clicking the toggle again should show the toolbar");
  console.log("Toolbar collapse toggle: PASS");

  // --- Drag to reposition ---
  // Use real mouse events (not a stubbed rect mutation) so this exercises
  // the actual pointerdown/pointermove/pointerup handlers.
  const readRect = (id) =>
    viewer.evaluate((tid) => {
      const el = document.querySelector(`.tile[data-tab-id="${tid}"]`);
      return { left: parseFloat(el.style.left), top: parseFloat(el.style.top) };
    }, id);
  const hotBeforeDrag = await readHotTabId();
  const before = await readRect(tabAId);
  const box = await tileA.boundingBox();
  // Click somewhere safely inside the tile body (not the hover-revealed
  // bottom bar or the corner resize handle) — the vertical center, 40px
  // in from the left edge, comfortably clears both.
  const startX = box.x + 40;
  const startY = box.y + box.height / 2;
  await viewer.mouse.move(startX, startY);
  await viewer.mouse.down();
  await viewer.mouse.move(startX + 80, startY + 50, { steps: 8 });
  await viewer.mouse.up();
  await viewer.waitForTimeout(150);
  const after = await readRect(tabAId);
  assert(
    Math.abs(after.left - before.left - 80) < 2 && Math.abs(after.top - before.top - 50) < 2,
    `expected tile to move by (80,50), moved by (${after.left - before.left},${after.top - before.top})`
  );
  // A real drag (moved past the threshold) must not also flip audio focus.
  hotId = await readHotTabId();
  assert(hotId === hotBeforeDrag, "dragging a tile should not change which one is hot");
  console.log("Drag to reposition: PASS");

  // --- Resize via corner handle ---
  const readSize = (id) =>
    viewer.evaluate((tid) => {
      const el = document.querySelector(`.tile[data-tab-id="${tid}"]`);
      return { width: parseFloat(el.style.width), height: parseFloat(el.style.height) };
    }, id);
  const sizeBefore = await readSize(tabAId);
  const handleBox = await tileA.locator(".resize-handle").boundingBox();
  const hx = handleBox.x + handleBox.width / 2;
  const hy = handleBox.y + handleBox.height / 2;
  await viewer.mouse.move(hx, hy);
  await viewer.mouse.down();
  await viewer.mouse.move(hx + 60, hy + 40, { steps: 8 });
  await viewer.mouse.up();
  await viewer.waitForTimeout(150);
  const sizeAfter = await readSize(tabAId);
  assert(
    Math.abs(sizeAfter.width - sizeBefore.width - 60) < 2 && Math.abs(sizeAfter.height - sizeBefore.height - 40) < 2,
    `expected tile to grow by (60,40), grew by (${sizeAfter.width - sizeBefore.width},${sizeAfter.height - sizeBefore.height})`
  );
  // Resizing must not also start a drag (position should be unchanged) or
  // flip audio focus.
  const posAfterResize = await readRect(tabAId);
  assert(
    posAfterResize.left === after.left && posAfterResize.top === after.top,
    "resizing should not also move the tile"
  );
  hotId = await readHotTabId();
  assert(hotId === hotBeforeDrag, "resizing a tile should not change which one is hot");
  console.log("Resize via corner handle: PASS");

  // --- Stale-capture detection via a real tab navigation ---
  // This is a genuine end-to-end check, not a stub: navigating tabA for
  // real should make background.js's chrome.tabs.onUpdated listener fire
  // (changeInfo.url is only set on an actual navigation), which broadcasts
  // TAB_NAVIGATED, which the viewer should catch and mark that tile lost.
  await tabA.goto(`http://localhost:${PORT}/stream-b.html`);
  await viewer.waitForTimeout(500);
  const lostState = await viewer.evaluate((id) => {
    const tile = document.querySelector(`.tile[data-tab-id="${id}"]`);
    return {
      overlayVisible: !tile.querySelector(".connecting-overlay").classList.contains("hidden"),
      overlayText: tile.querySelector(".connecting-overlay").textContent,
      hasSrc: !!tile.querySelector("video").srcObject,
    };
  }, tabAId);
  assert(lostState.overlayVisible, "navigating the tracked tab should surface the connecting/lost overlay");
  assert(lostState.overlayText.includes("Capture lost"), `expected "Capture lost" text, got "${lostState.overlayText}"`);
  assert(!lostState.hasSrc, "video srcObject should be cleared once capture is marked lost");
  console.log("Stale-capture detection (real navigation): PASS");

  // --- Untracking pauses the source tab ---
  // Stopping capture restores the source tab's native audio — without an
  // explicit pause, untracking leaves it playing audibly in the background.
  await clearCalls();
  await tileA.hover();
  await tileA.locator(".remove-btn").click();
  await viewer.waitForTimeout(200);
  calls = await getCalls();
  assert(
    calls.some((c) => c.tabId === tabAId && c.shouldPlay === false),
    "untracking a tab should pause its source video"
  );
  const tileCountAfterRemove = await viewer.locator(".tile").count();
  assert(tileCountAfterRemove === 1, `expected 1 tile left after removing one, got ${tileCountAfterRemove}`);
  console.log("Untrack pauses source tab: PASS");

  const unexpectedErrors = errors.filter(
    (e) =>
      !e.includes("tabCapture failed") &&
      !e.includes("404 (Not Found)") &&
      !e.includes("live detection failed") && // same no-real-gesture limitation as tabCapture
      !e.includes("disablePiPOnTab failed") // ditto
  );
  if (unexpectedErrors.length > 0) {
    console.log("Unexpected console/page errors:");
    unexpectedErrors.forEach((e) => console.log(" ", e));
    throw new Error("unexpected errors present");
  }
  console.log("No unexpected console/page errors.");
  console.log(
    "(tabCapture permission errors above this line are expected — this test can't perform the real user gesture Chrome requires; see file header comment.)"
  );

  await context.close();
  server.close();
}

main().catch((err) => {
  console.error("SMOKE TEST FAILED:", err.message);
  process.exit(1);
});
