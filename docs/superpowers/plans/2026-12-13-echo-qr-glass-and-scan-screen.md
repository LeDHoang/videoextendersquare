# ECHO QR Glass + Scan Screen Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship the GLASS ECHO QR in the share dialog (and its PNG), and the option-2 VR scan screen (camera centre, blurred dimmed sides, no side copy).

**Architecture:** One util builds the GLASS SVG from the `qrcode` matrix; the share dialog shows it and rasterises it for DOWNLOAD PNG. The VR scan route paints a transparent body on the canvas panel; `webxr_vr.js` shows the camera on the centre mesh (existing) and a tiny blurred camera copy on a new side mesh behind it.

**Tech Stack:** React 18 + Vite, `qrcode`, plain-JS UMD canvas modules, three.js, node:test + vitest.

**Spec:** `docs/superpowers/specs/2026-12-13-echo-qr-glass-and-scan-screen-design.md`

## Global Constraints

- User-facing name: "ECHO QR". Header "SCAN ECHO QR"; chip "LOOKING FOR AN ECHO QR"; foreign code note "NOT AN ECHO QR".
- GLASS: error correction M; quiet zone 4 modules; centre hole 7 modules; module bevel square 0.92 with 0.14 cut; eye ring and core bevelled; ink `#101214`, red `#c2250e`, paper `#f4f1ea`.
- PNG: code only, 1024 px, paper background.
- Decode area unchanged (`AIM = 0.9` in `vr_qr_scan.js`).
- No commit trailers.

## Review Focus

- A long URL (pack link, longer host) still builds a code: version grows, hole stays 7 modules — test with a 120-char URL.
- Dark theme dialog: the code keeps its paper plate (never inverted) — asserted by the util test (paper rect present).
- Camera error in VR: body stays black (no stale camera on the side mesh) — side mesh hides with the centre mesh.
- Panel border: the body hole leaves the panel's outer border drawn — hole is inset.
- Scan opened in the flat workbench (no meshes): canvas draws centre + blurred sides itself — covered by the canvas test.

---

### Task 1: GLASS SVG + PNG util

**Files:** Create `web/src/utils/echoQr.js`; Test `web/src/utils/echoQr.test.js`

**Interfaces — Produces:**
- `echoQrSvg(text: string): string` — SVG markup, viewBox `0 0 S S`, S = modules + 8.
- `echoQrPng(text: string, size = 1024): Promise<string>` — PNG data URL (browser only).

- [ ] Test: for `https://sit.echomultiverse.com/reels/<uuid>` viewBox is `0 0 45 45`; contains a `#f4f1ea` background rect, 3 `#c2250e` eye cores, one `<image` (the Echo mark); for a 120-char URL it still returns an SVG with a larger viewBox.
- [ ] Implement (geometry as in the spec; logo from `components/icons/svg/echo-glass.svg?raw` as a data URI). Run vitest: pass.

### Task 2: Share dialog uses GLASS

**Files:** Modify `web/src/components/messaging/ReelShareDialog.jsx`, `ReelShareDialog.test.jsx`, `web/src/styles/global.css` (`.sx-share-qr`)

- [ ] Test: mock `../../utils/echoQr.js`; the QR img has alt "ECHO QR for this reel", src starting `data:image/svg+xml`; DOWNLOAD PNG href is the mocked PNG; caption "ECHO QR".
- [ ] Implement; drop the `qrcode` import from the dialog. Run vitest: pass.

### Task 3: Scan screen canvas (option 2)

**Files:** Modify `ui/assets/vr_shell_canvas.js`, `ui/assets/vr_shell.js`, `web/tests/vr-shell-canvas.test.js`, `web/tests/vr-shell-state.test.js`

**Interfaces — Produces:** exported `SCAN_BODY = { x: 3, y: HEADER_H, w: MAIN_W - 6, h: MAIN_H - HEADER_H - 3 }`; `SCAN_BOX` = 4:3 at `SCAN_BODY.h`, centred.

- [ ] Tests: with `scanHole` the whole `SCAN_BODY` is cleared and no drawImage; without it, drawImage of the frame into `SCAN_BOX` plus a blurred side draw over `SCAN_BODY`; texts include "LOOKING FOR AN ECHO QR" and title "SCAN ECHO QR"; no "REEL OR PACK" text; foreign code note "NOT AN ECHO QR".
- [ ] Implement; run node tests: pass.

### Task 4: VR side mesh

**Files:** Modify `ui/assets/webxr_vr.js`

- [ ] Factor the bent-rect geometry out of `ensureShellScanMesh` into `shellBentRect(sc, rect)`; add the side mesh over `SCAN_BODY` (renderOrder 5.8, colour 0x737373), map = `CanvasTexture` of a 48x36 canvas redrawn from the camera every 125 ms, cover-cropped to the body aspect; shown and hidden with the centre mesh; disposed with it.
- [ ] Verify on Quest: screenshot shows centre camera + blurred sides; `qrperf3.js` drops at today's level; a GLASS code decodes.

### Task 5: Check and commit

- [ ] jsQR reads the PNG at 70–130 px (review page harness). Full node + vitest + build pass. Remove `web/public/__qr-mockup`. Commit.
