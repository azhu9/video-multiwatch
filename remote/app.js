// Phone-side half of the Media Multiwatch remote. Loaded by scanning a QR
// code shown in the extension's viewer tab, which encodes this page's own
// URL plus ?peer=<desktop's PeerJS id>. Connects back to that desktop over
// a WebRTC data channel (PeerJS, signaled through its free public broker —
// see the extension's DEVELOPMENT.md for the full picture) and renders one
// button per tracked tab, sent down by the desktop as {type:"tabs", tabs}.
// Tapping a tile just sends {type:"switchHot", slot} back; the desktop
// decides what that means.

const statusEl = document.getElementById("status");
const tilesEl = document.getElementById("tiles");
const errorEl = document.getElementById("error");

function showError(message) {
  errorEl.textContent = message;
  errorEl.classList.remove("hidden");
}

const targetPeerId = new URLSearchParams(location.search).get("peer");
if (!targetPeerId) {
  statusEl.textContent = "No pairing code in this link.";
  showError("Open this page by scanning the QR code shown in Media Multiwatch, not by typing the URL directly.");
} else {
  statusEl.textContent = "Connecting…";
  const peer = new Peer();
  let conn = null;

  function renderTiles(tabs) {
    tilesEl.innerHTML = "";
    for (const tab of tabs) {
      const li = document.createElement("li");
      const btn = document.createElement("button");
      btn.className = tab.hot ? "hot" : "";
      btn.disabled = !tab.connected;

      const slot = document.createElement("span");
      slot.className = "slot";
      slot.textContent = String(tab.slot);

      const title = document.createElement("span");
      title.className = "title";
      title.textContent = tab.title;

      btn.append(slot, title);
      if (tab.hot) {
        const badge = document.createElement("span");
        badge.className = "hot-badge";
        badge.textContent = "\u266a"; // ♪
        btn.append(badge);
      }

      btn.addEventListener("click", () => {
        if (conn?.open) conn.send({ type: "switchHot", slot: tab.slot });
      });

      li.appendChild(btn);
      tilesEl.appendChild(li);
    }
  }

  peer.on("open", () => {
    conn = peer.connect(targetPeerId);
    conn.on("open", () => {
      statusEl.textContent = "Connected. Tap a tile to switch audio to it.";
    });
    conn.on("data", (msg) => {
      if (msg?.type === "tabs") renderTiles(msg.tabs);
    });
    conn.on("close", () => {
      statusEl.textContent = "Disconnected from Media Multiwatch. Reopen this link to reconnect.";
      tilesEl.innerHTML = "";
    });
    conn.on("error", (err) => {
      console.error("Remote connection error", err);
      showError("Couldn't connect — make sure Media Multiwatch's pairing panel is still open on the desktop.");
    });
  });
  peer.on("error", (err) => {
    console.error("Remote peer error", err);
    showError("Couldn't connect — check your internet connection and try again.");
  });
}
