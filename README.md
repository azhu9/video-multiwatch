# Media Multiwatch

A Chrome extension for watching several video tabs at once on one freeform
canvas: drag tiles anywhere, resize them by their corner, and click one to
give it audio while the rest stay muted.

Works with any site that plays video in a standard page element — great for
keeping an eye on multiple livestreams, sports broadcasts, or any
multi-feed setup. (Note: DRM-protected services like Netflix, Disney+, or
Prime Video can't be captured — see [Known limitations](#known-limitations).)

## Features

- **Freeform canvas.** Drag any tile to reposition it, pull its corner to
  resize it — arrange tiles side by side, stacked, overlapping, however
  you like. Click a tile to give it audio; only one tile plays sound at a
  time.
- **Collapsible toolbar.** Hide the top bar to reclaim screen space; a
  small toggle button stays put so you can bring it back.
- **Hotkeys.** Press `1`-`9` to jump straight to a tracked tab, or
  `←`/`→` to cycle through them.
- **Smart pausing.** On-demand videos pause automatically when not in
  view (so you don't lose your place) and when you stop tracking a tab;
  live streams keep running in the background.
- **Adjustable thumbnail quality**, from lightest load to sharpest image.
- **Phone remote.** Click "📱 Phone remote" for a QR code; scan it to link
  your phone and tap a tile there to switch audio to it, without reaching
  for your keyboard/mouse.
- **No Picture-in-Picture surprises, no auto-discarded tabs.** Tracked
  tabs are kept alive and prevented from popping into PiP on their own.

## Installing it

This isn't yet on the Chrome Web Store — load it as an unpacked extension:

1. Open `chrome://extensions`, enable **Developer mode**.
2. **Load unpacked** → select this repo's folder.
3. Switch to a tab you want to track, then either click the Media
   Multiwatch toolbar icon or right-click the page and choose **"Track this
   tab in Media Multiwatch."** This opens the viewer and starts capturing it.
4. Drag tiles to arrange them, pull a corner to resize, and click one to
   give it audio.

## Known limitations

- **DRM-protected content can't be captured** — Netflix, Disney+, Hulu,
  Max, Prime Video, etc. This is a hard limit enforced by Chrome itself at
  the browser level, not something this extension can work around.
- No ad-break auto-detection or in-page ad blocking yet.
- Tracking is global, not scoped to one browser window.

## Development

See [`SPEC.md`](SPEC.md) for the architecture/feasibility writeup and
[`DEVELOPMENT.md`](DEVELOPMENT.md) for implementation notes, known
quirks, and the Chrome Web Store submission checklist. Tests:

```sh
npm install
npm test
```
