/**
 * ECHO WebXR VR Module for Reels — v8.10 (Pure Three.js Engine with Path A Curvature)
 *
 * Fully overhauled using Three.js (r188) scene graph, THREE.OrbitControls,
 * and decoupled 2D In-VR UI Canvas (window.VRUICanvas).
 */
window.WebXRVR = window.WebXRVR || (function () {
  'use strict';

  const VR_VERSION = 'v8.31-20261120-vr-screen-aspect';
  console.log('[WebXRVR] Module loaded:', VR_VERSION);

  // ─── Constants & Configuration ──────────────────────────────────────
  // Edge of the square mono video proxy. ?vrtexcap=3840 A/B tests a 4K
  // proxy (docs/vr-playback-review.md); the default stays 2048 until measured.
  const VR_TEX_CAP = 2048;
  const VR_TEX_CAP_OPTIONS = [2048, 3840];
  // Per-eye edge of the stereo proxy (docs/stereo-3d-reels.md): SBS sources
  // blit into a 2E x E canvas, top-bottom into E x 2E. ?vrstereoeye=1536 A/B.
  const VR_STEREO_EYE_CAP = 2048;
  const EARTH_RADIUS = 0.676;
  const EARTH_MAP_W = 4096;
  const EARTH_MAP_H = 2048;
  // Canvas-space constants below were tuned at 2048 px wide; scale them so the
  // 4K map keeps the same on-globe line weights and halo sizes.
  const EARTH_MAP_SCALE = EARTH_MAP_W / 2048;
  const EARTH_PIN_CAP = 64;
  // Earth zoom map (docs/earth-zoom-map-plan.md Z1): globe scale 1 = full
  // globe … EARTH_ZOOM_MAX ≈ street band. Taps below the city band zoom
  // (Snap pinch equivalent); taps at/above it select the feed. Grip+stickY
  // (XR) and the wheel (preview) zoom continuously, exponentially.
  // Z2 mapping: tileZ = log2(S) + 3.3 keeps ~4.6 tiles across the screen
  // footprint at the 1.15 m comfort distance at every scale (verified:
  // bounded 7×7 visible sets from country S=4 to street S=16384/z17).
  const EARTH_ZOOM_MAX = 16384;
  const EARTH_ZOOM_CITY = 8;
  const EARTH_ZOOM_STEP = 2.6;
  const EARTH_ZOOM_ANIM_MS = 450;
  const EARTH_ZOOM_SURFACE_DIST = 1.15; // m — focused surface point keeps this head distance
  // Base photo tried in order: Vite-served public asset (dev) then the
  // backend route (production/Quest). Procedural fallback covers failure.
  const EARTH_TEXTURE_URLS = [
    '/assets/earth-natural-4096x2048.jpg',
    '/assets/earth-natural-1024x512.jpg',
    '/api/reels/earth-texture',
  ];
  const ARC_ANGLE = 0.65; // ~37.24 deg
  const SPHERE_RADIUS = 1 / ARC_ANGLE; // ~1.5385m
  // Non-square screens: the long edge stays within this angle of the eye
  // (default size and distance) by bending the long axis less.
  const LONG_EDGE_MAX_DEG = 60;
  // DOME: the sphere is centred on the eye (radius = eye distance) and the
  // short edge keeps the flat screen's angle from the eye. Past this
  // half-angle (large screens / near distances) the bend stops growing and
  // the centre moves behind the eye instead (corners reach √2× this).
  const DOME_MAX_HALF_DEG = 50;
  // Locked mode follows lazily: the screen holds still while the gaze stays
  // within this fraction of its angular half-extent and drags only past it.
  // 0 is the old hard lock (the screen copies the head pose every frame).
  const LAZY_FOLLOW_EDGE = 1;

  // ─── State ──────────────────────────────────────────────────────────
  let videoElement = null;
  let callbacks = {};
  let xrSession = null;
  // exitVR() in flight: { promise, settle }. Settled by the session 'end'
  // handler (after engine teardown and onExitVR), or by the timeout.
  let xrExit = null;
  const XR_EXIT_TIMEOUT_MS = 1500;
  let xrRefSpace = null;
  let previewRunning = false;
  let previewAnimId = null;
  let previewCanvas = null;
  let previewCameraMode = 'headset'; // 'headset' | 'orbit'
  // Desktop preview only (startPreview {hiFi:true}): MSAA + mipmapped panels.
  // XR sessions never set it, so the headset keeps the legacy sampling.
  let previewHiFi = false;
  let sceneMode = 'reels'; // 'reels' | 'earth'
  let curvatureMode = 1; // 1: DOME, 2: SQ CURVE, 0: FLAT
  // Applied screen shape (width/height of one eye); 1 = the square screen.
  let screenAspect = 1;
  // How much further the applied screen's edges bulge toward the eye than
  // the square screen's (local z, short-side 2.4 units).
  let screenBulgeExtra = 0;
  // Eye distance the dome is built for, in screen-local units (local scale
  // = screenScale / 2.4). Starts at the default size and distance.
  let domeEyeLocal = 2.24 / (4.0 / 2.4);
  let domeEyeWorld = 2.24;
  let domePosRef = null;
  let isCurved = true;
  let stereoMode = false;
  let lockToViewer = false;
  // Follows the setting while the page is open. The preview's own switch wins until the setting next changes.
  const reducedMotionQuery = typeof window !== 'undefined' && window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;
  let reducedMotion = !!(reducedMotionQuery && reducedMotionQuery.matches);
  if (reducedMotionQuery && reducedMotionQuery.addEventListener) {
    reducedMotionQuery.addEventListener('change', (event) => setReducedMotion(event.matches));
  }

  // ─── Screen transform (v8.3 lock-to-viewer + PlayVR scale/distance) ──
  // Upstream v5.2 screen state verbatim, plus the v8.3 screenDistance control
  // (grip + stick X): locked pose = head-forward × screenDistance.
  const DEFAULT_POS = { x: 0, y: 1.52, z: -2.24 };
  const DEFAULT_SCALE = 4.0;
  const MIN_SCALE = 1.0;
  const MAX_SCALE = 10.0;
  const SCALE_SPEED = 0.04;
  const SCREEN_CENTER_Y = 1.52; // used by the locked-mode dock anchor
  const MIN_DIST = 1.2;
  const MAX_DIST = 6.0;
  const DIST_SPEED = 0.03;
  const FLICK_THRESHOLD = 0.5;
  const FLICK_RESET = 0.3;
  const VR_UI_MIN_INTERVAL = 100; // ms between UI texture re-renders
  const CONTROLS_AUTO_HIDE_MS = 5000;
  // Side-panel layout (upstream factors): side gap from the screen edge and
  // the slight forward (viewer-side) offset, in screen-local meters.
  const PANEL_SIDE_GAP = 1;
  const PANEL_FWD_OFFSET = 0.3;
  const CPANEL_SCALE_FACTOR = 0.432;
  const GUIDE_SCALE_FACTOR = 0.314;
  // The guide is narrower than the comments panel, so at the shared side gap
  // its outer edge stopped short of the comments panel's. Pushing its centre
  // offset from the screen centre out by 15% lines the two outer edges up.
  const GUIDE_OFFSET_FACTOR = 1.15;

  // v8.4 video upload path A/B: 'subimage' (three same-size updates, default)
  // vs 'respec' (force full texImage2D re-spec per upload, legacy behavior).
  let videoUploadMode = 'subimage';

  // v8.5 on-device bisection flags (URL query, read once in init()):
  // ?lock=0 (no face-following — pre-lock builds), ?overlay=0, ?guide=0,
  // ?glow=0 (+ ?vrTexMode=respec). Each flag removes exactly one v8.3+
  // addition so the black-square source can be isolated in-headset.
  // v8.6 additions: ?dockfreeze=1 (paint the dock once, then freeze its
  // texture re-uploads — isolates dock/panel sub-image tears), ?glowprobe=0
  // (keep the glow mesh, kill the getImageData readback sync).
  // v8.13 additions: ?vrtex=video (bind a direct THREE.VideoTexture of the
  // video element to the screen instead of the canvas-proxy blit + re-upload
  // — the path other Quest video sites use; §3.7 A/B verdict).
  // v8.14 additions: ?xrminimal=1 (request the minimal session options the
  // three.js webxr_vr_video standard uses — local-floor/local only, no
  // bounded-floor/hand-tracking/dom-overlay, antialias/alpha off. The AB
  // page (§3.8, flash-free) differs from the engine only by these + UI
  // meshes; Godot's 2024 Quest black-void regression was triggered by
  // bounded-floor in session options).
  // v8.15: the minimal session request is the DEFAULT (§3.10 verdict — the
  // xrminimal session fixed the flashes; the engine never consumes hand
  // joints, bounds geometry, or the overlay layer except the VR keyboard
  // path, which degrades to a dock notification). ?xrfull=1 restores the
  // legacy request.
  // v8.17: the full xrminimal stack is the default — the v8.15 split (minimal
  // session, legacy AA-on renderer) flashed identically to pre-fix, while the
  // proven-clean xrminimal run had minimal session AND antialias/alpha off.
  // three (still in r188) forces alpha:true on the XR layer regardless, so antialias
  // (MSAA resolve on the XR layer) is the isolated variable. ?xrfull=1
  // restores the entire legacy stack (session + renderer).
  // v8.24: the direct VideoTexture is the default in the preview AND the XR
  // loop (before, the XR loop ignored ?vrtex=video and always used the 2048²
  // canvas proxy, halving 3840² masters and capping uploads at 30/s).
  // ?vrtex=canvas restores the canvas proxy. ?vrfov=<0..1> sets XR fixed
  // foveation before the session starts. The default is 0 (off): three's
  // default of 1 (maximum) renders the periphery of a Dome-filled view at
  // reduced resolution, and the Quest 3S A/B showed no frame-pacing cost for
  // 0 with the GPU ~23% busy (docs/vr-playback-reverse-engineering.md §5).
  // v8.26: ?vrfbs=<0.5..2> sets the XR framebuffer scale before the session
  // starts. The default is 1.5: at 1 the eye buffer (1680×1760) is below the
  // 3S panel (~1832×1920 per eye); the 3S clamps the layer at 1.5 (2520×2640
  // per eye). Pacing matched 1 and GPU went from ~21% to ~28% busy.
  const debugFlags = {
    lock: true, overlay: true, guide: true, glow: true,
    dockfreeze: false, glowprobe: true, domoverlay: true, vrtex: true,
    fov: 0,          // XR fixed foveation (?vrfov=0..1); 0 = off
    fbs: 1.25,       // XR framebuffer scale factor (?vrfbs=0.5..2); 1 = native
    xrminimal: false, xrfull: false, earthmap: true, earthstyle: 'holo',
    topdown: true,   // zoomed view faces the focus head-on (?topdown=0 → legacy tilted table)
    stereoEye: VR_STEREO_EYE_CAP, // per-eye stereo proxy edge (?vrstereoeye=1536)
    texCap: VR_TEX_CAP, // mono video proxy edge (?vrtexcap=2048|3840); read once, before the proxy exists
    xrdiag: false,   // XR frame telemetry POST to /api/reels/diag — opt-in only (?xrdiag=1); off by default so nothing leaves the headset
    vrshell: true,   // in-VR site shell (?vrshell=0 → in-VR navigation leaves XR, pre-shell behaviour)
  };
  // Full legacy stack iff explicitly requested (?xrfull=1) and not overridden
  // by explicit minimal (?xrminimal=1). Everything else runs the minimal
  // stack that proved flash-free on-device.
  function useFullStack() { return debugFlags.xrfull && !debugFlags.xrminimal; }
  function readDebugFlags() {
    try {
      const q = (typeof location !== 'undefined' && location.search) || '';
      const has = (k, v) => new RegExp('(?:\\?|&)' + k + '=' + v + '(?:&|$)').test(q);
      if (has('lock', '0')) debugFlags.lock = false;
      if (has('overlay', '0')) debugFlags.overlay = false;
      if (has('guide', '0')) debugFlags.guide = false;
      if (has('glow', '0')) debugFlags.glow = false;
      if (has('dockfreeze', '1')) debugFlags.dockfreeze = true;
      if (has('glowprobe', '0')) debugFlags.glowprobe = false;
      if (has('domoverlay', '0')) debugFlags.domoverlay = false;
      if (has('vrtex', 'video')) debugFlags.vrtex = true;
      if (has('vrtex', 'canvas')) debugFlags.vrtex = false;
      const fov = q.match(/(?:\?|&)vrfov=([0-9.]+)(?:&|$)/);
      if (fov && Number.isFinite(Number(fov[1]))) debugFlags.fov = Math.max(0, Math.min(1, Number(fov[1])));
      const fbs = q.match(/(?:\?|&)vrfbs=([0-9.]+)(?:&|$)/);
      if (fbs && Number(fbs[1]) > 0) debugFlags.fbs = Math.max(0.5, Math.min(2, Number(fbs[1])));
      if (has('xrminimal', '1')) debugFlags.xrminimal = true;
      if (has('xrfull', '1')) debugFlags.xrfull = true;
      if (has('earthmap', '0')) debugFlags.earthmap = false;
      if (has('earthstyle', 'raw')) debugFlags.earthstyle = 'raw';
      if (has('topdown', '1')) debugFlags.topdown = true;
      if (has('topdown', '0')) debugFlags.topdown = false;
      if (has('xrdiag', '1')) debugFlags.xrdiag = true;
      if (has('vrshell', '0')) debugFlags.vrshell = false;
      const eye = q.match(/(?:\?|&)vrstereoeye=(\d+)(?:&|$)/);
      if (eye) debugFlags.stereoEye = Math.max(256, Math.min(VR_STEREO_EYE_CAP, Number(eye[1]) || VR_STEREO_EYE_CAP));
      const texCap = q.match(/(?:\?|&)vrtexcap=(\d+)(?:&|$)/);
      if (texCap && VR_TEX_CAP_OPTIONS.includes(Number(texCap[1]))) debugFlags.texCap = Number(texCap[1]);
    } catch (e) {}
  }
  // Face-following applies only when locked AND not bisected off.
  function lockApplies() { return lockToViewer && debugFlags.lock; }
  let screenPos = { x: DEFAULT_POS.x, y: DEFAULT_POS.y, z: DEFAULT_POS.z };
  let screenQuat = null; // THREE.Quaternion once Three loads (identity until then)
  let screenScale = DEFAULT_SCALE;
  let screenDistance = -DEFAULT_POS.z; // 2.24
  let followAngles = null; // lazy-follow { yaw, pitch } of the locked screen; null snaps to the gaze
  let isInitialPoseSet = false;
  let controlsVisible = true;
  // B hid the dock during this pause: the paused-reel reveal leaves it down.
  let controlsHiddenByB = false;

  // 6DOF Grab state (upstream DeoVR / Skybox style)
  let isGrabbing = false;
  let grabControllerIdx = -1;
  let grabRelPos = null;
  let grabRelQuat = null;

  // Preview camera state (restored custom drag-look; OrbitControls only in orbit mode)
  let previewYaw = 0;
  let previewPitch = 0;
  let previewOrbitYaw = 0;
  let previewOrbitPitch = -0.08;
  let previewOrbitDistance = 4.8;
  let previewPointer = null;
  let previewListeners = null;
  let previewResizeHandler = null;

  // Earth Mode State
  let earthCenter = { x: 0, y: 1.12, z: -1.3 };
  let earthYaw = 0;
  let earthPitch = 0;
  // v2 pose is quaternion-first. yaw/pitch remain as compatibility telemetry
  // and for the globe-scale legacy drag path.
  let earthQuat = { x: 0, y: 0, z: 0, w: 1 };
  let earthNorthUp = false;
  // Zoomed top-down pose is owned by earthQuat itself (drag, stick, tracking
  // all turn it by minimal rotations). Yaw/pitch cannot express it: facing a
  // high-latitude focus with yaw+pitch alone forces north-up, which spins the
  // whole map around the pole as the focus passes near it. earthRoll carries
  // the leftover twist when the pose is handed back to yaw/pitch (zoom out,
  // tap-zoom) and eases to zero there.
  let earthPoseQuat = false;
  let earthRoll = 0;
  // True while earthRoll is the twist of a viewer-axis tilt (tiltEarthViewer):
  // it is part of the globe-scale pose and is not eased out until a zoom or
  // reset hands the pose back (releaseEarthPose clears it).
  let earthRollHeld = false;
  // Step 6.2 gaze accompaniment: soft-spring yaw the street preview panel
  // follows when the head turns, so the reel preview stays in the binocular
  // field without rigid HUD head-locking (critically-damped spring, ±15°).
  let earthPreviewYawOffset = 0;
  let earthPreviewYawVelocity = 0;
  let earthPreviewYawAnchor = null;
  let earthPreviewYawLastTime = -1;
  // Head forward azimuth for the preview accompaniment spring. Desktop
  // preview cameras expose getWorldDirection; the mocked camera in node
  // tests may not — fall back to facing -Z (yaw 0) so math stays testable.
  function headYawAngle() {
    try {
      if (camera && camera.getWorldDirection) {
        const dir = camera.getWorldDirection(new THREE.Vector3());
        if (dir && Number.isFinite(dir.x) && Number.isFinite(dir.z)) {
          return Math.atan2(dir.x, -dir.z);
        }
      }
    } catch (e) {}
    return 0;
  }
  // One critically-damped spring step (stiffness 90, damping 2*sqrt(90)).
  // Pure function of (headYaw, time) + module spring state; clamped to
  // ±15° (Math.PI/12) so the panel stays surface-anchored. Returns the new
  // offset. reducedMotion freezes the panel (offset 0, velocity 0).
  function stepEarthPreviewYaw(headYaw, time) {
    try {
      const now = Number(time);
      const last = Number(earthPreviewYawLastTime);
      const dt = (Number.isFinite(now) && Number.isFinite(last) && last >= 0)
        ? Math.max(1 / 240, Math.min(0.1, (now - last) / 1000))
        : 1 / 60;
      earthPreviewYawLastTime = Number.isFinite(now) ? now : last;
      const yaw = Number(headYaw);
      if (!Number.isFinite(yaw)) return earthPreviewYawOffset;
      if (earthPreviewYawAnchor === null || !Number.isFinite(earthPreviewYawAnchor)) {
        earthPreviewYawAnchor = yaw;
      }
      let err = yaw - earthPreviewYawAnchor - earthPreviewYawOffset;
      err = ((err + Math.PI * 3) % (Math.PI * 2)) - Math.PI;
      if (reducedMotion) {
        earthPreviewYawOffset = 0;
        earthPreviewYawVelocity = 0;
        return 0;
      }
      const stiffness = 90, damping = 2 * Math.sqrt(90);
      earthPreviewYawVelocity += ((stiffness * err) - damping * earthPreviewYawVelocity) * dt;
      earthPreviewYawOffset = Math.max(-Math.PI / 12, Math.min(Math.PI / 12,
        earthPreviewYawOffset + earthPreviewYawVelocity * dt));
      return earthPreviewYawOffset;
    } catch (e) { return earthPreviewYawOffset; }
  }
  function resetEarthPreviewYaw(anchor) {
    earthPreviewYawOffset = 0;
    earthPreviewYawVelocity = 0;
    earthPreviewYawLastTime = -1;
    earthPreviewYawAnchor = (anchor !== undefined) ? anchor : null;
  }
  let earthDragging = false;
  // Hold-to-engage drag machine (upstream parity): single-axis lock, tap
  // chord, flick chord. Pitch factor is upstream-verbatim; yaw is reduced
  // per owner request.
  let earthDragLastDir = null;
  let earthDragStartDir = null;
  let earthDragMoved = false;
  let earthDragEngaged = false;
  let earthDragCumX = 0;
  let earthDragCumY = 0;
  let earthDragAxis = null;
  let earthDragTurn = { yaw: 0, tilt: 0 }; // this drag's turn so far (fling trail)
  let earthDragStill = null; // { dir, t }: world hit direction where the pointer last moved
  let earthPressTime = 0;
  let earthPressZone = -1;
  let earthDragSource = null;
  let earthResumePlayback = false;
  let earthLocations = [];
  let earthHoveredIndex = -1;
  let earthPreviewLocationIndex = -1;
  let earthPreviewHoverRegion = ''; // location-card button under the pointer
  let earthLabelHoverRegion = '';   // WORLD › location panel button under the pointer
  let earthRecentHover = { index: -1, at: -1e9 }; // last zone the ray was on (panel reach grace)
  // WORLD › location panel: 640×148 logical (2× canvas), 0.86 m wide.
  // (RESET ROTATION moved to the Earth dock, 2026-12-15.)
  const EARTH_LABEL_LOGICAL_W = 640;
  const EARTH_LABEL_LOGICAL_H = 148;
  const EARTH_LABEL_HALF_W = 0.43;
  const EARTH_LABEL_HALF_H = 0.86 * EARTH_LABEL_LOGICAL_H / EARTH_LABEL_LOGICAL_W / 2;
  const EARTH_PANEL_HOVER_GRACE_MS = 1200;
  let earthFaceAnim = null;         // RESET ROTATION slerp { t0, dur, fromQ, toQ, fromN, toN, lat, lon }
  let earthPreviewStatus = 'idle';
  let earthPreviewItems = [];
  let earthPreviewIndex = 0;
  let earthPreviewVideo = null;
  let activeRayInputSource = null; // XRInputSource driving the laser (haptics)
  let earthPreviewTimer = null;
  let earthPreviewGeneration = 0;
  let earthSelectedIndex = -1;
  let earthSelectionGeneration = 0;
  let earthLastFrameTime = -1;
  let earthResourcesReady = false;
  // Earth zoom map state machine (Z1). earthZoom is the live eased scale;
  // earthZoomTarget is where stick/wheel/dock input is steering. Focus +
  // anchor pin one lat/lon's surface point to a fixed world spot while
  // zoomed (the world comes to the user, never the reverse).
  let earthZoom = 1;
  let earthZoomTarget = 1;
  let earthFocus = null;
  let earthZoomAnchor = null;
  let earthZoomAnim = null;
  let earthZoomApplied = -1;
  let earthZoomFrameTime = null;
  let _earthWarpReleased = true; // zoom-out warp-frame release latch (per crossing)
  let earthTileGeometryKey = '';
  let earthLabelDetail = '';
  let earthLabelTitle = '';
  // Zoomed Earth view (default; ?topdown=0 restores the legacy tilted table).
  // The instant the map is zoomed past the globe, the focused point's normal is
  // held on the line to the viewer's head (zero obliquity, Google-Maps style)
  // and a drag turns the WORLD under that fixed viewing spot — the same
  // grab-the-planet feel as the full-globe view — instead of sliding the
  // sphere around the room. The globe centre stays put; only the pose changes.
  // Bearing (north-up) is NOT corrected here: yaw+pitch facing leaves some map
  // rotation; the dock RESET ROTATION button supplies the roll DOF.
  const EARTH_TOPDOWN_MIN_ZOOM = 1.001; // any zoom past the full globe
  const EARTH_TOPDOWN_MAX_PITCH = 2.9; // relaxed clamp so polar foci still face exactly
  let earthTopdownGrab = null; // { geo, point } the pressed spot while a zoomed drag turns the world
  let earthGrabGeo = null;
  let earthGrabAnchor = null;
  let earthPointerZoom = null;
  // Grip grab of an Earth panel (dock + nav, location label, place card): the
  // panel rides the laser at its grab distance and stays where it is let go
  // until Earth closes. earthPanelGrab = { key, dist, off }.
  let earthPanelGrab = null;
  let earthPanelPins = {};
  function earthTopdownActive() {
    return !!debugFlags.topdown && sceneMode === 'earth' &&
      !!earthFocus && earthZoomTarget >= EARTH_TOPDOWN_MIN_ZOOM;
  }
  function earthTopdownWillBeActive(toZoom) {
    return !!debugFlags.topdown && sceneMode === 'earth' &&
      clampEarthZoom(toZoom) >= EARTH_TOPDOWN_MIN_ZOOM;
  }
  // Live view direction the focus normal must match: surface→head. Null
  // when there is nothing to align (no focus/anchor yet).
  function earthTopdownViewDir() {
    if (!earthFocus || !earthZoomAnchor) return null;
    const head = getHeadPosition();
    const dx = head.x - earthZoomAnchor.x;
    const dy = head.y - earthZoomAnchor.y;
    const dz = head.z - earthZoomAnchor.z;
    const len = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1;
    return { x: dx / len, y: dy / len, z: dz / len };
  }
  // Z3 clustering state (docs/earth-zoom-map-plan.md §8): the activity fetch
  // follows the slippy tile band so heat resolves finer as the viewer zooms.
  let earthActivityZoom = null;      // zoom param of the last successful fetch
  let earthActivityRefetchTimer = null;
  let earthHeatGroup = null;         // heat sprite overlay (above the tiles)
  let earthHeatSprites = [];         // [{ mesh, material, location, baseScale }]
  let earthHeatTexture = null;       // shared radial-gradient alpha sprite
  // Z2 slippy tile layer state (docs/earth-zoom-map-plan.md §7).
  let earthTileGroup = null;   // child of earthMesh: inherits yaw/pitch + zoom scale
  let earthTiles = new Map();  // 'z/x/y' → { mesh, material, texture, state, lastUse }
  let earthTileQueue = [];     // [{key, z, x, y, dist}] pending fetch, center-sorted
  let earthTileInFlight = 0;
  let earthTileZ = -1;         // tile band currently materialized (-1 = none)
  let earthTileCenterKey = ''; // center tile of the last maintenance run
  let earthTileLastMaintain = -1;
  let earthTileAvailable = true; // false → crossfade never engages (offline/flag)
  let earthTileLabelsAvailable = true; // false → skip requesting labels layer (the host says there is none, or one failed)
  let earthTileFailures = 0;
  let earthTileBaseFade = -1;  // last opacity pushed to the base globe material
  let earthTileClock = -1;     // high-water frame time (probe scheduling)
  let earthTileProbeAt = -1;   // degraded-mode re-arm deadline (frame clock)
  let earthTilePausedUntil = -1; // partial-outage fetch pause deadline (frame clock)
  let earthTileLoadRatio = 1;  // ready / (ready + pending); 1 = nothing waited on
  let earthTilePrefetch = new Map(); // 'z/x/y' → { z, x, y, state: 'loading'|'ready', img } next-band warm cache
  let earthTileGeneration = 0;
  let earthAtmosphereMesh = null;
  let earthTileLodLevels = [];

  // Map bearing as the viewer sees it: the clockwise angle (rad) from screen-up
  // to geographic north, measured in the plane perpendicular to the line of
  // sight (head → focus anchor). 0 means the map is north-up on screen — which is
  // exactly what RESET ROTATION restores, whatever the table tilt does to the world-
  // space north vector. North at the focus is unchanged by the radial warp, so
  // the focus tangent rotated by the live pose is exact.
  function earthViewBasis() {
    const head = getHeadPosition();
    const anchor = earthZoomAnchor || earthLiveCenter();
    let fx = anchor.x - head.x, fy = anchor.y - head.y, fz = anchor.z - head.z;
    const fl = Math.hypot(fx, fy, fz) || 1;
    fx /= fl; fy /= fl; fz /= fl;
    let rx = -fz, rz = fx;
    const rl = Math.hypot(rx, rz);
    if (rl < 1e-6) { rx = 1; rz = 0; } else { rx /= rl; rz /= rl; }
    // up = right × forward
    const ux = 0 * fz - rz * fy, uy = rz * fx - rx * fz, uz = rx * fy - 0 * fx;
    return { f: { x: fx, y: fy, z: fz }, r: { x: rx, y: 0, z: rz }, u: { x: ux, y: uy, z: uz } };
  }
  function earthMapBearing() {
    try {
      if (!earthFocus) return 0;
      const b = earthGeographicBasis(earthFocus.lat, earthFocus.lon);
      const n = qRotate(earthQuat, b.north);
      const v = earthViewBasis();
      const nr = n.x * v.r.x + n.y * v.r.y + n.z * v.r.z;
      const nu = n.x * v.u.x + n.y * v.u.y + n.z * v.u.z;
      if (Math.hypot(nr, nu) < 1e-6) return 0;
      return Math.atan2(nr, nu);
    } catch (e) { return 0; }
  }
  // Notification State
  let notificationText = '';
  let notificationUntil = 0;

  // Input & Hover State
  let hoveredButton = -1;
  let pressedButton = -1;
  let lastControlsCanvasX = 0;
  let lastControlsCanvasY = 0;
  let lastCommentsCanvasX = 0;
  let lastCommentsCanvasY = 0;
  let cPanelTab = 'all';
  let cPanelScrollY = 0;
  let cPanelMaxScroll = 0;
  let cPanelHover = '';
  let cPanelHighlightId = null;
  let cPanelHighlightTimer = null;
  let cPanelDrag = false;
  let cPanelDragStartCanvasY = 0;
  let cPanelDragStartScroll = 0;
  let cPanelDragMoved = false;
  let commentsPanelVisible = false;
  // Controller guide panel: hidden until the dock's help pill opens it.
  let guidePanelVisible = false;
  // Dock screen picker (viewer screen override) and the post it opened on.
  let screenPickerOpen = false;
  let screenPickerIdx = -1;
  // XR gamepad edge-trigger bookkeeping (upstream processInput state)
  let prevBtnState = { rightA: false, rightB: false };
  let flickedX = false;
  let flickedY = false;
  // Stick held on an open card list (pack queue): next repeat step time, ms.
  let cardScrollRepeatAt = 0;
  // Preview wheel travel not yet spent on card list steps.
  let cardWheelCarry = 0;
  // Controls auto-hide (upstream: dock hides 5s after last interaction
  // while playing; B / tap / pause reveals it again).
  let controlsAutoHideTimer = null;
  // In-screen popup comment overlay state
  let overlayRegions = [];
  let overlayHoverId = null;
  let overlayHasPopups = false;
  let lastOverlayUploadT = -1;
  let lastOverlayKey = '';
  // Key of the last dock paint; an unchanged key skips the repaint and upload.
  let lastDockKey = '';
  // The seek thumb is kept out of that key: playback alone repaints it at
  // most every VR_DOCK_SEEK_MIN_MS; seeks and every other change repaint at once.
  let lastDockSeek = 0;
  let lastDockPaintTime = 0;
  let lastDockPaintMs = 0;
  const VR_DOCK_SEEK_MIN_MS = 250;
  // Key of the last comments-panel paint; an unchanged key skips the repaint
  // and the re-upload of its 1120×1840 mipmapped texture (Bug 9: doing both
  // on every UI tick cost 7–8 fps on a Quest 3S).
  let lastCommentsPanelKey = '';
  // Guide panel upload-once state
  let vrGuideUploaded = false;
  // Canvases wait (at most 3 s) for the paper fonts; see initThreeScene.
  let fontsSettled = false;
  let fontGateStarted = false;
  // Follows <html data-theme> while the renderer runs.
  let themeObserver = null;
  let langFontsListening = false;
  // ?dockfreeze=1 painted flag (reset per session in cleanup).
  let dockFreezePainted = false;
  // VR comment keyboard (DOM overlay) state
  let domOverlayRoot = null;
  let domOverlayInput = null;
  let vrKeyboardOpen = false;
  let pendingSyncTime = null;
  // Comment the open keyboard replies to ({ id, author_name, prefill }), or null.
  let pendingReplyTo = null;

  // Telemetry & Render Stats
  const renderStats = {
    earthDrawCalls: 0,
    reelDrawCalls: 0,
    starDrawCalls: 0,
    videoUploads: 0,
    earthPreviewUploads: 0,
    overlayUploads: 0,
    dockUploads: 0,
    panelUploads: 0,
    guideUploads: 0,
    // Transition diagnostics (v8.6 black-square attribution): source-change
    // notifications, black-clear fills, and video uploads skipped while the
    // element is still buffering.
    transChanges: 0,
    transClears: 0,
    transNotReady: 0,
  };
  let lastPreviewEmitTime = 0;

  // Video upload gating (avoids re-uploading identical frames every tick)
  let lastVisualKind = '';
  let lastVisualProjection = 'flat'; // sourceProjection at the last proxy upload
  let lastVisualVersion = '';
  let lastVisualElement = null;
  let lastVideoTime = -1;
  let lastVideoFrameCount = -1;
  // v8.11: monotonic ms of the last successful video upload (throttle gate).
  let lastVideoUploadMs = 0;
  // ~30/s ceiling for video uploads (30fps masters; §3.6 gate-leak fix).
  const VR_VIDEO_UPLOAD_MIN_MS = 33;

  // Decoded-frame counter for upload gating (legacy Fix #1 verbatim): the
  // currentTime float advances every XR frame while playing, so keying on it
  // re-uploaded every frame (~90/s). totalVideoFrames ticks once per decoded
  // frame (~source fps) instead. -1 when the API is absent (old browsers,
  // mocks) → falls back to the currentTime check.
  function decodedFrameCount(element) {
    try {
      const q = element && element.getVideoPlaybackQuality ? element.getVideoPlaybackQuality() : null;
      const vf = q ? Number(q.totalVideoFrames) : NaN;
      return Number.isFinite(vf) && vf >= 0 ? Math.floor(vf) : -1;
    } catch (e) { return -1; }
  }

  // Three.js Core Instances
  let THREE = (typeof window !== 'undefined' && window.THREE) || null;
  let renderer = null;
  let lastRendererOpts = null; // effective {alpha, antialias} at creation (diag + tests)
  let lastSessionRequestedFeatures = null; // optionalFeatures sent with the session request (diag proof)
  let scene = null;
  let camera = null;
  let orbitControls = null;
  let raycaster = null;
  let scratchVec = null;
  let glContext = null;

  // Video Frame Tracking
  let hasNewVideoFrame = true;
  let videoFrameCallbackId = null;
  let videoFrameTrackingGeneration = 0;

  // Earth async management
  let earthActivityGeneration = 0;
  let earthActivityAbort = null;

  // 3D Objects & Meshes
  let screenMesh = null;
  let ambilightMesh = null;
  let overlayMesh = null;
  let guideMesh = null;
  let laserLine = null;
  let laserPositions = null;
  let reticleMesh = null;
  let reticleTexture = null;
  // Last pointer-handler exception (never let a canvas handler die
  // silently: surface it for telemetry instead).
  let lastPointerError = '';
  // Last mouse-driven hover ray in preview (persistent head-ray endpoint).
  let previewHoverRay = null;
  // Reticle hover offset off the hit surface (meters along the ray).
  const RETICLE_PULLBACK = 0.02;
  // Active XR ray shown by the shared laser (per-frame copy + source hand).
  // Trigger clicks from the same hand reuse it (see chooseSelectRay).
  let activeRayOrigin = null;
  let activeRayDir = null;
  let activeRayHandedness = '';

  function capturePointerError(where, e) {
    lastPointerError = where + ': ' + String((e && e.message) || e).slice(0, 200);
    try { console.warn('[WebXRVR] Pointer handler failed (' + where + '):', e); } catch (e2) {}
  }
  let scratchMat4 = null;
  let scratchVec2 = null;
  let scratchVec3 = null;
  let headQuat = null;
  let glowAlphaTexture = null;
  let glowProbeCanvas = null;
  let glowProbeCtx = null;
  let glowProbePending = false;
  // Ambient glow color state (upstream updateAmbilightColor semantics:
  // 8x8 video probe, enhance, lerp toward target).
  let glowColor = [0.10, 0.24, 0.62];
  let glowTarget = [0.10, 0.24, 0.62];
  let lastGlowSample = -1;
  let controlsMesh = null;
  let commentsMesh = null;
  let worldSky = null;
  let worldMountains = null;
  let worldStars = null;
  let worldLines = null; // constellations
  let worldMeteor = null;
  let worldUniforms = null; // shared by every world shader
  let worldMeteorUniforms = null; // the shared set plus the meteor's path
  let worldDim = 0;
  let worldNight = -1; // 0 day to 1 night; -1 until the first frame sets it
  let worldMeteorFlight = null;
  let worldMeteorNext = -1;
  let worldLastT = -1;
  let earthGroup = null;
  let earthMesh = null;
  let earthLegacyGeometry = null;
  let earthAdaptiveGeometry = null;
  let earthAdaptiveTemplate = null;
  let earthAdaptiveKey = '';
  let earthPinsGroup = null;
  let earthPreviewMesh = null;
  let earthMapCanvas = null;
  let earthMapCtx = null;
  let earthMapTexture = null;
  let earthMapDirty = true;
  let earthBaseCanvas = null;
  let earthBaseCtx = null;
  let earthBaseBuildToken = 0;
  let earthHeatPaintedAt = -1e9;
  let earthBaseSource = 'fallback';
  let earthBasePhoto = null; // kept so a mode switch can re-ink the photo base
  let earthRimOpacity = 0.10; // the mode's atmosphere opacity at a level table
  let earthBaseTried = false;
  let earthBaseStale = true;
  let earthBaseVersion = 0; // bumps whenever earthBaseCanvas is repainted
  let earthLabelCanvas = null;
  let earthLabelCtx = null;
  let earthLabelTexture = null;
  let earthLabelMesh = null;
  let lastEarthLabelKey = '';
  let lastEarthPreviewUpdate = -1;
  let pinSharedGeo = null;
  let heatSpriteGeo = null; // shared unit quad for the Z3 heat overlay

  // 2D Canvases & Textures
  let vrProxyCanvas = null;
  let vrProxyCtx = null;
  let videoTexture = null;
  // v8.13 direct path (?vrtex=video): THREE.VideoTexture bound straight to
  // the screen material, bypassing the canvas blit + re-upload entirely.
  let directVideoTexture = null;
  let directVideoElement = null;
  // The file the direct texture was bound for: the reels player swaps src on
  // one element, so a new file rebinds like a fresh element.
  let directVideoVersion = '';
  // Stereoscopic 3D sources (docs/stereo-3d-reels.md). sourceStereo is what
  // the host says is loaded ('mono' | 'sbs' | 'tb'); textureStereo is the
  // layout of the frame actually in the screen texture, so a switch only
  // takes effect once the new frame is uploaded. In XR, eyeMeshL/R (layers
  // 1/2, children of screenMesh) show each eye's half; screenMesh keeps the
  // left eye for the desktop preview and stays the layer-0 raycast target.
  let sourceStereo = 'mono';
  let textureStereo = 'mono';
  let textureProjection = 'flat'; // projection the committed screen aspect was measured in
  let stereoCanvas = null;
  let stereoCtx = null;
  let stereoTexture = null;
  let stereoCanvasLayout = ''; // layout + frame size of the stereo proxy
  let eyeTextures = null; // { base, layout, eyeOrder, L, R }
  // Per-post screen aspect (width/height of one eye) from the host
  // (setSourceAspect); 0 = unknown. It takes effect at the first committed
  // frame of a new source (aspectAppliedFor), never mid-post.
  let sourceAspectHint = 0;
  // The post's half / full call (Post.stereo_half, setSourceHalf); null
  // leaves a flat SBS / TB eye to the frame rule (eyeAspect).
  let sourceHalfCall = null;
  // The post's geometry labels (setSourceGeometry); null shows it as today.
  let sourceGeometry = null;
  // Shape (w/h) of one eye's window of the post's own frame (setSourceGeometry); 0 = unknown.
  let sourceEyeAspect = 0;
  // Which half of a stereo frame each eye shows, from the labels ('lr' | 'rl').
  let sourceEyeOrder = 'lr';
  let aspectAppliedFor = null;
  const ASPECT_TOLERANCE = 0.01; // pipeline/utils.py, web/src/utils/aspect.js
  const VR_PROXY_LONG_MAX = 4096; // proxy long side; the short side keeps its cap
  // A 180/360 photo spans the whole sphere, so its texture keeps the photo's
  // own frame up to 8192 px on the long side (and MAX_TEXTURE_SIZE) and
  // 8192x4096 px in all: Meta's 360-photo size doubled across, for the
  // headset's ~20+ px per degree. Each eye of a stereo frame gets its half.
  const VR_STILL_LONG_MAX = 8192;
  const VR_STILL_MAX_PIXELS = 8192 * 4096;
  let maxTextureSize = 0; // gl MAX_TEXTURE_SIZE, read once
  let eyeMeshL = null;
  let eyeMeshR = null;
  const DEPTH_WARP_MAX_SHIFT = 0.013867; // far-plane parallax per eye width (spatial_worker.py MAX_SHIFT)
  let depthWarpStrength = 1;             // 'sbsd' depth multiplier (setDepthStrength)
  let screenMapBeforeDebug = null;
  let controlsCanvas = null;
  let controlsCtx = null;
  let controlsTexture = null;
  // Logical (pre-UI_PANEL_RES) dock canvas size; shrinks to fit the live
  // controls (VRUICanvas.controlsCanvasSize).
  let controlsLogicalW = 1024;
  let controlsLogicalH = 384;
  let commentsCanvas = null;
  let commentsCtx = null;
  let commentsTexture = null;
  let overlayCanvas = null;
  let overlayCtx = null;
  let overlayTexture = null;
  let guideCanvas = null;
  let guideCtx = null;
  let guideTexture = null;
  let earthPreviewCanvas = null;
  let earthPreviewCtx = null;
  let earthPreviewTexture = null;

  function getXR() {
    return typeof navigator !== 'undefined' && navigator.xr ? navigator.xr : null;
  }

  function getUICanvas() {
    return (typeof window !== 'undefined' && window.VRUICanvas) || null;
  }

  // ECHO colour from VRUICanvas.TOKENS; the literal is the fallback if the canvas module is absent.
  function echoHex(name, fallback) {
    const ui = getUICanvas();
    const v = ui && ui.TOKENS && ui.TOKENS.hex && ui.TOKENS.hex[name];
    return typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v) ? v : fallback;
  }

  // Font stack from VRUICanvas.TOKENS.font; the fallback applies if the canvas module is absent.
  function uiFont(name, fallback) {
    const ui = getUICanvas();
    const v = ui && ui.TOKENS && ui.TOKENS.font && ui.TOKENS.font[name];
    return typeof v === 'string' && v ? v : fallback;
  }

  // <html data-theme> is the one switch: 'dark' is dark, anything else light.
  function readPageTheme() {
    try {
      const el = typeof document !== 'undefined' ? document.documentElement : null;
      return el && typeof el.getAttribute === 'function' && el.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
    } catch (e) {
      return 'light';
    }
  }

  // <html lang> is the language switch, shared with the 2D page (web/src/i18n).
  function readPageLang() {
    try {
      const el = typeof document !== 'undefined' ? document.documentElement : null;
      const lang = el && typeof el.getAttribute === 'function' ? el.getAttribute('lang') : '';
      return lang || 'en';
    } catch (e) {
      return 'en';
    }
  }

  // Fonts for the language's script, then one repaint of every panel.
  function applyVRLang(lang) {
    const ui = getUICanvas();
    if (ui && typeof ui.setLanguage === 'function') ui.setLanguage(lang);
    markCanvasesDirty();
  }

  // A DOM text in the viewer's language (window.ECHO_I18N); the English without the app.
  function vrText(key, fallback, vars) {
    let text = fallback;
    try {
      const api = typeof window !== 'undefined' ? window.ECHO_I18N : null;
      if (api && typeof api.t === 'function') text = api.t(key, fallback, vars) || fallback;
    } catch (e) { /* keep the English */ }
    if (vars) text = String(text).replace(/\{(\w+)\}/g, (whole, name) => (vars[name] === undefined ? whole : String(vars[name])));
    return text;
  }

  // The nav bar's language tile: the 2D page's switch does the saving, so both stay
  // one choice; the lang observer then repaints here.
  function setVRLang(code) {
    try {
      const api = typeof window !== 'undefined' ? window.ECHO_I18N : null;
      if (api && typeof api.setLanguage === 'function') { api.setLanguage(code); return; }
      if (typeof localStorage !== 'undefined') localStorage.setItem('sx.lang', code);
      const el = typeof document !== 'undefined' ? document.documentElement : null;
      if (el && typeof el.setAttribute === 'function') el.setAttribute('lang', code);
    } catch (e) { /* storage unavailable: the choice lasts for this visit */ }
    applyVRLang(code);
  }

  // Every canvas paints once more on its next update (no per-frame cost).
  function markCanvasesDirty() {
    shellPainted.mainContent = -1;
    shellPainted.navVersion = -1;
    shellPainted.kbVersion = -1;
    shellPainted.kbHover = null;
    vrGuideUploaded = false;
    lastOverlayKey = '';
    lastDockKey = '';
    lastCommentsPanelKey = '';
    lastEarthLabelKey = '';
    lastEarthPreviewUpdate = -1e9;
    earthMapDirty = true;
    // The dock and comments panel repaint on the next UI tick.
    vrLastUiUploadT = -1;
  }

  // The one place for world and globe colours. `earth` is the globe: a paper
  // atlas in light mode, a warm night chart in dark. The tint values drive the
  // keyed dark-raster chain; light mode maps those rasters to paper instead.
  // The light world is golden hour: a sky graded from the sun side to the far
  // side, a cloud deck lit from below, peaks in alpenglow over a sea of cloud.
  const WORLD_PALETTE = {
    light: {
      horizon: '#f2ede3', // clear colour, behind the sky dome
      zenith: '#3b5c9e', midSun: '#f9d9a6', midAway: '#aebbd9',
      horizonSun: '#ffa45c', horizonAway: '#e6a9a6',
      belt: '#e8a2b0', shadowBand: '#7c84aa', sunHaze: '#ffc57a', sun: '#fff0c8',
      cloudLit: '#ffd0a6', cloudShade: '#77708f',
      seaLit: '#ffe1bd', seaAway: '#e7c9d6', seaShade: '#9d8fb3',
      rockLit: '#d68f63', rockShade: '#3d4466', snowLit: '#ffdcc2', snowShade: '#8c97c2',
      earth: {
        land: '#f2ede3', sea: '#d8e2e4', park: '#dfe3cf', lineSoft: '#d3cab8', line: '#45403a',
        rim: '#17140f', rimOpacity: 0.10, rimBlending: 'NormalBlending',
        tintLift: '#f2ede3', tintHue: '#45403a', tintDepth: 1,
      },
    },
    // The dark world is the same range by night: a moon off to the right, the Milky Way
    // arching over from a core low on the left, an aurora behind on the right.
    dark: {
      sky: '#0c0b09', star: '#f5f1e8',
      zenith: '#03050b', mid: '#0a1226', horizon: '#1b2742', airglow: '#1d4a3c', town: '#4a2e1c',
      moon: '#f3efe4', moonHaze: '#7e93c0',
      seaLit: '#7d8bb0', seaAway: '#232b47', seaShade: '#0b0f1e',
      rockLit: '#3e4866', rockShade: '#080b14', snowLit: '#aab6d6', snowShade: '#1f2742',
      galaxyWarm: '#ffc98a', galaxyCool: '#6f82e8', galaxyPink: '#e0709f', auroraLow: '#39e29a', auroraHigh: '#8a5cd6',
      line: '#9fb2d6', meteor: '#eef3ff',
      earth: {
        land: '#1c1a16', sea: '#0c0b09', park: '#25221d', lineSoft: '#2e2a24', line: '#f5f1e8',
        rim: '#f5f1e8', rimOpacity: 0.16, rimBlending: 'AdditiveBlending',
        tintLift: '#1c1a16', tintHue: '#f5f1e8', tintDepth: 0.9,
      },
    },
  };
  const DIM_AMOUNT = 0.45;
  const DIM_FADE_MS = 600;

  // Playback in the reels scene dims the sky, by day or by night; every other state clears it.
  function worldDimTarget(s) {
    return s && s.scene === 'reels' && !s.paused && !s.shellOpen ? DIM_AMOUNT : 0;
  }

  // Moves linearly, a full 0 to DIM_AMOUNT fade in DIM_FADE_MS, and stops on the target.
  function stepDim(current, target, dtMs) {
    const step = Math.max(0, dtMs) * DIM_AMOUNT / DIM_FADE_MS;
    if (current < target) return Math.min(target, current + step);
    return Math.max(target, current - step);
  }

  function worldClearHex() {
    return readVRTheme() === 'dark' ? WORLD_PALETTE.dark.sky : WORLD_PALETTE.light.horizon;
  }

  // The light world's sun sits low, right of the screen, so it never shows behind the video.
  const SUN_AZIMUTH_DEG = 55; // clockwise from straight ahead (-Z)
  const SUN_ELEVATION_DEG = 4.5;
  const WORLD_SEA_Y = -6; // top of the sea of cloud; the eye is at 1.6

  // By night a moon stands where the sun set, higher, so its light reaches over the range.
  const MOON_AZIMUTH_DEG = 50;
  const MOON_ELEVATION_DEG = 32;
  const NIGHT_FADE_MS = 1200; // a theme switch sets the sun and raises the night over this long
  // The night sky is a real one: a summer evening at 34°N, turned so the galactic core
  // rises low on the left of the screen and the pole star stands behind on the right.
  const NIGHT_LATITUDE_DEG = 34;
  const NIGHT_LST_HOURS = 18.5;
  const NIGHT_SOUTH_AZIMUTH_DEG = -80; // where due south lands, clockwise from straight ahead
  const AURORA_AZIMUTH_DEG = NIGHT_SOUTH_AZIMUTH_DEG + 180; // the aurora hangs in the north
  const STAR_RADIUS = 55; // just inside the sky dome (60); the peaks still cover them, being drawn after
  const TOWN_AZIMUTH_DEG = -130; // a far town's glow, low behind on the left
  // Shooting stars keep clear of the video: this far round from straight ahead, or above it.
  const METEOR_CLEAR_DEG = 40;
  const METEOR_OVER_DEG = 46;

  function smoothstep(e0, e1, x) {
    const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
    return t * t * (3 - 2 * t);
  }

  // Seeded 2D gradient noise in about [-1, 1]. With a period the lattice wraps, so the noise tiles.
  function makeGradientNoise(seed) {
    const { floor, imul } = Math; // read once: the builders call this a million times, and node:vm makes each global lookup slow
    const grad = new Float32Array(512);
    let s = seed >>> 0;
    for (let i = 0; i < 256; i++) {
      s = (imul(s, 1664525) + 1013904223) >>> 0;
      const a = s / 4294967296 * Math.PI * 2;
      grad[2 * i] = Math.cos(a);
      grad[2 * i + 1] = Math.sin(a);
    }
    const corner = (i, j) => {
      let h = imul(i, 374761393) ^ imul(j, 668265263) ^ seed;
      h = imul(h ^ (h >>> 13), 1274126177);
      return ((h ^ (h >>> 16)) & 255) << 1;
    };
    return (x, y, period) => {
      let i0 = floor(x), j0 = floor(y);
      const fx = x - i0, fy = y - j0;
      let i1 = i0 + 1, j1 = j0 + 1;
      if (period) {
        i0 = ((i0 % period) + period) % period;
        j0 = ((j0 % period) + period) % period;
        i1 = (i0 + 1) % period;
        j1 = (j0 + 1) % period;
      }
      const a = corner(i0, j0), b = corner(i1, j0), c = corner(i0, j1), d = corner(i1, j1);
      const n00 = grad[a] * fx + grad[a + 1] * fy;
      const n10 = grad[b] * (fx - 1) + grad[b + 1] * fy;
      const n01 = grad[c] * fx + grad[c + 1] * (fy - 1);
      const n11 = grad[d] * (fx - 1) + grad[d + 1] * (fy - 1);
      const u = fx * fx * fx * (fx * (fx * 6 - 15) + 10);
      const v = fy * fy * fy * (fy * (fy * 6 - 15) + 10);
      const top = n00 + u * (n10 - n00), bottom = n01 + u * (n11 - n01);
      return (top + v * (bottom - top)) * 1.4142;
    };
  }

  // Tiling cloud noise: R is fBm (soft masses, haze), G is billow noise (puffs,
  // rock grain). The shaders sample it at several scales.
  function bakeCloudTexture() {
    const { abs, round } = Math;
    const S = 256, OCTAVES = 5;
    const noise = makeGradientNoise(7919);
    const fbm = new Float32Array(S * S), billow = new Float32Array(S * S);
    for (let y = 0; y < S; y++) {
      for (let x = 0; x < S; x++) {
        let f = 0, b = 0, amp = 1;
        for (let o = 0; o < OCTAVES; o++) {
          const p = 4 << o;
          const n = noise(x / S * p + o * 0.37, y / S * p + o * 0.71, p);
          f += n * amp;
          b += abs(n) * amp;
          amp *= 0.5;
        }
        fbm[y * S + x] = f;
        billow[y * S + x] = b;
      }
    }
    const span = (list) => {
      let lo = Infinity, hi = -Infinity;
      for (const v of list) { if (v < lo) lo = v; if (v > hi) hi = v; }
      return [lo, 255 / (hi - lo)];
    };
    const [fLo, fScale] = span(fbm), [bLo, bScale] = span(billow);
    const data = new Uint8Array(S * S * 4);
    for (let i = 0; i < S * S; i++) {
      data[4 * i] = round((fbm[i] - fLo) * fScale);
      data[4 * i + 1] = round((billow[i] - bLo) * bScale);
      data[4 * i + 3] = 255;
    }
    const tex = new THREE.DataTexture(data, S, S, THREE.RGBAFormat);
    tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
    tex.magFilter = THREE.LinearFilter;
    tex.minFilter = THREE.LinearMipmapLinearFilter;
    tex.generateMipmaps = true;
    tex.colorSpace = THREE.NoColorSpace;
    tex.needsUpdate = true;
    return tex;
  }

  const WORLD_GLSL_PARS = `
    uniform vec3 uSunDir;
    uniform float uTime;
    uniform vec3 uTint;
    uniform sampler2D uCloudTex;
    uniform float uSeaY;
    uniform vec3 uZenith, uMidSun, uMidAway, uHorizonSun, uHorizonAway;
    uniform vec3 uBelt, uShadowBand, uSunHaze, uSunColor;
    uniform vec3 uCloudLit, uCloudShade, uSeaLit, uSeaAway, uSeaShade;
    // Night: 0 by day, 1 by night, between while a theme switch sets the sun.
    uniform float uNight;
    uniform float uAuroraAz;
    uniform vec3 uMoonDir, uTownDir, uGalN, uGalE;
    uniform vec3 uNZenith, uNMid, uNHorizon, uNAirglow, uNTown, uNMoon, uNMoonHaze;
    uniform vec3 uNSeaLit, uNSeaAway, uNSeaShade, uNRockLit, uNRockShade, uNSnowLit, uNSnowShade;
    uniform vec3 uGalaxyWarm, uGalaxyCool, uGalaxyPink, uAuroraLow, uAuroraHigh;
    varying vec3 vWorld;

    // 1 looking toward the light round the horizon, 0 looking away.
    float sideOf(vec3 d, vec3 l) {
      return clamp(0.5 + 0.5 * dot(d.xz, l.xz) / max(length(d.xz) * length(l.xz), 1e-4), 0.0, 1.0);
    }

    float sunSide(vec3 d) { return sideOf(d, uSunDir); }

    // Signed angle round the horizon from azimuth az0 (clockwise from straight ahead), in [-pi, pi].
    float azimuthFrom(vec3 d, float az0) {
      float a = atan(d.x, -d.z) - az0;
      return mod(a + 3.14159265, 6.2831853) - 3.14159265;
    }

    // How far the foot of an aurora curtain lies along the ray at angle a from the aurora's
    // bearing: a line dist out, square to that bearing, folded by slow drifting waves.
    float auroraFoot(float a, float dist, float phase, float t) {
      float x = dist * tan(a);
      float w = 0.8 * sin(0.9 * x + phase + t) + 0.35 * sin(2.1 * x - 1.7 * phase - 1.6 * t)
              + 0.08 * sin(4.7 * x + phase + 2.3 * t);
      return (dist + w) / cos(a);
    }

    // One curtain: a thin glowing sheet hanging tall above a folded line at height 1, where
    // the eye's ray (angle a round the horizon, rise = tan elevation) passes through it.
    // Folds seen edge-on glow brighter; far reaches sink to the horizon.
    vec3 auroraCurtain(float a, float rise, float dist, float tall, float phase, float t) {
      float r = auroraFoot(a, dist, phase, t);
      float z = (r * rise - 1.0) / tall; // 0 at the foot, 1 at the top
      if (z < -0.05 || z > 1.2) return vec3(0.0);
      float e = 0.01;
      float r0 = auroraFoot(a - e, dist, phase, t), r1 = auroraFoot(a + e, dist, phase, t);
      vec2 tng = vec2(sin(a + e), cos(a + e)) * r1 - vec2(sin(a - e), cos(a - e)) * r0;
      vec2 h = vec2(sin(a), cos(a));
      float graze = min(length(tng) / max(abs(h.x * tng.y - h.y * tng.x), 1e-4), 5.0);
      float x = dist * tan(a);
      float rays = texture2D(uCloudTex, vec2(x * 0.3 + phase + uTime * 0.004, 0.37)).g;
      rays = 0.3 + 1.4 * rays * rays;
      // Brightest along its lower edge, fading up the rays.
      float body = smoothstep(-0.06, 0.03, z) * (exp(-z * 3.0) + 0.9 * exp(-max(z, 0.0) * 14.0)) * (1.0 - smoothstep(0.75, 1.15, z));
      // Bright stretches and gaps along the sheet.
      float stretch = smoothstep(0.3, 0.7, texture2D(uCloudTex, vec2(x * 0.05 + phase * 0.3 + uTime * 0.003, 0.83)).r);
      float breathe = 0.8 + 0.2 * sin(uTime * 0.25 + x * 0.3 + phase);
      vec3 c = mix(uAuroraLow, uAuroraHigh, smoothstep(0.2, 0.85, z));
      return c * body * rays * graze * breathe * (0.25 + 0.75 * stretch) * smoothstep(14.0, 5.0, r);
    }

    // The aurora: two folded curtains in the north, green at their feet, violet at their tops.
    vec3 aurora(vec3 d) {
      float a = azimuthFrom(d, uAuroraAz);
      if (abs(a) > 1.45 || d.y <= 0.0) return vec3(0.0);
      float rise = d.y / max(length(d.xz), 1e-4);
      float t = uTime * 0.05;
      vec3 c = auroraCurtain(a, rise, 2.2, 1.6, 0.0, t);
      c += 0.45 * auroraCurtain(a, rise, 4.0, 1.2, 2.1, t * 0.8);
      return c * 0.24;
    }

    vec3 skyDay(vec3 d) {
      float h = max(d.y, 0.0);
      float side = sunSide(d);
      float toward = pow(side, 1.6);
      vec3 col = mix(mix(uHorizonAway, uHorizonSun, toward), mix(uMidAway, uMidSun, toward), smoothstep(0.0, 0.22, h));
      col = mix(col, uZenith, smoothstep(0.12, 0.85, h));
      // Opposite the sun: the Earth's shadow on the horizon, the pink belt above it.
      float away = pow(1.0 - side, 1.5);
      col = mix(col, uBelt, 0.6 * away * exp(-pow((h - 0.11) / 0.07, 2.0)));
      col = mix(col, uShadowBand, 0.65 * away * (1.0 - smoothstep(0.0, 0.07, h)));
      // Glow round the sun, and along the horizon under it.
      float mu = max(dot(d, uSunDir), 0.0);
      col += uSunHaze * (0.3 * pow(mu, 5.0) + 0.7 * pow(mu, 60.0));
      col += uSunHaze * 0.3 * exp(-h * 10.0) * pow(side, 5.0);
      return col;
    }

    // Night: navy at the horizon deepening overhead, a faint band of airglow, a distant
    // town's warmth low on one side, and the moon's halo.
    vec3 skyNight(vec3 d) {
      float h = max(d.y, 0.0);
      vec3 col = mix(uNHorizon, uNMid, smoothstep(0.0, 0.25, h));
      col = mix(col, uNZenith, smoothstep(0.2, 0.9, h));
      col += uNAirglow * 0.5 * exp(-pow((h - 0.1) / 0.07, 2.0));
      vec2 hdir = normalize(d.xz + vec2(1e-5));
      col += uNTown * pow(max(dot(hdir, uTownDir.xz), 0.0), 6.0) * exp(-h * 9.0);
      float mu = max(dot(d, uMoonDir), 0.0);
      col += uNMoonHaze * (0.06 * pow(mu, 6.0) + 0.22 * pow(mu, 180.0));
      col += uNMoonHaze * 0.08 * exp(-h * 8.0) * pow(sideOf(d, uMoonDir), 4.0);
      return col;
    }

    vec3 skyBase(vec3 d) {
      vec3 col = vec3(0.0);
      if (uNight < 1.0) col = skyDay(d);
      if (uNight > 0.0) col = mix(col, skyNight(d), uNight);
      return col;
    }

    // Broad swells carrying puffs, with fine billows on top.
    float seaHeight(vec2 uv) {
      float macro = texture2D(uCloudTex, uv * 0.27 + vec2(0.21, 0.67)).r;
      float puffs = texture2D(uCloudTex, uv).g;
      float fine = texture2D(uCloudTex, uv * 3.1 + vec2(0.5, 0.13)).g;
      return smoothstep(0.25, 0.8, macro) * 0.55 + puffs * 0.33 + fine * 0.12;
    }

    // Billows lit across their tops by a low light (the sun by day, the moon by night).
    vec3 seaLitBy(vec3 d, vec2 uv, float dist, float down, vec3 l, vec3 cLit, vec3 cAway, vec3 cShade, vec3 haze) {
      vec2 s = normalize(l.xz);
      float h = seaHeight(uv);
      // Faces turned to the light catch it; taller billows lightward shade the hollows behind them.
      float e = 0.006;
      float slope = (seaHeight(uv + s * e) - seaHeight(uv - s * e)) / (2.0 * e);
      float lit = smoothstep(-4.0, 6.0, -slope);
      float occl = smoothstep(0.02, 0.16, seaHeight(uv + s * 0.03) - h);
      float sunAmt = lit * (1.0 - 0.6 * occl);
      float side = sideOf(d, l);
      vec3 litCol = mix(cAway, cLit, pow(side, 1.4));
      vec3 shade = cShade * (0.8 + 0.3 * h);
      vec3 col = mix(shade, litCol, 0.25 + 0.75 * sunAmt) * (0.86 + 0.24 * h);
      // Far off the billows merge into one soft sheet.
      float far = 1.0 - exp(-dist * 0.016);
      col = mix(col, mix(cShade, litCol, 0.62), far * 0.75);
      // Forward scatter: the cloud glows along the line under the light.
      float mu = max(dot(normalize(d.xz), s), 0.0);
      col += haze * (0.25 * pow(mu, 4.0) + 0.5 * pow(mu, 24.0)) * exp(-down * 4.0);
      return col;
    }

    // The sea of cloud below the eye line.
    vec3 cloudSea(vec3 d) {
      float down = max(-d.y, 1e-4);
      float dist = (cameraPosition.y - uSeaY) / down;
      vec2 hit = cameraPosition.xz + d.xz * dist;
      vec2 uv = hit * 0.0065 + vec2(0.005, 0.0018) * uTime;
      vec3 col = vec3(0.0);
      if (uNight < 1.0) col = seaLitBy(d, uv, dist, down, uSunDir, uSeaLit, uSeaAway, uSeaShade, uSunHaze);
      if (uNight > 0.0) {
        vec3 night = seaLitBy(d, uv, dist, down, uMoonDir, uNSeaLit, uNSeaAway, uNSeaShade, uNMoonHaze);
        // The aurora glows faintly on the cloud beneath it.
        night += aurora(normalize(vec3(d.x, 0.5 * length(d.xz), d.z))) * 0.3 * exp(-down * 3.0);
        col = mix(col, night, uNight);
      }
      return mix(col, skyBase(normalize(vec3(d.x, 0.0, d.z))), exp(-down * 8.0));
    }

    // Soft shoulder above 0.8, so the sun and its glow roll off instead of clipping.
    vec3 knee(vec3 c) {
      vec3 over = max(c - 0.8, 0.0);
      return min(c, 0.8) + over / (1.0 + over * 5.0);
    }

    float worldDither() {
      return (fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453) - 0.5) / 255.0;
    }
  `;

  const WORLD_SKY_FRAGMENT = `
    // The cloud deck overhead, lit from below by the low sun; rgb and coverage.
    vec4 cloudDeck(vec3 d, float side, float mu) {
      float h = d.y;
      vec2 drift = vec2(0.006, 0.002) * uTime;
      vec2 uv = d.xz / (h + 0.07) * 0.16 + drift;
      float cover = smoothstep(0.32, 0.68, texture2D(uCloudTex, uv * 0.21 + vec2(0.37, 0.11)).r);
      float floorLevel = mix(0.66, 0.4, cover);
      float dens = texture2D(uCloudTex, uv).g * 0.7 + texture2D(uCloudTex, uv * 3.3 + drift).r * 0.3 - floorLevel;
      float alpha = smoothstep(0.0, 0.2, dens) * smoothstep(0.02, 0.22, h);
      // Cloud between this point and the sun shades it.
      vec2 toSun = uv + normalize(uSunDir.xz) * 0.03;
      float occl = texture2D(uCloudTex, toSun).g * 0.7 + texture2D(uCloudTex, toSun * 3.3 + drift).r * 0.3 - floorLevel;
      float thick = smoothstep(0.1, 0.4, dens);
      float light = exp(-max(occl, 0.0) * 3.5);
      // Toward the sun the cores go dark and the thin edges burn.
      float back = pow(max(mu, 0.0), 3.0);
      light *= mix(1.0, 1.0 - 0.7 * thick, back);
      vec3 lit = mix(uBelt * 1.1, uCloudLit, pow(side, 1.2));
      lit += uSunHaze * 0.6 * pow(max(mu, 0.0), 6.0) * (1.0 - thick);
      vec3 col = mix(uCloudShade, lit, light * (1.0 - 0.55 * thick));
      col = mix(col, skyBase(d), 0.5 * (1.0 - smoothstep(0.02, 0.3, h)));
      return vec4(col, alpha);
    }

    // The Milky Way: a blue-violet band along the galactic plane, golden round the core,
    // its clouds split by dark lanes of dust and dotted with pink knots of young stars.
    vec3 galaxy(vec3 d) {
      float b = dot(d, uGalN);
      if (abs(b) > 0.6) return vec3(0.0);
      vec3 f = cross(uGalN, uGalE);
      float l = atan(dot(d, f), dot(d, uGalE));
      float core = exp(-l * l / 0.25);
      float width = 0.11 + 0.1 * core;
      float band = exp(-b * b / (2.0 * width * width));
      // Whole repeats round the circle, so the texture meets itself where l wraps.
      vec2 uv = vec2(l / 6.2831853 * 7.0, b * 2.4);
      float clouds = texture2D(uCloudTex, uv + vec2(0.31, 0.07)).r * 0.6 + texture2D(uCloudTex, uv * 3.0).g * 0.4;
      float lane = smoothstep(0.42, 0.72, texture2D(uCloudTex, uv * vec2(2.0, 4.0) + vec2(0.5, 0.2)).r);
      float rift = lane * exp(-pow((b - 0.02 * sin(l * 3.0)) / (0.035 + 0.03 * core), 2.0));
      float glow = band * (0.3 + 0.9 * clouds * clouds) * (1.0 - 0.8 * rift);
      glow += 2.2 * core * exp(-b * b / 0.02) * (0.6 + 0.4 * clouds) * (1.0 - 0.6 * rift);
      vec3 c = mix(uGalaxyCool, uGalaxyWarm, smoothstep(0.25, 0.9, core));
      // The brightest clouds burn whiter.
      c = mix(c, vec3(1.0, 0.95, 0.88), 0.2 * clouds * clouds * band);
      vec3 col = c * glow;
      float knots = smoothstep(0.45, 0.8, texture2D(uCloudTex, uv * vec2(1.3, 1.7) + vec2(0.13, 0.71)).g) * clouds;
      col += uGalaxyPink * knots * band * (1.0 - rift) * (0.5 + 0.5 * core) * 1.3;
      // A faint blue haze either side of the band.
      col += uGalaxyCool * 0.2 * exp(-b * b / 0.09);
      // Thick air near the horizon swallows it.
      return col * 0.08 * smoothstep(-0.02, 0.3, d.y);
    }

    // The moon: a waxing gibbous disc lit from the right, with faint grey seas.
    vec3 moonDisc(vec3 d, vec3 col) {
      float r = 0.012;
      float mu = dot(d, uMoonDir);
      if (mu < cos(r * 1.2)) return col;
      vec3 t1 = normalize(cross(uMoonDir, vec3(0.0, 1.0, 0.0)));
      vec3 t2 = cross(t1, uMoonDir);
      vec2 p = vec2(dot(d, t1), dot(d, t2)) / r;
      float q = dot(p, p);
      if (q > 1.2) return col;
      vec3 n = vec3(p, sqrt(max(1.0 - q, 0.0)));
      float lit = smoothstep(-0.08, 0.12, dot(n, normalize(vec3(0.7, -0.15, 0.6))));
      float seas = texture2D(uCloudTex, p * 0.18 + vec2(0.62, 0.38)).r;
      vec3 face = uNMoon * ((0.72 + 0.35 * seas) * lit * (0.75 + 0.25 * n.z) + 0.035);
      return mix(col, face * 1.4, smoothstep(1.0, 0.86, sqrt(q)));
    }

    void main() {
      vec3 d = normalize(vWorld - cameraPosition);
      vec3 col;
      if (d.y < 0.0) {
        col = cloudSea(d);
      } else {
        col = skyBase(d);
        if (uNight < 1.0) {
          vec3 day = col;
          float side = sunSide(d);
          float mu = dot(d, uSunDir);
          // High cirrus: long thin streaks catching the gold.
          vec2 q = d.xz / (d.y + 0.18);
          vec2 cq = vec2(q.x * 0.8 - q.y * 0.6, q.x * 0.6 + q.y * 0.8) * vec2(0.04, 0.32) + vec2(0.002 * uTime, 0.0);
          float cirrus = smoothstep(0.55, 0.85, texture2D(uCloudTex, cq).r) * smoothstep(0.03, 0.25, d.y) * 0.45;
          day = mix(day, mix(uBelt, uSunHaze * 1.2, pow(side, 2.0)), cirrus);
          day = mix(day, uSunColor * 1.6, smoothstep(0.99984, 0.99993, mu));
          vec4 deck = cloudDeck(d, side, mu);
          day = mix(day, deck.rgb, deck.a);
          col = mix(day, col, uNight);
        }
        if (uNight > 0.0) {
          vec3 night = col + galaxy(d) + aurora(d);
          night = moonDisc(d, night);
          col = mix(col, night, uNight);
        }
      }
      gl_FragColor = vec4(knee(col) * uTint, 1.0);
      #include <colorspace_fragment>
      gl_FragColor.rgb += worldDither();
    }
  `;

  const WORLD_TERRAIN_FRAGMENT = `
    varying vec3 vRock;
    varying vec3 vNormal;
    varying vec2 vNight; // snow cover, sky occlusion

    // Quintic texel blend: plain bilinear lookups have creased slopes that the bump picks up as lines.
    vec4 smoothTex(vec2 uv) {
      uv = uv * 256.0 + 0.5;
      vec2 i = floor(uv), f = uv - i;
      f = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
      return texture2D(uCloudTex, (i + f - 0.5) / 256.0);
    }

    float gullyAt(float u, float y) {
      return smoothTex(vec2(u * 0.11, y * 0.018)).g * 0.65 + smoothTex(vec2(u * 0.37, y * 0.06 + 0.3)).g * 0.35;
    }

    void main() {
      vec3 toFrag = vWorld - cameraPosition;
      float dist = length(toFrag);
      vec3 d = toFrag / dist;
      vec3 n = normalize(vNormal);
      // Gullies run down the fall line, sampled on the two vertical planes and blended by facing.
      vec2 face = abs(n.xz) / (abs(n.x) + abs(n.z) + 1e-4);
      float gully = gullyAt(vWorld.z, vWorld.y) * face.x + gullyAt(vWorld.x + 17.0, vWorld.y) * face.y;
      float strata = smoothTex(vec2(0.37, vWorld.y * 0.22 + gully * 0.6)).r;
      float bump = gully * 0.9 + strata * 0.1;
      // Bump the normal from the screen-space slope of the relief.
      vec3 dpx = dFdx(vWorld), dpy = dFdy(vWorld);
      float bx = dFdx(bump), by = dFdy(bump);
      vec3 r1 = cross(dpy, n), r2 = cross(n, dpx);
      float det = dot(dpx, r1);
      // Steep faces carry the most relief; gentle foothills stay smooth.
      float relief = 1.3 * smoothstep(0.97, 0.7, n.y);
      vec3 nb = normalize(abs(det) * n - sign(det) * (bx * r1 + by * r2) * relief);
      // Patches of paler and darker rock.
      float blotch = texture2D(uCloudTex, vWorld.xz * 0.013 + 0.4).r;
      vec3 nr = normalize(mix(n, nb, 0.3));
      float edge = pow(1.0 - abs(dot(nr, d)), 3.0);
      vec3 col = vec3(0.0);
      if (uNight < 1.0) {
        vec3 day = vRock;
        float litness = clamp(dot(n, uSunDir) * 3.0, 0.0, 1.0);
        day *= clamp(1.0 + 2.2 * (dot(nb, uSunDir) - dot(n, uSunDir)) * litness + 0.6 * (nb.y - n.y), 0.55, 1.5);
        day *= 0.82 + 0.36 * blotch;
        // Ridges seen against the sun light up at the edge.
        day += uSunHaze * 1.1 * edge * pow(max(dot(d, uSunDir), 0.0), 5.0);
        col = day;
      }
      if (uNight > 0.0) {
        // By night the baked sunlight is set aside: the moon lights the faces turned to it,
        // snow glows pale on the crests, and the rest falls to near-black silhouette.
        float ndl = dot(n, uMoonDir);
        vec3 lit = mix(uNRockLit, uNSnowLit, vNight.x);
        vec3 shade = mix(uNRockShade, uNSnowShade, vNight.x) * (0.5 + 0.5 * n.y);
        vec3 night = mix(shade, lit, smoothstep(0.0, 0.5, ndl)) * vNight.y;
        float litness = clamp(ndl * 3.0, 0.0, 1.0);
        night *= clamp(1.0 + 2.2 * (dot(nb, uMoonDir) - ndl) * litness + 0.6 * (nb.y - n.y), 0.55, 1.5);
        night *= 0.82 + 0.36 * blotch;
        // Ridges against the moon catch a silver rim.
        night += uNMoonHaze * 0.8 * edge * pow(max(dot(d, uMoonDir), 0.0), 5.0);
        col = mix(col, night, uNight);
      }
      // Distance and the low mist wash the peaks toward the sky behind them.
      float air = max(1.0 - exp(-dist * 0.0055), 0.5 * smoothstep(uSeaY + 4.0, uSeaY, vWorld.y));
      col = mix(col, skyBase(normalize(vec3(d.x, max(d.y, 0.0) + 0.02, d.z))), air);
      // The sea of cloud laps round the foot of the range.
      float top = uSeaY + (texture2D(uCloudTex, vWorld.xz * 0.0065 + vec2(0.005, 0.0018) * uTime).r - 0.45) * 2.2;
      col = mix(col, cloudSea(d), smoothstep(top + 3.0, top - 0.4, vWorld.y));
      gl_FragColor = vec4(knee(col) * uTint, 1.0);
      #include <colorspace_fragment>
      gl_FragColor.rgb += worldDither();
    }
  `;

  // The range: a polar grid round the eye, sharp crests blended with worn slopes, lit
  // and shadowed by the low sun once at build time. Low hills stand near, tall massifs
  // far off. Its rims sink under the cloud, and it parts where the sun sets.
  function buildWorldTerrain(L, sun) {
    const { abs, atan2, floor, max, min, pow, sqrt } = Math; // the shadow march calls these millions of times
    const N = 720, M = 80, R0 = 26, R1 = 92, EYE = 1.6, SEA = WORLD_SEA_Y;
    const ROW_BUNCH = 1.35; // rows crowd toward the eye, where detail shows most
    const AMP_NEAR = 7, AMP_FAR = 24, RIDGED_SHARE = 0.6, WARP = 7;
    const CAP = 9.5 * Math.PI / 180, NOTCH = 11 * Math.PI / 180;
    const sunAz = SUN_AZIMUTH_DEG * Math.PI / 180;
    const noise = makeGradientNoise(1013);
    // Crests: ridged noise, each octave weighted by the one before so detail gathers on the ridges.
    const ridged = (x, z) => {
      let sum = 0, norm = 0, amp = 0.5, w = 1, px = x / 13, pz = z / 13;
      for (let o = 0; o < 4; o++) {
        let n = 1 - abs(noise(px, pz));
        n = n * n * w;
        sum += n * amp;
        norm += amp;
        w = min(1, n * 2);
        const rx = (px * 0.8 - pz * 0.6) * 2.03 + 5.3;
        pz = (px * 0.6 + pz * 0.8) * 2.03 - 3.1;
        px = rx;
        amp *= 0.5;
      }
      return sum / norm;
    };
    // Worn slopes: finer octaves fade where the slope beneath them is steep, as erosion would leave them.
    const eroded = (x, z) => {
      let a = 0, b = 0.5, dx = 0, dz = 0, norm = 0, px = x / 26, pz = z / 26;
      const e = 0.02;
      for (let o = 0; o < 4; o++) {
        const n = noise(px, pz);
        dx += (noise(px + e, pz) - n) / e;
        dz += (noise(px, pz + e) - n) / e;
        a += b * n / (1 + dx * dx + dz * dz);
        norm += b;
        b *= 0.5;
        const rx = (px * 0.8 - pz * 0.6) * 2 + 1.7;
        pz = (px * 0.6 + pz * 0.8) * 2 - 2.9;
        px = rx;
      }
      return a / norm;
    };

    const H = new Float32Array(N * M);
    const pos = new Float32Array(N * M * 3);
    for (let j = 0; j < M; j++) {
      const r = R0 + (R1 - R0) * pow(j / (M - 1), ROW_BUNCH);
      const env = smoothstep(R0, R0 + 5, r) * (1 - smoothstep(R1 - 8, R1, r));
      const amp = AMP_NEAR + (AMP_FAR - AMP_NEAR) * smoothstep(R0 + 4, R1 - 10, r);
      for (let i = 0; i < N; i++) {
        const th = 2 * Math.PI * i / N;
        const x = r * Math.sin(th), z = -r * Math.cos(th);
        let dAz = th - sunAz;
        dAz -= 2 * Math.PI * Math.round(dAz / (2 * Math.PI));
        const notch = 1 - 0.9 * Math.exp(-(dAz / NOTCH) * (dAz / NOTCH));
        // Warped coordinates bend the ranges off the noise lattice.
        const wx = x + WARP * noise(x / 22 + 3.1, z / 22 - 1.7);
        const wz = z + WARP * noise(x / 22 - 7.3, z / 22 + 5.2);
        const massif = pow(smoothstep(-0.35, 0.6, noise(wx / 34 + 11.7, wz / 34 - 4.2)), 1.4);
        const shape = RIDGED_SHARE * ridged(wx, wz) + (1 - RIDGED_SHARE) * (0.5 + 0.5 * eroded(wx, wz));
        let y = SEA - 2.5 + env * notch * (1.5 + amp * massif * shape);
        const e = atan2(y - EYE, r);
        if (e > 0) y = EYE + r * Math.tan(CAP * Math.tanh(e / CAP)); // peaks ease under CAP
        const k = j * N + i;
        H[k] = y;
        pos[3 * k] = x;
        pos[3 * k + 1] = y;
        pos[3 * k + 2] = z;
      }
    }
    const idx = new Uint32Array((M - 1) * N * 6);
    let t = 0;
    for (let j = 0; j < M - 1; j++) {
      for (let i = 0; i < N; i++) {
        const a = j * N + i, b = j * N + (i + 1) % N;
        idx[t++] = a; idx[t++] = b; idx[t++] = a + N;
        idx[t++] = b; idx[t++] = b + N; idx[t++] = a + N;
      }
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    g.setIndex(new THREE.BufferAttribute(idx, 1));
    g.computeVertexNormals();
    const nrm = g.getAttribute('normal').array;

    const heightAt = (x, z) => {
      const r = sqrt(x * x + z * z);
      if (r <= R0 || r >= R1) return -1e9;
      let fi = atan2(x, -z) / (2 * Math.PI) * N;
      if (fi < 0) fi += N;
      const fj = pow((r - R0) / (R1 - R0), 1 / ROW_BUNCH) * (M - 1);
      const i0 = floor(fi) % N, i1 = (i0 + 1) % N, j0 = min(M - 2, floor(fj));
      const u = fi - floor(fi), v = fj - j0;
      const h0 = H[j0 * N + i0] + (H[j0 * N + i1] - H[j0 * N + i0]) * u;
      const h1 = H[(j0 + 1) * N + i0] + (H[(j0 + 1) * N + i1] - H[(j0 + 1) * N + i0]) * u;
      return h0 + (h1 - h0) * v;
    };
    let top = -Infinity;
    for (const y of H) if (y > top) top = y;
    const flat = Math.hypot(sun.x, sun.z), rise = sun.y / flat;
    const sx = sun.x / flat, sz = sun.z / flat;
    const c = (hex) => new THREE.Color(hex);
    const rockLit = c(L.rockLit), rockShade = c(L.rockShade), snowLit = c(L.snowLit), snowShade = c(L.snowShade);
    const col = new Float32Array(N * M * 3);
    const night = new Float32Array(N * M * 2); // snow cover and sky occlusion, for the moonlit shading
    for (let j = 0; j < M; j++) {
      for (let i = 0; i < N; i++) {
        const k = j * N + i;
        const x = pos[3 * k], y = H[k], z = pos[3 * k + 2];
        const nx = nrm[3 * k], ny = nrm[3 * k + 1], nz = nrm[3 * k + 2];
        const ndl = nx * sun.x + ny * sun.y + nz * sun.z;
        // Soft shadow: march toward the sun and keep the closest miss over the ridges.
        let shadow = 0;
        if (ndl > 0 && y > SEA - 1) {
          shadow = 1;
          for (let s = 1; s <= 24 && shadow > 0; s++) {
            const d = 0.3 + 0.12 * s * s;
            const ray = y + 0.05 + d * rise;
            if (ray > top) break;
            shadow = min(shadow, 6 * (ray - heightAt(x + sx * d, z + sz * d)) / d);
          }
          shadow = max(0, shadow);
        }
        const sunAmt = smoothstep(0, 0.45, ndl) * shadow;
        const sky = 0.5 + 0.5 * ny;
        const snowLine = 2.5 + 1.6 * noise(x / 6 + 40, z / 6);
        const snow = smoothstep(snowLine - 0.8, snowLine + 1, y) * smoothstep(0.4, 0.8, ny);
        // Valleys sit lower than their neighbours and catch less sky.
        const around = (H[j * N + (i + 1) % N] + H[j * N + (i + N - 1) % N] +
          H[min(M - 1, j + 1) * N + i] + H[max(0, j - 1) * N + i]) / 4;
        const ao = min(1, max(0.5, 1 - (around - y) * 0.3));
        night[2 * k] = snow;
        night[2 * k + 1] = ao;
        for (let ch = 0; ch < 3; ch++) {
          const key = ch === 0 ? 'r' : ch === 1 ? 'g' : 'b';
          const lit = rockLit[key] + (snowLit[key] - rockLit[key]) * snow;
          const shade = (rockShade[key] + (snowShade[key] - rockShade[key]) * snow) * sky;
          col[3 * k + ch] = (shade + (lit - shade) * sunAmt) * ao;
        }
      }
    }
    g.setAttribute('color', new THREE.BufferAttribute(col, 3));
    g.setAttribute('aNight', new THREE.BufferAttribute(night, 2));
    return g;
  }

  // A direction on the night sky from right ascension and declination, as seen from
  // NIGHT_LATITUDE_DEG at NIGHT_LST_HOURS, turned into world space (x right, y up, -z ahead).
  function celestialDir(raHours, decDeg) {
    const r = Math.PI / 180;
    const phi = NIGHT_LATITUDE_DEG * r, dec = decDeg * r;
    const h = (NIGHT_LST_HOURS - raHours) * 15 * r;
    const alt = Math.asin(Math.sin(dec) * Math.sin(phi) + Math.cos(dec) * Math.cos(phi) * Math.cos(h));
    // Compass azimuth, from north through east.
    const az = Math.atan2(-Math.cos(dec) * Math.sin(h),
      Math.sin(dec) * Math.cos(phi) - Math.cos(dec) * Math.sin(phi) * Math.cos(h));
    const w = az + (NIGHT_SOUTH_AZIMUTH_DEG - 180) * r;
    return { x: Math.cos(alt) * Math.sin(w), y: Math.sin(alt), z: -Math.cos(alt) * Math.cos(w) };
  }

  // The constellations drawn by night: [RA hours, Dec degrees, magnitude, colour class]
  // per star, and the lines between them as index paths.
  const NIGHT_CONSTELLATIONS = [
    { // Ursa Major, the Big Dipper
      stars: [[11.062, 61.75, 1.8, 3], [11.031, 56.38, 2.4, 1], [11.897, 53.69, 2.4, 1], [12.257, 57.03, 3.3, 1],
        [12.900, 55.96, 1.8, 1], [13.399, 54.93, 2.2, 1], [13.792, 49.31, 1.9, 0]],
      paths: [[0, 1, 2, 3, 0], [3, 4, 5, 6]],
    },
    { // Ursa Minor
      stars: [[2.530, 89.26, 2.0, 2], [17.537, 86.59, 4.4, 1], [16.766, 82.04, 4.2, 3], [15.734, 77.79, 4.3, 1],
        [14.845, 74.16, 2.1, 3], [15.345, 71.83, 3.0, 1], [16.292, 75.76, 5.0, 1]],
      paths: [[0, 1, 2, 3, 4, 5, 6, 3]],
    },
    { // Cassiopeia
      stars: [[0.153, 59.15, 2.3, 1], [0.675, 56.54, 2.2, 3], [0.945, 60.72, 2.4, 0], [1.430, 60.24, 2.7, 1],
        [1.907, 63.67, 3.4, 0]],
      paths: [[0, 1, 2, 3, 4]],
    },
    { // Cygnus
      stars: [[20.690, 45.28, 1.25, 1], [20.370, 40.26, 2.2, 2], [20.770, 33.97, 2.5, 3], [19.750, 45.13, 2.9, 0],
        [19.512, 27.96, 3.1, 3]],
      paths: [[0, 1, 4], [3, 1, 2]],
    },
    { // Lyra
      stars: [[18.616, 38.78, 0.03, 0], [18.739, 39.67, 4.7, 1], [18.746, 37.61, 4.4, 1], [18.908, 36.90, 4.3, 3],
        [18.982, 32.69, 3.2, 0], [18.835, 33.36, 3.5, 0]],
      paths: [[0, 1], [0, 2], [2, 3, 4, 5, 2]],
    },
    { // Aquila
      stars: [[19.846, 8.87, 0.77, 1], [19.771, 10.61, 2.7, 3], [19.922, 6.41, 3.7, 2], [19.425, 3.11, 3.4, 1],
        [19.104, -4.88, 3.4, 0]],
      paths: [[1, 0, 2], [0, 3, 4]],
    },
    { // Scorpius
      stars: [[16.091, -19.81, 2.6, 0], [16.006, -22.62, 2.3, 0], [15.981, -26.11, 2.9, 0], [16.353, -25.59, 2.9, 0],
        [16.490, -26.43, 1.0, 4], [16.598, -28.22, 2.8, 0], [16.836, -34.29, 2.3, 3], [16.864, -38.05, 3.0, 0],
        [16.910, -42.36, 3.6, 3], [17.203, -43.24, 3.3, 1], [17.622, -43.00, 1.9, 2], [17.793, -40.13, 3.0, 2],
        [17.708, -39.03, 2.4, 0], [17.560, -37.10, 1.6, 0]],
      paths: [[0, 1, 2], [1, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]],
    },
    { // Sagittarius, the Teapot
      stars: [[18.403, -34.38, 1.8, 0], [18.350, -29.83, 2.7, 3], [18.466, -25.42, 2.8, 3], [18.921, -26.30, 2.0, 0],
        [19.043, -29.88, 2.6, 1], [18.761, -26.99, 3.2, 0], [19.116, -27.67, 3.3, 3], [18.097, -30.42, 3.0, 3]],
      paths: [[0, 7, 1, 0], [1, 5, 4, 0], [2, 1], [2, 5], [5, 3, 6, 4]],
    },
  ];
  // Star colour classes, blue-white to red, in display space.
  const STAR_CLASSES = ['#b9c9ff', '#f4f3ff', '#fff1d8', '#ffcf9a', '#ffb07a'];

  // Seeded stars for the night sky. Each star is a quad: four corners sharing one direction.
  function buildStarGeometry() {
    let seed = 0x9e3779b9 >>> 0;
    const rand = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
    const galN = celestialDir(12.8573, 27.128), core = celestialDir(17.7611, -28.936);
    const along = (core.x * galN.x + core.y * galN.y + core.z * galN.z);
    let ex = core.x - galN.x * along, ey = core.y - galN.y * along, ez = core.z - galN.z * along;
    const el = Math.hypot(ex, ey, ez); ex /= el; ey /= el; ez /= el;
    const wx = galN.y * ez - galN.z * ey, wy = galN.z * ex - galN.x * ez, wz = galN.x * ey - galN.y * ex;
    const minY = Math.sin(0.5 * Math.PI / 180);
    const stars = []; // [x, y, z, flux, class]
    const pickClass = (u) => (u < 0.10 ? 0 : u < 0.55 ? 1 : u < 0.85 ? 2 : u < 0.97 ? 3 : 4);
    // A point at galactic longitude l (0 at the core) and latitude b.
    const onBand = (l, b) => {
      const cb = Math.cos(b), sb = Math.sin(b), cl = Math.cos(l), sl = Math.sin(l);
      return [cb * (cl * ex + sl * wx) + sb * galN.x, cb * (cl * ey + sl * wy) + sb * galN.y, cb * (cl * ez + sl * wz) + sb * galN.z];
    };
    const FIELD = 2600;
    while (stars.length < FIELD) {
      let x, y, z;
      if (rand() < 0.7) {
        y = rand() * 2 - 1;
        const a = rand() * 2 * Math.PI, c = Math.sqrt(1 - y * y);
        x = c * Math.sin(a); z = -c * Math.cos(a);
      } else {
        // Crowd toward the galactic plane, and toward the core along it.
        const l = rand() < 0.4 ? (rand() + rand() + rand() - 1.5) * 0.9 : (rand() * 2 - 1) * Math.PI;
        [x, y, z] = onBand(l, (rand() + rand() + rand() - 1.5) * 0.22);
      }
      if (y < minY) continue;
      stars.push([x, y, z, 0.05 + 0.7 * Math.pow(rand(), 5), pickClass(rand())]);
    }
    // A dust of faint stars packed along the band, thickest round the core.
    const BAND = FIELD + 2400;
    while (stars.length < BAND) {
      const l = rand() < 0.5 ? (rand() + rand() + rand() - 1.5) * 0.8 : (rand() * 2 - 1) * Math.PI;
      const [x, y, z] = onBand(l, (rand() + rand() + rand() + rand() - 2) * 0.09);
      if (y < minY) continue;
      stars.push([x, y, z, 0.03 + 0.2 * Math.pow(rand(), 4), pickClass(rand())]);
    }
    const named = [];
    for (const c of NIGHT_CONSTELLATIONS) {
      const dirs = c.stars.map(([ra, dec, mag, cls]) => {
        const d = celestialDir(ra, dec);
        stars.push([d.x, d.y, d.z, Math.min(3, Math.pow(10, -0.4 * (mag - 1.5))), cls]);
        return d;
      });
      named.push({ dirs, paths: c.paths });
    }
    const n = stars.length;
    const pos = new Float32Array(n * 12), corner = new Float32Array(n * 8);
    const star = new Float32Array(n * 12), colour = new Float32Array(n * 12);
    const idx = new Uint32Array(n * 6);
    const rgb = STAR_CLASSES.map((hex) => {
      const v = parseInt(hex.slice(1), 16);
      return [(v >> 16 & 255) / 255, (v >> 8 & 255) / 255, (v & 255) / 255];
    });
    const CORNERS = [-1, -1, 1, -1, 1, 1, -1, 1];
    for (let i = 0; i < n; i++) {
      const [x, y, z, f, cls] = stars[i];
      const size = 0.1 + 0.12 * Math.sqrt(f);
      const phase = rand();
      for (let v = 0; v < 4; v++) {
        const k = i * 4 + v;
        pos[3 * k] = x * STAR_RADIUS; pos[3 * k + 1] = y * STAR_RADIUS; pos[3 * k + 2] = z * STAR_RADIUS;
        corner[2 * k] = CORNERS[2 * v]; corner[2 * k + 1] = CORNERS[2 * v + 1];
        star[3 * k] = size; star[3 * k + 1] = f; star[3 * k + 2] = phase;
        colour[3 * k] = rgb[cls][0]; colour[3 * k + 1] = rgb[cls][1]; colour[3 * k + 2] = rgb[cls][2];
      }
      const a = i * 4;
      idx.set([a, a + 1, a + 2, a, a + 2, a + 3], i * 6);
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    g.setAttribute('aCorner', new THREE.BufferAttribute(corner, 2));
    g.setAttribute('aStar', new THREE.BufferAttribute(star, 3));
    g.setAttribute('aColor', new THREE.BufferAttribute(colour, 3));
    g.setIndex(new THREE.BufferAttribute(idx, 1));
    return { geometry: g, named, count: n };
  }

  // Thin ribbons along the great circles between constellation stars, stopped short of each star.
  function buildConstellationGeometry(named) {
    const R = STAR_RADIUS - 0.5, HALF = 0.05, GAP = 0.7 * Math.PI / 180, STEP = 2 * Math.PI / 180;
    const pos = [], vs = [], idx = [];
    const unit = (x, y, z) => { const l = Math.hypot(x, y, z); return [x / l, y / l, z / l]; };
    for (const { dirs, paths } of named) {
      for (const path of paths) {
        for (let p = 0; p + 1 < path.length; p++) {
          const A = dirs[path[p]], B = dirs[path[p + 1]];
          const cos = Math.max(-1, Math.min(1, A.x * B.x + A.y * B.y + A.z * B.z));
          const ang = Math.acos(cos);
          if (ang <= 2 * GAP) continue;
          // T: unit tangent at A toward B.
          const T = unit(B.x - A.x * cos, B.y - A.y * cos, B.z - A.z * cos);
          const steps = Math.max(1, Math.ceil((ang - 2 * GAP) / STEP));
          const base = pos.length / 3;
          for (let s = 0; s <= steps; s++) {
            const th = GAP + (ang - 2 * GAP) * s / steps;
            const c = Math.cos(th), si = Math.sin(th);
            const P = [A.x * c + T[0] * si, A.y * c + T[1] * si, A.z * c + T[2] * si];
            const D = [-A.x * si + T[0] * c, -A.y * si + T[1] * c, -A.z * si + T[2] * c];
            const side = unit(P[1] * D[2] - P[2] * D[1], P[2] * D[0] - P[0] * D[2], P[0] * D[1] - P[1] * D[0]);
            for (const v of [-1, 1]) {
              pos.push(P[0] * R + side[0] * HALF * v, P[1] * R + side[1] * HALF * v, P[2] * R + side[2] * HALF * v);
              vs.push(v);
            }
            if (s < steps) {
              const k = base + s * 2;
              idx.push(k, k + 1, k + 3, k, k + 3, k + 2);
            }
          }
        }
      }
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(pos), 3));
    g.setAttribute('aV', new THREE.BufferAttribute(new Float32Array(vs), 1));
    g.setIndex(new THREE.BufferAttribute(new Uint32Array(idx), 1));
    return g;
  }

  // One shooting star: a strip along a great circle, placed by uniforms each flight.
  function buildMeteorGeometry() {
    const SEG = 8;
    const u = [], v = [], pos = [], idx = [];
    for (let s = 0; s <= SEG; s++) {
      for (const side of [-1, 1]) { u.push(s / SEG); v.push(side); pos.push(0, 0, 0); }
      // Wound to face the centre, where the viewer stands; the other way round they are culled.
      if (s < SEG) { const k = s * 2; idx.push(k, k + 3, k + 1, k, k + 2, k + 3); }
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(pos), 3));
    g.setAttribute('aU', new THREE.BufferAttribute(new Float32Array(u), 1));
    g.setAttribute('aV', new THREE.BufferAttribute(new Float32Array(v), 1));
    g.setIndex(new THREE.BufferAttribute(new Uint32Array(idx), 1));
    return g;
  }

  const NIGHT_STAR_VERTEX = `
    attribute vec2 aCorner;
    attribute vec3 aStar; // size, flux, twinkle phase
    attribute vec3 aColor;
    uniform float uNight, uTime;
    uniform vec3 uTint, uMoonDir;
    varying vec3 vColor;
    varying vec2 vCorner;
    void main() {
      vec3 dir = normalize(position);
      // Thicker air near the horizon: dimmer, redder, and twinkling harder.
      float ext = smoothstep(0.0, 0.25, dir.y);
      float tw = mix(0.45, 0.12, smoothstep(0.0, 0.5, dir.y));
      float twinkle = 1.0 + tw * sin(uTime * (2.3 + 2.9 * aStar.z) + aStar.z * 37.0) * sin(uTime * 1.31 + aStar.z * 11.0);
      float moon = 1.0 - 0.95 * exp(-(1.0 - dot(dir, uMoonDir)) / 0.02);
      float b = 1.4 * min(aStar.y, 1.2) * (0.25 + 0.75 * ext) * twinkle * moon * uNight;
      vColor = aColor * mix(vec3(1.0, 0.72, 0.5), vec3(1.0), ext) * b * uTint;
      vCorner = aCorner;
      vec4 mv = modelViewMatrix * vec4(position, 1.0);
      mv.xy += aCorner * aStar.x;
      gl_Position = projectionMatrix * mv;
    }
  `;
  const NIGHT_STAR_FRAGMENT = `
    varying vec3 vColor;
    varying vec2 vCorner;
    void main() {
      float g = exp(-dot(vCorner, vCorner) * 6.0);
      gl_FragColor = vec4(vColor * g, 1.0);
    }
  `;
  const NIGHT_LINE_VERTEX = `
    attribute float aV;
    varying float vV;
    void main() {
      vV = aV;
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }
  `;
  const NIGHT_LINE_FRAGMENT = `
    uniform float uNight, uReveal;
    uniform vec3 uTint, uLine;
    varying float vV;
    void main() {
      float a = exp(-vV * vV * 3.0) * 0.18 * uReveal * uNight;
      gl_FragColor = vec4(uLine * uTint * a, 1.0);
    }
  `;
  const NIGHT_METEOR_VERTEX = `
    attribute float aU;
    attribute float aV;
    uniform vec3 uMeteorS, uMeteorT;
    uniform float uMeteorHead, uMeteorTail;
    varying float vU;
    varying float vV;
    void main() {
      float th = mix(uMeteorHead, uMeteorTail, aU);
      vec3 p = cos(th) * uMeteorS + sin(th) * uMeteorT;
      vec3 along = -sin(th) * uMeteorS + cos(th) * uMeteorT;
      vec3 side = normalize(cross(p, along));
      vec3 world = p * ${(STAR_RADIUS - 1).toFixed(1)} + side * aV * 0.25 * (1.0 - 0.7 * aU);
      vU = aU;
      vV = aV;
      gl_Position = projectionMatrix * viewMatrix * vec4(world, 1.0);
    }
  `;
  const NIGHT_METEOR_FRAGMENT = `
    uniform float uNight, uMeteorFade;
    uniform vec3 uTint, uMeteor;
    varying float vU;
    varying float vV;
    void main() {
      float a = (pow(1.0 - vU, 1.5) + 1.5 * exp(-vU * 25.0)) * exp(-vV * vV * 4.0) * uMeteorFade * uNight;
      gl_FragColor = vec4(uMeteor * uTint * a, 1.0);
    }
  `;

  // The world: sky and mountains built once and shared by both modes, plus the stars,
  // constellation lines and shooting star that only the night shows. One uniforms object
  // carries the sun and moon, the drift, the dim and the night blend to every mesh.
  function buildWorld() {
    if (worldSky || !THREE || !scene) return;
    const L = WORLD_PALETTE.light, D = WORLD_PALETTE.dark;
    const az = SUN_AZIMUTH_DEG * Math.PI / 180, el = SUN_ELEVATION_DEG * Math.PI / 180;
    const sun = new THREE.Vector3(Math.cos(el) * Math.sin(az), Math.sin(el), -Math.cos(el) * Math.cos(az));
    const maz = MOON_AZIMUTH_DEG * Math.PI / 180, mel = MOON_ELEVATION_DEG * Math.PI / 180;
    const moon = new THREE.Vector3(Math.cos(mel) * Math.sin(maz), Math.sin(mel), -Math.cos(mel) * Math.cos(maz));
    const taz = TOWN_AZIMUTH_DEG * Math.PI / 180;
    const galN = celestialDir(12.8573, 27.128), core = celestialDir(17.7611, -28.936);
    const uGalN = new THREE.Vector3(galN.x, galN.y, galN.z).normalize();
    const uGalE = new THREE.Vector3(core.x, core.y, core.z).addScaledVector(uGalN, -(core.x * galN.x + core.y * galN.y + core.z * galN.z)).normalize();
    worldUniforms = {
      uSunDir: { value: sun },
      uTime: { value: 0 },
      uTint: { value: new THREE.Color(1, 1, 1) },
      uCloudTex: { value: bakeCloudTexture() },
      uSeaY: { value: WORLD_SEA_Y },
      uNight: { value: 0 },
      uReveal: { value: 1 },
      uMoonDir: { value: moon },
      uTownDir: { value: new THREE.Vector3(Math.sin(taz), 0, -Math.cos(taz)) },
      uAuroraAz: { value: AURORA_AZIMUTH_DEG * Math.PI / 180 },
      uGalN: { value: uGalN },
      uGalE: { value: uGalE },
    };
    const colours = {
      uZenith: 'zenith', uMidSun: 'midSun', uMidAway: 'midAway', uHorizonSun: 'horizonSun',
      uHorizonAway: 'horizonAway', uBelt: 'belt', uShadowBand: 'shadowBand', uSunHaze: 'sunHaze',
      uSunColor: 'sun', uCloudLit: 'cloudLit', uCloudShade: 'cloudShade', uSeaLit: 'seaLit',
      uSeaAway: 'seaAway', uSeaShade: 'seaShade',
    };
    for (const name in colours) worldUniforms[name] = { value: new THREE.Color(L[colours[name]]) };
    const nightColours = {
      uNZenith: 'zenith', uNMid: 'mid', uNHorizon: 'horizon', uNAirglow: 'airglow', uNTown: 'town',
      uNMoon: 'moon', uNMoonHaze: 'moonHaze', uNSeaLit: 'seaLit', uNSeaAway: 'seaAway', uNSeaShade: 'seaShade',
      uNRockLit: 'rockLit', uNRockShade: 'rockShade', uNSnowLit: 'snowLit', uNSnowShade: 'snowShade',
      uGalaxyWarm: 'galaxyWarm', uGalaxyCool: 'galaxyCool', uGalaxyPink: 'galaxyPink', uAuroraLow: 'auroraLow', uAuroraHigh: 'auroraHigh',
    };
    for (const name in nightColours) worldUniforms[name] = { value: new THREE.Color(D[nightColours[name]]) };
    // Lines and meteor add straight onto the framebuffer, so their colours stay in display space.
    const display = (hex) => new THREE.Color().setRGB(...[16, 8, 0].map((sh) => (parseInt(hex.slice(1), 16) >> sh & 255) / 255));
    worldUniforms.uLine = { value: display(D.line) };
    worldUniforms.uMeteor = { value: display(D.meteor) };
    const make = (geometry, material, order) => {
      const m = new THREE.Mesh(geometry, material);
      m.renderOrder = order;
      m.frustumCulled = false;
      m.visible = false;
      scene.add(m);
      return m;
    };
    worldSky = make(new THREE.SphereGeometry(60, 32, 16), new THREE.ShaderMaterial({
      uniforms: worldUniforms,
      vertexShader: `
        varying vec3 vWorld;
        void main() {
          vec4 w = modelMatrix * vec4(position, 1.0);
          vWorld = w.xyz;
          gl_Position = projectionMatrix * viewMatrix * w;
        }
      `,
      fragmentShader: WORLD_GLSL_PARS + WORLD_SKY_FRAGMENT,
      side: THREE.BackSide, // seen from the centre
      depthWrite: false,
    }), -10);
    worldMountains = make(buildWorldTerrain(L, sun), new THREE.ShaderMaterial({
      uniforms: worldUniforms,
      vertexShader: `
        varying vec3 vWorld;
        varying vec3 vRock;
        varying vec3 vNormal;
        attribute vec2 aNight;
        varying vec2 vNight;
        void main() {
          vec4 w = modelMatrix * vec4(position, 1.0);
          vWorld = w.xyz;
          vRock = color;
          vNight = aNight;
          vNormal = normal;
          gl_Position = projectionMatrix * viewMatrix * w;
        }
      `,
      fragmentShader: WORLD_GLSL_PARS + WORLD_TERRAIN_FRAGMENT,
      vertexColors: true,
    }), -9);
    // The night layers sit in the opaque queue between the sky and the peaks, adding light
    // onto the sky without writing depth, so the range drawn after them covers them.
    const additive = (vertexShader, fragmentShader, uniforms) => new THREE.ShaderMaterial({
      uniforms, vertexShader, fragmentShader,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      transparent: false,
    });
    const stars = buildStarGeometry();
    worldStars = make(stars.geometry, additive(NIGHT_STAR_VERTEX, NIGHT_STAR_FRAGMENT, worldUniforms), -9.8);
    worldLines = make(buildConstellationGeometry(stars.named), additive(NIGHT_LINE_VERTEX, NIGHT_LINE_FRAGMENT, worldUniforms), -9.7);
    worldMeteorUniforms = Object.assign({}, worldUniforms, {
      uMeteorS: { value: new THREE.Vector3(0, 1, 0) },
      uMeteorT: { value: new THREE.Vector3(1, 0, 0) },
      uMeteorHead: { value: 0 },
      uMeteorTail: { value: 0 },
      uMeteorFade: { value: 0 },
    });
    worldMeteor = make(buildMeteorGeometry(), additive(NIGHT_METEOR_VERTEX, NIGHT_METEOR_FRAGMENT, worldMeteorUniforms), -9.6);
  }

  function worldObjectMeshes() { return [worldSky, worldMountains, worldStars, worldLines, worldMeteor]; }

  // The sky and range stand in both modes; the night layers show while any night remains.
  function applyWorldMode() {
    const dark = readVRTheme() === 'dark';
    if (worldSky) worldSky.visible = true;
    if (worldMountains) worldMountains.visible = true;
    const night = dark || worldNight > 0;
    if (worldStars) worldStars.visible = night;
    if (worldLines) worldLines.visible = night;
    if (worldMeteor) worldMeteor.visible = night && !!worldMeteorFlight;
  }

  // ─── Ground globe (reels) ───────────────────────────────────────────
  // A second instance of the shared globe (createEarthGlobe), under the viewer
  // in reels mode with its top 1.6 m below the eye (on the floor for a standing
  // viewer), so the viewer stands on a small planet. It spins slowly; a reel with a location turns that place to rest
  // ahead of and below the eye, north pointing away, and marks it with a pin,
  // a pulsing ring, a light beam and a name tag.
  const GROUND_GLOBE_R = 1.5; // small enough that the 4096 px map reads sharp (~2.3 mm per px)
  const GROUND_EYE_DROP = 1.6; // globe top this far below the live eye, seated or standing
  const GROUND_EYE_FOLLOW_MS = 1500; // eye-height smoothing: sitting or standing glides, a nod does not
  const GROUND_REST_DEG = 25; // the place rests this far round from the top: ~70° below the eye
  const GROUND_CRUISE_LAT = 25; // latitude that drifts past the resting point while spinning
  const GROUND_SPIN_DEG_PER_S = 1.5;
  const GROUND_FADE_MS = 400;
  const GROUND_RING_MS = 1800;
  const GROUND_PIN_H = 0.12;
  const GROUND_BEAM_H = 0.28; // short enough that beam and tag stay well below the dome video's lower edge (~43° down)
  const GROUND_TAG_LIFT = 0.33; // tag centre above the place, m: the tag sits on the beam's top
  // A portrait screen's lower edge reaches ~60° down: a shorter beam drops
  // the tag below it, and the globe fades while the screen hangs past its top.
  const GROUND_BEAM_H_TALL = 0.14;
  const GROUND_SCREEN_FADE_DEG = 5; // overlap over which the globe fades out
  const GROUND_TAG_W_M = 0.4;
  let groundGlobe = null; // { mesh, rim }
  let groundGlobeTexture = null;
  let groundBaseVersion = -1;
  let groundQuat = { x: 0, y: 0, z: 0, w: 1 };
  let groundSeek = null; // { from, to, start, ms }
  let groundSpinning = true;
  let groundKey = null;
  let groundLon = 0;
  let groundPlace = null; // { lat, lon, text } of the current reel
  let groundHighlight = null;
  let groundHighlightAlpha = 0;
  let groundHighlightTarget = 0;
  let groundTag = null; // { mesh, ctx, texture, key }
  let groundLastT = -1;
  let groundScreenFade = 1; // groundFadeUnderScreen, once a frame
  let groundEyeY = null; // smoothed live eye height; null until the first frame

  // Pose that brings (lat, lon) to the resting point with north pointing away.
  function groundTargetQuat(lat, lon) {
    const a = GROUND_REST_DEG * Math.PI / 180;
    const src = earthGeographicBasis(lat, lon);
    const rest = qFromBasis({ x: 1, y: 0, z: 0 }, { x: 0, y: -Math.sin(a), z: -Math.cos(a) }, { x: 0, y: Math.cos(a), z: -Math.sin(a) });
    return qMultiply(rest, qConjugate(qFromBasis(src.east, src.north, src.normal)));
  }

  function buildGroundGlobe() {
    if (groundGlobe || !THREE || !scene) return;
    ensureEarthBaseCanvas();
    // Base map only: Earth view's heat zones would compete with the reel's own mark.
    if (earthBaseCanvas) groundGlobeTexture = configureEarthMapTexture(new THREE.CanvasTexture(earthBaseCanvas));
    groundGlobe = createEarthGlobe(GROUND_GLOBE_R, 96, 64, groundGlobeTexture || earthMapTexture);
    const mesh = groundGlobe.mesh;
    mesh.position.set(0, -GROUND_EYE_DROP - GROUND_GLOBE_R, 0);
    groundQuat = groundTargetQuat(GROUND_CRUISE_LAT, groundLon);
    mesh.quaternion.set(groundQuat.x, groundQuat.y, groundQuat.z, groundQuat.w);
    groundHighlight = buildGroundHighlight();
    if (groundHighlight) mesh.add(groundHighlight);
    groundTag = buildGroundTag();
    mesh.visible = sceneMode !== 'earth';
    scene.add(mesh);
  }

  // Pin, ring and beam stand on the surface: local +y is the surface normal.
  function buildGroundHighlight() {
    try {
      const accent = echoHex('accent', '#c2250e');
      const group = new THREE.Group();
      group.visible = false;
      const pinScale = GROUND_PIN_H / 0.0735;
      const pin = new THREE.Mesh(earthPinGeometry(), new THREE.MeshBasicMaterial(
        Object.assign(earthPinMaterialOptions(accent), { transparent: true, opacity: 0 })));
      pin.scale.setScalar(pinScale);
      pin.position.y = 0.035 * pinScale;
      const ringGeo = new THREE.RingGeometry(0.07, 0.085, 48);
      ringGeo.rotateX(-Math.PI / 2);
      const ring = new THREE.Mesh(ringGeo, new THREE.MeshBasicMaterial({
        color: accent, transparent: true, opacity: 0, blending: THREE.AdditiveBlending,
        depthWrite: false, side: THREE.DoubleSide,
      }));
      ring.position.y = 0.004;
      const beamGeo = new THREE.CylinderGeometry(0.09, 0.04, GROUND_BEAM_H, 32, 1, true);
      beamGeo.translate(0, GROUND_BEAM_H / 2, 0);
      const beam = new THREE.Mesh(beamGeo, new THREE.ShaderMaterial({
        uniforms: { uColor: { value: new THREE.Color(accent) }, uOpacity: { value: 0 } },
        vertexShader: `
          varying float vH;
          void main() {
            vH = position.y / ${GROUND_BEAM_H.toFixed(3)};
            gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
          }`,
        fragmentShader: `
          uniform vec3 uColor;
          uniform float uOpacity;
          varying float vH;
          void main() {
            gl_FragColor = vec4(uColor, pow(1.0 - clamp(vH, 0.0, 1.0), 1.6) * uOpacity);
            #include <colorspace_fragment>
          }`,
        transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide,
      }));
      for (const part of [pin, ring, beam]) part.frustumCulled = false;
      group.add(beam, ring, pin);
      group.userData = { pin, ring, beam };
      return group;
    } catch (e) { return null; }
  }

  function buildGroundTag() {
    const ui = getUICanvas();
    if (!ui || !ui.renderGroundPlaceTagCanvas || typeof document === 'undefined') return null;
    try {
      const { canvas, ctx } = createPanelCanvas(ui.GROUND_TAG_W, ui.GROUND_TAG_H);
      const texture = applyEarthTileSampling(new THREE.CanvasTexture(canvas));
      try { if (THREE.SRGBColorSpace !== undefined) texture.colorSpace = THREE.SRGBColorSpace; } catch (e) {}
      const h = GROUND_TAG_W_M * ui.GROUND_TAG_H / ui.GROUND_TAG_W;
      const mesh = new THREE.Mesh(new THREE.PlaneGeometry(GROUND_TAG_W_M, h), new THREE.MeshBasicMaterial({
        map: texture, transparent: true, opacity: 0, depthWrite: false, side: THREE.DoubleSide,
      }));
      mesh.visible = false;
      mesh.renderOrder = 5;
      scene.add(mesh);
      return { mesh, ctx, texture, key: '' };
    } catch (e) { return null; }
  }

  // The globe's share of a theme switch beyond the shared rim: accent parts and the tag.
  function recolourGroundGlobe() {
    if (groundTag) groundTag.key = '';
    const parts = groundHighlight && groundHighlight.userData;
    if (!parts || !parts.pin) return;
    const accent = echoHex('accent', '#c2250e');
    parts.pin.material.color.set(accent);
    parts.ring.material.color.set(accent);
    parts.beam.material.uniforms.uColor.value.set(accent);
  }

  // null, '' and undefined are missing, never 0 (Number(null) === 0).
  function groundCoord(v, limit) {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) && Math.abs(n) <= limit ? n : null;
  }
  function currentReelPlace() {
    let item = null;
    try {
      const list = callbacks.getPlaylist ? callbacks.getPlaylist() : null;
      const i = callbacks.getCurrentIndex ? callbacks.getCurrentIndex() : -1;
      item = list ? list[i] : null;
    } catch (e) {}
    const loc = item && item.location;
    if (!loc) return null;
    const lat = groundCoord(loc.lat, 90), lon = groundCoord(loc.lon, 180);
    if (lat === null || lon === null) return null;
    const text = [loc.city, loc.country].filter(Boolean).join(', ') || String(loc.display_name || '');
    return { lat, lon, text };
  }

  function startGroundSeek(to, time) {
    const from = groundQuat;
    const d = Math.min(1, Math.abs(from.x * to.x + from.y * to.y + from.z * to.z + from.w * to.w));
    groundSeek = { from, to, start: time, ms: 1200 + 1400 * (2 * Math.acos(d)) / Math.PI };
    groundSpinning = false;
  }

  // Acts only when the current reel's place changes.
  function trackGroundPlace(time) {
    const place = currentReelPlace();
    const key = place ? place.lat.toFixed(4) + ',' + place.lon.toFixed(4) : '';
    if (key === groundKey) {
      if (place && groundPlace) groundPlace.text = place.text;
      return;
    }
    const first = groundKey === null;
    groundKey = key;
    groundHighlightTarget = 0;
    if (place) {
      groundPlace = place;
      groundLon = place.lon;
      groundHighlightAlpha = 0;
      const u = locationToUnit(place.lat, place.lon);
      if (groundHighlight) {
        groundHighlight.position.set(u.x * GROUND_GLOBE_R, u.y * GROUND_GLOBE_R, u.z * GROUND_GLOBE_R);
        groundHighlight.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), new THREE.Vector3(u.x, u.y, u.z));
      }
      startGroundSeek(groundTargetQuat(place.lat, place.lon), time);
    } else {
      // The mark fades where it stands while the globe turns back to the cruise latitude.
      groundPlace = null;
      if (!first) startGroundSeek(groundTargetQuat(GROUND_CRUISE_LAT, groundLon), time);
    }
  }

  // Follows the live eye height, smoothed, so a seated, standing or crouching
  // viewer keeps the globe, pin and tag the same distance below the video.
  function followGroundEye(dt) {
    const eye = getHeadPosition().y;
    if (!Number.isFinite(eye)) return;
    // The first XR frame's pose is the real eye; snap to it rather than glide from the default camera.
    const seed = sessionEyeY !== null ? sessionEyeY : eye;
    groundEyeY = groundEyeY === null || reducedMotion
      ? seed
      : groundEyeY + (eye - groundEyeY) * (1 - Math.exp(-dt / GROUND_EYE_FOLLOW_MS));
    groundGlobe.mesh.position.y = groundEyeY - GROUND_EYE_DROP - GROUND_GLOBE_R;
  }

  // Once a frame, next to updateWorld.
  function updateGroundGlobe(time) {
    if (!groundGlobe) return;
    const now = Number.isFinite(time) ? time : 0;
    const dt = groundLastT < 0 ? 0 : Math.max(0, Math.min(250, now - groundLastT));
    groundLastT = now;
    const mesh = groundGlobe.mesh;
    mesh.visible = sceneMode !== 'earth' && !(sphereMesh && sphereMesh.visible);
    if (!mesh.visible) {
      if (groundTag) groundTag.mesh.visible = false;
      return;
    }
    // Same base canvas as Earth view: a theme change or a late photo lands here too.
    if (earthBaseStale) { earthMapDirty = true; refreshEarthTexture(); }
    if (groundGlobeTexture && groundBaseVersion !== earthBaseVersion) {
      groundBaseVersion = earthBaseVersion;
      groundGlobeTexture.needsUpdate = true;
    }
    followGroundEye(dt);
    trackGroundPlace(now);
    if (groundSeek) {
      const t = reducedMotion ? 1 : Math.max(0, Math.min(1, (now - groundSeek.start) / groundSeek.ms));
      const e = t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
      groundQuat = qSlerp(groundSeek.from, groundSeek.to, e);
      if (t >= 1) {
        groundQuat = groundSeek.to;
        groundSeek = null;
        groundSpinning = !groundPlace;
        groundHighlightTarget = groundPlace ? 1 : 0;
      }
    } else if (groundSpinning && !reducedMotion && dt > 0) {
      groundQuat = qMultiply(groundQuat, qFromAxisAngle({ x: 0, y: 1, z: 0 }, GROUND_SPIN_DEG_PER_S * Math.PI / 180 * dt / 1000));
    }
    mesh.quaternion.set(groundQuat.x, groundQuat.y, groundQuat.z, groundQuat.w);
    // Dims with the sky while a reel plays; the mark itself stays lit.
    const k = 1 - worldDim;
    const mat = mesh.material;
    if (mat.map) mat.color.setRGB(k, k, k);
    else { mat.color.set(earthPalette().sea); mat.color.multiplyScalar(k); }
    groundScreenFade = groundFadeUnderScreen();
    const transparent = groundScreenFade < 1;
    if (mat.transparent !== transparent) { mat.transparent = transparent; mat.needsUpdate = true; }
    mat.opacity = groundScreenFade;
    if (groundGlobe.rim) groundGlobe.rim.material.opacity = earthRimOpacity * k * groundScreenFade;
    const step = reducedMotion ? 1 : dt / GROUND_FADE_MS;
    groundHighlightAlpha = groundHighlightAlpha < groundHighlightTarget
      ? Math.min(groundHighlightTarget, groundHighlightAlpha + step)
      : Math.max(groundHighlightTarget, groundHighlightAlpha - step);
    applyGroundHighlight(now);
  }

  // Portrait only: 1 while the screen's lowest point stays above the globe's
  // top as seen from the eye, falling to 0 over GROUND_SCREEN_FADE_DEG of
  // overlap. A video faded out by looking down gives the globe back.
  function groundFadeUnderScreen() {
    if (screenAspect >= 1 || !screenMesh || !screenMesh.visible) return 1;
    const head = getHeadPosition();
    const low = screenLowestElevation(head);
    if (low === null) return 1;
    const drop = head.y - groundGlobe.mesh.position.y;
    const top = Math.asin(Math.min(1, GROUND_GLOBE_R / drop)) - Math.PI / 2;
    const t = Math.max(0, Math.min(1, (top - low) / (GROUND_SCREEN_FADE_DEG * Math.PI / 180)));
    return 1 - t * t * (3 - 2 * t) * screenLookFade;
  }

  // The portrait beam is GROUND_BEAM_H_TALL; the tag still sits on its top.
  function groundTagLift() {
    return screenAspect < 1 ? GROUND_TAG_LIFT - GROUND_BEAM_H + GROUND_BEAM_H_TALL : GROUND_TAG_LIFT;
  }

  function applyGroundHighlight(now) {
    const a = groundHighlightAlpha * groundScreenFade;
    const parts = groundHighlight && groundHighlight.userData;
    if (parts && parts.pin) {
      groundHighlight.visible = a > 0.001;
      parts.pin.material.opacity = a;
      const phase = reducedMotion ? 0.35 : (now % GROUND_RING_MS) / GROUND_RING_MS;
      parts.ring.scale.setScalar(1 + 1.2 * phase);
      parts.ring.material.opacity = a * 0.9 * (1 - phase);
      parts.beam.material.uniforms.uOpacity.value = a * 0.55;
      parts.beam.scale.y = screenAspect < 1 ? GROUND_BEAM_H_TALL / GROUND_BEAM_H : 1;
    }
    if (!groundTag) return;
    groundTag.mesh.visible = a > 0.001 && !!groundHighlight;
    if (!groundTag.mesh.visible) return;
    if (groundPlace) paintGroundTag();
    groundTag.mesh.material.opacity = a;
    const p = groundTagCentre();
    groundTag.mesh.position.set(p.x, p.y, p.z);
    const head = getHeadPosition();
    groundTag.mesh.lookAt(head.x, head.y, head.z);
  }

  // World point GROUND_TAG_LIFT above the highlighted place.
  function groundTagCentre() {
    const local = groundHighlight.position;
    const n = vNorm(qRotate(groundQuat, { x: local.x, y: local.y, z: local.z }));
    const r = GROUND_GLOBE_R + groundTagLift();
    return { x: n.x * r, y: n.y * r + groundGlobe.mesh.position.y, z: n.z * r };
  }

  // Looking down at the ground globe fades the head-locked video out, so it
  // never draws over the globe; looking back up brings it back. Runs after
  // applySceneVisibility, which resets the meshes' visibility every frame.
  // Keyed on the screen's bottom edge: the angles are the square screen's
  // centre pitch, and a taller screen (lower bottom edge) fades sooner. A
  // lazily following screen uses its own pitch, not the head's.
  const SCREEN_FADE_FROM_DEG = 30;
  const SCREEN_FADE_TO_DEG = 40;
  let screenLookFade = 1;
  function updateScreenLookFade() {
    let f = 1;
    if (lockApplies() && sceneMode !== 'earth' && groundGlobe && groundGlobe.mesh.visible) {
      const q = getHeadQuaternion();
      if (q) {
        const fwd = qRotate(q, { x: 0, y: 0, z: -1 });
        const pitch = followAngles ? followAngles.pitch : Math.asin(Math.max(-1, Math.min(1, fwd.y)));
        const d = lockDistance();
        const lower = Math.atan2(screenScale * screenSpan(screenAspect).h / 2, d) - Math.atan2(screenScale / 2, d);
        const down = -(pitch - lower) * 180 / Math.PI;
        const t = Math.max(0, Math.min(1, (down - SCREEN_FADE_FROM_DEG) / (SCREEN_FADE_TO_DEG - SCREEN_FADE_FROM_DEG)));
        f = 1 - t * t * (3 - 2 * t);
      }
    }
    screenLookFade = f;
    // The video is opaque at rest; it blends only while fading.
    const fadeVideo = (mat) => {
      if (!mat) return;
      const transparent = f < 1;
      if (mat.transparent !== transparent) { mat.transparent = transparent; mat.needsUpdate = true; }
      mat.opacity = f;
      mat.depthWrite = !transparent;
    };
    if (screenMesh) {
      fadeVideo(screenMesh.material);
      if (eyeMeshL) fadeVideo(eyeMeshL.material);
      if (eyeMeshR) fadeVideo(eyeMeshR.material);
      if (f <= 0.001) screenMesh.visible = false;
    }
    if (ambilightMesh) {
      ambilightMesh.material.opacity = 0.85 * f;
      if (f <= 0.001) ambilightMesh.visible = false;
    }
  }

  function paintGroundTag() {
    const key = readVRTheme() + '|' + groundPlace.text;
    if (key === groundTag.key) return;
    groundTag.key = key;
    const ui = getUICanvas();
    try { ui.renderGroundPlaceTagCanvas(groundTag.ctx, { text: groundPlace.text }); } catch (e) {}
    groundTag.texture.needsUpdate = true;
  }

  // True when a direction lies outside the video: far enough round, or above its top.
  function meteorClear(p) {
    const az = Math.abs(Math.atan2(p.x, -p.z)) * 180 / Math.PI;
    return p.y > 0.2 && (az >= METEOR_CLEAR_DEG || Math.asin(p.y) * 180 / Math.PI >= METEOR_OVER_DEG);
  }

  // Picks a shooting star's path, where the eye goes when it leaves the video: half streak
  // across the sky above it, half fall at the sides. Retries until the whole path is clear.
  function planMeteor(rand) {
    for (;;) {
      const m = planMeteorPath(rand);
      let clear = true;
      for (let k = 0; k <= 10 && clear; k++) clear = meteorClear(meteorPoint(m, m.arc * k / 10));
      if (clear) return m;
    }
  }

  function planMeteorPath(rand) {
    const r = Math.PI / 180;
    const high = rand() < 0.5;
    const side = rand() < 0.5 ? -1 : 1;
    const az = high ? (rand() * 2 - 1) * 80 * r : side * (45 + rand() * 105) * r;
    const el = (high ? 55 + rand() * 17 : 25 + rand() * 35) * r;
    const S = { x: Math.cos(el) * Math.sin(az), y: Math.sin(el), z: -Math.cos(el) * Math.cos(az) };
    // Local down and across at S.
    let dx = -S.x * S.y, dy = -1 + S.y * S.y, dz = -S.z * S.y;
    const dl = Math.hypot(dx, dy, dz); dx /= dl; dy /= dl; dz /= dl;
    const ax = S.y * dz - S.z * dy, ay = S.z * dx - S.x * dz, az2 = S.x * dy - S.y * dx;
    // High ones run mostly across, side ones mostly down.
    const tilt = (high ? side * (55 + rand() * 30) : (rand() * 2 - 1) * 55) * r;
    const c = Math.cos(tilt), s = Math.sin(tilt);
    const T = { x: dx * c + ax * s, y: dy * c + ay * s, z: dz * c + az2 * s };
    return { S, T, arc: 0.28 + rand() * 0.17, duration: 700 + rand() * 600 };
  }

  // A point along a planned path, theta radians from its start.
  function meteorPoint(m, theta) {
    const c = Math.cos(theta), s = Math.sin(theta);
    return { x: m.S.x * c + m.T.x * s, y: m.S.y * c + m.T.y * s, z: m.S.z * c + m.T.z * s };
  }

  // Launches, flies and retires shooting stars. None while motion is reduced or the night is faint.
  function stepMeteors(time) {
    if (!worldMeteorUniforms || !Number.isFinite(time)) return;
    const u = worldMeteorUniforms;
    if (reducedMotion || worldNight < 0.5) {
      worldMeteorFlight = null;
      worldMeteorNext = -1;
      u.uMeteorFade.value = 0;
      return;
    }
    if (worldMeteorNext < 0) worldMeteorNext = time + (worldNight >= 1 ? 2000 + Math.random() * 3000 : 5000);
    if (!worldMeteorFlight && time >= worldMeteorNext) {
      worldMeteorFlight = Object.assign(planMeteor(Math.random), { t0: time });
      u.uMeteorS.value.set(worldMeteorFlight.S.x, worldMeteorFlight.S.y, worldMeteorFlight.S.z);
      u.uMeteorT.value.set(worldMeteorFlight.T.x, worldMeteorFlight.T.y, worldMeteorFlight.T.z);
    }
    const m = worldMeteorFlight;
    if (!m) return;
    const p = (time - m.t0) / m.duration;
    if (p >= 1) {
      worldMeteorFlight = null;
      worldMeteorNext = time + 6000 + Math.random() * 10000;
      u.uMeteorFade.value = 0;
      return;
    }
    const head = m.arc * Math.min(1, p * 1.15);
    u.uMeteorHead.value = head;
    u.uMeteorTail.value = Math.max(0, head - m.arc * 0.7);
    u.uMeteorFade.value = smoothstep(0, 0.12, p) * (1 - smoothstep(0.65, 1, p));
  }

  // Scales the light world by 1 - dim; both meshes share the tint.
  function applyWorldDim() {
    const k = 1 - worldDim;
    if (worldUniforms) worldUniforms.uTint.value.setRGB(k, k, k);
  }

  // Once a frame: drifts the clouds and eases the dim toward its target for the current state.
  function updateWorld(time) {
    const src = videoElement;
    const dt = worldLastT < 0 || !Number.isFinite(time) ? 0 : time - worldLastT;
    if (Number.isFinite(time)) worldLastT = time;
    const target = worldDimTarget({
      mode: readVRTheme(),
      scene: sceneMode,
      paused: !src || !!src.paused || !!src.ended,
      shellOpen: isShellOpen(),
    });
    if (worldUniforms && Number.isFinite(time)) worldUniforms.uTime.value = time * 0.001;
    const next = stepDim(worldDim, target, dt);
    if (next !== worldDim) {
      worldDim = next;
      applyWorldDim();
    }
    // A theme switch carries the world from day to night, or back, over NIGHT_FADE_MS.
    const nightTarget = readVRTheme() === 'dark' ? 1 : 0;
    if (worldNight < 0) worldNight = nightTarget;
    else if (worldNight < nightTarget) worldNight = Math.min(nightTarget, worldNight + dt / NIGHT_FADE_MS);
    else if (worldNight > nightTarget) worldNight = Math.max(nightTarget, worldNight - dt / NIGHT_FADE_MS);
    if (worldUniforms) {
      worldUniforms.uNight.value = smoothstep(0, 1, worldNight);
      // The constellations show while the video rests and fade as playback dims the sky.
      worldUniforms.uReveal.value = 1 - worldDim / DIM_AMOUNT;
    }
    stepMeteors(time);
    applyWorldMode();
  }

  function recolourScene() {
    const bg = parseInt(worldClearHex().slice(1), 16);
    try { if (renderer && renderer.setClearColor) renderer.setClearColor(bg, 1); } catch (e) {}
    try { if (scene && scene.background && scene.background.setHex) scene.background.setHex(bg); } catch (e) {}
    try {
      if (laserLine && laserLine.material && laserLine.material.color) {
        laserLine.material.color.setHex(parseInt(echoHex('accent', '#c2250e').slice(1), 16));
      }
    } catch (e) {}
    try {
      const rx = reticleTexture && reticleTexture.image && reticleTexture.image.getContext
        ? reticleTexture.image.getContext('2d') : null;
      if (rx) {
        paintReticle(rx);
        reticleTexture.needsUpdate = true;
      }
    } catch (e) {}
    try { recolourEarth(); } catch (e) {}
    styleDomInput();
  }

  // The globe's share of a switch: the shared tile uniforms update in place,
  // the atmosphere and fallback globe recolour, and the base canvas re-inks once.
  function recolourEarth() {
    syncEarthGrade();
    const pal = earthPalette();
    earthRimOpacity = pal.rimOpacity;
    for (const globe of earthGlobes) {
      if (globe.rim && globe.rim.material) {
        const m = globe.rim.material;
        if (m.color && m.color.set) m.color.set(pal.rim);
        if (THREE && THREE[pal.rimBlending] !== undefined) m.blending = THREE[pal.rimBlending];
      }
      const mat = globe.mesh && globe.mesh.material;
      if (mat && !mat.map && mat.color) mat.color.set(pal.sea);
    }
    // Rebuild whenever a photo is held, finished or not: the build token cancels
    // a build still running on the old palette.
    if (earthBasePhoto) buildHolographicEarthBase(earthBasePhoto);
    else earthBaseStale = true;
    rebuildEarthPins();
    rebuildEarthHeatSprites();
    recolourGroundGlobe();
  }

  // Switches the VR tokens; on a change every canvas repaints once and the scene recolours.
  function applyVRTheme(mode) {
    const ui = getUICanvas();
    if (!ui || typeof ui.setTheme !== 'function' || !ui.setTheme(mode)) return;
    markCanvasesDirty();
    recolourScene();
    if (scene) applySceneVisibility();
  }

  // A press on the nav switch eases it to the new mode over THEME_SWITCH_MS. The clock
  // starts on the next shell frame, after the theme change has repainted every panel.
  const THEME_SWITCH_MS = 500;
  let themeSwitchAnim = null;

  // The nav bar's LIGHT / DARK switch: saves the choice and sets the page attribute
  // (the 2D page follows it), then applies it here at once.
  function setVRTheme(mode) {
    const next = mode === 'dark' ? 'dark' : 'light';
    const ui = getUICanvas();
    if (ui && typeof ui.getTheme === 'function' && ui.getTheme() !== next) {
      themeSwitchAnim = { to: next === 'dark' ? 1 : 0, start: null };
    }
    try {
      if (typeof localStorage !== 'undefined') localStorage.setItem('sx.theme', next);
    } catch (e) { /* storage unavailable: the choice lasts for this visit */ }
    try {
      const el = typeof document !== 'undefined' ? document.documentElement : null;
      if (el && typeof el.setAttribute === 'function') el.setAttribute('data-theme', next);
    } catch (e) {}
    applyVRTheme(next);
  }

  function ensureThree() {
    if (!THREE && typeof window !== 'undefined' && window.THREE) {
      THREE = window.THREE;
    }
    if (!raycaster && THREE) {
      raycaster = new THREE.Raycaster();
    }
    return THREE;
  }

  // Legacy-identical texture sampling (v5.2 set LINEAR / no mipmaps on every
  // texture): crisper UI text than three's mipmapped CanvasTexture default,
  // and no mipmap regeneration cost on every re-upload. Applied to every
  // CanvasTexture the engine creates.
  function applyLinearSampling(tex) {
    if (!tex) return tex;
    try {
      if (THREE) {
        if (THREE.LinearFilter !== undefined) {
          tex.minFilter = THREE.LinearFilter;
          tex.magFilter = THREE.LinearFilter;
        }
        tex.generateMipmaps = false;
      }
    } catch (e) {}
    return tex;
  }

  // UI panel textures: legacy linear sampling, except in desktop hi-fi
  // preview, where panels minified into a laptop window shimmer without mips.
  function applyPanelSampling(tex) {
    return previewHiFi ? applyEarthTileSampling(tex) : applyLinearSampling(tex);
  }

  // Dock / comments / guide / earth-card canvases are rastered at
  // UI_PANEL_RES× their logical layout (drawing code keeps logical px via
  // setTransform) and always mipmapped, so text stays sharp in-headset
  // without enlarging the panels. The 1024² overlay stays 1×.
  const UI_PANEL_RES = 2;
  function createPanelCanvas(w, h) {
    const canvas = document.createElement('canvas');
    canvas.width = w * UI_PANEL_RES;
    canvas.height = h * UI_PANEL_RES;
    const ctx = canvas.getContext('2d');
    if (ctx && ctx.setTransform) ctx.setTransform(UI_PANEL_RES, 0, 0, UI_PANEL_RES, 0, 0);
    return { canvas, ctx };
  }

  // ─── Preview sizing & camera ──────────────────────────────────────
  // Mirrors the old raw-WebGL resizePreviewCanvas(): keeps the drawing
  // buffer in sync with CSS layout every frame instead of freezing the
  // first-observed clientWidth forever.
  function updatePreviewSize(canvas) {
    const target = canvas || previewCanvas;
    if (!target || !renderer || !camera) return false;
    const cssW = (target.clientWidth || 960);
    const cssH = (target.clientHeight || 540);
    const ratio = (typeof window !== 'undefined' && renderer.getPixelRatio)
      ? renderer.getPixelRatio()
      : 1;
    const width = Math.max(2, Math.round(cssW * ratio));
    const height = Math.max(2, Math.round(cssH * ratio));
    let resized = false;
    if (target.width !== width || target.height !== height) {
      try {
        renderer.setSize(cssW, cssH, false);
        if (target.width !== width || target.height !== height) {
          target.width = width;
          target.height = height;
        }
      } catch (e) {}
      resized = true;
    }
    const aspect = cssW / Math.max(1, cssH);
    if (Math.abs(camera.aspect - aspect) > 0.0001) {
      camera.aspect = aspect;
      camera.updateProjectionMatrix();
      resized = true;
    }
    return resized;
  }

  // ─── v8.3 Screen-anchored UI layout ─────────────────────────────────
  // Upstream-faithful: the dock hangs below the screen bottom edge and
  // faces the viewer with locked roll; the comments panel flanks the
  // screen on the LEFT and the guide on the RIGHT (upstream geometry
  // verbatim). Pure math so the Node harness can assert clearances
  // without GL. v8.3 deviation: the locked-mode anchor tracks
  // screenDistance and all sizes track the live screenScale, so scale +
  // distance changes keep the control panel on the reel player.
  const DOCK_GAP = 0.08;
  // The dock is 15% larger than the legacy 0.82 x screen width; below an
  // unlocked screen it keeps the legacy dock's top edge and grows downward.
  const DOCK_LEGACY_WIDTH = 0.82;
  // Physical size of the dock (and the nav strip that follows its width) in
  // every view: reels, pack, image, static card, Earth and the ground dock.
  // 1 = the 0.943-wide dock of 15e482b; 0.9 = owner's C3 ask (2026-12-14),
  // about 10% smaller. The canvas resolution is unchanged, so text stays crisp.
  const DOCK_SCALE = 0.9;
  // Earth-station console: floats before + below the globe (front surface
  // z≈-0.62, bottom y≈0.44) so it is reachable, fully visible, and carries
  // the ride back to reels. Station chosen with the viewer tilt applied:
  // the tilted top edge still clears the sphere (see dock test).
  const EARTH_DOCK_POS = { x: 0, y: 0.20, z: -0.85 };

  // Layout tuning for the /reels/immersive-preview sliders. Defaults are the
  // shipped constants; stopPreview and every XR session reset to them, so
  // the headset only ever sees values that were pasted back into the code.
  function defaultLayoutTuning() {
    return {
      screenScale: DEFAULT_SCALE,
      screenDistance: -DEFAULT_POS.z,
      screenHeight: DEFAULT_POS.y,
      dockWidth: 0.943,
      dockGap: DOCK_GAP,
      panelSideGap: PANEL_SIDE_GAP,
      panelFwdOffset: PANEL_FWD_OFFSET,
      commentsScale: CPANEL_SCALE_FACTOR,
      guideScale: GUIDE_SCALE_FACTOR,
      longEdgeMaxDeg: LONG_EDGE_MAX_DEG,
      lazyFollowEdge: LAZY_FOLLOW_EDGE,
    };
  }
  let layoutTuning = defaultLayoutTuning();

  // Target world sizes (meters) for a given screen base size. dockWidth sizes
  // the full 1024x384 dock; a smaller fitted canvas keeps the same metres per
  // canvas pixel so the controls stay the same physical size.
  function dockTargetSize(base, canvasW = 1024, canvasH = 384) {
    const mpp = base * layoutTuning.dockWidth * DOCK_SCALE / 1024;
    return { w: mpp * canvasW, h: mpp * canvasH };
  }
  function commentsPanelTargetSize(base) {
    const ui = getUICanvas();
    const aspect = ui ? (ui.CPANEL_H / ui.CPANEL_W) : (920 / 560);
    const w = base * layoutTuning.commentsScale;
    return { w, h: w * aspect };
  }
  function guideTargetSize(base) {
    const ui = getUICanvas();
    const aspect = ui ? (ui.GUIDE_H / ui.GUIDE_W) : (1124 / 440);
    const w = base * layoutTuning.guideScale;
    return { w, h: w * aspect };
  }

  // Legacy-exact lock semantics (v5.2 verbatim, owner-confirmed 2026-09-20):
  // LOCKED = head-locked screen, room-fixed UI (dock/panels stay at the
  // default screen spot, sized at DEFAULT_SCALE). UNLOCKED = free screen with
  // UI derived screen-relative at live screenScale. (The v8.4 tandem rig was
  // reverted per owner request.)
  // Eye height captured once per XR session, so the room-fixed dock and side
  // panels follow the viewer's real head height (seated or standing) instead
  // of the fixed 1.52 m default. Cleared by resetXRSessionState.
  let sessionEyeY = null;
  const MIN_EYE_Y = 0.3;
  function getLockedAnchor() {
    let y = layoutTuning.screenHeight;
    if (y === DEFAULT_POS.y && sessionEyeY !== null) y = sessionEyeY;
    return { x: DEFAULT_POS.x, y, z: -layoutTuning.screenDistance };
  }

  // Read from the frame's viewer pose: the camera still holds its default
  // 1.6 m on the first XR frames, before three.js copies the headset pose in.
  function captureSessionEye(frame) {
    if (sessionEyeY !== null || !frame || !xrRefSpace || !frame.getViewerPose) return;
    try {
      const pose = frame.getViewerPose(xrRefSpace);
      const eye = pose && pose.transform && pose.transform.position.y;
      if (Number.isFinite(eye) && eye >= MIN_EYE_Y) sessionEyeY = eye;
    } catch (e) {}
  }

  function ensureScreenQuat() {
    ensureThree();
    if (!screenQuat && THREE) {
      try { screenQuat = new THREE.Quaternion(); } catch (e) { screenQuat = null; }
    }
    return screenQuat;
  }

  // Screen-local offset → world offset via the screen orientation
  // (identity when Three is unavailable, e.g. early Node harness calls).
  function rotateOffsetByScreenQuat(off) {
    ensureScreenQuat();
    try {
      if (screenQuat && THREE) {
        if (!scratchVec) scratchVec = new THREE.Vector3();
        scratchVec.set(off.x, off.y, off.z).applyQuaternion(screenQuat);
        return { x: scratchVec.x, y: scratchVec.y, z: scratchVec.z };
      }
    } catch (e) {}
    return { x: off.x, y: off.y, z: off.z };
  }

  function screenNormalWorld() {
    ensureScreenQuat();
    try {
      if (screenQuat && THREE) {
        if (!scratchVec2) scratchVec2 = new THREE.Vector3();
        scratchVec2.set(0, 0, 1).applyQuaternion(screenQuat);
        return { x: scratchVec2.x, y: scratchVec2.y, z: scratchVec2.z };
      }
    } catch (e) {}
    return { x: 0, y: 0, z: 1 };
  }

  // Head orientation as a THREE.Quaternion (camera world quaternion).
  // Null when Three is unavailable; callers fall back to forward −Z.
  function getHeadQuaternion() {
    ensureThree();
    try {
      if (!headQuat && THREE) headQuat = new THREE.Quaternion();
      if (camera && headQuat && camera.getWorldQuaternion) {
        camera.getWorldQuaternion(headQuat);
        return headQuat;
      }
    } catch (e) {}
    return null;
  }

  // Head-locked screen mode (upstream applyLockToViewer, Three.js port):
  // keeps the screen at screenDistance in front of the face, perpendicular
  // to the view direction, so the user always looks into the center.
  // With lazyFollowEdge > 0 the screen holds still (level, no roll) while
  // the gaze stays inside it and drags only as far as the gaze crosses its edge.
  let scratchEuler = null;
  function applyLockToViewer() {
    const head = getHeadPosition();
    const q = getHeadQuaternion();
    ensureScreenQuat();
    let fx = 0, fy = 0, fz = -1;
    if (q && THREE) {
      try {
        if (!scratchVec) scratchVec = new THREE.Vector3();
        scratchVec.set(0, 0, -1).applyQuaternion(q);
        fx = scratchVec.x; fy = scratchVec.y; fz = scratchVec.z;
      } catch (e) {}
    }
    const dist = lockDistance();
    const edge = layoutTuning.lazyFollowEdge;
    if (edge > 0) {
      const flat = Math.hypot(fx, fz);
      const gazePitch = Math.atan2(fy, flat);
      // Straight up or down the yaw is noise: hold the screen's.
      const gazeYaw = flat > 1e-4 ? Math.atan2(-fx, -fz) : (followAngles ? followAngles.yaw : 0);
      const span = screenSpan(screenAspect);
      const rising = !!(followAngles && followAngles.rising);
      followAngles = followAngles
        ? lazyFollowAngles(followAngles.yaw, followAngles.pitch, gazeYaw, gazePitch,
          edge * Math.atan2(screenScale * span.w / 2, dist), edge * Math.atan2(screenScale * span.h / 2, dist))
        : { yaw: gazeYaw, pitch: gazePitch };
      // A screen faded by looking down rises with the gaze, and keeps rising
      // until the gaze turns down again, so looking back up brings it level.
      if (screenLookFade < 1 || rising) {
        if (gazePitch > followAngles.pitch) followAngles.pitch = gazePitch;
        followAngles.rising = screenLookFade < 1 || gazePitch >= followAngles.pitch;
      }
      const cp = Math.cos(followAngles.pitch);
      fx = -Math.sin(followAngles.yaw) * cp;
      fy = Math.sin(followAngles.pitch);
      fz = -Math.cos(followAngles.yaw) * cp;
    } else {
      followAngles = null;
    }
    screenPos = {
      x: head.x + fx * dist,
      y: head.y + fy * dist,
      z: head.z + fz * dist,
    };
    if (screenQuat && q) {
      try {
        if (followAngles) {
          if (!scratchEuler) scratchEuler = new THREE.Euler();
          screenQuat.setFromEuler(scratchEuler.set(followAngles.pitch, followAngles.yaw, 0, 'YXZ'));
        } else {
          screenQuat.copy(q);
        }
      } catch (e) {}
    }
  }

  // Lazy follow, pure (radians; yaw about +Y from −Z, pitch up): each axis
  // moves only by how far the gaze sits past the screen's half-extent.
  function lazyFollowAngles(screenYaw, screenPitch, gazeYaw, gazePitch, halfYaw, halfPitch) {
    let dy = gazeYaw - screenYaw;
    dy = Math.atan2(Math.sin(dy), Math.cos(dy));
    const over = (d, h) => (d > h ? d - h : (d < -h ? d + h : 0));
    return { yaw: screenYaw + over(dy, halfYaw), pitch: screenPitch + over(gazePitch - screenPitch, halfPitch) };
  }

  // Locked distance: a wide curved screen reaches nearer the eye than the
  // square one, so its floor rises by the extra bulge. Clamped here at use,
  // so one wide post never moves the stored distance.
  function lockDistance() {
    return Math.max(screenDistance, MIN_DIST + screenBulgeExtra * screenScale / 2.4);
  }

  // Pure pose math for the locked screen (head pos + head forward unit
  // vector + distance). Test seam for the lock geometry (no THREE needed).
  function computeLockedPose(headPos, headFwd, dist) {
    const hx = (headPos && Number(headPos.x)) || 0;
    const hy = (headPos && Number(headPos.y)) || 1.52;
    const hz = (headPos && Number(headPos.z)) || 0;
    const fx = (headFwd && Number(headFwd.x)) || 0;
    const fy = (headFwd && Number(headFwd.y)) || 0;
    const fz = (headFwd && Number(headFwd.z) !== undefined) ? Number(headFwd.z) : -1;
    const d = (dist === undefined || dist === null) ? screenDistance : Number(dist);
    return {
      x: hx + fx * d,
      y: hy + fy * d,
      z: hz + fz * d,
    };
  }

  function clampScreenScale(v) {
    const n = Number(v);
    if (!Number.isFinite(n)) return screenScale;
    return Math.max(MIN_SCALE, Math.min(MAX_SCALE, n));
  }

  function clampScreenDistance(v) {
    const n = Number(v);
    if (!Number.isFinite(n)) return screenDistance;
    return Math.max(MIN_DIST, Math.min(MAX_DIST, n));
  }

  // Locked reels over the ground globe: the dock and the nav strip under it
  // stand on the place tag's resting spot (the globe turns every place there),
  // below the video instead of across its lower half. Placed at the tag's
  // distance, scaled to keep the angular size it has at the shell radius,
  // and tilted to face the eye. scale is that factor; pos is the full-height
  // dock's centre, as in computeDockPose.
  const GROUND_DOCK_GAP_DEG = 1.5;
  const GROUND_DOCK_SHRINK = 0.85; // 15% under the size that fills the tag-to-video gap
  // Elevation (radians) of the video's lowest point as seen from head.
  function screenLowestElevation(head) {
    if (!screenMesh || !screenMesh.geometry) return null;
    screenMesh.updateMatrixWorld(true);
    const pos = screenMesh.geometry.attributes.position;
    const v = new THREE.Vector3();
    let lowest = Infinity;
    for (let i = 0; i < pos.count; i++) {
      v.fromBufferAttribute(pos, i);
      screenMesh.localToWorld(v);
      const dx = v.x - head.x, dy = v.y - head.y, dz = v.z - head.z;
      lowest = Math.min(lowest, Math.atan2(dy, Math.hypot(dx, dz)));
    }
    return lowest;
  }
  function groundDockPose(headPos) {
    const a = GROUND_REST_DEG * Math.PI / 180;
    const r = GROUND_GLOBE_R + groundTagLift();
    const tag = { x: 0, y: groundGlobe.mesh.position.y + r * Math.cos(a), z: -r * Math.sin(a) };
    // Room-fixed like the globe: the smoothed eye over the globe's axis, so
    // head sway does not shake the dock.
    const hx = 0, hz = 0;
    const hy = groundEyeY !== null ? groundEyeY : ((headPos && Number(headPos.y)) || 1.6);
    const dx = tag.x - hx, dy = tag.y - hy, dz = tag.z - hz;
    const flat = Math.hypot(dx, dz) || 1e-6;
    const d = Math.hypot(flat, dy);
    const ui = getUICanvas();
    const tagH = GROUND_TAG_W_M * (ui ? ui.GROUND_TAG_H / ui.GROUND_TAG_W : 120 / 512);
    const full = dockTargetSize(layoutTuning.screenScale);
    const fit = dockTargetSize(layoutTuning.screenScale, controlsLogicalW, controlsLogicalH);
    const navH = SHELL_NAV_SIZE.h * fit.w / SHELL_NAV_SIZE.w;
    // The unit's bottom edge (nav strip) sits a small gap above the tag's top
    // edge; it shrinks further when needed so its top stays a gap below the video.
    const gap = GROUND_DOCK_GAP_DEG * Math.PI / 180;
    const floor = Math.atan2(dy, flat) + Math.atan(tagH / 2 / d) + gap;
    // A portrait screen reaches down to the tag: its dock keeps full size
    // and floats in front of the lower video instead of squeezing between.
    const videoLow = screenAspect >= 1 ? screenLowestElevation({ x: hx, y: hy, z: hz }) : null;
    let k = d / SHELL_MAIN_RADIUS;
    if (videoLow !== null) {
      const room = videoLow - gap - floor;
      // DOCK_SCALE here too: filling the gap would otherwise cancel it out.
      if (room > 0) k = Math.min(k, DOCK_SCALE * 2 * d * Math.tan(room / 2) / (fit.h + navH));
    }
    k *= GROUND_DOCK_SHRINK;
    const unitH = (fit.h + navH) * k;
    const pitch = floor + Math.atan(unitH / 2 / d);
    const fx = dx / flat, fz = dz / flat;
    const c = { x: hx + fx * d * Math.cos(pitch), y: hy + d * Math.sin(pitch), z: hz + fz * d * Math.cos(pitch) };
    const yaw = Math.atan2(hx - c.x, hz - c.z);
    const up = { x: Math.sin(pitch) * Math.sin(yaw), y: Math.cos(pitch), z: Math.sin(pitch) * Math.cos(yaw) };
    // Unit centre → fitted dock centre → full-height dock centre.
    const s = unitH / 2 - fit.h * k / 2 - (full.h - fit.h) * k / 2;
    return { pos: { x: c.x + up.x * s, y: c.y + up.y * s, z: c.z + up.z * s }, yaw, pitch, scale: k };
  }

  function computeDockPose(headPos, mode) {
    const m = mode || sceneMode;
    if (m !== 'earth' && lockToViewer && groundGlobe && groundGlobe.mesh.visible) return groundDockPose(headPos);
    let pos;
    if (m === 'earth') {
      const pin = earthPanelPins.dock || EARTH_DOCK_POS;
      pos = { x: pin.x, y: pin.y, z: pin.z };
    } else if (lockToViewer) {
      // The transport panel stays fixed in the room straight ahead while the
      // locked screen follows the gaze. It sits at the open shell's radius,
      // low enough that the nav strip under it lands where it sits under the
      // shell panel (Explore), so the strip does not move between pages and
      // the dock stays clear of the middle of the reel. pos is the full-height
      // dock's centre and a fitted dock keeps its top edge, so the bottom edge
      // is placed from the fitted height. It stays level, like the shell
      // panel, so the strip hanging under it matches Explore's.
      const a = getLockedAnchor();
      const full = dockTargetSize(layoutTuning.screenScale);
      const fit = dockTargetSize(layoutTuning.screenScale, controlsLogicalW, controlsLogicalH);
      const navH = SHELL_NAV_SIZE.h * fit.w / SHELL_NAV_SIZE.w;
      const navTop = a.y - SHELL_MAIN_DROP - SHELL_MAIN_SIZE.h / 2 - SHELL_NAV_DROP - navH / 2;
      pos = { x: a.x, y: navTop + fit.h - full.h / 2, z: -SHELL_MAIN_RADIUS };
    } else {
      const grow = (dockTargetSize(screenScale).h - screenScale * DOCK_LEGACY_WIDTH * 384 / 1024) / 2;
      const off = rotateOffsetByScreenQuat({ x: 0, y: -screenScale * screenSpan(screenAspect).h / 2 - layoutTuning.dockGap - grow, z: 0 });
      pos = { x: screenPos.x + off.x, y: screenPos.y + off.y, z: screenPos.z + off.z };
    }
    // Room-fixed like the globe: the smoothed eye over the globe's axis, so
    // head sway does not shake the dock.
    const hx = 0, hz = 0;
    const hy = groundEyeY !== null ? groundEyeY : ((headPos && Number(headPos.y)) || 1.6);
    const dx = hx - pos.x;
    const dy = hy - pos.y;
    const dz = hz - pos.z;
    return {
      pos,
      yaw: Math.atan2(dx, dz),
      pitch: (lockToViewer && m !== 'earth') ? 0 : -Math.atan2(dy, Math.hypot(dx, dz)),
    };
  }

  // Side-panel world layout (upstream getCommentsPanelCenter/Size +
  // getGuideCenter verbatim, LEFT comments / RIGHT guide).
  // Legacy-exact panel geometry: locked = room-fixed at the default screen
  // spot sized at DEFAULT_SCALE; unlocked = screen-relative at live scale
  // (upstream getCommentsPanelCenter/Size + getGuideCenter verbatim).
  function getCommentsPanelLayout() {
    const base = lockToViewer ? layoutTuning.screenScale : screenScale;
    const size = commentsPanelTargetSize(base);
    const half = sidePanelHalf(base);
    let center;
    if (lockToViewer) {
      const a = getLockedAnchor();
      center = {
        x: a.x - half - size.w / 2 - layoutTuning.panelSideGap,
        y: a.y,
        z: a.z + layoutTuning.panelFwdOffset,
      };
    } else {
      const off = rotateOffsetByScreenQuat({
        x: -half - size.w / 2 - layoutTuning.panelSideGap, y: 0, z: layoutTuning.panelFwdOffset,
      });
      center = { x: screenPos.x + off.x, y: screenPos.y + off.y, z: screenPos.z + off.z };
    }
    return pullSidePanel({ center, w: size.w, h: size.h });
  }

  function getGuidePanelLayout() {
    const base = lockToViewer ? layoutTuning.screenScale : screenScale;
    const size = guideTargetSize(base);
    const half = sidePanelHalf(base);
    let center;
    if (lockToViewer) {
      const a = getLockedAnchor();
      center = {
        x: a.x + (half + size.w / 2 + layoutTuning.panelSideGap) * GUIDE_OFFSET_FACTOR,
        y: a.y,
        z: a.z + layoutTuning.panelFwdOffset,
      };
    } else {
      const off = rotateOffsetByScreenQuat({
        x: (half + size.w / 2 + layoutTuning.panelSideGap) * GUIDE_OFFSET_FACTOR, y: 0, z: layoutTuning.panelFwdOffset,
      });
      center = { x: screenPos.x + off.x, y: screenPos.y + off.y, z: screenPos.z + off.z };
    }
    return pullSidePanel({ center, w: size.w, h: size.h });
  }

  // Side panels flank the square screen, or a narrower portrait one. A
  // wider screen reaches past them, so they keep the square layout's angles
  // and angular size but come in toward the eye, nearer than any point of
  // the screen (which sits at or beyond its distance).
  const PANEL_PULL_MARGIN = 0.9;
  function sidePanelHalf(base) {
    return base * Math.min(1, screenSpan(screenAspect).w) / 2;
  }
  function pullSidePanel(layout) {
    if (screenSpan(screenAspect).w <= 1 + 1e-9) return layout;
    let eye;
    let dist;
    if (lockToViewer) {
      const a = getLockedAnchor();
      eye = { x: a.x, y: a.y, z: 0 };
      dist = lockDistance();
    } else {
      eye = getHeadPosition();
      dist = Math.hypot(screenPos.x - eye.x, screenPos.y - eye.y, screenPos.z - eye.z);
    }
    const c = layout.center;
    const r = Math.hypot(c.x - eye.x, c.y - eye.y, c.z - eye.z) || 1;
    const f = Math.min(1, PANEL_PULL_MARGIN * dist / r);
    return {
      center: { x: eye.x + (c.x - eye.x) * f, y: eye.y + (c.y - eye.y) * f, z: eye.z + (c.z - eye.z) * f },
      w: layout.w * f,
      h: layout.h * f,
    };
  }

  function getHeadPosition() {
    const out = { x: 0, y: 1.6, z: 0 };
    try {
      if (camera) {
        if (xrSession && camera.getWorldPosition) {
          if (!scratchVec && THREE) scratchVec = new THREE.Vector3();
          if (scratchVec) {
            camera.getWorldPosition(scratchVec);
            // three puts the XR camera on the first eye (r187): step to the
            // midpoint, so head-centred things don't sit half an IPD left.
            const eyes = renderer && renderer.xr ? renderer.xr.getCamera().cameras : [];
            if (eyes.length === 2) {
              if (!scratchVec2) scratchVec2 = new THREE.Vector3();
              scratchVec.addScaledVector(scratchVec2.setFromMatrixPosition(eyes[1].matrixWorld), 0.5);
              scratchVec.addScaledVector(scratchVec2.setFromMatrixPosition(eyes[0].matrixWorld), -0.5);
            }
            out.x = scratchVec.x;
            out.y = scratchVec.y;
            out.z = scratchVec.z;
            return out;
          }
        }
        out.x = camera.position.x;
        out.y = camera.position.y;
        out.z = camera.position.z;
      }
    } catch (e) {}
    return out;
  }

  // Yaw/pitch face the viewer with zero roll (upstream quatFaceViewerLevel).
  function faceViewerLevel(obj, headPos, pitchOverride) {
    if (!obj || !headPos) return;
    const dx = headPos.x - obj.position.x;
    const dy = headPos.y - obj.position.y;
    const dz = headPos.z - obj.position.z;
    obj.rotation.order = 'YXZ';
    obj.rotation.set(
      pitchOverride !== undefined ? pitchOverride : -Math.atan2(dy, Math.hypot(dx, dz)),
      Math.atan2(dx, dz),
      0
    );
  }

  // Rebuilds the dome when the eye distance in local units changes: locked
  // uses the set distance, unlocked the head distance taken when the screen
  // is placed (a new screenPos), so leaning never reshapes it.
  function refreshDomeEye() {
    if (!lockToViewer && screenPos !== domePosRef) {
      const head = (xrSession || previewCameraMode === 'headset') ? getHeadPosition() : { x: 0, y: 1.6, z: 0 };
      domeEyeWorld = Math.hypot(screenPos.x - head.x, screenPos.y - head.y, screenPos.z - head.z);
      domePosRef = screenPos;
    }
    const D = (lockToViewer ? screenDistance : domeEyeWorld) / (screenScale / 2.4);
    if (!(D > 0.05) || Math.abs(D - domeEyeLocal) <= domeEyeLocal * 1e-3) return;
    domeEyeLocal = D;
    if (curvatureMode === 1) rebuildScreenGeometries(1, screenAspect);
  }

  // Commits the screen transform to the screen + glow + overlay meshes
  // (called every frame after lock/grab/scale/distance updates).
  function commitScreenTransform() {
    if (!screenMesh || !THREE) return;
    refreshDomeEye();
    ensureScreenQuat();
    // Uniform scale (upstream: the dome scales as R_world = R·screenScale —
    // scaling x/y only would leave the curvature depth baked at the 2.4 m
    // base and flatten the dome at larger sizes).
    try {
      screenMesh.position.set(screenPos.x, screenPos.y, screenPos.z);
      if (screenQuat) screenMesh.quaternion.copy(screenQuat);
      const s = screenScale / 2.4; // geometry is built at 2.4 m
      screenMesh.scale.set(s, s, s);
    } catch (e) {}
    if (ambilightMesh) {
      try {
        const n = screenNormalWorld();
        ambilightMesh.position.set(
          screenPos.x - n.x * 0.06,
          screenPos.y - n.y * 0.06,
          screenPos.z - n.z * 0.06
        );
        if (screenQuat) ambilightMesh.quaternion.copy(screenQuat);
        const s = screenScale / 2.4; // glow geometry is pre-sized 1.34x
        ambilightMesh.scale.set(s, s, s);
      } catch (e) {}
    }
    if (overlayMesh) {
      try {
        overlayMesh.position.set(screenPos.x, screenPos.y, screenPos.z);
        if (screenQuat) overlayMesh.quaternion.copy(screenQuat);
        const s = screenScale / 2.4;
        overlayMesh.scale.set(s, s, s);
      } catch (e) {}
    }
  }

  function layoutCommentsPanel(headPos) {
    if (!commentsMesh) return;
    const layout = getCommentsPanelLayout();
    commentsMesh.position.set(layout.center.x, layout.center.y, layout.center.z);
    try { commentsMesh.scale.set(layout.w / 1.05, layout.h / 1.28, 1); } catch (e) {}
    faceViewerLevel(commentsMesh, headPos);
  }

  function layoutGuidePanel(headPos) {
    if (!guideMesh) return;
    const layout = getGuidePanelLayout();
    guideMesh.position.set(layout.center.x, layout.center.y, layout.center.z);
    try {
      const ui = getUICanvas();
      const aspect = ui ? (ui.GUIDE_H / ui.GUIDE_W) : (1124 / 440);
      guideMesh.scale.set(layout.w, layout.h / aspect, 1);
    } catch (e) {}
    faceViewerLevel(guideMesh, headPos);
  }

  function layoutControlsDock() {
    if (!controlsMesh) return;
    const headPos = getHeadPosition();
    const pose = computeDockPose(headPos);
    controlsMesh.position.set(pose.pos.x, pose.pos.y, pose.pos.z);
    if (!lockToViewer && sceneMode !== 'earth' && screenQuat) {
      // Unlocked: the dock rides with the screen (upstream getControlsQuat).
      try { controlsMesh.quaternion.copy(screenQuat); } catch (e) {}
    } else {
      controlsMesh.rotation.order = 'YXZ';
      controlsMesh.rotation.set(pose.pitch, pose.yaw, 0);
    }
    // Legacy-exact dock sizing: earth 1.2, locked DEFAULT_SCALE, else live.
    const base = (sceneMode === 'earth') ? 1.2 : (lockToViewer ? layoutTuning.screenScale : screenScale);
    const k = pose.scale || 1;
    const size = dockTargetSize(base, controlsLogicalW, controlsLogicalH);
    try { controlsMesh.scale.set(size.w * k / 1.6, size.h * k / 0.6, 1); } catch (e) {}
    // Keep the top edge where the full-height dock had it (same gap below the
    // screen) when the fitted canvas is shorter.
    const lift = (dockTargetSize(base).h - size.h) / 2 * k;
    if (lift > 0) {
      try { controlsMesh.position.add(new THREE.Vector3(0, lift, 0).applyQuaternion(controlsMesh.quaternion)); } catch (e) {}
    }
    // Side panels keep their stations but face the viewer too.
    layoutCommentsPanel(headPos);
    layoutGuidePanel(headPos);
    layoutShellNav();
  }

  // Applies headset yaw/pitch or orbit spherical position to the camera.
  // Headset mode keeps the old custom drag-look (OrbitControls disabled);
  // orbit mode is fully delegated to THREE.OrbitControls.
  const PREVIEW_ORBIT_TARGET = { x: 0, y: 1.4, z: -2.0 };
  function applyPreviewCamera() {    if (!camera) return;
    if (previewCameraMode === 'orbit') {
      const tx = PREVIEW_ORBIT_TARGET.x, ty = PREVIEW_ORBIT_TARGET.y, tz = PREVIEW_ORBIT_TARGET.z;
      const d = previewOrbitDistance;
      const cp = Math.cos(previewOrbitPitch), sp = Math.sin(previewOrbitPitch);
      const cy = Math.cos(previewOrbitYaw), sy = Math.sin(previewOrbitYaw);
      camera.position.set(tx + d * sy * cp, ty + d * sp, tz + d * cy * cp);
      camera.lookAt(tx, ty, tz);
      if (orbitControls && orbitControls.target) {
        orbitControls.target.set(tx, ty, tz);
      }
    } else {
      camera.position.set(0, 1.6, 0);
      camera.rotation.order = 'YXZ';
      camera.rotation.set(previewPitch, previewYaw, 0);
    }
  }

  // ─── Visual Source Helper ───────────────────────────────────────────
  function getVisualSource() {
    let source = null;
    if (callbacks.getVisualSource) {
      try { source = callbacks.getVisualSource(); } catch (e) { source = null; }
    }
    if (!source || !source.element) {
      source = {
        kind: 'video',
        element: videoElement,
        ready: !!(videoElement && videoElement.readyState >= 2),
        paused: !videoElement || !!videoElement.paused,
        muted: !videoElement || !!videoElement.muted,
        currentTime: videoElement ? Number(videoElement.currentTime) || 0 : 0,
        duration: videoElement && Number.isFinite(videoElement.duration) ? videoElement.duration : 0,
        version: videoElement ? String(videoElement.currentSrc || videoElement.src || '') : '',
      };
    }
    const kind = source.kind === 'image' || source.kind === 'static-card' ? source.kind : 'video';
    return {
      ...source,
      kind,
      ready: source.ready !== false && !!source.element,
      paused: source.paused !== false,
      muted: source.muted !== false,
      currentTime: Math.max(0, Number(source.currentTime) || 0),
      duration: Math.max(0, Number(source.duration) || 0),
      version: String(source.version === undefined || source.version === null ? '' : source.version),
    };
  }

  // ─── Path A: Screen Geometry Generation ─────────────────────────────
  // Screen shape for a width/height aspect, in short-side units: the short
  // side stays 1 (today's square), the long side grows with the aspect up to
  // the 16:9 span. Wider/taller ratios keep that long span and shrink the
  // short side instead.
  function screenSpan(aspect) {
    const a = Number(aspect) > 0 ? Number(aspect) : 1;
    if (a >= 1) {
      const long = Math.min(a, 16 / 9);
      return { w: long, h: long / a };
    }
    const long = Math.min(1 / a, 16 / 9);
    return { w: long * a, h: long };
  }

  // Long-axis bend angle so the long edge stays within longEdgeMaxDeg of
  // the eye at the default size and distance. A screen whose edge is already
  // inside the limit keeps ARC_ANGLE (1:1 and 4:3 are untouched).
  // arc is radius × angle at the short edge (1 for SQ CURVE); D is the eye
  // distance in screen-local units (local scale = screenScale / 2.4).
  function longAxisArc(long, alpha = ARC_ANGLE, arc = 1, D = -DEFAULT_POS.z / (DEFAULT_SCALE / 2.4)) {
    if (long <= 1) return alpha;
    const maxRad = (Number(layoutTuning.longEdgeMaxDeg) || LONG_EDGE_MAX_DEG) * Math.PI / 180;
    const edgeAngle = (al) => {
      const th = long * al;
      return Math.atan2(arc * Math.sin(th) / al, D - arc * (1 - Math.cos(th)) / al);
    };
    if (edgeAngle(alpha) <= maxRad) return alpha;
    let lo = 1e-4, hi = alpha;
    for (let i = 0; i < 40; i++) {
      const mid = (lo + hi) / 2;
      if (edgeAngle(mid) > maxRad) hi = mid; else lo = mid;
    }
    return lo;
  }

  // DOME sphere for an eye D local units in front of the screen centre:
  // radius D (centre at the eye) with the short edge at the flat screen's
  // angle atan(1.2 / D); past DOME_MAX_HALF_DEG the angle holds and the
  // radius grows so the edge still sits at that angle from the eye.
  function domeSphere(D) {
    const theta = Math.atan(1.2 / D);
    const cap = DOME_MAX_HALF_DEG * Math.PI / 180;
    if (theta <= cap) return { R: D, alpha: theta };
    const t = Math.tan(theta);
    return { R: D * t / (Math.sin(cap) + t * (1 - Math.cos(cap))), alpha: cap };
  }

  // base is the short side of a 1:1 screen; curved modes keep today's arc
  // per short-side unit, so a 1:1 screen is vertex-identical to the square.
  function createScreenGeometry(mode, aspect = 1, base = 2.4, segX = 48, segY = 48) {
    ensureThree();
    if (!THREE) return null;
    const span = screenSpan(aspect);
    const width = base * span.w;
    const height = base * span.h;
    if (mode === 0) {
      return new THREE.PlaneGeometry(width, height);
    }

    const geo = new THREE.PlaneGeometry(width, height, segX, segY);
    const pos = geo.attributes.position;
    const halfW = base / 2;
    const halfH = base / 2;
    const dome = mode === 1 ? domeSphere(domeEyeLocal) : null;
    const R = dome ? dome.R : SPHERE_RADIUS;
    const alpha = dome ? dome.alpha : ARC_ANGLE;
    const landscape = span.w >= span.h;
    const alphaL = dome
      ? longAxisArc(Math.max(span.w, span.h), alpha, R * alpha, domeEyeLocal)
      : longAxisArc(Math.max(span.w, span.h));
    const alphaX = landscape ? alphaL : alpha;
    const alphaY = landscape ? alpha : alphaL;
    const RX = alphaX === alpha ? R : R * alpha / alphaX;
    const RY = alphaY === alpha ? R : R * alpha / alphaY;

    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i);
      const y = pos.getY(i);
      let nx = x, ny = y, nz = 0;

      if (mode === 1) {
        // DOME: Concave spherical radial cap, centred on the eye (domeSphere)
        const r = Math.sqrt(x * x + y * y);
        if (r > 0.0001) {
          // Long-axis directions bend less (alphaL), blended by direction.
          let a = alpha;
          if (alphaL !== alpha) {
            const u2 = landscape ? (x * x) / (r * r) : (y * y) / (r * r);
            a = alpha * (1 - u2) + alphaL * u2;
          }
          const Re = a === alpha ? R : R * alpha / a;
          const phi = (r / halfW) * a;
          const factor = (Re * Math.sin(phi)) / r;
          nx = x * factor;
          ny = y * factor;
          nz = Re * (1 - Math.cos(phi));
        }
      } else if (mode === 2) {
        // SQ CURVE: Biaxial pillow curve
        const thX = (x / halfW) * alphaX;
        const thY = (y / halfH) * alphaY;
        nx = RX * Math.sin(thX);
        ny = RY * Math.sin(thY);
        nz = RX === RY
          ? R * (1 - Math.cos(thX) * Math.cos(thY))
          : (landscape
            ? RX * (1 - Math.cos(thX)) + RY * (1 - Math.cos(thY)) * Math.cos(thX)
            : RY * (1 - Math.cos(thY)) + RX * (1 - Math.cos(thX)) * Math.cos(thY));
      }

      pos.setXYZ(i, nx, ny, nz);
    }

    geo.computeVertexNormals();
    return geo;
  }

  // ─── Geographic & Spherical Math ────────────────────────────────────
  function locationToUnit(lat, lon) {
    const phi = (Number(lat) || 0) * (Math.PI / 180);
    const theta = (Number(lon) || 0) * (Math.PI / 180);
    const cosPhi = Math.cos(phi);
    return {
      x: Math.sin(theta) * cosPhi,
      y: Math.sin(phi),
      z: Math.cos(theta) * cosPhi,
    };
  }

  // Z3b: geohash cell geometry (decode mirrors the server's
  // `_geohash_cell_center`, extended to full cell bounds). Cluster
  // blob/hit sizing takes the cell's true angular half-extent so blobs
  // cover their geographic cell at any zoom; the heat floor below keeps
  // fine cells tappable.
  const EARTH_GEOHASH_B32 = '0123456789bcdefghjkmnpqrstuvwxyz';

  function earthGeohashCellBounds(geohash) {
    if (typeof geohash !== 'string' || geohash.length === 0 || geohash.length > 12) return null;
    let latLo = -90, latHi = 90, lonLo = -180, lonHi = 180;
    let even = true;
    for (let i = 0; i < geohash.length; i++) {
      const idx = EARTH_GEOHASH_B32.indexOf(geohash[i]);
      if (idx < 0) return null;
      for (let mask = 16; mask > 0; mask >>= 1) {
        if (even) {
          const mid = (lonLo + lonHi) / 2;
          if (idx & mask) lonLo = mid; else lonHi = mid;
        } else {
          const mid = (latLo + latHi) / 2;
          if (idx & mask) latLo = mid; else latHi = mid;
        }
        even = !even;
      }
    }
    if (!(latHi > latLo) || !(lonHi > lonLo)) return null;
    return { latLo, latHi, lonLo, lonHi };
  }

  // Angular half-extent (cell center → corner) in radians; 0 when undecodable.
  function earthGeohashCellAngularRadius(geohash) {
    const cell = earthGeohashCellBounds(geohash);
    if (!cell) return 0;
    const midLat = (cell.latLo + cell.latHi) / 2 * Math.PI / 180;
    const dLat = (cell.latHi - cell.latLo) / 2 * Math.PI / 180;
    const dLon = (cell.lonHi - cell.lonLo) / 2 * Math.PI / 180 * Math.cos(midLat);
    return Math.hypot(dLat, dLon);
  }

  function earthZoneAngularRadius(location) {
    const heat = Math.max(0, Math.min(1, Number(location && location.heat) || 0));
    const base = 0.11 + heat * 0.12;
    // Street-zoom attenuation: past the city band (S > 256, tileZ ≥ 12)
    // the fixed heat radius would swallow the whole viewport, so hover
    // and tap always match the nearest city and empty-globe zoom dies.
    // Shrinking with zoom keeps zones tappable (~20 km at z17) while the
    // visible patch stays selectable. Globe/city bands unaffected.
    const attenuate = Math.max(1, Math.max(1, earthZoom) / 256);
    if (location && location.kind === 'cluster' && typeof location.geohash === 'string') {
      return Math.max(base, earthGeohashCellAngularRadius(location.geohash)) / attenuate;
    }
    return base / attenuate;
  }

  // Standard equirect canvas position (upstream verbatim): x =
  // (lon+180)/360*W, y = (90-lat)/180*H. This matches the Natural Earth
  // photo's own convention AND the pins/hit-test frame once the texture
  // offset below compensates THREE.SphereGeometry's UV seam (u=0 sits on
  // the -X axis, i.e. 90° off standard equirect): with
  // earthMapTexture.offset.x = +0.25 and RepeatWrapping, painted texel,
  // photo texel, pin direction, and hit-test vector all coincide.
  function earthZoneUV(lat, lon, w, h) {
    const lonN = ((Number(lon) + 180) % 360 + 360) % 360;
    return { x: (lonN / 360) * w, y: ((90 - Number(lat)) / 180) * h };
  }

  function earthHeatOf(location) {
    return Math.max(0, Math.min(1, Number(location && location.heat) || 0));
  }

  // Deterministic speckle so repaints don't reshuffle the starfield grain.
  // Pure pixel classifier for the holographic re-style (upstream
  // buildHolographicEarthBase verbatim). Returns 1 for land, 0 for ocean.
  function classifyEarthPixel(r, g, b) {
    const mn = Math.min(r, g, b), mx = Math.max(r, g, b);
    return (((r + g) * 0.5 - b) > -10 || (r + g + b) > 720 ||
      (mn - 185) - 0.8 * ((mx - mn) - 25) > 0) ? 1 : 0;
  }

  // Thermal-bloom heat style. One continuous ramp drives everything that shows
  // heat (canvas bloom, sprite tint, pins): cool mint → amber → hot
  // coral, with a white-hot core on the hottest zones. A soft gaussian-like
  // falloff replaces the old concentric "radar" rings; rings now carry state
  // only (one hairline contour at rest, a dashed halo on hover, a solid white
  // lock on selection).
  const EARTH_HEAT_LO = [64, 230, 170]; // mint: reads on both the cyan globe and navy tiles
  const EARTH_HEAT_MID = [255, 200, 87];
  const EARTH_HEAT_HI = [255, 77, 109];
  function heatMix(a, b, t) {
    return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
  }
  function earthHeatRamp(heat) {
    const h = Math.max(0, Math.min(1, Number(heat) || 0));
    const base = h < 0.5 ? heatMix(EARTH_HEAT_LO, EARTH_HEAT_MID, h / 0.5) : heatMix(EARTH_HEAT_MID, EARTH_HEAT_HI, (h - 0.5) / 0.5);
    return {
      base,
      core: heatMix(base, [255, 255, 255], 0.2 + 0.6 * h * h),
      edge: heatMix(EARTH_HEAT_LO, base, 0.35),
      hex: ((Math.round(base[0]) << 16) | (Math.round(base[1]) << 8) | Math.round(base[2])),
    };
  }
  // `hue` ([r, g, b]) replaces the ramp colours of the bloom when given.
  function earthHeatStyle(heat, state, hue) {
    const h = Math.max(0, Math.min(1, Number(heat) || 0));
    const r = hue ? { core: hue, base: hue, edge: hue } : earthHeatRamp(h);
    const rgba = (c, a) => 'rgba(' + Math.round(c[0]) + ',' + Math.round(c[1]) + ',' + Math.round(c[2]) + ',' + a.toFixed(3) + ')';
    const k = 0.85 + 0.15 * h; // strong at every heat: the bloom IS the data
    return {
      stops: [
        [0, rgba(r.core, 1.0 * k)],
        [0.18, rgba(r.base, 0.94 * k)],
        [0.45, rgba(r.base, 0.55 * k)],
        [0.74, rgba(r.edge, 0.20 * k)],
        [1, rgba(r.edge, 0)],
      ],
      // Rings encode STATE, not intensity: hairline contour at rest, plus a
      // second (dashed on hover, solid on select) halo when engaged.
      ringCount: state ? 2 : 1,
      ringDash: state === 1,
      ringColor: state === 2 ? '#FFFFFF' : (state === 1 ? '#9CF4FF' : 'rgba(255,240,205,0.34)'),
      coreAlpha: 0.55 + 0.4 * h,
    };
  }

  // Holographic tile composite (Earth Zoom v2): the proxy serves two CARTO
  // dark @2x layers — label-free geography ("base") and transparent text
  // ("labels"). Geography is tinted into the globe palette with canvas
  // composite ops (GPU-accelerated, no per-pixel loop): 'screen' lifts the
  // R5 decision (owner): base-only GPU tint. The base layer is tinted toward
  // the mode palette in the tile shader; the labels layer stays a separate texture
  // composited untinted on top. Canvas 2D ops never touch color — the canvas
  // only normalizes the base image to ≤512 px (upload size cap). The v1
  // per-pixel OSM re-grade is gone: thresholding dark-glyph-in-white-halo
  // rasters always ringed and fattened text.
  const EARTH_TILE_LABEL_ALPHA = 0.96;

  // The globe grade: one set of uniform objects that every tile block shares,
  // so a mode switch updates them in place and reaches tiles already on the
  // globe (no recompile, no reload). Grade colours are linear (sRGB^2.2); the
  // tint values stay sRGB 0–1, as the screen+multiply chain always took them.
  const EARTH_GRADE_KEYS = ['land', 'sea', 'park', 'lineSoft', 'line'];
  const earthGradeName = (key) => 'uEarth' + key[0].toUpperCase() + key.slice(1);
  const earthGradeUniforms = {
    uEarthPaper: { value: 1 },
    uTileTintLift: { value: { x: 0, y: 0, z: 0 } },
    uTileTintHue: { value: { x: 0, y: 0, z: 0 } },
    uTileTintDepth: { value: 1 },
  };
  for (const key of EARTH_GRADE_KEYS) earthGradeUniforms[earthGradeName(key)] = { value: { x: 0, y: 0, z: 0 } };

  function earthPalette() {
    return WORLD_PALETTE[readVRTheme() === 'dark' ? 'dark' : 'light'].earth;
  }
  function hexRgb255(hex) {
    const n = parseInt(hex.slice(1), 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }
  function setVecFromHex(vec, hex, gamma) {
    const c = hexRgb255(hex);
    vec.x = Math.pow(c[0] / 255, gamma);
    vec.y = Math.pow(c[1] / 255, gamma);
    vec.z = Math.pow(c[2] / 255, gamma);
  }
  function syncEarthGrade() {
    const pal = earthPalette();
    for (const key of EARTH_GRADE_KEYS) setVecFromHex(earthGradeUniforms[earthGradeName(key)].value, pal[key], 2.2);
    setVecFromHex(earthGradeUniforms.uTileTintLift.value, pal.tintLift, 1);
    setVecFromHex(earthGradeUniforms.uTileTintHue.value, pal.tintHue, 1);
    earthGradeUniforms.uTileTintDepth.value = pal.tintDepth;
    earthGradeUniforms.uEarthPaper.value = readVRTheme() === 'dark' ? 0 : 1;
  }
  syncEarthGrade();
  // sRGB hex read back from the shared uniforms (tests).
  function earthGradeColors() {
    const out = {};
    const c = (v) => Math.round(Math.pow(v, 1 / 2.2) * 255).toString(16).padStart(2, '0');
    for (const key of EARTH_GRADE_KEYS) {
      const v = earthGradeUniforms[earthGradeName(key)].value;
      out[key] = '#' + c(v.x) + c(v.y) + c(v.z);
    }
    return out;
  }

  function earthTileStyleMode() {
    return debugFlags.earthstyle === 'raw' ? 'raw' : 'holo';
  }

  // Size-normalize one tile's base image into a fresh canvas (upload cap).
  // Each call mints a FRESH canvas (never a shared scratch): THREE uploads
  // canvas textures lazily, so a shared canvas would show every tile the
  // last tile drawn. Color styling lives in the tile shader, not here —
  // this canvas draws the RAW base so GPU tint + raw-bypass stay exact.
  // Returns null when canvas drawing fails (stub images in tests) — the
  // caller then textures the raw base image.
  let earthTileCanvasFactory = null; // test seam: records composite ops
  function composeEarthTileCanvas(pair) {
    const base = pair && pair.base;
    if (!base) return null;
    try {
      const w = Math.max(1, Math.min(512, base.naturalWidth || base.width || 0));
      const h = Math.max(1, Math.min(512, base.naturalHeight || base.height || 0));
      const canvas = earthTileCanvasFactory
        ? earthTileCanvasFactory()
        : (typeof document !== 'undefined' ? document.createElement('canvas') : null);
      if (!canvas) return null;
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      if (!ctx || typeof ctx.drawImage !== 'function') return null;
      ctx.globalCompositeOperation = 'source-over';
      ctx.globalAlpha = 1;
      ctx.drawImage(base, 0, 0, w, h);
      return canvas;
    } catch (e) {
      return null;
    }
  }

  // R5 base-only GPU tint: every tile material gets this injection. The base
  // map is tinted toward the mode palette (screen-lift + multiply-hue, same chain as
  // the retired canvas fills); the labels layer is sampled from a SECOND
  // texture and mixed on top by its own alpha, never tinted. ?earthstyle=raw
  // sets uTileTintStrength=0 and full label alpha (exact passthrough).
  // Both maps share the tile UV (same tile, same aspect) so parent-fallback
  // subrects apply to the pair. Uniform-branch (no recompile per tile).
  function installEarthTileShader(material, uniforms) {
    if (!material) return;
    material.userData = material.userData || {};
    material.userData.earthTileUniforms = uniforms;
    material.onBeforeCompile = (shader) => {
      shader.uniforms.labelsMap = uniforms.labelsMap;
      shader.uniforms.uTileTintLift = uniforms.uTileTintLift;
      shader.uniforms.uTileTintHue = uniforms.uTileTintHue;
      shader.uniforms.uTileTintDepth = uniforms.uTileTintDepth;
      shader.uniforms.uTileTintStrength = uniforms.uTileTintStrength;
      shader.uniforms.uTileHasLabels = uniforms.uTileHasLabels;
      shader.uniforms.uTileLabelsAlpha = uniforms.uTileLabelsAlpha;
      shader.uniforms.uTileNight = uniforms.uTileNight || { value: 0 };
      for (const key of EARTH_GRADE_KEYS) shader.uniforms[earthGradeName(key)] = uniforms[earthGradeName(key)];
      shader.uniforms.uEarthPaper = uniforms.uEarthPaper;
      shader.fragmentShader = ('uniform sampler2D labelsMap; uniform vec3 uTileTintLift; uniform vec3 uTileTintHue; uniform float uTileTintDepth; uniform float uTileTintStrength; uniform float uTileHasLabels; uniform float uTileLabelsAlpha; uniform float uTileNight;\n' +
        'uniform vec3 uEarthLand; uniform vec3 uEarthSea; uniform vec3 uEarthPark; uniform vec3 uEarthLineSoft; uniform vec3 uEarthLine; uniform float uEarthPaper;\n' +
        shader.fragmentShader.replace('#include <map_fragment>', `
          #include <map_fragment>
          {
            vec3 tileLifted = 1.0 - (1.0 - diffuseColor.rgb) * (1.0 - uTileTintLift);
            vec3 tileTinted = tileLifted * uTileTintHue * uTileTintDepth;
            // Dark rasters in light mode: brightness maps from land to line,
            // so dark land becomes paper and bright lines become ink.
            bool tilePaper = uTileNight < 0.5 && uEarthPaper > 0.5;
            if (tilePaper) {
              float pLum = pow(dot(diffuseColor.rgb, vec3(0.2126, 0.7152, 0.0722)), 0.4545);
              tileTinted = mix(uEarthLand, uEarthLine, pLum);
            }
            if (uTileNight > 0.5) {
              // Chart grade for LIGHT rasters (keyless OSM): classify the
              // paper-white source into land / sea / park, then redraw only the
              // ink (labels, casings, coast) and warm road fills as line work in
              // the mode's palette: a paper atlas in light, a night chart in dark.
              vec3 nSrc = diffuseColor.rgb;
              float nLum = dot(nSrc, vec3(0.2126, 0.7152, 0.0722));
              float nWater = smoothstep(0.015, 0.09, nSrc.b - nSrc.r);
              float nGreen = smoothstep(0.012, 0.06, nSrc.g - max(nSrc.r, nSrc.b)) * (1.0 - nWater);
              float nWarm = smoothstep(0.05, 0.26, nSrc.r - nSrc.b) * (1.0 - nGreen);
              float nSat = max(nSrc.r, max(nSrc.g, nSrc.b)) - min(nSrc.r, min(nSrc.g, nSrc.b));
              float nInk = clamp((0.80 - nLum) * 2.6, 0.0, 1.0) * (1.0 - nWater * 0.85) * (1.0 - nGreen) * (1.0 - smoothstep(0.07, 0.24, nSat));
              vec3 nBase = mix(mix(uEarthLand, uEarthSea, nWater), uEarthPark, nGreen);
              vec3 nGlow = mix(uEarthLineSoft, uEarthLine, smoothstep(0.5, 1.0, nInk));
              tileTinted = mix(nBase, nGlow, clamp(max(nInk, nWarm * 0.75), 0.0, 1.0) * 0.92);
            }
            vec3 tileRgb = mix(diffuseColor.rgb, tileTinted, uTileTintStrength);
            if (uTileHasLabels > 0.5) {
              vec4 tileLabels = texture2D(labelsMap, vMapUv);
              if (tilePaper && uTileTintStrength > 0.5) {
                tileLabels.rgb = mix(uEarthLand, uEarthLine, pow(dot(tileLabels.rgb, vec3(0.2126, 0.7152, 0.0722)), 0.4545));
              }
              tileRgb = mix(tileRgb, tileLabels.rgb, tileLabels.a * uTileLabelsAlpha);
            }
            diffuseColor.rgb = tileRgb;
          }
        `));
    };
    material.customProgramCacheKey = () => 'earth-tile-holo-v1';
  }

  // Mipmapped + anisotropic sampling for map tiles only (UI textures keep
  // applyLinearSampling). Text on a tilted, receding map minifies hard;
  // without mips it shimmers and aliases under VR resampling.
  // Every globe texture goes through here, so Earth view and the reels globe
  // map texels to the same geographic directions.
  function configureEarthMapTexture(tex) {
    applyEarthTileSampling(tex);
    if (!tex || !THREE) return tex;
    try { if (THREE.SRGBColorSpace !== undefined) tex.colorSpace = THREE.SRGBColorSpace; } catch (e) {}
    try {
      // Compensate the SphereGeometry UV seam (see earthZoneUV): shift
      // the texture +90° so standard-equirect texels land on the matching
      // geographic directions. Repeat wrap is mandatory — Clamp would
      // smear the dateline edge.
      if (THREE.RepeatWrapping !== undefined) tex.wrapS = THREE.RepeatWrapping;
      tex.offset.x = 0.25;
    } catch (e) {}
    return tex;
  }

  function applyEarthTileSampling(tex) {
    if (!tex || !THREE) return tex;
    try {
      tex.generateMipmaps = true;
      if (THREE.LinearMipmapLinearFilter !== undefined) tex.minFilter = THREE.LinearMipmapLinearFilter;
      if (THREE.LinearFilter !== undefined) tex.magFilter = THREE.LinearFilter;
      let aniso = 1;
      try {
        if (renderer && renderer.capabilities && renderer.capabilities.getMaxAnisotropy) {
          aniso = Number(renderer.capabilities.getMaxAnisotropy()) || 1;
        }
      } catch (e2) {}
      tex.anisotropy = Math.max(1, Math.min(8, aniso));
    } catch (e) {}
    return tex;
  }

  // Instant fallback base: a sea wash that warms toward land at the equator.
  function paintEarthBase(ctx) {
    const pal = earthPalette();
    const gradient = ctx.createLinearGradient(0, 0, 0, EARTH_MAP_H);
    gradient.addColorStop(0, pal.sea);
    gradient.addColorStop(0.5, pal.land);
    gradient.addColorStop(1, pal.sea);
    ctx.fillStyle = gradient;
    ctx.fillRect(0, 0, EARTH_MAP_W, EARTH_MAP_H);
  }

  // Graticule overlay (upstream drawHolographicGrid, line weights scaled to
  // the 4K map).
  function paintEarthGrid(ctx) {
    if (!ctx) return;
    const sc = EARTH_MAP_SCALE;
    try { ctx.save(); } catch (e) {}
    // Minor meridians stop at ±80° (like a printed graticule) so the pole
    // isn't a 36-spoke starburst; the 30° majors still meet there.
    const capY = ((90 - 80) / 180) * EARTH_MAP_H;
    ctx.strokeStyle = echoHex('rule', '#d3cab8');
    for (let lon = -180; lon <= 180; lon += 10) {
      const x = ((lon + 180) / 360) * EARTH_MAP_W;
      const major = lon % 30 === 0;
      ctx.globalAlpha = major ? 0.9 : 0.45;
      ctx.lineWidth = (major ? 2 : 1) * sc;
      ctx.beginPath();
      ctx.moveTo(x, major ? 0 : capY);
      ctx.lineTo(x, major ? EARTH_MAP_H : EARTH_MAP_H - capY);
      ctx.stroke();
    }
    for (let lat = -80; lat <= 80; lat += 10) {
      const y = ((90 - lat) / 180) * EARTH_MAP_H;
      const major = lat % 30 === 0;
      ctx.globalAlpha = major ? 0.9 : 0.45;
      ctx.lineWidth = (major ? 2 : 1) * sc;
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(EARTH_MAP_W, y);
      ctx.stroke();
    }
    ctx.globalAlpha = 0.15;
    ctx.fillStyle = echoHex('rule', '#d3cab8');
    for (let y = sc; y < EARTH_MAP_H; y += 6 * sc) ctx.fillRect(0, y, EARTH_MAP_W, sc);
    ctx.globalAlpha = 1;
    try { ctx.restore(); } catch (e) {}
  }

  // Persistent base layer (re-styled photo + graticule). The visible map canvas
  // is recomposed from it on every heat repaint, so heat/hover rings never
  // accumulate and the (expensive) re-style runs once per photo load.
  function ensureEarthBaseCanvas() {
    if (earthBaseCanvas || typeof document === 'undefined') return earthBaseCtx;
    try {
      earthBaseCanvas = document.createElement('canvas');
      earthBaseCanvas.width = EARTH_MAP_W;
      earthBaseCanvas.height = EARTH_MAP_H;
      earthBaseCtx = earthBaseCanvas.getContext('2d');
      if (!earthBaseCtx) earthBaseCanvas = null;
    } catch (e) {
      earthBaseCanvas = null;
      earthBaseCtx = null;
    }
    return earthBaseCtx;
  }

  function earthSmoothstep(a, b, x) {
    const t = x <= a ? 0 : (x >= b ? 1 : (x - a) / (b - a));
    return t * t * (3 - 2 * t);
  }

  // Soft glow either side of the coastline, tabulated over the signed
  // distance range [-EARTH_COAST_RANGE, +EARTH_COAST_RANGE] px.
  const EARTH_COAST_RANGE = 28;
  const EARTH_COAST_LUT_STEP = 0.25;
  let earthCoastLut = null;
  function earthCoastGlowLut() {
    if (earthCoastLut) return earthCoastLut;
    const n = Math.round((EARTH_COAST_RANGE * 2) / EARTH_COAST_LUT_STEP) + 1;
    const lut = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const d = -EARTH_COAST_RANGE + i * EARTH_COAST_LUT_STEP;
      lut[i] = d >= 0 ? 0.34 * Math.exp(-d / 10) : 0.12 * Math.exp(d / 16);
    }
    earthCoastLut = lut;
    return lut;
  }

  // Polar pre-filter for one output row (RGBA, in place). An equirect row at
  // latitude φ is oversampled by 1/cos φ along longitude, and on the sphere
  // all of it converges into a small ring — near the poles every column's
  // detail became a radial spoke once zoomed. A circular box filter
  // 1/cos φ texels wide resamples the row to its true ground resolution
  // (no-op below ~60°, the whole ring averaged at the pole itself).
  function earthPolarRowFilter(px, j, W, cosLat, sums) {
    const r = Math.min(W >> 1, Math.floor(0.5 / Math.max(1e-4, cosLat) - 0.5));
    if (r < 1) return;
    const base = j * W * 4;
    const n = W + 2 * r + 1; // circular window prefix sums, per channel
    for (let c = 0; c < 3; c++) {
      const off = c * (W * 2 + 2);
      sums[off] = 0;
      for (let i = 0; i < n - 1; i++) {
        const x = ((i - r) % W + W) % W;
        sums[off + i + 1] = sums[off + i] + px[base + x * 4 + c];
      }
    }
    const inv = 1 / (2 * r + 1);
    for (let x = 0; x < W; x++) {
      for (let c = 0; c < 3; c++) {
        const off = c * (W * 2 + 2);
        px[base + x * 4 + c] = (sums[off + x + 2 * r + 1] - sums[off + x]) * inv;
      }
    }
  }

  // Holographic re-style of the Natural Earth photo. Evolved from the upstream
  // per-pixel classifier: instead of a binary land mask on the source pixels
  // (stair-stepped coast at any upscale), it keeps the classifier as a
  // continuous signed field, converts it to a pixel distance to the coast and
  // anti-aliases the outline at the 4K output resolution. Works in row bands
  // (a few ms each) so a headset never takes a long main-thread stall.
  function buildHolographicEarthBase(image) {
    const dst = ensureEarthBaseCanvas() ? earthBaseCtx : earthMapCtx;
    if (!dst) return false;
    const token = ++earthBaseBuildToken;
    if (image) earthBasePhoto = image;
    paintEarthBase(dst);
    const finish = (source) => {
      if (token !== earthBaseBuildToken) return;
      paintEarthGrid(dst);
      earthBaseSource = source;
      // Photo base is now live: prevent refreshEarthTexture() from
      // repainting the fallback gradient over it.
      earthBaseStale = false;
      earthBaseVersion++;
      earthMapDirty = true;
      refreshEarthTexture();
    };
    if (!image || typeof document === 'undefined') {
      finish('fallback');
      return true;
    }
    const W = EARTH_MAP_W;
    const H = EARTH_MAP_H;
    const srcW = Math.max(2, image.naturalWidth || image.width || 1024);
    const srcH = Math.max(2, image.naturalHeight || image.height || 512);
    const bandRows = 64;
    let band = null;
    let bctx = null;
    try {
      band = document.createElement('canvas');
      band.width = W;
      band.height = bandRows + 2;
      bctx = band.getContext('2d', { willReadFrequently: true });
    } catch (e) {
      bctx = null;
    }
    if (!bctx) {
      finish('fallback');
      return true;
    }
    const lut = earthCoastGlowLut();
    const lutN = lut.length;
    // The mode's sea, land, shelf and coast colours (0–255).
    const pal = earthPalette();
    const cSea = hexRgb255(pal.sea);
    const cLand = hexRgb255(pal.land);
    const cShelf = hexRgb255(pal.lineSoft);
    const cCoast = hexRgb255(pal.line);
    const field = new Float32Array(W * (bandRows + 2));
    const rowSums = new Float64Array((W * 2 + 2) * 3);
    let y0 = 0;
    const step = () => {
      if (token !== earthBaseBuildToken) return;
      try {
        const y1 = Math.min(H, y0 + bandRows);
        const m0 = y0 > 0 ? 1 : 0;
        const m1 = y1 < H ? 1 : 0;
        const rows = (y1 - y0) + m0 + m1;
        const outRows = y1 - y0;
        if (band.height !== rows) band.height = rows;
        bctx.imageSmoothingEnabled = true;
        bctx.imageSmoothingQuality = 'high';
        bctx.drawImage(image, 0, ((y0 - m0) * srcH) / H, srcW, (rows * srcH) / H, 0, 0, W, rows);
        const src = bctx.getImageData(0, 0, W, rows).data;
        // Continuous land field: >0 land, <0 ocean. The first two terms are
        // the upstream classifier's tests ((r+g)/2-b > -10, r+g+b > 720).
        // Both sit right at zero on the bluish-white ice sheets (Greenland,
        // Antarctica, Ellesmere), which traced false coastlines all over
        // them — the stair-stepped stripes. The third term claims bright,
        // near-neutral pixels as land: ice scores +40…+65, while every sea
        // (deep, shelf, coastal turquoise) stays well below zero.
        for (let i = 0, n = W * rows; i < n; i++) {
          const o = i * 4;
          const r = src[o], g = src[o + 1], b = src[o + 2];
          const fa = (r + g) * 0.5 - b + 10;
          const fb = r + g + b - 720;
          const mn = r < g ? (r < b ? r : b) : (g < b ? g : b);
          const mx = r > g ? (r > b ? r : b) : (g > b ? g : b);
          const fc = (mn - 185) - 0.8 * ((mx - mn) - 25);
          field[i] = fa > fb ? (fa > fc ? fa : fc) : (fb > fc ? fb : fc);
        }
        const out = dst.createImageData(W, outRows);
        const px = out.data;
        for (let j = 0; j < outRows; j++) {
          const r = j + m0;
          const up = (r > 0 ? r - 1 : r) * W;
          const dn = (r < rows - 1 ? r + 1 : r) * W;
          const row = r * W;
          const vSpan = (r > 0 ? 1 : 0) + (r < rows - 1 ? 1 : 0) || 1;
          // Distances are measured on the sphere, not in texels: an
          // equirect column spans cos(lat) of a row's ground, so the x slope
          // is rescaled per row. Without it the coast line and shelf glow
          // thinned to nothing east-west near the poles and smeared north-south.
          // Capped at 78°: closer to the pole the stretch would turn JPEG
          // noise on open sea into speckled false coastline.
          const lat = (0.5 - (y0 + j + 0.5) / H) * Math.PI;
          const invCos = 1 / Math.max(0.2, Math.cos(lat));
          for (let x = 0; x < W; x++) {
            const f = field[row + x];
            const gx = (field[row + (x + 1 < W ? x + 1 : 0)] - field[row + (x > 0 ? x - 1 : W - 1)]) * 0.5 * invCos;
            const gy = (field[dn + x] - field[up + x]) / vSpan;
            const mag = Math.sqrt(gx * gx + gy * gy);
            let d = f / (mag > 0.35 ? mag : 0.35);
            if (d > EARTH_COAST_RANGE) d = EARTH_COAST_RANGE;
            else if (d < -EARTH_COAST_RANGE) d = -EARTH_COAST_RANGE;
            const o = (row + x) * 4;
            const lum = (src[o] * 0.25 + src[o + 1] * 0.55 + src[o + 2] * 0.20) / 255;
            const cover = earthSmoothstep(-1.1, 1.1, d);
            // Sea → land in the mode's palette, anti-aliased; the photo's
            // brightness keeps a little relief.
            const shade = 0.92 + 0.16 * lum;
            let rr = (cSea[0] + (cLand[0] - cSea[0]) * cover) * shade;
            let gg = (cSea[1] + (cLand[1] - cSea[1]) * cover) * shade;
            let bb = (cSea[2] + (cLand[2] - cSea[2]) * cover) * shade;
            // Shelf wash hugging the coast on both sides.
            const glow = lut[Math.round((d + EARTH_COAST_RANGE) / EARTH_COAST_LUT_STEP)];
            rr += (cShelf[0] - rr) * glow;
            gg += (cShelf[1] - gg) * glow;
            bb += (cShelf[2] - bb) * glow;
            // Crisp coastline in line ink, ~3 px wide, anti-aliased.
            const ad = d < 0 ? -d : d;
            const line = 1 - earthSmoothstep(0.9, 2.1, ad);
            rr += (cCoast[0] - rr) * line;
            gg += (cCoast[1] - gg) * line;
            bb += (cCoast[2] - bb) * line;
            px[(j * W + x) * 4] = rr;
            px[(j * W + x) * 4 + 1] = gg;
            px[(j * W + x) * 4 + 2] = bb;
            px[(j * W + x) * 4 + 3] = 255;
          }
          earthPolarRowFilter(px, j, W, Math.cos(lat), rowSums);
        }
        dst.putImageData(out, 0, y0);
        y0 = y1;
      } catch (error) {
        console.warn('[WebXRVR] Holographic Earth conversion failed; using grid fallback:', error);
        paintEarthBase(dst);
        finish('fallback');
        return;
      }
      if (y0 < H) setTimeout(step, 0);
      else finish('photo');
    };
    step();
    return true;
  }

  // Photo loader: tries each URL in order, once. Never throws; the
  // procedural fallback is always usable underneath.
  function loadEarthBasePhoto() {
    if (earthBaseTried || typeof Image === 'undefined') return;
    earthBaseTried = true;
    const urls = EARTH_TEXTURE_URLS.slice();
    function tryNext() {
      if (!urls.length) return;
      const url = urls.shift();
      try {
        const image = new Image();
        try { image.decoding = 'async'; } catch (e) {}
        image.onload = function () {
          try {
            buildHolographicEarthBase(image);
          } catch (e) {}
        };
        image.onerror = function () {
          console.warn('[WebXRVR] Earth texture unavailable at ' + url);
          tryNext();
        };
        image.src = url;
      } catch (e) {
        tryNext();
      }
    }
    tryNext();
  }

  function earthZonePixelRadius(location) {
    // Warp compensation: the warp magnifies surface angles near the focus by
    // k_eff, so an uncompensated geographic radius renders k_eff× too big
    // (giant halos while zooming). Dividing by k_eff keeps the RENDERED halo
    // at its geographic size at every zoom. Hit-testing is unaffected (it
    // matches in unwarped geographic space).
    const rad = earthZoneAngularRadius(location) / Math.max(1, earthEffectiveK(earthZoom));
    const rY = Math.max(24 * EARTH_MAP_SCALE, (rad / Math.PI) * EARTH_MAP_H);
    const latRad = Math.abs(Number(location && location.lat) || 0) * (Math.PI / 180);
    const rX = Math.min(rY * 3.2, rY / Math.max(0.32, Math.cos(latRad)));
    return { x: rX, y: rY };
  }

  // Repaints the equirect heat map only when dirty (activity load or mode
  // entry), never per frame. The base layer (photo re-style or fallback)
  // is painted only when stale — repainting it here used to obliterate an
  // asynchronously arrived photo base. Heat fill is upstream
  // drawEarthHeatZone verbatim (4-stop gradient + state rings).
  // Minimum gap between zoom-drift heat repaints: each repaint re-uploads the
  // whole 4K canvas, so gesture-rate redraws would burn GPU bandwidth. State
  // changes (hover/select/activity) still repaint immediately.
  const EARTH_HEAT_DRIFT_MIN_MS = 180;

  function refreshEarthTexture() {
    // Warp-compensated heat radii depend on zoom: repaint (heat only, never
    // the base) when the effective magnification drifts >3% so halos track
    // gestures without a per-frame 4K canvas repaint.
    if (earthMapCtx) {
      const kq = Math.round(Math.max(1, earthEffectiveK(earthZoom)) * 32) / 32;
      if (kq !== refreshEarthTexture._kq && earthNowMs() - earthHeatPaintedAt >= EARTH_HEAT_DRIFT_MIN_MS) {
        refreshEarthTexture._kq = kq;
        earthMapDirty = true;
      }
    }
    if (!earthMapDirty || !earthMapCtx) return;
    earthMapDirty = false;
    earthHeatPaintedAt = earthNowMs();
    const ctx = earthMapCtx;
    try {
      const baseCtx = ensureEarthBaseCanvas() ? earthBaseCtx : ctx;
      if (earthBaseStale) {
        paintEarthBase(baseCtx);
        paintEarthGrid(baseCtx);
        earthBaseStale = false;
        earthBaseVersion++;
      }
      // Recompose from the persistent base so previous rings are erased.
      if (baseCtx !== ctx) ctx.drawImage(earthBaseCanvas, 0, 0);
      paintHeatZones(ctx);
    } catch (e) {}
    if (earthMapTexture) {
      try { earthMapTexture.needsUpdate = true; } catch (e) {}
    }
  }

  // Heat blooms in the accent; the hottest band takes the spot colour.
  const EARTH_HEAT_SPOT_FROM = 0.8;
  function earthHeatInkHex(heat) {
    return heat >= EARTH_HEAT_SPOT_FROM ? echoHex('spot', '#f3d34a') : echoHex('accent', '#c2250e');
  }
  function paintHeatZones(ctx) {
    try {
      const accent = hexRgb255(echoHex('accent', '#c2250e'));
      const spot = hexRgb255(echoHex('spot', '#f3d34a'));
      const zoneState = (loc) => {
        if (earthSelectedIndex >= 0 && earthLocations[earthSelectedIndex] === loc) return 2;
        if (earthHoveredIndex >= 0 && earthLocations[earthHoveredIndex] === loc) return 1;
        return 0;
      };
      const sorted = earthLocations.slice().sort((a, b) => {
        const sa = zoneState(a);
        const sb = zoneState(b);
        if (sa !== sb) return sa - sb;
        return earthHeatOf(a) - earthHeatOf(b);
      });
      // Normal blending (not additive): the Natural-Earth land is already bright
      // cyan, and 'lighter' washed amber/coral into near-white there.
      ctx.globalCompositeOperation = 'source-over';
      for (const loc of sorted) {
        const u = earthZoneUV(loc.lat, loc.lon, EARTH_MAP_W, EARTH_MAP_H);
        const r = earthZonePixelRadius(loc);
        const heat = earthHeatOf(loc);
        const state = zoneState(loc);
        const style = earthHeatStyle(heat, state, heat >= EARTH_HEAT_SPOT_FROM ? spot : accent);
        for (let k = -1; k <= 1; k++) {
          const px = u.x + k * EARTH_MAP_W;
          if (px < -r.x || px > EARTH_MAP_W + r.x) continue;
          ctx.save();
          ctx.translate(px, u.y);
          ctx.scale(Math.max(0.2, r.x / Math.max(1, r.y)), 1);
          const g = ctx.createRadialGradient(0, 0, 0, 0, 0, r.y);
          for (const stop of style.stops) g.addColorStop(stop[0], stop[1]);
          ctx.fillStyle = g;
          ctx.beginPath();
          ctx.arc(0, 0, r.y, 0, Math.PI * 2);
          ctx.fill();
          // State rings on top of the bloom (normal blending reads crisper).
          ctx.globalCompositeOperation = 'source-over';
          ctx.strokeStyle = style.ringColor;
          ctx.lineWidth = (state ? 3.5 : 1.6) * EARTH_MAP_SCALE;
          ctx.beginPath();
          ctx.arc(0, 0, r.y * 0.5, 0, Math.PI * 2);
          ctx.stroke();
          if (style.ringCount > 1) {
            if (style.ringDash && ctx.setLineDash) ctx.setLineDash([r.y * 0.09, r.y * 0.07]);
            ctx.lineWidth = (state === 2 ? 4.5 : 2.5) * EARTH_MAP_SCALE;
            ctx.beginPath();
            ctx.arc(0, 0, r.y * 0.74, 0, Math.PI * 2);
            ctx.stroke();
            if (style.ringDash && ctx.setLineDash) ctx.setLineDash([]);
          }
          // Pin-point core: marks the exact centroid under the bloom.
          ctx.fillStyle = 'rgba(255,255,255,' + style.coreAlpha.toFixed(3) + ')';
          ctx.beginPath();
          ctx.arc(0, 0, Math.max(3 * EARTH_MAP_SCALE, r.y * 0.05), 0, Math.PI * 2);
          ctx.fill();
          ctx.restore();
        }
      }
      ctx.globalCompositeOperation = 'source-over';
    } catch (e) {}
    if (earthMapTexture) {
      try { earthMapTexture.needsUpdate = true; } catch (e) {}
    }
  }

  // 3D pulsing pins at exact location vectors (same convention as
  // hitTestEarth, so hover and visuals can never disagree).
  // Each mesh stashes its location row in userData so the per-frame pass can
  // re-seat it in the LIVE warp frame every frame (cheap vector math, no
  // rebuild) — cones track the zoom continuously instead of lagging until
  // the next rebuild gate.
  // The one pin shape, shared by Earth view's pin field and the reels globe's
  // place pin, so a restyle lands on both. Tip at y=-0.035, head top at 0.0385.
  function earthPinGeometry() {
    if (pinSharedGeo || !THREE) return pinSharedGeo;
    // Map-marker teardrop: tip touches the surface, round head faces out.
    // Falls back to the legacy cone where LatheGeometry is unavailable.
    try {
      const prof = [[0, -0.035], [0.0035, -0.029], [0.010, -0.013], [0.0165, 0.006], [0.0195, 0.021],
        [0.0160, 0.032], [0.0085, 0.0375], [0, 0.0385]].map((p) => new THREE.Vector2(p[0], p[1]));
      pinSharedGeo = new THREE.LatheGeometry(prof, 16);
      const pos = pinSharedGeo.attributes.position;
      const col = new Float32Array(pos.count * 3);
      for (let i = 0; i < pos.count; i++) {
        const t = Math.max(0, Math.min(1, (pos.getY(i) + 0.035) / 0.0735));
        const v = 0.55 + 0.75 * t * t; // darker tip → blown-out highlight on the head
        col[i * 3] = v; col[i * 3 + 1] = v; col[i * 3 + 2] = v;
      }
      pinSharedGeo.setAttribute('color', new THREE.BufferAttribute(col, 3));
      pinSharedGeo.userData = { vertexColored: true };
    } catch (e) { pinSharedGeo = new THREE.ConeGeometry(0.022, 0.07, 10); }
    return pinSharedGeo;
  }
  function earthPinMaterialOptions(color) {
    return pinSharedGeo && pinSharedGeo.userData && pinSharedGeo.userData.vertexColored ? { color, vertexColors: true } : { color };
  }

  function rebuildEarthPins() {
    if (!earthPinsGroup || !THREE) return;
    try {
      while (earthPinsGroup.children.length > 0) {
        const child = earthPinsGroup.children[0];
        earthPinsGroup.remove(child);
        if (child.material) {
          try { child.material.dispose(); } catch (e) {}
        }
      }
      earthPinGeometry();
      const up = new THREE.Vector3(0, 1, 0);
      const ranked = earthLocations.slice()
        .sort((a, b) => earthHeatOf(b) - earthHeatOf(a))
        .slice(0, EARTH_PIN_CAP);
      ranked.forEach((loc, i) => {
        const u = earthRenderedDirection(loc.lat, loc.lon);
        const heat = earthHeatOf(loc);
        const color = earthHeatInkHex(heat);
        const mesh = new THREE.Mesh(pinSharedGeo, new THREE.MeshBasicMaterial(earthPinMaterialOptions(color)));
        mesh.frustumCulled = false;
        const dir = new THREE.Vector3(u.x, u.y, u.z);
        mesh.position.copy(dir).multiplyScalar(EARTH_RADIUS + 0.035);
        mesh.quaternion.setFromUnitVectors(up, dir.clone().normalize());
        mesh.userData.pulsePhase = i * 0.7;
        mesh.userData.baseScale = 0.62 + heat * 0.62;
        mesh.userData.location = loc;
        mesh.scale.setScalar(mesh.userData.baseScale);
        earthPinsGroup.add(mesh);
      });
    } catch (e) {}
  }

  // ─── Z3 heat sprite overlay ──────────────────────────────────────────
  // Once the tile layer covers the holographic canvas, painted heat zones
  // would be hidden under the basemap. Heat therefore also exists as
  // additive billboard quads tangent to the sphere — ANGULAR size, so the
  // world footprint grows with zoom exactly like the canvas zones did, while
  // remaining legible over tiles at any scale (Snap's heat-over-basemap).
  function ensureEarthHeatTexture() {
    if (earthHeatTexture || typeof document === 'undefined') return earthHeatTexture;
    try {
      const canvas = document.createElement('canvas');
      canvas.width = 128;
      canvas.height = 128;
      const ctx = canvas.getContext('2d');
      // Matches the canvas bloom: hot core, smooth gaussian-ish falloff, a
      // hairline contour at 0.5r and a tiny centroid dot (tinted per sprite).
      const g = ctx.createRadialGradient(64, 64, 0, 64, 64, 62);
      g.addColorStop(0, 'rgba(255,255,255,1)');
      g.addColorStop(0.16, 'rgba(255,255,255,0.80)');
      g.addColorStop(0.40, 'rgba(255,255,255,0.36)');
      g.addColorStop(0.70, 'rgba(255,255,255,0.10)');
      g.addColorStop(1, 'rgba(255,255,255,0)');
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.arc(64, 64, 62, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = 'rgba(255,255,255,0.45)';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.arc(64, 64, 31, 0, Math.PI * 2);
      ctx.stroke();
      earthHeatTexture = applyLinearSampling(new THREE.CanvasTexture(canvas));
      try { if (THREE.SRGBColorSpace !== undefined) earthHeatTexture.colorSpace = THREE.SRGBColorSpace; } catch (e) {}
    } catch (e) {
      earthHeatTexture = null;
    }
    return earthHeatTexture;
  }

  function disposeEarthHeatSprites() {
    try {
      for (const sprite of earthHeatSprites) {
        if (sprite.mesh && earthHeatGroup) earthHeatGroup.remove(sprite.mesh);
        if (sprite.material) sprite.material.dispose();
      }
    } catch (e) {}
    earthHeatSprites = [];
  }

  function rebuildEarthHeatSprites() {
    if (!earthHeatGroup || !THREE) return;
    try {
      disposeEarthHeatSprites();
      const texture = ensureEarthHeatTexture();
      if (!texture) return;
      if (!heatSpriteGeo) heatSpriteGeo = new THREE.PlaneGeometry(2, 2);
      const zAxis = new THREE.Vector3(0, 0, 1);
      const ranked = earthLocations.slice()
        .sort((a, b) => earthHeatOf(b) - earthHeatOf(a))
        .slice(0, EARTH_PIN_CAP);
      ranked.forEach((loc) => {
        const heat = earthHeatOf(loc);
        const angular = earthZoneAngularRadius(loc);
        const halfExtent = EARTH_RADIUS * Math.sin(angular);
        const dir = earthRenderedDirection(loc.lat, loc.lon);
        const color = earthHeatInkHex(heat);
        const material = new THREE.MeshBasicMaterial({
          map: texture,
          color,
          transparent: true,
          opacity: 0,
          depthWrite: false,
          // Additive light washes out on paper; the dark globe keeps the glow.
          blending: readVRTheme() === 'dark' ? THREE.AdditiveBlending : THREE.NormalBlending,
          side: THREE.FrontSide,
        });
        const mesh = new THREE.Mesh(heatSpriteGeo, material);
        mesh.frustumCulled = false;
        const vec = new THREE.Vector3(dir.x, dir.y, dir.z);
        mesh.position.copy(vec).multiplyScalar(EARTH_RADIUS + EARTH_TILE_RADIUS_EPS * 2 / Math.max(1, earthVisibleRadius(earthZoom) / EARTH_RADIUS));
        mesh.quaternion.setFromUnitVectors(zAxis, vec.clone().normalize());
        mesh.scale.setScalar(halfExtent);
        mesh.renderOrder = 3;
        earthHeatGroup.add(mesh);
        earthHeatSprites.push({ mesh, material, location: loc, baseScale: halfExtent, hex: color });
      });
    } catch (e) {}
  }

    // Per-frame fade/state for the heat overlay (visible only over tiles).
  let earthHeatClock = 0;
  function updateEarthHeatSprites(fade) {
    if (!earthHeatGroup) return;
    earthHeatClock = (typeof performance !== 'undefined' && performance.now) ? performance.now() : earthHeatClock + 16;
    const visible = fade > 0.02 && earthHeatSprites.length > 0;
    earthHeatGroup.visible = visible;
    if (!visible) return;
    const hovered = earthHoveredIndex;
    const selected = earthSelectedIndex;
    // Warp compensation (matches the canvas radii above): sprite quads sit on
    // the magnified surface, so their local scale divides by k_eff to hold a
    // constant geographic footprint. Without this, zooming balloons heat into
    // globe-sized halos.
    const kComp = Math.max(1, earthEffectiveK(earthZoom));
    // Live surface radius (same contract as rebuildEarthHeatSprites): the
    // lift above the sphere shrinks as the group scale grows, so offsets stay
    // constant in world space through the zoom.
    const liveRadius = EARTH_RADIUS + EARTH_TILE_RADIUS_EPS * 2 / Math.max(1, earthVisibleRadius(earthZoom) / EARTH_RADIUS);
    const zAxis = (typeof THREE !== 'undefined' && THREE) ? new THREE.Vector3(0, 0, 1) : null;
    const tmpDir = (typeof THREE !== 'undefined' && THREE) ? new THREE.Vector3() : null;
    for (let i = 0; i < earthHeatSprites.length; i++) {
      const sprite = earthHeatSprites[i];
      let boost = 1;
      try {
        const idx = earthLocations.indexOf(sprite.location);
        if (idx >= 0 && idx === selected) boost = 1.35;
        else if (idx >= 0 && idx === hovered) boost = 1.18;
      } catch (e) {}
      // Re-seat in the LIVE warp frame every frame (same earthRenderedDirection
      // the pins use): heat quads ride the zoom continuously instead of lagging
      // until the next rebuild. Cheap vector math, no rebuild/dispose churn.
      try {
        const loc = sprite.location;
        if (loc && Number.isFinite(Number(loc.lat)) && Number.isFinite(Number(loc.lon)) &&
            sprite.mesh && zAxis && tmpDir) {
          const dir = earthRenderedDirection(loc.lat, loc.lon);
          sprite.mesh.position.set(dir.x * liveRadius, dir.y * liveRadius, dir.z * liveRadius);
          tmpDir.set(dir.x, dir.y, dir.z).normalize();
          sprite.mesh.quaternion.setFromUnitVectors(zAxis, tmpDir);
          // Live footprint for street-zoom attenuation (earthZoneAngularRadius
          // shrinks past S>256): recompute so scale tracks the zoom instantly
          // instead of holding the build-time radius.
          const angular = earthZoneAngularRadius(loc);
          const halfExtent = EARTH_RADIUS * Math.sin(angular);
          if (Number.isFinite(halfExtent) && halfExtent > 0) sprite.baseScale = halfExtent;
        }
      } catch (e) {}
      // Living bloom: a slow breath on colour intensity (not opacity/scale, which
      // are asserted contracts); hotter zones breathe a touch faster/deeper.
      if (sprite.material.color && sprite.material.color.setHex) {
        const heatK = earthHeatOf(sprite.location);
        const breath = reducedMotion ? 1 : 0.9 + 0.1 * Math.sin(earthHeatClock * (0.0016 + heatK * 0.0014) + i * 1.7);
        sprite.material.color.setHex(sprite.hex || 0xffffff);
        if (sprite.material.color.multiplyScalar) sprite.material.color.multiplyScalar(breath * (boost > 1 ? 1.2 : 1));
      }
      sprite.material.opacity = Math.min(1, fade * 0.85) * (boost > 1 ? 1.15 : 1);
      sprite.mesh.scale.setScalar(sprite.baseScale * boost / kComp);
    }
  }

  // ─── Holo Atlas label HUD ───────────────────────────────────────────
  // Zoom realms (v3 plan §2): tier name + tone follow the heat ramp
  // (info → success → warn → accent) so the breadcrumb reads as depth at a glance.
  // The colour is TOKENS.hex[tone] from the canvas module (see tierColor below).
  const EARTH_TIERS = [
    { name: 'ORBIT', max: 3, tone: 'info' },
    { name: 'REGION', max: 24, tone: 'success' },
    { name: 'CITY', max: 200, tone: 'warn' },
    { name: 'STREET', max: Infinity, tone: 'accent' },
  ];
  function earthTierIndex(scale) {
    const s = Math.max(1, Number(scale) || 1);
    for (let i = 0; i < EARTH_TIERS.length; i++) if (s < EARTH_TIERS[i].max) return i;
    return EARTH_TIERS.length - 1;
  }
  function earthLabelHint(featured, zoomed) {
    if (featured) return earthZoom >= EARTH_ZOOM_CITY ? 'TRIGGER  ▸  OPEN FEED' : 'TRIGGER  ▸  ZOOM IN';
    return zoomed ? '' : 'DRAG TO ROTATE  ·  TRIGGER TO ZOOM';
  }
  function earthRoundRect(ctx, x, y, w, h, r) {
    ctx.beginPath();
    if (ctx.roundRect) ctx.roundRect(x, y, w, h, r);
    else ctx.rect(x, y, w, h);
  }
  function drawEarthLabelPanel(ctx, o) {
    // The canvas is 2× the 640×148 logical layout (crisp in-headset).
    if (ctx.setTransform) { const k = (earthLabelCanvas && earthLabelCanvas.width / 640) || 1; ctx.setTransform(k, 0, 0, k, 0, 0); }
    const ui = getUICanvas();
    if (ui && ui.renderEarthLabelCanvas) ui.renderEarthLabelCanvas(ctx, o);
  }

  function refreshEarthLabel() {
    if (!fontsSettled || !earthLabelCtx || !earthLabelTexture) return;
    const hovered = (earthHoveredIndex >= 0 && earthHoveredIndex < earthLocations.length)
      ? earthLocations[earthHoveredIndex]
      : null;
    const selected = (!hovered && earthSelectedIndex >= 0 && earthSelectedIndex < earthLocations.length)
      ? earthLocations[earthSelectedIndex]
      : null;
    const featured = hovered || selected;
    // Z2 attribution suffix (license requirement whenever tiles are visible)
    // or the offline notice when the layer degraded while zoomed.
    // A paused partial outage keeps its tiles on screen, so it keeps the
    // license credit instead of the offline notice.
    const tileOffline = !earthTileAvailable && (earthZoom > 1.02 || earthZoomTarget > 1.02);
    const tileSuffix = tileOffline
      ? '|offline'
      : (earthTileFade() > 0.02 ? '|osm' : '');
    // Z4 breadcrumb: once zoomed, the title roots the view at WORLD and
    // carries the log-scale zoom share; the detail line (and its license
    // suffix) is untouched.
    const zoomed = earthZoom > 1.02 || earthZoomTarget > 1.02;
    const zoomPct = earthZoomPercent();
    const streamQ = (zoomed && earthTileFade() > 0.02 && earthTileLoadRatio < 0.995)
      ? Math.round(earthTileLoadRatio * 20) : -1;
    const key = earthLocations.length + '|' + (featured ? featured.slug : '') + tileSuffix +
      '|' + (zoomed ? zoomPct + ':' + earthZoom.toFixed(4) : 'g') + '|' + streamQ;
    if (key === lastEarthLabelKey) return;
    lastEarthLabelKey = key;
    try {
      const ctx = earthLabelCtx;
      const title = featured && featured.name
        ? (zoomed ? 'WORLD › ' + featured.name + ' · ' + zoomPct + '%' : featured.name)
        : (zoomed ? 'WORLD · ' + zoomPct + '%' : 'EARTH ACTIVITY');
      const scaleBar = earthScaleBar(earthZoom, earthFocus || earthFacingLatLon());
      let detail;
      if (featured) {
        const heat = Math.round(earthHeatOf(featured) * 100);
        const cityCount = Number(featured.location_count) || 0;
        if (featured.kind === 'cluster' && cityCount > 1) {
          detail = cityCount + ' CITIES · ' + heat + '% HEAT';
        } else {
          detail = heat + '% HEAT · ' + (Number(featured.active_reel_count) || 0) + ' ACTIVE';
        }
      } else if (earthLocations.length === 0) {
        detail = 'NO RECENT ACTIVITY';
      } else {
        const clusters = earthLocations.filter((row) => row.kind === 'cluster').length;
        detail = clusters > 0 && clusters === earthLocations.length
          ? earthLocations.length + (earthLocations.length === 1 ? ' CLUSTER' : ' CLUSTERS')
          : earthLocations.length + (earthLocations.length === 1 ? ' ZONE' : ' ZONES');
      }
      if (tileOffline) detail = OSM_ATTRIBUTION_OFFLINE;
      // R6: truncation must never drop the license (hard requirement) or the
      // zoom share. Detail reserves the attribution tail; the title reserves
      // the zoom tail and truncates the location name middle instead.
      if (tileSuffix === '|osm') {
        const suffix = ' · ' + earthAttributionText;
        detail = String(detail).slice(0, Math.max(0, 44 - suffix.length)) + suffix;
        refreshEarthAttribution(); // upgrade to the served provider's credit
      }
      let titleStr = String(title);
      if (titleStr.length > 30 && zoomed) {
        const tail = ' · ' + zoomPct + '%';
        const head = 'WORLD › ';
        const nameBudget = Math.max(0, 30 - head.length - tail.length);
        const name = featured && featured.name ? String(featured.name) : '';
        titleStr = head + name.slice(0, nameBudget) + tail;
      } else {
        titleStr = titleStr.slice(0, 30);
      }
      drawEarthLabelPanel(ctx, {
        title: titleStr,
        detail: String(detail).slice(0, 44),
        zoomed,
        zoomPct,
        featured: !!featured,
        offline: tileOffline,
        scaleBar,
        scale: Math.max(1, earthZoom),
        streaming: streamQ >= 0 ? streamQ / 20 : -1,
        hint: earthLabelHint(featured, zoomed),
      });
      earthLabelTitle = titleStr.slice(0, 30);
      earthLabelDetail = String(detail).slice(0, 44);
      earthLabelTexture.needsUpdate = true;
    } catch (e) {}
  }

  // Poster thumbnails for the preview card: same-origin images only
  // (crossOrigin=anonymous keeps the canvas texture upload legal; a failed
  // load simply leaves the placeholder slot).
  const EARTH_PREVIEW_CYCLE_MS = 3200;
  let earthPreviewCycleAt = -1;
  const earthPreviewPosterCache = new Map();
  function earthPreviewPosterImages() {
    const out = [];
    for (let i = 0; i < earthPreviewItems.length && i < 3; i++) {
      const url = earthPreviewItems[i] && (earthPreviewItems[i].poster_url || earthPreviewItems[i].thumbnail_url);
      if (!url || typeof Image === 'undefined') { out.push(null); continue; }
      let img = earthPreviewPosterCache.get(url);
      if (!img) {
        try {
          img = new Image();
          try { img.crossOrigin = 'anonymous'; } catch (e) {}
          img.onerror = () => { img.failed = true; };
          img.src = url;
          earthPreviewPosterCache.set(url, img);
          if (earthPreviewPosterCache.size > 24) earthPreviewPosterCache.delete(earthPreviewPosterCache.keys().next().value);
        } catch (e) { img = null; }
      }
      out.push(img && !img.failed ? img : null);
    }
    return out;
  }

  // ─── Hover autoplay ─────────────────────────────────────────────────────
  // Hovering a heat zone starts the first previewed reel playing (muted, looped
  // per item, advancing through up to three) once the hover has settled for
  // EARTH_PREVIEW_AUTOPLAY_DELAY_MS — so sweeping the laser across the globe
  // never spins up a decoder. One <video> at a time; it is torn down the moment
  // the hover ends, the mode changes, or motion is reduced. The poster stays
  // underneath until the first decoded frame, and any failure (CORS, codec,
  // network) silently falls back to the poster card.
  const EARTH_PREVIEW_AUTOPLAY_DELAY_MS = 350;
  const EARTH_PREVIEW_MAX_ITEM_MS = 9000;
  let earthPreviewVideoUrl = '';
  let earthPreviewVideoFailed = '';
  let earthPreviewHoverSince = -1;
  let earthPreviewVideoStartedAt = -1;

  function disposeEarthPreviewVideo() {
    const v = earthPreviewVideo;
    earthPreviewVideo = null;
    earthPreviewVideoUrl = '';
    earthPreviewVideoStartedAt = -1;
    if (!v) return;
    try { v.pause && v.pause(); } catch (e) {}
    try { v.removeAttribute && v.removeAttribute('src'); v.src = ''; v.load && v.load(); } catch (e) {}
  }

  function earthPreviewAdvance() {
    if (earthPreviewItems.length > 1) {
      earthPreviewIndex = (earthPreviewIndex + 1) % earthPreviewItems.length;
      earthPreviewCycleAt = -1; // re-armed on the next billboard update
    }
  }

  function syncEarthPreviewVideo() {
    const item = earthPreviewItems[earthPreviewIndex];
    const url = item && item.url ? String(item.url) : '';
    const settled = earthPreviewHoverSince >= 0 && (earthNowMs() - earthPreviewHoverSince) >= EARTH_PREVIEW_AUTOPLAY_DELAY_MS;
    const want = (sceneMode === 'earth' && !reducedMotion && settled && earthPreviewLocationIndex >= 0 &&
      url && url !== earthPreviewVideoFailed) ? url : '';
    if (want === earthPreviewVideoUrl) return;
    disposeEarthPreviewVideo();
    if (!want || typeof document === 'undefined' || !document.createElement) return;
    try {
      const v = document.createElement('video');
      if (!v || typeof v.play !== 'function') return;
      v.muted = true;
      v.defaultMuted = true;
      v.loop = earthPreviewItems.length <= 1;
      v.preload = 'auto';
      try { v.crossOrigin = 'anonymous'; } catch (e) {}
      try { v.playsInline = true; v.setAttribute && v.setAttribute('playsinline', ''); v.setAttribute && v.setAttribute('muted', ''); } catch (e) {}
      v.addEventListener && v.addEventListener('ended', () => { if (earthPreviewVideo === v) earthPreviewAdvance(); });
      v.addEventListener && v.addEventListener('error', () => {
        if (earthPreviewVideo === v) { earthPreviewVideoFailed = want; disposeEarthPreviewVideo(); earthPreviewAdvance(); }
      });
      v.src = want;
      earthPreviewVideo = v;
      earthPreviewVideoUrl = want;
      earthPreviewVideoStartedAt = earthNowMs();
      const started = v.play();
      if (started && typeof started.catch === 'function') {
        started.catch(() => { if (earthPreviewVideo === v) { earthPreviewVideoFailed = want; disposeEarthPreviewVideo(); } });
      }
    } catch (e) { disposeEarthPreviewVideo(); }
  }

  function updateEarthPreviewBillboard(time) {
    if (!earthPreviewMesh) return;
    if (sceneMode !== 'earth' || isShellOpen()) {
      earthPreviewMesh.visible = false;
      if (earthPreviewVideo) disposeEarthPreviewVideo();
      return;
    }
    // A decoding video repaints the card at ~30 Hz; otherwise 6–7 Hz is plenty.
    const playing = !!(earthPreviewVideo && earthPreviewVideo.readyState >= 2 && !earthPreviewVideo.paused);
    if (time - lastEarthPreviewUpdate < (playing ? 33 : 150)) return;
    lastEarthPreviewUpdate = time;
    const loc = (earthPreviewLocationIndex >= 0 && earthPreviewLocationIndex < earthLocations.length)
      ? earthLocations[earthPreviewLocationIndex]
      : null;
    if (!loc || !earthPreviewItems.length) {
      earthPreviewMesh.visible = false;
      if (earthPreviewVideo) disposeEarthPreviewVideo();
      return;
    }
    if (!fontsSettled) return;
    // Cycle the hero through the (≤3) previewed reels. With a live video the
    // clip's own end advances it (capped so one long reel can't hog the card);
    // otherwise a short poster rotation. Frozen under reduced motion.
    if (!reducedMotion && earthPreviewItems.length > 1) {
      if (earthPreviewCycleAt < 0) earthPreviewCycleAt = time;
      const limit = earthPreviewVideo ? EARTH_PREVIEW_MAX_ITEM_MS : EARTH_PREVIEW_CYCLE_MS;
      if (time - earthPreviewCycleAt > limit) {
        earthPreviewCycleAt = time;
        earthPreviewIndex = (earthPreviewIndex + 1) % earthPreviewItems.length;
      }
    }
    syncEarthPreviewVideo();
    const ui = getUICanvas();
    if (ui && earthPreviewCtx) {
      try {
        ui.renderEarthPreviewCanvas(earthPreviewCtx, {
          location: loc,
          previewVideo: earthPreviewVideo,
          earthPreviewStatus,
          earthPreviewItems,
          earthPreviewIndex,
          earthPreviewPosters: earthPreviewPosterImages(),
          earthPreviewHover: earthPreviewHoverRegion,
          reducedMotion,
          time,
        });
        if (earthPreviewTexture) earthPreviewTexture.needsUpdate = true;
      } catch (e) {}
    }
    earthPreviewMesh.visible = true;
  }

  // ─── Gaze-safe HUD placement ────────────────────────────────────────────
  // Label / preview are positioned from world anchors (so they sit
  // naturally by the globe) but must never leave the viewer's field of view
  // when they move around. After the anchored placement, each panel's centre is
  // clamped — in head-relative yaw/pitch, at its own distance — so the WHOLE
  // panel (its angular half-size included) stays inside the central ~80% of the
  // view. The correction is smoothed (τ≈0.12 s), so panels glide to the edge of
  // the comfort zone instead of snapping, and sit exactly on their anchors
  // whenever the anchors are already comfortably visible.
  function earthHeadForward() {
    try {
      if (camera && typeof camera.getWorldDirection === 'function' && THREE) {
        if (!earthGazeVec) earthGazeVec = new THREE.Vector3();
        camera.getWorldDirection(earthGazeVec);
        const l = Math.hypot(earthGazeVec.x, earthGazeVec.y, earthGazeVec.z);
        if (l > 1e-6 && Number.isFinite(l)) return { x: earthGazeVec.x / l, y: earthGazeVec.y / l, z: earthGazeVec.z / l };
      }
    } catch (e) {}
    return { x: 0, y: 0, z: -1 };
  }
  function earthViewHalfFov() {
    // Half-FOV in radians (horizontal, vertical). Preview cameras report it;
    // in XR use conservative Quest-class values (wider than the usable core).
    let v = 0.70, h = 0.78;
    try {
      if (!xrSession && camera && Number(camera.fov) > 10) {
        v = (camera.fov * Math.PI / 180) / 2;
        const aspect = Number(camera.aspect) > 0.3 ? Number(camera.aspect) : 16 / 9;
        h = Math.atan(Math.tan(v) * aspect);
      }
    } catch (e) {}
    return { h, v };
  }
  // Pure: clamp a panel centre into the comfort cone. Returns the new position
  // (or the same coordinates when already inside).
  function earthGazeClamp(pos, head, fwd, halfW, halfH, fov, comfort) {
    const k = comfort === undefined ? 0.8 : comfort;
    const vx = pos.x - head.x, vy = pos.y - head.y, vz = pos.z - head.z;
    const d = Math.hypot(vx, vy, vz);
    if (!(d > 0.05)) return { x: pos.x, y: pos.y, z: pos.z, clamped: false };
    // Head basis: f forward, r = f × up, u = r × f (level-roll assumption).
    let rx = -fwd.z, rz = fwd.x; // right = forward × up
    let rl = Math.hypot(rx, rz);
    if (rl < 1e-4) { rx = 1; rz = 0; rl = 1; }
    rx /= rl; rz /= rl;
    const ux = -rz * fwd.y, uy = rz * fwd.x - rx * fwd.z, uz = rx * fwd.y;
    const x = vx * rx + vz * rz;
    const y = vx * ux + vy * uy + vz * uz;
    const z = vx * fwd.x + vy * fwd.y + vz * fwd.z;
    const yaw = Math.atan2(x, z);
    const pitch = Math.atan2(y, Math.hypot(x, z));
    const halfYaw = Math.atan(halfW / d), halfPitch = Math.atan(halfH / d);
    const yawLim = Math.max(0.04, fov.h * k - halfYaw);
    const pitchLim = Math.max(0.04, fov.v * k - halfPitch);
    const cy = Math.max(-yawLim, Math.min(yawLim, yaw));
    const cp = Math.max(-pitchLim, Math.min(pitchLim, pitch));
    if (Math.abs(cy - yaw) < 1e-6 && Math.abs(cp - pitch) < 1e-6) return { x: pos.x, y: pos.y, z: pos.z, clamped: false, yaw, pitch, halfYaw, halfPitch, yawLim };
    const cyaw = Math.cos(cy), syaw = Math.sin(cy), cpit = Math.cos(cp), spit = Math.sin(cp);
    // direction = cp·(sin(cy)·r + cos(cy)·f) + sin(cp)·u
    const dx = cpit * (syaw * rx + cyaw * fwd.x) + spit * ux;
    const dy = cpit * (cyaw * fwd.y) + spit * uy;
    const dz = cpit * (syaw * rz + cyaw * fwd.z) + spit * uz;
    return { x: head.x + dx * d, y: head.y + dy * d, z: head.z + dz * d, clamped: true, yaw: cy, pitch: cp, halfYaw, halfPitch, yawLim };
  }
  // Non-mutating overlap test between a candidate rectangle (centre p, half
  // extents in world metres) and a panel mesh, in the viewer's right/up plane.
  function earthRectOverlapsPanel(p, hw, hh, mesh, mhw, mhh, fwd, gap) {
    if (!mesh || !mesh.position || mesh.visible === false) return false;
    let rx = -fwd.z, rz = fwd.x;
    const rl = Math.hypot(rx, rz) || 1; rx /= rl; rz /= rl;
    const ux = -rz * fwd.y, uy = rz * fwd.x - rx * fwd.z, uz = rx * fwd.y;
    const ms = (mesh.scale && mesh.scale.x) || 1;
    const dx3 = p.x - mesh.position.x, dy3 = p.y - mesh.position.y, dz3 = p.z - mesh.position.z;
    const dx = dx3 * rx + dz3 * rz, dy = dx3 * ux + dy3 * uy + dz3 * uz;
    return (hw + mhw * ms + (gap || 0.02) - Math.abs(dx)) > 0 && (hh + mhh * ms + (gap || 0.02) - Math.abs(dy)) > 0;
  }

  // Push `mover` out of `fixed` along the axis of least penetration, measured
  // in the viewer's right/up plane, then re-clamp into the comfort cone.
  // `prefer`: 'up' resolves vertical overlaps upward, 'left'/'right' sideways.
  function earthSeparatePanel(mover, mhw, mhh, fixed, fhw, fhh, fwd, head, fov, prefer) {
    if (!mover || !fixed || !mover.position || !fixed.position) return false;
    let rx = -fwd.z, rz = fwd.x;
    const rl = Math.hypot(rx, rz) || 1; rx /= rl; rz /= rl;
    const ux = -rz * fwd.y, uy = rz * fwd.x - rx * fwd.z, uz = rx * fwd.y;
    const ms = (mover.scale && mover.scale.x) || 1, fs = (fixed.scale && fixed.scale.x) || 1;
    const dx3 = mover.position.x - fixed.position.x, dy3 = mover.position.y - fixed.position.y, dz3 = mover.position.z - fixed.position.z;
    const dx = dx3 * rx + dz3 * rz;
    const dy = dx3 * ux + dy3 * uy + dz3 * uz;
    const gap = 0.025;
    const ox = (mhw * ms + fhw * fs + gap) - Math.abs(dx);
    const oy = (mhh * ms + fhh * fs + gap) - Math.abs(dy);
    if (!(ox > 0 && oy > 0)) return false;
    let mx = 0, my = 0;
    if (prefer === 'up' || prefer === 'down' || oy <= ox) {
      my = prefer === 'up' ? oy : (prefer === 'down' ? -oy : oy * (dy >= 0 ? 1 : -1));
    } else {
      mx = ox * ((prefer === 'left') ? -1 : (prefer === 'right' ? 1 : (dx >= 0 ? 1 : -1)));
    }
    const np = { x: mover.position.x + rx * mx + ux * my, y: mover.position.y + uy * my, z: mover.position.z + rz * mx + uz * my };
    const c = earthGazeClamp(np, head, fwd, mhw * ms, mhh * ms, fov);
    // If lifting leaves the view, slide sideways instead (away from the label).
    if (c.clamped && prefer === 'up') {
      const sx = ox * (dx >= 0 ? 1 : -1);
      const alt = { x: mover.position.x + rx * sx, y: mover.position.y, z: mover.position.z + rz * sx };
      const c2 = earthGazeClamp(alt, head, fwd, mhw * ms, mhh * ms, fov);
      mover.position.set(c2.x, c2.y, c2.z);
      return true;
    }
    mover.position.set(c.x, c.y, c.z);
    return true;
  }

  // ─── Keep-out zones ──────────────────────────────────────────────────────
  // Panels must never sit on the thing the user is looking AT: the focused map
  // point (zoom anchor) and the hovered / selected zone's pin. Zones are
  // circles in world space; overlap is tested in the viewer's angular space
  // (perspective-correct) and resolved by sliding the panel up first, then
  // sideways, staying inside the comfort cone.
  function earthPinWorld(loc) {
    try {
      const center = earthLiveCenter();
      const dir = qRotate(earthQuat, earthRenderedDirection(loc.lat, loc.lon));
      const R = earthVisibleRadius(earthZoom);
      const head = getHeadPosition();
      // Back-side pins are hidden by the planet: no keep-out needed.
      const facing = dir.x * (head.x - center.x) + dir.y * (head.y - center.y) + dir.z * (head.z - center.z);
      if (facing <= 0) return null;
      const lift = 0.05; // pins stand ~7 cm off the surface
      return { x: center.x + dir.x * (R + lift), y: center.y + dir.y * (R + lift), z: center.z + dir.z * (R + lift) };
    } catch (e) { return null; }
  }
  function earthHudKeepOuts() {
    const out = [];
    try {
      if (earthZoomAnchor && earthZoom > 1.02) out.push({ x: earthZoomAnchor.x, y: earthZoomAnchor.y + 0.03, z: earthZoomAnchor.z, r: 0.11 });
      const idxs = [earthHoveredIndex, earthSelectedIndex];
      for (const idx of idxs) {
        if (idx >= 0 && idx < earthLocations.length) {
          const w = earthPinWorld(earthLocations[idx]);
          if (w) out.push({ x: w.x, y: w.y, z: w.z, r: 0.12 });
        }
      }
    } catch (e) {}
    return out;
  }
  function earthViewAngles(p, head, fwd) {
    const vx = p.x - head.x, vy = p.y - head.y, vz = p.z - head.z;
    const d = Math.hypot(vx, vy, vz) || 1e-6;
    let rx = -fwd.z, rz = fwd.x;
    const rl = Math.hypot(rx, rz) || 1; rx /= rl; rz /= rl;
    const ux = -rz * fwd.y, uy = rz * fwd.x - rx * fwd.z, uz = rx * fwd.y;
    const x = vx * rx + vz * rz;
    const y = vx * ux + vy * uy + vz * uz;
    const z = vx * fwd.x + vy * fwd.y + vz * fwd.z;
    return { yaw: Math.atan2(x, z), pitch: Math.atan2(y, Math.hypot(x, z)), d, r: { x: rx, z: rz }, u: { x: ux, y: uy, z: uz } };
  }
  function earthAnglesToPos(yaw, pitch, d, head, fwd) {
    let rx = -fwd.z, rz = fwd.x;
    const rl = Math.hypot(rx, rz) || 1; rx /= rl; rz /= rl;
    const ux = -rz * fwd.y, uy = rz * fwd.x - rx * fwd.z, uz = rx * fwd.y;
    const cy = Math.cos(yaw), sy = Math.sin(yaw), cp = Math.cos(pitch), sp = Math.sin(pitch);
    const dx = cp * (sy * rx + cy * fwd.x) + sp * ux;
    const dy = cp * (cy * fwd.y) + sp * uy;
    const dz = cp * (sy * rz + cy * fwd.z) + sp * uz;
    return { x: head.x + dx * d, y: head.y + dy * d, z: head.z + dz * d };
  }
  // Move `mesh` off every keep-out circle. Returns true if it moved.
  // `prefer`: 'up' (breadcrumb: sits above what you look at) or 'side'.
  function earthAvoidKeepOuts(mesh, hw, hh, keeps, fwd, head, fov, prefer) {
    if (!mesh || !mesh.position || !keeps || !keeps.length) return false;
    let moved = false;
    for (let pass = 0; pass < 2; pass++) {
      let again = false;
      for (const k of keeps) {
        const sc = (mesh.scale && mesh.scale.x) || 1;
        const a = earthViewAngles(mesh.position, head, fwd);
        const b = earthViewAngles(k, head, fwd);
        const hwA = Math.atan((hw * sc) / a.d), hhA = Math.atan((hh * sc) / a.d), kr = Math.atan(k.r / b.d);
        const gap = 0.012;
        const ox = hwA + kr + gap - Math.abs(a.yaw - b.yaw);
        const oy = hhA + kr + gap - Math.abs(a.pitch - b.pitch);
        if (!(ox > 0 && oy > 0)) continue;
        const sideSign = (a.yaw - b.yaw) >= 0 ? 1 : -1;
        const cands = [];
        const upC = { yaw: a.yaw, pitch: b.pitch + kr + hhA + gap };
        const sideC = { yaw: b.yaw + sideSign * (kr + hwA + gap), pitch: a.pitch };
        const sideO = { yaw: b.yaw - sideSign * (kr + hwA + gap), pitch: a.pitch };
        if (prefer === 'up') cands.push(upC, sideC, sideO); else cands.push(sideC, upC, sideO);
        let placed = null;
        for (const c of cands) {
          const pos = earthAnglesToPos(c.yaw, c.pitch, a.d, head, fwd);
          const cl = earthGazeClamp(pos, head, fwd, hw * sc, hh * sc, fov);
          if (!cl.clamped) { placed = pos; break; }
        }
        if (!placed) {
          // Nothing fits cleanly: take the preferred one, clamped into view.
          const c = cands[0];
          const pos = earthAnglesToPos(c.yaw, c.pitch, a.d, head, fwd);
          const cl = earthGazeClamp(pos, head, fwd, hw * sc, hh * sc, fov);
          placed = { x: cl.x, y: cl.y, z: cl.z };
        }
        mesh.position.set(placed.x, placed.y, placed.z);
        moved = true; again = true;
      }
      if (!again) break;
    }
    return moved;
  }

  const earthHudSlide = { label: null, preview: null };
  function earthHudApply(mesh, key, halfW, halfH, fwd, head, fov) {
    if (!mesh || !mesh.position) return;
    const sc = (mesh.scale && mesh.scale.x) || 1;
    const want = earthGazeClamp(mesh.position, head, fwd, halfW * sc, halfH * sc, fov);
    if (want.clamped) mesh.position.set(want.x, want.y, want.z);
  }
  // Glide: everything the placement pass changed (clamp + keep-out + separation)
  // is applied as a smoothed offset from the anchored position, so panels ease
  // aside instead of popping when a pin, card or head turn forces a move.
  function earthHudGlide(mesh, key, d0, dtSec) {
    if (!mesh || !mesh.position || !d0) return;
    let st = earthHudSlide[key];
    if (!st) st = earthHudSlide[key] = { x: 0, y: 0, z: 0 };
    const a = 1 - Math.exp(-Math.max(0.001, dtSec) / 0.12);
    st.x += ((mesh.position.x - d0.x) - st.x) * a;
    st.y += ((mesh.position.y - d0.y) - st.y) * a;
    st.z += ((mesh.position.z - d0.z) - st.z) * a;
    mesh.position.set(d0.x + st.x, d0.y + st.y, d0.z + st.z);
  }
  let earthGazeVec = null;
  let earthHudLastT = -1;
  function earthHudGazeSafe(time) {
    try {
      const dt = earthHudLastT < 0 ? 0.016 : Math.max(0.001, Math.min(0.1, (time - earthHudLastT) / 1000));
      earthHudLastT = time;
      const head = getHeadPosition();
      const fwd = earthHeadForward();
      const fov = earthViewHalfFov();
      const keeps = earthHudKeepOuts();
      const cardUp = !!(earthPreviewMesh && earthPreviewMesh.visible);
      const d0Label = earthLabelMesh ? { x: earthLabelMesh.position.x, y: earthLabelMesh.position.y, z: earthLabelMesh.position.z } : null;
      const d0Card = cardUp ? { x: earthPreviewMesh.position.x, y: earthPreviewMesh.position.y, z: earthPreviewMesh.position.z } : null;
      // 1) Clamp each panel into the comfort cone.
      earthHudApply(earthLabelMesh, 'label', EARTH_LABEL_HALF_W, EARTH_LABEL_HALF_H, fwd, head, fov);
      if (cardUp) earthHudApply(earthPreviewMesh, 'preview', 0.25, 0.35, fwd, head, fov);
      // 2) The focused point / hovered pin always wins: nothing covers it.
      if (earthLabelMesh) earthAvoidKeepOuts(earthLabelMesh, EARTH_LABEL_HALF_W, EARTH_LABEL_HALF_H, keeps, fwd, head, fov, 'up');
      if (cardUp) earthAvoidKeepOuts(earthPreviewMesh, 0.25, 0.35, keeps, fwd, head, fov, 'side');
      // 3) Panels must not stack. Lift the card off the breadcrumb; if the top
      //    of the view refuses, slide the breadcrumb SIDEWAYS (never down onto
      //    the pin), then re-check the keep-out once more.
      if (cardUp && earthLabelMesh) {
        earthSeparatePanel(earthPreviewMesh, 0.25, 0.35, earthLabelMesh, EARTH_LABEL_HALF_W, EARTH_LABEL_HALF_H, fwd, head, fov, 'up');
        earthAvoidKeepOuts(earthPreviewMesh, 0.25, 0.35, keeps, fwd, head, fov, 'side');
        const ls = earthLabelMesh.scale.x || 1;
        if (earthRectOverlapsPanel(earthLabelMesh.position, EARTH_LABEL_HALF_W * ls, EARTH_LABEL_HALF_H * ls, earthPreviewMesh, 0.25, 0.35, fwd, 0.02)) {
          earthSeparatePanel(earthLabelMesh, EARTH_LABEL_HALF_W, EARTH_LABEL_HALF_H, earthPreviewMesh, 0.25, 0.35, fwd, head, fov, 'left');
          earthAvoidKeepOuts(earthLabelMesh, EARTH_LABEL_HALF_W, EARTH_LABEL_HALF_H, keeps, fwd, head, fov, 'side');
        }
      }
      earthHudKeeps = keeps;
      // 4) Ease into the resolved layout.
      earthHudGlide(earthLabelMesh, 'label', d0Label, dt);
      if (cardUp) earthHudGlide(earthPreviewMesh, 'preview', d0Card, dt);
      if (earthLabelMesh) earthLabelMesh.lookAt(head.x, head.y, head.z);
      if (cardUp) earthPreviewMesh.lookAt(head.x, head.y, head.z);
    } catch (e) {}
  }
  let earthHudKeeps = [];

  // Per-frame earth dressing for both loops: billboards face the head,
  // pins pulse (unless reduced motion), textures refresh when dirty.
  // Z1: label/preview are scene-rooted and re-stationed here; pins are
  // counter-scaled + surface-hugged so their world size never grows with zoom.
  function updateEarthDressing(time) {
    if (!earthGroup || earthGroup.visible === false) return;
    try {
      const head = getHeadPosition();
      const center = earthLiveCenter();
      const S = Math.max(1, earthZoom);
      if (S <= 1.001) {
        // Globe scale: legacy layout, verbatim world positions.
        if (earthLabelMesh) {
          earthLabelMesh.position.set(center.x, center.y + EARTH_RADIUS + 0.28, center.z);
          earthLabelMesh.scale.set(1, 1, 1);
        }
        if (earthPreviewMesh) {
          earthPreviewMesh.position.set(center.x + 0.94, center.y + 0.17, center.z);
          earthPreviewMesh.scale.set(1, 1, 1);
        }
      } else {
        // Zoomed: place panels strictly in front of the earth toward the head,
        // scaled comfortably to the viewer distance (never clipped by the sphere).
        const R = earthVisibleRadius(S);
        let sx, sy, sz;
        if (earthZoomAnchor) {
          sx = earthZoomAnchor.x;
          sy = earthZoomAnchor.y;
          sz = earthZoomAnchor.z;
        } else {
          let fx = head.x - center.x, fy = head.y - center.y, fz = head.z - center.z;
          const fl = Math.sqrt(fx * fx + fy * fy + fz * fz) || 1;
          fx /= fl; fy /= fl; fz /= fl;
          sx = center.x + fx * R;
          sy = center.y + fy * R;
          sz = center.z + fz * R;
        }

        // Line-of-sight vector from surface towards the viewer's head:
        const vx = head.x - sx, vy = head.y - sy, vz = head.z - sz;
        const distToHead = Math.sqrt(vx * vx + vy * vy + vz * vz) || 1;
        const fwdX = vx / distToHead, fwdY = vy / distToHead, fwdZ = vz / distToHead;

        // Camera-plane right and up vectors:
        let rx = fwdZ, ry = 0, rz = -fwdX;
        let rl = Math.hypot(rx, rz);
        if (rl < 1e-4) { rx = 1; ry = 0; rz = 0; rl = 1; }
        rx /= rl; rz /= rl;

        let ux = fwdY * rz - fwdZ * ry;
        let uy = fwdZ * rx - fwdX * rz;
        let uz = fwdX * ry - fwdY * rx;
        const ul = Math.hypot(ux, uy, uz) || 1;
        ux /= ul; uy /= ul; uz /= ul;

        // Scale appropriately based on viewer distance:
        const distRatio = distToHead / 1.15;
        const labelScale = Math.max(0.65, Math.min(1.2, distRatio * 0.85));
        const previewScale = Math.max(0.55, Math.min(1.15, distRatio * 0.75));

        // Location label sits cleanly above the focal spot in front of the earth:
        const fwdOffsetLabel = Math.min(0.25, Math.max(0.14, distToHead * 0.16));
        const upOffsetLabel = 0.28 + (labelScale - 0.7) * 0.1;
        if (earthLabelMesh) {
          earthLabelMesh.position.set(
            sx + fwdX * fwdOffsetLabel + ux * upOffsetLabel,
            sy + fwdY * fwdOffsetLabel + uy * upOffsetLabel,
            sz + fwdZ * fwdOffsetLabel + uz * upOffsetLabel
          );
          earthLabelMesh.scale.set(labelScale, labelScale, labelScale);
        }

        // Preview panel sits to the right, elevated so its bottom edge never touches the sphere:
        const rightOffsetPreview = 0.52 * previewScale + 0.15;
        const halfHeight = 0.35 * previewScale;
        const upOffsetPreview = halfHeight + 0.08;
        const fwdOffsetPreview = fwdOffsetLabel + 0.04;
        if (earthPreviewMesh) {
          earthPreviewMesh.position.set(
            sx + fwdX * fwdOffsetPreview + rx * rightOffsetPreview + ux * upOffsetPreview,
            sy + fwdY * fwdOffsetPreview + ry * rightOffsetPreview + uy * upOffsetPreview,
            sz + fwdZ * fwdOffsetPreview + rz * rightOffsetPreview + uz * upOffsetPreview
          );
          earthPreviewMesh.scale.set(previewScale, previewScale, previewScale);
        }
      }
      if (earthLabelMesh) earthLabelMesh.lookAt(head.x, head.y, head.z);
      if (earthPreviewMesh && earthPreviewMesh.visible) {
        // Step 6.2: soft-spring yaw keeps the street preview inside the
        // binocular field on sideways glances (±15° orbit, never head-locked).
        // The panel orbits the surface anchor (sx,sy,sz); at globe scale there
        // is no anchor, so only the spring state tracks (no positional shift).
        const prevYaw = earthPreviewYawOffset;
        earthPreviewYawOffset = stepEarthPreviewYaw(headYawAngle(), time);
        const yawDelta = earthPreviewYawOffset - prevYaw;
        if (yawDelta !== 0 && Number.isFinite(sx) && Number.isFinite(sz)) {
          try {
            const ox = earthPreviewMesh.position.x - sx;
            const oz = earthPreviewMesh.position.z - sz;
            const c = Math.cos(yawDelta), s = Math.sin(yawDelta);
            earthPreviewMesh.position.x = sx + ox * c - oz * s;
            earthPreviewMesh.position.z = sz + ox * s + oz * c;
          } catch (e) {}
        }
        earthPreviewMesh.lookAt(head.x, head.y, head.z);
      }
      earthHudGazeSafe(time);
      applyEarthPanelPins();
    } catch (e) {}
    if (earthPinsGroup) {
      try {
        const invZoom = EARTH_RADIUS / Math.max(EARTH_RADIUS, earthVisibleRadius(earthZoom));
        const surfaceRadius = EARTH_RADIUS + 0.035 / Math.max(1, earthVisibleRadius(earthZoom) / EARTH_RADIUS);
        const kids = earthPinsGroup.children;
        const pinUp = new THREE.Vector3(0, 1, 0);
        for (let i = 0; i < kids.length; i++) {
          const p = kids[i];
          const base = p.userData.baseScale || 1;
          const pulse = reducedMotion
            ? 1
            : (1 + 0.22 * Math.sin(time * 0.003 + (p.userData.pulsePhase || 0)));
          // Re-seat in the LIVE warp frame every frame: cones ride the zoom
          // continuously (no rebuild lag). Same earthRenderedDirection the
          // rebuild uses, so settled frames are bit-identical.
          const row = p.userData.location;
          if (row && Number.isFinite(Number(row.lat)) && Number.isFinite(Number(row.lon))) {
            try {
              const u = earthRenderedDirection(row.lat, row.lon);
              p.position.set(u.x * surfaceRadius, u.y * surfaceRadius, u.z * surfaceRadius);
              p.quaternion.setFromUnitVectors(pinUp, new THREE.Vector3(u.x, u.y, u.z).normalize());
            } catch (e2) {}
          }
          // Counter the group scale: constant world size at every zoom.
          p.scale.setScalar(Math.max(0.05, base * pulse) * invZoom);
          // Constant world surface offset (0.035 m) instead of S× growth.
          const pl = Math.sqrt(
            p.position.x * p.position.x + p.position.y * p.position.y + p.position.z * p.position.z
          ) || 1;
          if (Math.abs(pl - surfaceRadius) > 1e-6) {
            const k = surfaceRadius / pl;
            p.position.set(p.position.x * k, p.position.y * k, p.position.z * k);
          }
        }
      } catch (e) {}
    }
    // Limb glow breathes with table tilt (stronger once the map lies "flat").
    if (earthAtmosphereMesh && earthAtmosphereMesh.material) {
      try {
        earthAtmosphereMesh.material.opacity = sceneMode === 'earth' ? earthRimOpacity * (1 + tableTilt(earthZoom) / 3) : 0;
      } catch (e) {}
    }
    refreshEarthTexture();
    refreshEarthLabel();
    updateEarthTiles(time);
    tickEarthPreviewDwell(); // desktop pointer rests send no hover updates
    updateEarthPreviewBillboard(time);
  }

  function raySphereHit(rayOrigin, rayDir, center, radius) {
    const oc = { x: rayOrigin.x - center.x, y: rayOrigin.y - center.y, z: rayOrigin.z - center.z };
    const a = rayDir.x * rayDir.x + rayDir.y * rayDir.y + rayDir.z * rayDir.z;
    const b = 2 * (oc.x * rayDir.x + oc.y * rayDir.y + oc.z * rayDir.z);
    const c = (oc.x * oc.x + oc.y * oc.y + oc.z * oc.z) - radius * radius;
    const disc = b * b - 4 * a * c;
    if (disc < 0) return -1;
    const sqrtD = Math.sqrt(disc);
    const t1 = (-b - sqrtD) / (2 * a);
    const t2 = (-b + sqrtD) / (2 * a);
    if (t1 > 0) return t1;
    if (t2 > 0) return t2;
    return -1;
  }

  function hitTestEarth(rayOrigin, rayDir) {
    const liveCenter = earthLiveCenter();
    // Geographic anchors must use the actual visible surface, not an inflated
    // hover shell: even a constant 5 cm shell introduces oblique-ray parallax.
    const liveRadius = earthVisibleRadius(earthZoom);
    const hitDist = raySphereHit(rayOrigin, rayDir, liveCenter, liveRadius);
    if (hitDist <= 0) return { hit: false, dist: -1, zoneIndex: -1 };

    const hitP = {
      x: rayOrigin.x + rayDir.x * hitDist,
      y: rayOrigin.y + rayDir.y * hitDist,
      z: rayOrigin.z + rayDir.z * hitDist,
    };

    // Unrotate the rendered surface, then inverse-warp exactly once.
    let local = earthLocalFromWorld(hitP);
    let rendered = local;
    if (earthFocus && earthZoom > 1.0001) {
      rendered = local;
      const geographic = earthUnwarpLocal(rendered, earthZoom, locationToUnit(earthFocus.lat, earthFocus.lon));
      if (earthWarpCapFade(rendered, earthZoom) <= 0) return { hit: false, dist: -1, zoneIndex: -1 };
      local = geographic;
    }

    let bestIdx = -1;
    let bestDist = Infinity;
    for (let i = 0; i < earthLocations.length; i++) {
      const u = locationToUnit(earthLocations[i].lat, earthLocations[i].lon);
      const rad = earthZoneAngularRadius(earthLocations[i]);
      const dist = Math.hypot(local.x - u.x, local.y - u.y, local.z - u.z);
      if (dist < rad && dist < bestDist) {
        bestDist = dist;
        bestIdx = i;
      }
    }

    return {
      hit: true,
      dist: hitDist,
      zoneIndex: bestIdx,
      point: hitP,
      local,
      renderedLocal: rendered || local,
      ray: { origin: { ...rayOrigin }, direction: { ...rayDir } },
    };
  }

  // Drag tuning (upstream constants verbatim except yaw sensitivity,
  // reduced per owner request): pitch dy*2.24, yaw dx*1.7 (was 2.8).
  const EARTH_DRAG_HOLD_MS = 280;
  const EARTH_TAP_CHORD = 0.06;
  const EARTH_DRAG_CHORD = 0.12;
  const EARTH_AXIS_LOCK = 0.012;
  // A held drag whose pointer stays within EARTH_RELOCK_EPS (rendered unit
  // sphere) for EARTH_RELOCK_STILL_MS frees its axis lock (Quest check
  // 2026-12-16: switching axis meant letting go of the trigger).
  const EARTH_RELOCK_EPS = 0.01;
  const EARTH_RELOCK_STILL_MS = 150;
  const EARTH_YAW_SENSITIVITY = 1.7;
  const EARTH_PITCH_SENSITIVITY = 2.24;

  const EARTH_WARP_EXPONENT = 0.45;
  const EARTH_WARP_MAX_RADIUS = 6;
  const EARTH_TABLE_TILT_MAX = 55 * Math.PI / 180;
  const EARTH_TABLE_TILT_LO = 2;
  const EARTH_TABLE_TILT_HI = 16;

  function qNormalize(q) {
    const l = Math.hypot(q.x, q.y, q.z, q.w) || 1;
    return { x: q.x / l, y: q.y / l, z: q.z / l, w: q.w / l };
  }
  function qMultiply(a, b) {
    return qNormalize({
      x: a.w*b.x + a.x*b.w + a.y*b.z - a.z*b.y,
      y: a.w*b.y - a.x*b.z + a.y*b.w + a.z*b.x,
      z: a.w*b.z + a.x*b.y - a.y*b.x + a.z*b.w,
      w: a.w*b.w - a.x*b.x - a.y*b.y - a.z*b.z,
    });
  }
  function qConjugate(q) { return { x: -q.x, y: -q.y, z: -q.z, w: q.w }; }
  function qRotate(q, v) {
    const r = qMultiply(qMultiply(q, { x: v.x, y: v.y, z: v.z, w: 0 }), qConjugate(q));
    return { x: r.x, y: r.y, z: r.z };
  }
  function qFromAxisAngle(axis, angle) {
    const h = angle * 0.5, s = Math.sin(h);
    return qNormalize({ x: axis.x*s, y: axis.y*s, z: axis.z*s, w: Math.cos(h) });
  }
  function qFromUnitVectors(from, to) {
    const a = earthSafeUnit(from, { x:0, y:0, z:1 });
    const b = earthSafeUnit(to, { x:0, y:0, z:1 });
    const dot = Math.max(-1, Math.min(1, vDot(a, b)));
    if (dot > 1 - 1e-10) return { x:0, y:0, z:0, w:1 };
    if (dot < -1 + 1e-10) {
      const axis = Math.abs(a.x) < 0.8 ? vNorm(vCross(a, { x:1, y:0, z:0 })) : vNorm(vCross(a, { x:0, y:1, z:0 }));
      return qFromAxisAngle(axis, Math.PI);
    }
    return qNormalize({ x: a.y*b.z - a.z*b.y, y: a.z*b.x - a.x*b.z, z: a.x*b.y - a.y*b.x, w: 1 + dot });
  }
  function qFromBasis(east, north, normal) {
    const m00=east.x, m01=north.x, m02=normal.x;
    const m10=east.y, m11=north.y, m12=normal.y;
    const m20=east.z, m21=north.z, m22=normal.z;
    const tr = m00 + m11 + m22;
    if (tr > 0) {
      const s = Math.sqrt(tr + 1) * 2;
      return qNormalize({ x:(m21-m12)/s, y:(m02-m20)/s, z:(m10-m01)/s, w:0.25*s });
    }
    if (m00 > m11 && m00 > m22) {
      const s = Math.sqrt(1+m00-m11-m22)*2;
      return qNormalize({ x:0.25*s, y:(m01+m10)/s, z:(m02+m20)/s, w:(m21-m12)/s });
    }
    if (m11 > m22) {
      const s = Math.sqrt(1+m11-m00-m22)*2;
      return qNormalize({ x:(m01+m10)/s, y:0.25*s, z:(m12+m21)/s, w:(m02-m20)/s });
    }
    const s = Math.sqrt(1+m22-m00-m11)*2;
    return qNormalize({ x:(m02+m20)/s, y:(m12+m21)/s, z:0.25*s, w:(m10-m01)/s });
  }
  function qSlerp(a, b, t) {
    let bx = b.x, by = b.y, bz = b.z, bw = b.w;
    let d = a.x * bx + a.y * by + a.z * bz + a.w * bw;
    if (d < 0) { d = -d; bx = -bx; by = -by; bz = -bz; bw = -bw; }
    if (d > 0.9995) {
      return qNormalize({ x: a.x + (bx - a.x) * t, y: a.y + (by - a.y) * t, z: a.z + (bz - a.z) * t, w: a.w + (bw - a.w) * t });
    }
    const th = Math.acos(d), sn = Math.sin(th);
    const wa = Math.sin((1 - t) * th) / sn, wb = Math.sin(t * th) / sn;
    return qNormalize({ x: a.x * wa + bx * wb, y: a.y * wa + by * wb, z: a.z * wa + bz * wb, w: a.w * wa + bw * wb });
  }
  // Same rotation axis, angle scaled by t (t ∈ [0, 1] eases toward q).
  function qScaleAngle(q, t) {
    const w = Math.max(-1, Math.min(1, q.w));
    const sign = w < 0 ? -1 : 1;
    const half = Math.acos(w * sign);
    const s = Math.sin(half);
    if (s < 1e-9) return { x: 0, y: 0, z: 0, w: 1 };
    return qFromAxisAngle({ x: q.x * sign / s, y: q.y * sign / s, z: q.z * sign / s }, 2 * half * t);
  }
  // Inverse of R = Ry(yaw)·Rx(pitch)·Rz(roll) (three.js 'YXZ' Euler order).
  function earthEulerYXZ(q) {
    const x = q.x, y = q.y, z = q.z, w = q.w;
    const m11 = 1 - 2 * (y * y + z * z), m13 = 2 * (x * z + w * y);
    const m21 = 2 * (x * y + w * z), m22 = 1 - 2 * (x * x + z * z), m23 = 2 * (y * z - w * x);
    const m31 = 2 * (x * z - w * y), m33 = 1 - 2 * (x * x + y * y);
    const pitch = Math.asin(-Math.max(-1, Math.min(1, m23)));
    if (Math.abs(m23) < 0.9999999) return { yaw: Math.atan2(m13, m33), pitch, roll: Math.atan2(m21, m22) };
    return { yaw: Math.atan2(-m31, m11), pitch, roll: 0 };
  }
  function vDot(a,b) { return a.x*b.x + a.y*b.y + a.z*b.z; }
  function vCross(a,b) { return { x:a.y*b.z-a.z*b.y, y:a.z*b.x-a.x*b.z, z:a.x*b.y-a.y*b.x }; }
  function vLen(v) { return Math.hypot(v.x, v.y, v.z); }
  function vNorm(v) {
    const l = vLen(v);
    return l > 1e-12 && Number.isFinite(l) ? { x:v.x/l, y:v.y/l, z:v.z/l } : { x:0, y:0, z:0 };
  }
  function earthSafeUnit(v, fallback) {
    const n = vNorm(v || { x:0, y:0, z:0 });
    return vLen(n) > 0 ? n : vNorm(fallback || { x:0, y:0, z:1 });
  }
  function vSub(a,b) { return { x:a.x-b.x, y:a.y-b.y, z:a.z-b.z }; }
  function vScale(v,s) { return { x:v.x*s, y:v.y*s, z:v.z*s }; }
  function earthVisibleRadius(scale) {
    const s = Math.max(1, Number(scale) || 1);
    return Math.min(EARTH_WARP_MAX_RADIUS, EARTH_RADIUS * Math.pow(s, EARTH_WARP_EXPONENT));
  }
  function earthWarpK(scale) {
    return Math.max(1, EARTH_RADIUS * Math.max(1, Number(scale) || 1) / earthVisibleRadius(scale));
  }
  // Warp ramp (feel fix): the full angular magnification k only engages once
  // map tiles arrive (crossfade band S∈[4,8]). At and below S=2 the globe is
  // EXACT (k_eff=1, zero distortion, curvature intact); S∈[2,4] blends in
  // log-space. Without this, even a mild k visibly smears the low-res base
  // texture and balloons heat blobs across the pre-tile zooms, where nothing
  // covers the distortion. earthWarpK stays the pure contract (tests pin it);
  // every render path below uses the effective value.
  // Tiles-absent stand-down: while the tile layer is degraded, disabled, or
  // offline, magnification serves no map detail, so k_eff stays 1 and zooming
  // just grows a clean undistorted globe (heat/pins/hits stay exactly where
  // the globe look expects them). Warp returns with the crossfade when tiles
  // recover. Checked live (not just at plan time) so degrade/re-probe flips
  // take effect mid-zoom.
  function earthWarpTilesLive() {
    try {
      return !!(earthTileAvailable && debugFlags.earthmap);
    } catch (e) { return true; }
  }
  function earthEffectiveK(scale) {
    const s = Math.max(1, Number(scale) || 1);
    if (s <= 2) return 1;
    if (!earthWarpTilesLive()) return 1;
    const k = earthWarpK(s);
    if (s >= 4) return k;
    const t = (Math.log2(s) - 1); // 0→1 across S∈[2,4]
    const e = t * t * (3 - 2 * t); // smoothstep
    return 1 + (k - 1) * e;
  }
  // Warp a geographic direction around the focused point. The focus is
  // magnified as a map, while the visible sphere remains a small curved body.
  // Shared CPU/GLSL contract. The half-angle form is bijective on the full
  // sphere: unlike the old tan(0.49π) clamp it preserves the antipode and
  // never folds the far side into a near-side strip.
  function earthWarpLocal(local, scale, focusLocal) {
    const f = earthSafeUnit(focusLocal, { x:0, y:0, z:1 });
    const n = earthSafeUnit(local, f);
    const k = earthEffectiveK(scale);
    if (k === 1) return n;
    const d = Math.max(-1, Math.min(1, vDot(f, n)));
    if (d > 1 - 1e-12 || d < -1 + 1e-12) return d < 0 ? vScale(f, -1) : f;
    const tangent = earthSafeUnit(vSub(n, vScale(f, d)), { x:1, y:0, z:0 });
    const angle = 2 * Math.atan2(Math.sqrt(Math.max(0, 1 - d)), Math.sqrt(Math.max(0, 1 + d)));
    const warped = 2 * Math.atan(k * Math.tan(angle * 0.5));
    return earthSafeUnit({
      x:f.x*Math.cos(warped)+tangent.x*Math.sin(warped),
      y:f.y*Math.cos(warped)+tangent.y*Math.sin(warped),
      z:f.z*Math.cos(warped)+tangent.z*Math.sin(warped),
    }, f);
  }
  function earthUnwarpLocal(local, scale, focusLocal) {
    const f = earthSafeUnit(focusLocal, { x:0, y:0, z:1 });
    const n = earthSafeUnit(local, f);
    const k = earthEffectiveK(scale);
    if (k === 1) return n;
    const d = Math.max(-1, Math.min(1, vDot(f, n)));
    if (d > 1 - 1e-12 || d < -1 + 1e-12) return d < 0 ? vScale(f, -1) : f;
    const tangent = earthSafeUnit(vSub(n, vScale(f, d)), { x:1, y:0, z:0 });
    const angle = 2 * Math.atan2(Math.sqrt(Math.max(0, 1 - d)), Math.sqrt(Math.max(0, 1 + d)));
    const unwarped = 2 * Math.atan2(Math.tan(angle * 0.5) / k, 1);
    return earthSafeUnit({
      x:f.x*Math.cos(unwarped)+tangent.x*Math.sin(unwarped),
      y:f.y*Math.cos(unwarped)+tangent.y*Math.sin(unwarped),
      z:f.z*Math.cos(unwarped)+tangent.z*Math.sin(unwarped),
    }, f);
  }
  function earthWarpCapFade(local, scale, focusLocal) {
    if (Math.max(1, Number(scale) || 1) <= 1.000001) return 1;
    // No magnification → no cap: the full globe stays rendered + hittable
    // (low zooms inside the ramp, and tiles-absent zoom where the undistorted
    // globe is the whole experience).
    if (earthEffectiveK(scale) <= 1) return 1;
    const focus = focusLocal || (earthFocus ? locationToUnit(earthFocus.lat, earthFocus.lon) : { x:0, y:0, z:1 });
    const d = Math.max(-1, Math.min(1, vDot(earthSafeUnit(local), earthSafeUnit(focus))));
    const angle = Math.acos(d);
    return 1 - Math.max(0, Math.min(1, (angle - Math.PI * 0.5) / (Math.PI * (10 / 180))));
  }
  // ─── Shared globe ───────────────────────────────────────────────────
  // The one globe build. Earth view and the reels ground globe are both
  // instances of it, so a change to the globe here shows in both places.
  // Returns { mesh, rim }; rim is null where the Fresnel shell cannot build.
  const earthGlobes = [];
  function createEarthGlobe(radius, segW, segH, map) {
    const geo = new THREE.SphereGeometry(radius, segW, segH);
    const mat = new THREE.MeshBasicMaterial({
      map: map || null,
      color: map ? 0xffffff : earthPalette().sea,
    });
    installEarthWarpShader(mat);
    geo.setAttribute('earthRendered', geo.attributes.position.clone());
    const mesh = new THREE.Mesh(geo, mat);
    // R2: shader-deformed + group-scaled globe must never be frustum-culled
    // from stale CPU bounds. Single-object cost, always visible when earth shown.
    mesh.frustumCulled = false;
    // A low-cost additive shell supplies a stable atmospheric limb while
    // warped map tiles retain their visible curvature.
    // R5 Fresnel-rim spec (owner): view-dependent limb glow at 1.03×Rvis
    // (ratio preserved through group scale). BackSide + depthTest means only
    // limb fragments outside the globe silhouette survive — the far-side
    // shell depth-fails against the opaque base, so there is no washed-out
    // disk and no glow over label centers. renderOrder 4 draws after tiles
    // (2) and heat (3). No cap discard by design: atmosphere extends past
    // the map cap. Opacity breathes with table tilt (0.12→0.20).
    let rim = null;
    try {
      const atmosphereGeo = new THREE.SphereGeometry(radius * 1.03, 32, 20);
      const rimPal = earthPalette();
      earthRimOpacity = rimPal.rimOpacity;
      const atmosphereMat = new THREE.MeshBasicMaterial({
        color: rimPal.rim, transparent: true, opacity: rimPal.rimOpacity,
        blending: THREE[rimPal.rimBlending], side: THREE.BackSide, depthWrite: false,
        depthTest: true,
      });
      atmosphereMat.onBeforeCompile = (shader) => {
        shader.vertexShader = 'varying vec3 vEarthRimNormal; varying vec3 vEarthRimViewPosition;\n' +
          shader.vertexShader
            .replace('#include <begin_vertex>', '#include <begin_vertex>\n vEarthRimNormal = normalize(normalMatrix * normalize(transformed));')
            .replace('#include <project_vertex>', '#include <project_vertex>\n vEarthRimViewPosition = - mvPosition.xyz;');
        shader.fragmentShader = 'varying vec3 vEarthRimNormal; varying vec3 vEarthRimViewPosition;\n' +
          shader.fragmentShader.replace('#include <opaque_fragment>', `
            float earthRim = pow(1.0 - abs(dot(normalize(vEarthRimNormal), normalize(vEarthRimViewPosition))), 3.0);
            diffuseColor.a *= earthRim;
            #include <opaque_fragment>
          `);
      };
      rim = new THREE.Mesh(atmosphereGeo, atmosphereMat);
      rim.renderOrder = 4;
      rim.frustumCulled = false;
      mesh.add(rim);
    } catch (e) { rim = null; }
    const globe = { mesh, rim };
    earthGlobes.push(globe);
    return globe;
  }

  function installEarthWarpShader(material) {
    if (!material) return;
    material.userData = material.userData || {};
    // Cap contract shared with CPU earthWarpCapFade: rendered fade 90°→100°.
    // Exposed as uniforms (not hardcoded GLSL) so CPU/GLSL stay in sync.
    const uniforms = {
      uEarthFocus: { value: { x: 0, y: 0, z: 1 } },
      uEarthK: { value: 1 },
      uEarthWarpEnabled: { value: 0 },
      uEarthAdaptive: { value: 0 },
      uEarthCapStart: { value: Math.PI * 0.5 },
      uEarthCapEnd: { value: Math.PI * (100 / 180) },
    };
    material.userData.earthWarpUniforms = uniforms;
    material.onBeforeCompile = (shader) => {
      shader.uniforms.uEarthFocus = uniforms.uEarthFocus;
      shader.uniforms.uEarthK = uniforms.uEarthK;
      shader.uniforms.uEarthWarpEnabled = uniforms.uEarthWarpEnabled;
      shader.uniforms.uEarthAdaptive = uniforms.uEarthAdaptive;
      shader.uniforms.uEarthCapStart = uniforms.uEarthCapStart;
      shader.uniforms.uEarthCapEnd = uniforms.uEarthCapEnd;
      shader.vertexShader = 'uniform vec3 uEarthFocus; uniform float uEarthK; uniform float uEarthWarpEnabled; uniform float uEarthAdaptive; attribute vec3 earthRendered; varying vec3 vEarthRendered; varying vec3 vEarthGeo;\n' +
        shader.vertexShader.replace('#include <begin_vertex>', `
          vec3 earthGeo = normalize(position);
          vEarthGeo = position;
          float earthDot = clamp(dot(uEarthFocus, earthGeo), -1.0, 1.0);
          vec3 earthTangent = earthGeo - uEarthFocus * earthDot;
          float earthTangentLen = length(earthTangent);
          earthTangent = earthTangentLen > 0.000001 ? earthTangent / earthTangentLen : vec3(1.0, 0.0, 0.0);
          float earthAngle = 2.0 * atan(sqrt(max(0.0, 1.0 - earthDot)), sqrt(max(0.0, 1.0 + earthDot)));
          float earthWarped = 2.0 * atan(uEarthK * tan(earthAngle * 0.5));
          vec3 earthWarpedDir = uEarthWarpEnabled > 0.5
            ? normalize(uEarthFocus * cos(earthWarped) + earthTangent * sin(earthWarped))
            : earthGeo;
          // Inverse-mapped geographic positions retain UV meaning. Their
          // exact rendered counterpart avoids catastrophic float cancellation
          // near the focus at k≈1846; do not warp that attribute a second time.
          vec3 transformed = uEarthAdaptive > 0.5 ? earthRendered : earthWarpedDir * length(position);
          vEarthRendered = normalize(transformed);
        `);
      // Equirect lookup per fragment from the interpolated geographic
      // direction. Per-vertex UVs interpolate linearly across each triangle,
      // which smears and swirls the map wherever longitude turns fast — every
      // triangle near a pole. u = lon/2π + 0.5 folds in both the vertex UV
      // (+0.25) and the texture offset (+0.25). Gradients come from whichever
      // of two u parameterisations is continuous here, so the dateline seam
      // never drops to the smallest mip.
      shader.fragmentShader = 'uniform vec3 uEarthFocus; uniform float uEarthWarpEnabled; uniform float uEarthCapStart; uniform float uEarthCapEnd; varying vec3 vEarthRendered; varying vec3 vEarthGeo;\n' +
        shader.fragmentShader.replace('#include <map_fragment>', `
          #ifdef USE_MAP
            vec3 earthTexDir = normalize(vEarthGeo);
            float earthU = length(earthTexDir.xz) > 1e-7
              ? atan(earthTexDir.x, earthTexDir.z) * 0.15915494309 + 0.5 : 0.5;
            float earthV = asin(clamp(earthTexDir.y, -1.0, 1.0)) * 0.31830988618 + 0.5;
            float earthUAlt = fract(earthU + 0.5) - 0.5;
            vec2 earthDx = vec2(dFdx(earthU), dFdx(earthV));
            vec2 earthDy = vec2(dFdy(earthU), dFdy(earthV));
            vec2 earthDxAlt = vec2(dFdx(earthUAlt), earthDx.y);
            vec2 earthDyAlt = vec2(dFdy(earthUAlt), earthDy.y);
            bool earthUseAlt = max(abs(earthDxAlt.x), abs(earthDyAlt.x)) < max(abs(earthDx.x), abs(earthDy.x));
            vec4 sampledDiffuseColor = textureGrad(map, vec2(earthU, earthV),
              earthUseAlt ? earthDxAlt : earthDx, earthUseAlt ? earthDyAlt : earthDy);
            diffuseColor *= sampledDiffuseColor;
          #endif
        `).replace('#include <opaque_fragment>', `
          float earthCapAngle = acos(clamp(dot(normalize(vEarthRendered), uEarthFocus), -1.0, 1.0));
          float earthCapFade = uEarthWarpEnabled > 0.5 ? 1.0 - smoothstep(uEarthCapStart, uEarthCapEnd, earthCapAngle) : 1.0;
          if (earthCapFade <= 0.001) discard;
          diffuseColor.a *= earthCapFade;
          #include <opaque_fragment>
        `);
    };
    material.customProgramCacheKey = () => 'earth-half-angle-adaptive-v5';
  }

  function updateEarthBaseGeometry() {
    if (!earthMesh || !THREE) return;
    if (!earthFocus || earthZoom <= 1.0001) {
      earthMesh.geometry = earthLegacyGeometry;
      return;
    }
    if (!earthAdaptiveGeometry) {
      const sphere = new THREE.SphereGeometry(EARTH_RADIUS, 64, 48);
      earthAdaptiveGeometry = sphere.toNonIndexed();
      sphere.dispose();
      earthAdaptiveTemplate = earthAdaptiveGeometry.attributes.position.array.slice();
      earthAdaptiveGeometry.setAttribute('earthRendered', new THREE.BufferAttribute(new Float32Array(earthAdaptiveTemplate.length), 3));
      // Bounds must describe shader output, not its tiny geographic source cap.
      earthAdaptiveGeometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(), EARTH_RADIUS);
    }
    const key = earthZoom + ':' + earthFocus.lat + ':' + earthFocus.lon + ':' + (earthEffectiveK(earthZoom) > 1 ? 'w' : 'g');
    if (key !== earthAdaptiveKey) {
      earthAdaptiveKey = key;
      const basis = earthGeographicBasis(earthFocus.lat, earthFocus.lon);
      const position = earthAdaptiveGeometry.attributes.position;
      const rendered = earthAdaptiveGeometry.attributes.earthRendered;
      const normal = earthAdaptiveGeometry.attributes.normal;
      const uv = earthAdaptiveGeometry.attributes.uv;
      for (let i = 0; i < position.count; i++) {
        const x = earthAdaptiveTemplate[i*3] / EARTH_RADIUS;
        const y = earthAdaptiveTemplate[i*3+1] / EARTH_RADIUS;
        const z = earthAdaptiveTemplate[i*3+2] / EARTH_RADIUS;
        const r = earthSafeUnit({ x:basis.east.x*x+basis.north.x*y+basis.normal.x*z,
          y:basis.east.y*x+basis.north.y*y+basis.normal.y*z,
          z:basis.east.z*x+basis.north.z*y+basis.normal.z*z });
        const g = earthUnwarpLocal(r, earthZoom, basis.normal);
        position.setXYZ(i, g.x*EARTH_RADIUS, g.y*EARTH_RADIUS, g.z*EARTH_RADIUS);
        rendered.setXYZ(i, r.x*EARTH_RADIUS, r.y*EARTH_RADIUS, r.z*EARTH_RADIUS);
        normal.setXYZ(i, r.x, r.y, r.z);
        uv.setXY(i, Math.atan2(g.x, g.z)/(2*Math.PI)+0.25, Math.asin(Math.max(-1, Math.min(1, g.y)))/Math.PI+0.5);
      }
      // Duplicate triangle vertices allow independent longitude unwrapping;
      // a pole takes the midpoint longitude of its two nonpolar neighbours.
      for (let i = 0; i < position.count; i += 3) {
        const us = [uv.getX(i), uv.getX(i+1), uv.getX(i+2)];
        for (let j = 1; j < 3; j++) us[j] += Math.round(us[0]-us[j]);
        for (let j = 0; j < 3; j++) {
          if (Math.abs(uv.getY(i+j)-0.5) > 0.499999) us[j] = (us[(j+1)%3]+us[(j+2)%3])/2;
          uv.setX(i+j, us[j]);
        }
      }
      position.needsUpdate = rendered.needsUpdate = normal.needsUpdate = uv.needsUpdate = true;
    }
    earthMesh.geometry = earthAdaptiveGeometry;
  }

  function updateEarthWarpUniforms() {
    const material = earthMesh && earthMesh.material;
    const uniforms = material && material.userData && material.userData.earthWarpUniforms;
    if (!uniforms) return;
    const focus = earthFocus ? locationToUnit(earthFocus.lat, earthFocus.lon) : { x: 0, y: 0, z: 1 };
    uniforms.uEarthFocus.value = focus;
    uniforms.uEarthK.value = earthEffectiveK(earthZoom);
    uniforms.uEarthWarpEnabled.value = earthFocus && earthEffectiveK(earthZoom) > 1 ? 1 : 0;
    uniforms.uEarthAdaptive.value = earthMesh.geometry === earthAdaptiveGeometry ? 1 : 0;
    if (material.needsUpdate === false) material.needsUpdate = true;
  }

  function tableTilt(scale) {
    const s = Math.max(1, Number(scale) || 1);
    const k = Math.max(0, Math.min(1, (Math.log2(s) - Math.log2(EARTH_TABLE_TILT_LO)) /
      (Math.log2(EARTH_TABLE_TILT_HI) - Math.log2(EARTH_TABLE_TILT_LO))));
    return EARTH_TABLE_TILT_MAX * (k*k*(3-2*k));
  }
  function rotateEarth(deltaYaw, deltaPitch) {
    earthYaw = (earthYaw + deltaYaw) % (Math.PI * 2);
    earthPitch = Math.max(-1.2, Math.min(1.2, (earthPitch || 0) + (deltaPitch || 0)));
    applyEarthRotation();
  }

  // Mesh rotation mirrors upstream yawQ*pitchQ (pitch about the yawed X
  // axis): THREE euler order 'YXZ' composes R = Ry * Rx. Hit-testing
  // applies the exact inverse so hover zones track the turned globe.
  function applyEarthRotation() {
    if (!earthMesh) return;
    try {
      if ((earthNorthUp || earthPoseQuat) && earthFocus) {
        // North Up / the top-down quaternion pose own the full pose,
        // including roll. Zoom easing and frame updates must not rebuild it
        // from yaw/pitch telemetry.
      } else if (earthZoom > 1.0001 && earthFocus) {
        // Keep the focused normal exact during zoom/anchor solves. In the
        // default (top-down) mode there is no tilt at all; the legacy table
        // tilt is represented by the map's curved warped surface and by the
        // north-up basis used for pan; changing this normal would move the
        // comfort anchor and make the world swim.
        const qYaw = qFromAxisAngle({x:0,y:1,z:0}, earthYaw || 0);
        const qPitch = qFromAxisAngle({x:1,y:0,z:0}, earthPitch || 0);
        let base = qMultiply(qYaw, qPitch);
        if (earthRoll) base = qMultiply(base, qFromAxisAngle({x:0,y:0,z:1}, earthRoll));
        const normal = qRotate(base, locationToUnit(earthFocus.lat, earthFocus.lon));
        const east = vNorm(vCross({x:0,y:1,z:0}, normal));
        earthQuat = debugFlags.topdown ? base : qMultiply(qFromAxisAngle(east, tableTilt(earthZoom)), base);
      } else {
        const qYaw = qFromAxisAngle({x:0,y:1,z:0}, earthYaw || 0);
        const qPitch = qFromAxisAngle({x:1,y:0,z:0}, earthPitch || 0);
        earthQuat = qMultiply(qYaw, qPitch);
        if (earthRoll) earthQuat = qMultiply(earthQuat, qFromAxisAngle({x:0,y:0,z:1}, earthRoll));
      }
      earthMesh.quaternion.set(earthQuat.x, earthQuat.y, earthQuat.z, earthQuat.w);
    } catch (e) {}
    // Zoomed + focused: re-pin the focus surface point to the comfort anchor
    // so drags pivot the globe around the viewed spot (map-rotate feel)
    // instead of swinging the viewed area on a multi-meter lever arm.
    updateEarthWarpUniforms();
    if (earthFocus && earthZoom > 1.0001) applyEarthZoom();
  }

  // Inverse of Ry(yaw)*Rx(pitch) applied to a world point, yielding
  // normalized fixed-frame local coordinates for zone matching.
  function earthLocalFromWorld(world) {
    const c = earthLiveCenter();
    const local = qRotate(qConjugate(earthQuat), { x: world.x-c.x, y: world.y-c.y, z: world.z-c.z });
    return vNorm(local);
  }

  // ─── Earth zoom map (docs/earth-zoom-map-plan.md Z1) ──────────────────
  function clampEarthZoom(value) {
    return Math.max(1, Math.min(EARTH_ZOOM_MAX, Number(value) || 1));
  }

  // Slippy-map tile zoom band for the current scale (drives the Z2 tile
  // layer and Z3 clustered activity). log2(S)+3.3 keeps the on-screen tile
  // size constant (~4.6 across the FOV) at every zoom: S=1→z3, S=8→z6
  // (city), S=512→z12 (streets), S=16384→z17 (max raster detail).
  function earthTileZoom() {
    return Math.max(0, Math.min(17, Math.round(Math.log2(Math.max(1, earthZoom)) + 3.3)));
  }
  // Band actually streamed around a latitude. A Web Mercator tile spans
  // cos(lat) of an equatorial tile's ground, so at 80° the fixed 7×7 ring
  // covered ~1/6 of the view and the rest fell back to the blurry base globe.
  // Dropping the band by log2(1/cos lat) keeps tiles the same on-screen size
  // (and the ring the same coverage) at every latitude.
  function earthTileZoomAt(lat) {
    const phi = Math.max(-85.05112878, Math.min(85.05112878, Number(lat) || 0)) * Math.PI / 180;
    return Math.max(0, Math.min(17, Math.round(Math.log2(Math.max(1, earthZoom)) + 3.3 + Math.log2(Math.cos(phi)))));
  }

  // Z4: breadcrumb zoom readout — log-scale share of the S=1→MAX range
  // (S=1→0%, S=8→21%, S=16384→100%).
  function earthZoomPercent() {
    return Math.round(100 * Math.log2(Math.max(1, earthZoomTarget)) / Math.log2(EARTH_ZOOM_MAX));
  }

  // Inverse of locationToUnit: unit vector → geographic lat/lon.
  function unitToLatLon(u) {
    const y = Math.max(-1, Math.min(1, Number(u && u.y) || 0));
    return {
      lat: Math.asin(y) * 180 / Math.PI,
      lon: Math.atan2(Number(u && u.x) || 0, Number(u && u.z) || 0) * 180 / Math.PI,
    };
  }

  // Forward Ry(yaw)*Rx(pitch) applied to a unit vector — the exact inverse
  // of earthLocalFromWorld's unrotation (verified against the YXZ euler).
  function rotateEarthDir(u, yaw, pitch) {
    const cP = Math.cos(pitch || 0);
    const sP = Math.sin(pitch || 0);
    const y1 = u.y * cP - u.z * sP;
    const z1 = u.y * sP + u.z * cP;
    const cY = Math.cos(yaw || 0);
    const sY = Math.sin(yaw || 0);
    return { x: cY * u.x + sY * z1, y: y1, z: -sY * u.x + cY * z1 };
  }

  // Live globe center: the group's world position (moves while zoomed),
  // falling back to the docked earthCenter before the scene exists.
  function earthWorldDirection(lat, lon) {
    let local = locationToUnit(lat, lon);
    if (earthFocus && earthZoom > 1.0001) local = earthWarpLocal(local, earthZoom, locationToUnit(earthFocus.lat, earthFocus.lon));
    return qRotate(earthQuat, local);
  }
  function earthRenderedDirection(lat, lon) {
    return earthFocus && earthZoom > 1.0001
      ? earthWarpLocal(locationToUnit(lat, lon), earthZoom, locationToUnit(earthFocus.lat, earthFocus.lon))
      : locationToUnit(lat, lon);
  }

  function earthLiveCenter() {
    if (earthGroup && earthGroup.position) {
      return { x: earthGroup.position.x, y: earthGroup.position.y, z: earthGroup.position.z };
    }
    return earthCenter;
  }

  // Hand a quaternion-owned pose (top-down drag/tracking, North Up) back to
  // yaw/pitch without a jump: decompose it, keep the twist in earthRoll and
  // let advanceEarthZoom ease that to zero.
  function releaseEarthPose() {
    earthRollHeld = false;
    if (!earthPoseQuat && !earthNorthUp) return;
    const e = earthEulerYXZ(earthQuat);
    earthYaw = e.yaw;
    earthPitch = e.pitch;
    earthRoll = e.roll;
    earthPoseQuat = false;
  }

  // The viewer's horizontal axis at the globe: head→globe view direction ×
  // world up (world +X when the globe is straight ahead along −Z).
  function earthViewerRight() {
    const head = getHeadPosition();
    const c = earthLiveCenter();
    const right = vCross({ x: c.x - head.x, y: c.y - head.y, z: c.z - head.z }, { x: 0, y: 1, z: 0 });
    return vLen(right) > 1e-6 ? vNorm(right) : { x: 1, y: 0, z: 0 };
  }

  // Tilt the globe-scale pose about the viewer's horizontal axis by `angle`
  // radians (positive tips the top toward the viewer), whatever the yaw.
  // Yaw/pitch alone cannot do it: pitch turns about the globe's own yawed
  // axis, so away from yaw 0 it also turns the globe sideways (Quest bug 1,
  // 2026-12-14). The pose is re-read as yaw·pitch·roll (YXZ) and the twist
  // is held in earthRoll. The north pole stays within 1.2 rad of up, like
  // the drag pitch clamp. Returns the angle applied.
  function tiltEarthViewer(angle) {
    const a = Number(angle) || 0;
    if (!a || !Number.isFinite(a)) return 0;
    const right = earthViewerRight();
    const up = { x: 0, y: 1, z: 0 };
    const toward = vCross(right, up);
    const pole = qRotate(earthQuat, up);
    const u = vDot(pole, up), w = vDot(pole, toward);
    const phi = Math.atan2(w, u);
    const rho = Math.hypot(u, w);
    const lim = rho > Math.cos(1.2) ? Math.acos(Math.min(1, Math.cos(1.2) / rho)) : 0;
    let to = phi + a;
    if (to > lim) to = Math.max(lim, Math.min(phi, to));
    else if (to < -lim) to = Math.min(-lim, Math.max(phi, to));
    const applied = to - phi;
    if (!applied) return 0;
    const e = earthEulerYXZ(qMultiply(qFromAxisAngle(right, applied), earthQuat));
    earthYaw = e.yaw;
    earthPitch = e.pitch;
    earthRoll = e.roll;
    earthRollHeld = true;
    applyEarthRotation();
    return applied;
  }

  // Solve yaw/pitch so the rotated focus unit vector faces targetDir (unit,
  // world frame). Pitch candidates are clamped to the existing ±1.2 drag
  // clamp unless the caller passes a wider maxPitch; the one nearest the
  // current pitch wins. Degenerate polar foci keep the current pose (the
  // clamp makes exact polar centering impossible).
  function solveEarthFocusRotation(lat, lon, targetDir, maxPitch) {
    const v = locationToUnit(lat, lon);
    const t = targetDir;
    const bound = Math.max(0.5, Math.min(Math.PI, Number(maxPitch) || 1.2));
    const clampPitch = (p) => Math.max(-bound, Math.min(bound, p));
    const r = Math.hypot(v.y, v.z);
    let pitch = earthPitch || 0;
    if (r > 1e-6) {
      const phi0 = Math.atan2(v.z, v.y); // v.y = r·cos φ0, v.z = r·sin φ0
      const cosArg = Math.max(-1, Math.min(1, t.y / r));
      const a1 = Math.acos(cosArg) - phi0;
      const a2 = -Math.acos(cosArg) - phi0;
      const c1 = clampPitch(a1);
      const c2 = clampPitch(a2);
      // Prefer the clamped candidate that lands closest to t.y, then the
      // one nearest the current pitch (no gratuitous flips).
      const err1 = Math.abs((v.y * Math.cos(c1) - v.z * Math.sin(c1)) - t.y);
      const err2 = Math.abs((v.y * Math.cos(c2) - v.z * Math.sin(c2)) - t.y);
      if (Math.abs(err1 - err2) > 1e-9) pitch = err1 < err2 ? c1 : c2;
      else pitch = Math.abs(c1 - earthPitch) <= Math.abs(c2 - earthPitch) ? c1 : c2;
    }
    const cP = Math.cos(pitch);
    const sP = Math.sin(pitch);
    const v1 = { x: v.x, y: v.y * cP - v.z * sP, z: v.y * sP + v.z * cP };
    const yaw = Math.atan2(t.x, t.z) - Math.atan2(v1.x, v1.z);
    return { yaw, pitch };
  }

  // Push the zoom state into the scene graph: scale the globe group, and
  // while focused+zoomed, pin the focus surface point to the comfort anchor
  // (groupPos = anchor − focusDir·R·S). At globe scale this reproduces the
  // legacy docked position exactly.
  function applyEarthZoom() {
    if (!earthGroup) return;
    const S = Math.max(1, earthZoom);
    const visibleRadius = earthVisibleRadius(S);
    try { earthGroup.scale.setScalar(visibleRadius / EARTH_RADIUS); } catch (e) {}
    if (earthPointerZoom && earthFocus && S > 1.0001) {
      const gesture = earthPointerZoom;
      const rayDir = earthSafeUnit(gesture.ray.direction);
      const anchor = { x:gesture.ray.origin.x + rayDir.x*gesture.distance,
        y:gesture.ray.origin.y + rayDir.y*gesture.distance, z:gesture.ray.origin.z + rayDir.z*gesture.distance };
      const dir = qRotate(earthQuat, earthWarpLocal(gesture.geo, S, locationToUnit(earthFocus.lat, earthFocus.lon)));
      earthGroup.position.set(anchor.x-dir.x*visibleRadius, anchor.y-dir.y*visibleRadius, anchor.z-dir.z*visibleRadius);
      earthZoomAnchor = anchor;
    } else if (earthGrabGeo && earthGrabAnchor && S > 1.0001) {
      const dir = qRotate(earthQuat, earthWarpLocal(earthGrabGeo, S, locationToUnit(earthFocus.lat, earthFocus.lon)));
      earthGroup.position.set(earthGrabAnchor.x-dir.x*visibleRadius, earthGrabAnchor.y-dir.y*visibleRadius, earthGrabAnchor.z-dir.z*visibleRadius);
    } else if (earthFocus && earthZoomAnchor && S > 1.0001) {
      const focusLocal = earthGrabGeo || (earthFocus ? locationToUnit(earthFocus.lat, earthFocus.lon) : null);
      const dir = focusLocal ? qRotate(earthQuat, earthFocus ? earthWarpLocal(focusLocal, earthZoom, locationToUnit(earthFocus.lat, earthFocus.lon)) : focusLocal) : null;
      const d = visibleRadius;
      earthGroup.position.set(
        earthZoomAnchor.x - dir.x * d,
        earthZoomAnchor.y - dir.y * d,
        earthZoomAnchor.z - dir.z * d
      );
    } else if (earthGrabGeo && earthGrabAnchor) {
      const renderedGrab = earthFocus ? earthWarpLocal(earthGrabGeo, earthZoom, locationToUnit(earthFocus.lat, earthFocus.lon)) : earthGrabGeo;
      const dir = qRotate(earthQuat, renderedGrab);
      earthGroup.position.set(
        earthGrabAnchor.x - dir.x * visibleRadius,
        earthGrabAnchor.y - dir.y * visibleRadius,
        earthGrabAnchor.z - dir.z * visibleRadius
      );
    } else {
      earthGroup.position.set(earthCenter.x, earthCenter.y, earthCenter.z);
    }
    earthZoomApplied = S;
    updateEarthBaseGeometry();
    updateEarthWarpUniforms();
  }

  // Compute the comfort anchor from the current view axis: 1.15 m from the
  // head toward the globe. Locked for the duration of a zoom gesture so the
  // globe never swims with head motion (VR comfort).
  function lockEarthZoomAnchor() {
    const head = getHeadPosition();
    const c = earthLiveCenter();
    let ax = c.x - head.x, ay = c.y - head.y, az = c.z - head.z;
    const al = Math.sqrt(ax * ax + ay * ay + az * az) || 1;
    ax /= al; ay /= al; az /= al;
    earthZoomAnchor = {
      x: head.x + ax * EARTH_ZOOM_SURFACE_DIST,
      y: head.y + ay * EARTH_ZOOM_SURFACE_DIST,
      z: head.z + az * EARTH_ZOOM_SURFACE_DIST,
    };
    earthGrabGeo = null;
    earthGrabAnchor = null;
    return { x: ax, y: ay, z: az };
  }

  // The lat/lon of the globe point currently facing the head (any point on
  // the head↔center ray works — earthLocalFromWorld normalizes).
  function earthFacingLatLon() {
    const head = getHeadPosition();
    return unitToLatLon(earthLocalFromWorld(head));
  }

  // Animate zoom toward a lat/lon (tap-to-zoom): ease scale + solved
  // focus rotation together so the target lands centered on the view axis.
  function zoomEarthTo(lat, lon, targetZoom) {
    const toZoom = clampEarthZoom(targetZoom);
    earthFaceAnim = null;
    releaseEarthPose();
    const viewAxis = lockEarthZoomAnchor();
    earthFocus = { lat: Number(lat) || 0, lon: Number(lon) || 0 };
    earthNorthUp = false;
    earthPointerZoom = null;
    // Aim the focus's outward normal BACK along the view axis (toward the
    // head), not along it: with groupPos = anchor − focusDir·R·S this puts
    // the globe center on the far side of the anchor, so the viewer stays
    // outside looking at the near wall head-on. Aiming +viewAxis would
    // strand the center behind the head (inside the ball, map invisible).
    // Top-down mode also relaxes the pitch clamp so high-latitude foci
    // still face exactly.
    const solved = solveEarthFocusRotation(earthFocus.lat, earthFocus.lon,
      { x: -viewAxis.x, y: -viewAxis.y, z: -viewAxis.z },
      earthTopdownWillBeActive(toZoom) ? EARTH_TOPDOWN_MAX_PITCH : undefined);
    let dYaw = solved.yaw - (earthYaw || 0);
    dYaw = ((dYaw + Math.PI * 3) % (Math.PI * 2)) - Math.PI; // shortest arc
    const t0 = (typeof performance !== 'undefined' && performance.now) ? performance.now() : 0;
    earthZoomAnim = {
      t0,
      dur: EARTH_ZOOM_ANIM_MS,
      fromZoom: earthZoom,
      toZoom,
      fromYaw: earthYaw || 0,
      toYaw: (earthYaw || 0) + dYaw,
      fromPitch: earthPitch || 0,
      toPitch: solved.pitch,
      // A held tilt twist (tiltEarthViewer) eases out with the turn, so the
      // focus lands north-up before top-down tracking takes the pose.
      fromRoll: earthRoll || 0,
    };
    // The target flips immediately (earthZoom eases behind it) so a second
    // tap during the animation dispatches against where we're heading.
    earthZoomTarget = toZoom;
    // Seed the quaternion from the solved pose before the first zoom frame;
    // this keeps the comfort anchor exact even when reduced-motion snaps.
    earthYaw = earthZoomAnim.toYaw;
    earthPitch = earthZoomAnim.toPitch;
    applyEarthRotation();
    if (reducedMotion) advanceEarthZoom(t0); // snaps: k forced to 1
    return toZoom;
  }

  // Continuous zoom (grip+stick / wheel / dock): exponential, toward the
  // facing point when no focus is set yet. Zooming back out to 1 releases
  // the focus so the globe returns to free spin at the docked position.
  function adjustEarthZoom(factor, pointerRay) {
    earthTouchInput();
    earthFaceAnim = null;
    earthFling = { yaw: 0, pitch: 0 };
    const prev = earthZoomTarget;
    const next = clampEarthZoom(prev * (Number(factor) || 1));
    if (next === prev) return earthZoomTarget;
    if (next > 1 && pointerRay && pointerRay.origin && pointerRay.direction) {
      const hit = hitTestEarth(pointerRay.origin, pointerRay.direction);
      if (hit.hit && hit.local) {
        const oldWorld = qRotate(earthQuat, hit.renderedLocal);
        earthFocus = unitToLatLon(hit.local);
        earthQuat = qMultiply(qFromUnitVectors(qRotate(earthQuat, hit.local), oldWorld), earthQuat);
        if (earthMesh) earthMesh.quaternion.set(earthQuat.x,earthQuat.y,earthQuat.z,earthQuat.w);
        earthPointerZoom = { geo: { ...hit.local }, distance: vLen(vSub(hit.point, pointerRay.origin)), ray: { origin: { ...pointerRay.origin }, direction: { ...pointerRay.direction } } };
        earthZoomAnchor = { ...hit.point };
        // The turn above is a pure quaternion edit: keep it authoritative.
        if (earthTopdownWillBeActive(next)) earthPoseQuat = true;
      }
    }
    if (next > 1 && !earthFocus) { earthFocus = earthFacingLatLon(); lockEarthZoomAnchor(); }
    earthZoomTarget = next;
    earthZoomAnim = null; // continuous input supersedes any tap animation
    if (next <= 1) {
      releaseEarthPose();
      earthFocus = null;
      earthZoomAnchor = null;
      earthPointerZoom = null;
      earthGrabGeo = null;
      earthGrabAnchor = null;
    }
    if (reducedMotion) advanceEarthZoom(0);
    return earthZoomTarget;
  }

  // Back to the full globe (dock GLOBE RESET button).
  function earthGeographicBasis(lat, lon) {
    const normal = locationToUnit(lat, lon);
    const phi = Number(lat) * Math.PI / 180;
    const theta = Number(lon) * Math.PI / 180;
    const cosPhi = Math.cos(phi);
    // At the poles longitude has no unique tangent. Choose +X east so the
    // result is deterministic and continuous for every repeated reset.
    const east = Math.abs(cosPhi) > 1e-8
      ? { x: Math.cos(theta), y: 0, z: -Math.sin(theta) }
      : { x: 1, y: 0, z: 0 };
    return { east, north: vNorm(vCross(normal, east)), normal };
  }

  // Pose that puts (lat, lon) on the view normal with its north tangent
  // pointing up on screen (legacy ?topdown=0 adds the table tilt).
  function earthUprightQuat(lat, lon, view) {
    let targetNormal = earthSafeUnit(view, { x:0, y:0, z:1 });
    const worldUp = { x:0, y:1, z:0 };
    let targetNorth = vSub(worldUp, vScale(targetNormal, vDot(worldUp, targetNormal)));
    if (vLen(targetNorth) < 1e-8) targetNorth = { x:0, y:0, z:1 };
    targetNorth = vNorm(targetNorth);
    const targetEast = vNorm(vCross(targetNorth, targetNormal));
    const tilt = debugFlags.topdown ? 0 : tableTilt(earthZoom);
    const tiltQ = qFromAxisAngle(targetEast, tilt);
    targetNormal = qRotate(tiltQ, targetNormal);
    targetNorth = qRotate(tiltQ, targetNorth);
    const source = earthGeographicBasis(lat, lon);
    const sourceQ = qFromBasis(source.east, source.north, source.normal);
    const targetQ = qFromBasis(targetEast, targetNorth, targetNormal);
    // Map the complete geographic basis, not the canonical basis. This keeps
    // the focused location on targetNormal and its north tangent north-up.
    return qMultiply(targetQ, qConjugate(sourceQ));
  }

  function resetEarthNorthUp() {
    if (!earthFocus || !earthZoomAnchor) return false;
    earthFaceAnim = null;
    earthQuat = earthUprightQuat(earthFocus.lat, earthFocus.lon,
      earthTopdownViewDir() || { x: 0, y: 0, z: -1 });
    earthNorthUp = true;
    earthZoomAnim = null;
    if (earthMesh) earthMesh.quaternion.set(earthQuat.x, earthQuat.y, earthQuat.z, earthQuat.w);
    applyEarthZoom();
    lastEarthLabelKey = '';
    return true;
  }

  // Location card RESET ROTATION: turn the globe so (lat, lon) ends centred on
  // the view, perpendicular and north-up. Zoomed, the pose and the focus
  // travel together (slerp of the pose, focus = whatever sits on the
  // interpolated view normal), so the spot glides to the centre instead of
  // snapping; the zoom level is untouched. At globe scale it is a yaw/pitch
  // turn (north up by construction).
  const EARTH_FACE_ANIM_MS = 650;
  function faceEarthLocation(lat, lon) {
    const la = Number(lat), lo = Number(lon);
    if (!Number.isFinite(la) || !Number.isFinite(lo)) return false;
    earthTouchInput();
    earthFling = { yaw: 0, pitch: 0 };
    earthPointerZoom = null;
    earthGrabGeo = null;
    earthGrabAnchor = null;
    const t0 = earthNowMs();
    if (earthFocus && earthZoomTarget > 1.0001 && earthZoomAnchor) {
      const view = earthTopdownViewDir() || { x: 0, y: 0, z: 1 };
      const toQ = earthUprightQuat(la, lo, view);
      earthZoomAnim = null;
      earthPoseQuat = true;
      earthNorthUp = false;
      earthFaceAnim = {
        t0, dur: EARTH_FACE_ANIM_MS, lat: la, lon: lo,
        fromQ: { ...earthQuat }, toQ,
        fromN: vNorm(qRotate(earthQuat, locationToUnit(earthFocus.lat, earthFocus.lon))),
        toN: vNorm(qRotate(toQ, locationToUnit(la, lo))),
      };
      if (reducedMotion) advanceEarthFace(t0 + EARTH_FACE_ANIM_MS);
      return true;
    }
    earthFaceAnim = null;
    const head = getHeadPosition();
    const c = earthLiveCenter();
    const dir = earthSafeUnit({ x: head.x - c.x, y: head.y - c.y, z: head.z - c.z }, { x: 0, y: 0, z: 1 });
    const solved = solveEarthFocusRotation(la, lo, dir, 1.2);
    let dYaw = solved.yaw - (earthYaw || 0);
    dYaw = ((dYaw + Math.PI * 3) % (Math.PI * 2)) - Math.PI;
    earthZoomAnim = {
      t0, dur: EARTH_FACE_ANIM_MS,
      fromZoom: earthZoom, toZoom: earthZoomTarget,
      fromYaw: earthYaw || 0, toYaw: (earthYaw || 0) + dYaw,
      fromPitch: earthPitch || 0, toPitch: solved.pitch,
    };
    if (reducedMotion) advanceEarthZoom(t0 + EARTH_FACE_ANIM_MS);
    return true;
  }
  function advanceEarthFace(time) {
    const a = earthFaceAnim;
    if (!a) return false;
    const k = reducedMotion ? 1 : Math.max(0, Math.min(1, ((Number(time) || 0) - a.t0) / Math.max(1, a.dur)));
    const e = 1 - Math.pow(1 - k, 3); // cubic-out, like the zoom animation
    earthQuat = qSlerp(a.fromQ, a.toQ, e);
    const n = qRotate(qScaleAngle(qFromUnitVectors(a.fromN, a.toN), e), a.fromN);
    const f = k >= 1 ? { lat: a.lat, lon: a.lon } : unitToLatLon(qRotate(qConjugate(earthQuat), n));
    if (!earthFocus) earthFocus = { lat: f.lat, lon: f.lon };
    earthFocus.lat = f.lat;
    earthFocus.lon = f.lon;
    if (k >= 1) {
      earthQuat = { ...a.toQ };
      earthFaceAnim = null;
      earthNorthUp = true; // the result is exactly the NORTH UP pose
    }
    if (earthMesh) earthMesh.quaternion.set(earthQuat.x, earthQuat.y, earthQuat.z, earthQuat.w);
    applyEarthRotation(); // quaternion kept; re-pins the anchor
    lastEarthLabelKey = '';
    return true;
  }

  function resetEarthZoom() {
    earthFaceAnim = null;
    releaseEarthPose();
    earthFocus = null;
    earthZoomAnchor = null;
    earthNorthUp = false;
    earthGrabGeo = null;
    earthGrabAnchor = null;
    earthPointerZoom = null;
    const t0 = (typeof performance !== 'undefined' && performance.now) ? performance.now() : 0;
    earthZoomAnim = {
      t0, dur: EARTH_ZOOM_ANIM_MS,
      fromZoom: earthZoom, toZoom: 1,
      fromYaw: earthYaw || 0, toYaw: earthYaw || 0,
      fromPitch: earthPitch || 0, toPitch: earthPitch || 0,
    };
    earthZoomTarget = 1;
    // Focus is gone, so the warp frame is geographic again: rebuild pins +
    // heat immediately so the globe view never shows stale street-warped
    // cones against geographic canvas halos (also covered per-frame in
    // advanceEarthZoom for focus-kept zoom-outs).
    try { rebuildEarthPins(); } catch (e) {}
    try { rebuildEarthHeatSprites(); } catch (e) {}
    earthMapDirty = true;
    if (reducedMotion) advanceEarthZoom(t0);
  }

  // Instant reset (mode exit / teardown): re-entry always starts globe-view.
  function resetEarthZoomImmediate() {
    earthZoom = 1;
    earthZoomTarget = 1;
    earthZoomFrameTime = null;
    earthFocus = null;
    earthZoomAnchor = null;
    earthZoomAnim = null;
    earthFaceAnim = null;
    earthNorthUp = false;
    earthPoseQuat = false;
    earthRoll = 0;
    applyEarthZoom();
    try { rebuildEarthPins(); } catch (e) {}
    try { rebuildEarthHeatSprites(); } catch (e) {}
    earthMapDirty = true;
  }

// Per-frame zoom advance for both loops: run the focus animation, else
  // ease the continuous target. Zoom interpolation is logarithmic so every
  // doubling receives the same amount of motion time.
  function easeEarthZoom(from, to, progress) {
    const a = Math.log(Math.max(1, from));
    const b = Math.log(Math.max(1, to));
    return Math.exp(a + (b - a) * Math.max(0, Math.min(1, progress)));
  }

  // Returns true while a tap animation is active.
  function advanceEarthZoom(time) {
    const now = Number(time) || 0;
    // R6: clamp long frames (background tab, hitch) to 100 ms so a stall
    // recovers over a few eased frames instead of snapping or jumping.
    const rawDt = earthZoomFrameTime === null ? 0 : Math.max(0, now - earthZoomFrameTime);
    const dt = Math.min(rawDt, 100);
    earthZoomFrameTime = now;
    if (earthFaceAnim) advanceEarthFace(now);
    // Settle a released pose: the twist eases out, and back at globe scale
    // the pitch eases into the ±1.2 drag clamp (a polar view can leave it
    // past that).
    if (!earthPoseQuat && !earthNorthUp && !earthDragging) {
      const keep = reducedMotion ? 0 : Math.pow(0.85, dt / (1000 / 60));
      let settled = false;
      if (earthRoll && !(earthRollHeld && !earthFocus)) {
        earthRoll *= keep;
        if (Math.abs(earthRoll) < 1e-4) earthRoll = 0;
        settled = true;
      }
      if (!earthFocus && Math.abs(earthPitch || 0) > 1.2) {
        const lim = Math.sign(earthPitch) * 1.2;
        earthPitch = lim + (earthPitch - lim) * keep;
        if (Math.abs(earthPitch - lim) < 1e-4) earthPitch = lim;
        settled = true;
      }
      if (settled && !earthZoomAnim) applyEarthRotation();
    }
    if (earthZoomAnim) {
      const anim = earthZoomAnim;
      const k = reducedMotion ? 1 : Math.max(0, Math.min(1, ((Number(time) || 0) - anim.t0) / Math.max(1, anim.dur)));
      const e = 1 - Math.pow(1 - k, 3); // cubic-out
      earthZoom = easeEarthZoom(anim.fromZoom, anim.toZoom, e);
      earthYaw = anim.fromYaw + (anim.toYaw - anim.fromYaw) * e;
      earthPitch = anim.fromPitch + (anim.toPitch - anim.fromPitch) * e;
      if (anim.fromRoll) earthRoll = anim.fromRoll * (1 - e);
      applyEarthRotation();
      if (k >= 1) {
        earthZoom = anim.toZoom;
        earthZoomTarget = anim.toZoom;
        earthYaw = anim.toYaw;
        earthPitch = anim.toPitch;
        if (anim.fromRoll) earthRoll = 0;
        earthZoomAnim = null;
        applyEarthRotation();
      }
      applyEarthZoom();
      // Tap-animation zoom-out landing back at globe scale: the pins + heat
      // sprites were built in street-warped rendered coordinates — rebuild
      // them geographic so cones agree with the canvas halos. (Continuous
      // zoom-out crosses the same gate below.)
      if (!earthZoomAnim && earthZoom <= 1.0001 && !_earthWarpReleased) {
        _earthWarpReleased = true;
        try { rebuildEarthPins(); } catch (e2) {}
        try { rebuildEarthHeatSprites(); } catch (e2) {}
        earthMapDirty = true;
      } else if (earthEffectiveK(earthZoom) > 1) {
        _earthWarpReleased = false;
      }
      return true;
    }
    if (earthZoom !== earthZoomTarget) {
      const next = reducedMotion
        ? earthZoomTarget
        : easeEarthZoom(earthZoom, earthZoomTarget, 1 - Math.exp(Math.log(0.82) * dt / (1000 / 60)));
      earthZoom = Math.abs(Math.log(Math.max(1, next)) - Math.log(Math.max(1, earthZoomTarget))) < 0.004
        ? earthZoomTarget : next;
      applyEarthZoom();
      // Zoom-out crossing back to globe scale releases the warp frame: pins
      // and heat sprites were built in rendered (warped) coordinates, so
      // rebuild them in geographic coordinates once the effective
      // magnification returns to 1. Without this, the canvas halos (always
      // geographic) and the 3D cones (stale warped) disagree after a
      // street→globe zoom-out. Guarded to run once per crossing (the rebuild
      // itself leaves k_eff at 1, so re-check the pre-step value).
      if (earthFocus && earthEffectiveK(earthZoom) <= 1 && !_earthWarpReleased) {
        _earthWarpReleased = true;
        try { rebuildEarthPins(); } catch (e) {}
        try { rebuildEarthHeatSprites(); } catch (e) {}
        earthMapDirty = true;
      } else if (earthEffectiveK(earthZoom) > 1) {
        _earthWarpReleased = false;
      }
    }
    // Top-down tracking: while active (and no animation or drag owns the
    // pose), turn the globe a fraction of the minimal rotation that puts the
    // focus normal on the head line, so residual tilt — from head motion or
    // pointer zoom — converges back to a perpendicular street view. Minimal
    // rotations keep the map bearing, so this stays calm at the poles where
    // a yaw/pitch solve would spin the map. Object motion only.
    if (earthTopdownActive() && !earthZoomAnim && !earthDragging && !earthFaceAnim) {
      const viewDir = earthTopdownViewDir();
      if (viewDir && earthFocus) {
        if (!earthNorthUp) earthPoseQuat = true;
        const cur = qRotate(earthQuat, locationToUnit(earthFocus.lat, earthFocus.lon));
        const full = qFromUnitVectors(cur, viewDir);
        if (Math.abs(full.w) < 1 - 1e-12) {
          earthQuat = qMultiply(qScaleAngle(full, reducedMotion ? 1 : 0.12), earthQuat);
          if (earthMesh) earthMesh.quaternion.set(earthQuat.x, earthQuat.y, earthQuat.z, earthQuat.w);
        }
        applyEarthRotation(); // also re-pins the focus to the anchor
      }
    }
    return false;
  }

  // Tap dispatch (Z1 UX): below the city band a zone tap zooms into it
  // (Snap pinch equivalent); at/above the band it keeps the legacy flow —
  // preview → accept → location feed. A clean tap on open globe zooms one
  // step toward the tapped point. Drag releases never reach here.
  function handleEarthTap(zoneIndex, hit) {
    earthTouchInput();
    const idx = Number(zoneIndex);
    if (idx >= 0 && idx < earthLocations.length) {
      const loc = earthLocations[idx];
      const isCluster = loc.kind === 'cluster' && (Number(loc.location_count) || 0) > 1;
      if (isCluster) {
        // Z3: clusters always zoom (their member cities resolve at city
        // band); identical taps keep drilling until the member set is the
        // city rows themselves.
        const toZoom = earthZoomTarget >= EARTH_ZOOM_CITY
          ? Math.min(EARTH_ZOOM_MAX, earthZoomTarget * EARTH_ZOOM_STEP)
          : EARTH_ZOOM_CITY;
        zoomEarthTo(loc.lat, loc.lon, toZoom);
        return 'zoom-cluster';
      }
      if (earthZoomTarget >= EARTH_ZOOM_CITY) {
        selectEarthLocation(idx);
        return 'select';
      }
      zoomEarthTo(loc.lat, loc.lon, Math.max(EARTH_ZOOM_CITY, earthZoomTarget * EARTH_ZOOM_STEP));
      return 'zoom-zone';
    }
    if (hit && hit.hit && hit.local) {
      const geo = unitToLatLon(hit.local);
      zoomEarthTo(geo.lat, geo.lon, Math.min(EARTH_ZOOM_MAX, earthZoomTarget * EARTH_ZOOM_STEP));
      return 'zoom-point';
    }
    return 'none';
  }

  // ─── Z2: slippy-map tile layer (docs/earth-zoom-map-plan.md §7) ───────
  // Raster OSM tiles draped as curved sphere patches, keyed off our own
  // zoom state machine (no external tile-globe library — see §7.1 fork
  // note). Fetches go through the same-origin disk-cached proxy (Z0).
  const EARTH_TILE_SEGMENTS = 8;        // grid per tile patch (curvature)
  const EARTH_TILE_RADIUS_EPS = 0.005;  // world meters above the base sphere
  const EARTH_TILE_RING = 3;            // visible radius → ≤ 7×7 = 49 tiles
  const EARTH_TILE_CACHE_MAX = 140;     // LRU across zoom levels (count backstop)
  // R4 byte budget (decision: 128 MB limit): composite canvases are clamped to
  // 512² RGBA + mipmaps ≈ 1 MiB × 4/3 ≈ 1.33 MiB per unique texture. Fallback
  // slots share their ancestor's texture (refcounted, counted once).
  const EARTH_TILE_TEXTURE_BYTES = 512 * 512 * 4 * 4 / 3;
  const EARTH_TILE_TEXTURE_BUDGET = 128 * 1024 * 1024;
  let earthTileTextureBytes = 0;
  function earthTileEstimateBytes(texture) {
    try {
      const img = texture && (texture.image || texture.source);
      const w = Number(img && (img.width || img.videoWidth)) || 0;
      const h = Number(img && (img.height || img.videoHeight)) || 0;
      if (w > 0 && h > 0) return Math.ceil(w * h * 4 * 4 / 3);
    } catch (e) {}
    return EARTH_TILE_TEXTURE_BYTES;
  }
  const EARTH_TILE_FETCH_CONCURRENCY = 6;
  const EARTH_TILE_CROSSFADE_LO = 4;    // S band [4, 8]: hologram → tiles
  const EARTH_TILE_CROSSFADE_HI = 8;
  const EARTH_TILE_FAIL_LIMIT = 8;      // consecutive failures → offline mode
  const EARTH_TILE_PROBE_MS = 5000;     // degraded-mode re-arm cadence
  // A failed slot retries on its own back-off (1 s doubling to 16 s) instead
  // of staying blank until the view moves to another tile.
  const EARTH_TILE_RETRY_MS = 1000;
  const EARTH_TILE_RETRY_MAX_MS = 16000;
  let earthTileLastGeometryUpdate = -1;
  const OSM_ATTRIBUTION_TEXT = '© OPENSTREETMAP © CARTO';
  const OSM_ATTRIBUTION_TEXT_OSM_ONLY = '© OPENSTREETMAP';
  const ESRI_ATTRIBUTION_TEXT = '© ESRI · © OPENSTREETMAP';
  const OSM_ATTRIBUTION_OFFLINE = 'MAP OFFLINE — CITY VIEW';
  // Dynamic credit: OSM-only until /attribution names the provider actually
  // proxied (Esri default, keyed CARTO opt-in). Fetched once per earth
  // session; short HUD forms. The server's theme hint picks the tile grade.
  let earthAttributionText = OSM_ATTRIBUTION_TEXT_OSM_ONLY;
  let earthAttributionFetched = false;
  let earthTileTheme = 'light';
  function refreshEarthAttribution() {
    if (earthAttributionFetched || typeof fetch === 'undefined') return;
    earthAttributionFetched = true;
    try {
      fetch('/api/reels/map-tiles/attribution', { credentials: 'include' }).then((r) => {
        if (!r || !r.ok) return null;
        return r.json();
      }).then((p) => {
        if (!p || typeof p.attribution !== 'string') return;
        if (/esri/i.test(p.attribution)) earthAttributionText = ESRI_ATTRIBUTION_TEXT;
        else if (/carto/i.test(p.attribution)) earthAttributionText = OSM_ATTRIBUTION_TEXT;
        if (p.theme === 'dark' || p.theme === 'light') earthTileTheme = p.theme;
        else earthTileTheme = /carto/i.test(p.attribution) ? 'dark' : 'light';
        lastEarthLabelKey = ''; // repaint with the provider's credit
      }).catch(() => {});
    } catch (e) {}
  }

  // Web-Mercator row for a latitude (0 = north pole edge, 1 = south).
  function earthMercatorYFrac(lat) {
    const clamped = Math.max(-85.05112878, Math.min(85.05112878, Number(lat) || 0));
    const phi = clamped * Math.PI / 180;
    const s = Math.sin(phi);
    return 0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI);
  }

  // Inverse: y fraction in [0, 1] → latitude degrees.
  function earthMercatorYToLat(yf) {
    const y = Math.max(0, Math.min(1, Number(yf) || 0));
    return Math.atan(Math.sinh(Math.PI * (1 - 2 * y))) * 180 / Math.PI;
  }

  // Slippy tile coordinates (float): x east from the antimeridian, y south
  // from the north pole — the standard XYZ scheme the proxy serves.
  function earthTileXY(lat, lon, z) {
    const n = 1 << Math.max(0, Math.min(17, Number(z) || 0));
    const lonN = ((Number(lon) + 180) % 360 + 360) % 360;
    return { x: (lonN / 360) * n, y: earthMercatorYFrac(lat) * n };
  }

  function earthTileKey(z, x, y) {
    return z + '/' + x + '/' + y;
  }

  // Return the exact parent texture sub-rectangle needed for a missing child.
  // UV state is data, not mutated on the shared ancestor material.
  function earthTileAncestor(childZ, childX, childY, parentZ) {
    const z = Math.max(0, Math.min(Number(childZ) || 0, Number(parentZ) || 0));
    const pz = Math.max(0, Math.min(Number(parentZ) || 0, 17));
    const q = Math.pow(2, Math.max(0, (Number(childZ) || 0) - pz));
    const x = Math.floor((Number(childX) || 0) / q);
    const y = Math.floor((Number(childY) || 0) / q);
    return {
      z: pz, x, y, key: earthTileKey(pz, x, y),
      offsetX: ((Number(childX) || 0) % q) / q,
      offsetY: ((Number(childY) || 0) % q) / q,
      extent: 1 / q,
    };
  }

  function earthGreatCircleKm(a, b) {
    const lat1 = Number(a.lat) * Math.PI / 180, lat2 = Number(b.lat) * Math.PI / 180;
    const dLat = lat2 - lat1, dLon = (Number(b.lon) - Number(a.lon)) * Math.PI / 180;
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
    return 6371 * 2 * Math.atan2(Math.sqrt(Math.max(0, h)), Math.sqrt(Math.max(0, 1 - h)));
  }

  function earthScaleBar(scale, focus, maxPixels = 180) {
    // The billboard is 0.86 m wide over 640 texels. The ruler represents a
    // surface chord of exactly the same world length, centred at the focus
    // in geographic east/west (not a screen-projection or latitude estimate).
    const metersPerPixel = 0.86 / 640;
    const radius = earthVisibleRadius(scale);
    const k = earthEffectiveK(scale);
    const maxChord = Math.min(maxPixels * metersPerPixel, radius);
    const halfRendered = Math.asin(maxChord / (2 * radius));
    const halfGeo = 2 * Math.atan(Math.tan(halfRendered / 2) / k);
    const maxKm = 6371 * 2 * halfGeo;
    const power = Math.pow(10, Math.floor(Math.log10(maxKm)));
    const ratio = maxKm / power;
    const km = (ratio >= 5 ? 5 : ratio >= 2 ? 2 : 1) * power;
    const angle = km / 6371 / 2;
    const basis = earthGeographicBasis(focus.lat, focus.lon);
    const endpoint = (sign) => unitToLatLon({
      x: basis.normal.x * Math.cos(angle) + sign * basis.east.x * Math.sin(angle),
      y: basis.normal.y * Math.cos(angle) + sign * basis.east.y * Math.sin(angle),
      z: basis.normal.z * Math.cos(angle) + sign * basis.east.z * Math.sin(angle),
    });
    const renderedAngle = 2 * Math.atan(k * Math.tan(angle / 2));
    const chord = 2 * radius * Math.sin(renderedAngle);
    return { km, start: endpoint(-1), end: endpoint(1), chord, pixels: chord / metersPerPixel,
      caption: km < 1 ? Number((km * 1000).toPrecision(3)) + ' m' : Number(km.toPrecision(3)) + ' km' };
  }
  function drawEarthScaleBar(ctx, bar) {
    // R6: explicit hide contract — a missing or UNAVAILABLE bar draws nothing
    // (no stale ruler). Production always passes a valid bar when zoomed
    // (earthScaleBar endpoints sit near the focus); this guards direct
    // callers, tests, and future miss branches.
    if (!bar || !ctx || bar.caption === 'UNAVAILABLE' || !(bar.pixels > 0)) return;
    const left = 220 - bar.pixels / 2, right = 220 + bar.pixels / 2;
    ctx.strokeStyle = echoHex('ink', '#17140f');
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(left, 94); ctx.lineTo(right, 94);
    ctx.moveTo(left, 89); ctx.lineTo(left, 99);
    ctx.moveTo(right, 89); ctx.lineTo(right, 99);
    ctx.stroke();
    ctx.fillStyle = echoHex('ink', '#17140f');
    ctx.font = `700 15px ${uiFont('mono', 'monospace')}`;
    ctx.textAlign = 'left';
    ctx.fillText(bar.caption, 325, 94);
  }

  function earthScaleDistanceKm(scale, renderedSpan = 1) {
    const radius = earthVisibleRadius(scale);
    const span = Math.max(0, Number(renderedSpan) || 0);
    if (!(radius > 0) || span <= 0 || span >= 2 * radius) return 0;
    // A rendered chord is converted to its central angle, then inverse-warped
    // to geographic angle. Once angular, distance needs only Earth's km radius.
    const renderedAngle = 2 * Math.asin(Math.min(1, span / (2 * radius)));
    const sourceAngle = 2 * Math.atan2(Math.tan(renderedAngle * 0.5), earthEffectiveK(scale));
    return 6371 * sourceAngle;
  }

  function earthNiceScaleDistance(km) {
    const value = Math.max(0, Number(km) || 0);
    if (!value) return { distance: 0, label: 'UNAVAILABLE', unit: 'km' };
    const meters = value * 1000;
    const unitScale = meters < 1000 ? 1 : 1000;
    const raw = meters / unitScale;
    const exponent = Math.floor(Math.log10(Math.max(raw, 1e-9)));
    const base = raw / Math.pow(10, exponent);
    const nice = base <= 1 ? 1 : (base <= 2 ? 2 : (base <= 5 ? 5 : 10));
    const distance = nice * Math.pow(10, exponent);
    return { distance, label: String(distance) + ' ' + (unitScale === 1 ? 'm' : 'km'), unit: unitScale === 1 ? 'm' : 'km' };
  }

  // Bounded visible set around a lat/lon: (2·ring+1)² tiles centered on the
  // facing/focused point, sorted by ring distance (fetch priority order).
  // R4: x wraps at the dateline (mod 2^z) so Pacific crossings stay covered;
  // y clips (Mercator has no tiles past ±85.05° — poles use the base globe).
  function earthTileVisibleSet(z, lat, lon, ring) {
    const zz = Math.max(0, Math.min(17, Number(z) || 0));
    const n = 1 << zz;
    const r = Math.max(1, Math.min(6, Number(ring) || EARTH_TILE_RING));
    const c = earthTileXY(lat, lon, zz);
    const cx = Math.max(0, Math.min(n - 1, Math.floor(c.x)));
    const cy = Math.max(0, Math.min(n - 1, Math.floor(c.y)));
    const out = [];
    const seen = new Set();
    for (let dy = -r; dy <= r; dy++) {
      for (let dx = -r; dx <= r; dx++) {
        const y = cy + dy;
        if (y < 0 || y >= n) continue; // poles: no wrap, base globe shows through
        const x = ((cx + dx) % n + n) % n; // dateline wrap
        const key = earthTileKey(zz, x, y);
        if (seen.has(key)) continue; // low-z dedupe (n smaller than the window)
        seen.add(key);
        out.push({ key, z: zz, x, y, dist: Math.abs(dx) + Math.abs(dy) });
      }
    }
    out.sort((a, b) => a.dist - b.dist);
    return out;
  }

  // Crossfade weight S ∈ [4, 8]: 0 = pure hologram, 1 = pure tiles. While
  // tiles are still streaming the base globe lingers (≥ 25% opacity) so the
  // surface never blanks out waiting on the network.
  function earthTileFade() {
    if (!earthTileAvailable || !debugFlags.earthmap) return 0;
    const S = Math.max(1, earthZoom);
    const band = S <= EARTH_TILE_CROSSFADE_LO
      ? 0
      : (S >= EARTH_TILE_CROSSFADE_HI
        ? 1
        : (() => {
          const k = (S - EARTH_TILE_CROSSFADE_LO) / (EARTH_TILE_CROSSFADE_HI - EARTH_TILE_CROSSFADE_LO);
          return k * k * (3 - 2 * k); // smoothstep
        })());
    if (band <= 0) return 0;
    return band * (0.25 + 0.75 * earthTileLoadRatio);
  }

  // Load-progress proxy for the fade gate (ready vs still-pending patches).
  function refreshEarthTileLoadRatio() {
    let ready = 0;
    let pending = 0;
    try {
      for (const entry of earthTiles.values()) {
        if (entry.state === 'ready') ready += 1;
        else if (entry.state === 'queued' || entry.state === 'loading') pending += 1;
      }
    } catch (e) {}
    earthTileLoadRatio = pending === 0 ? 1 : ready / (ready + pending);
  }

  // Injectable image seam (tests stub this; production uses Image()).
  let earthTileImageLoader = null;
  // Step 6.1 client-side tile cache: decoded tile layer images keyed by URL.
  // In-memory Map is authoritative (synchronous adoption, works in XR where
  // CacheStorage may be unavailable); CacheStorage 'sx-map-tiles-v1' is a
  // best-effort persistent backstop for repeat visits across sessions.
  const EARTH_TILE_IMAGE_CACHE_MAX = 220;
  const earthTileImageCache = new Map(); // url -> HTMLImageElement (LRU, MRU at end)
  let earthTileCacheStorage = null; // 'pending' | object | false
  let earthTileCacheStats = { memoryHits: 0, storageHits: 0, misses: 0, stores: 0 };
  function earthTileCacheTouch(url, img) {
    try {
      if (earthTileImageCache.has(url)) earthTileImageCache.delete(url);
      earthTileImageCache.set(url, img);
      while (earthTileImageCache.size > EARTH_TILE_IMAGE_CACHE_MAX) {
        const oldest = earthTileImageCache.keys().next();
        if (oldest.done) break;
        earthTileImageCache.delete(oldest.value);
      }
    } catch (e) {}
  }
  function earthTileCacheGet(url) {
    try {
      if (earthTileImageCache.has(url)) {
        const img = earthTileImageCache.get(url);
        earthTileImageCache.delete(url);
        earthTileImageCache.set(url, img);
        earthTileCacheStats.memoryHits += 1;
        return img;
      }
    } catch (e) {}
    return null;
  }
  function earthTileCacheStore() { return (typeof caches !== 'undefined' && caches) || null; }
  function earthTileCacheStorageGet() {
    if (earthTileCacheStorage) return earthTileCacheStorage === false ? null : earthTileCacheStorage;
    const store = earthTileCacheStore();
    if (!store) { earthTileCacheStorage = false; return null; }
    try {
      const pending = store.open('sx-map-tiles-v1');
      earthTileCacheStorage = 'pending';
      Promise.resolve(pending).then(
        (cache) => { earthTileCacheStorage = cache || false; },
        () => { earthTileCacheStorage = false; });
    } catch (e) { earthTileCacheStorage = false; return null; }
    return null;
  }
  function earthTileCacheReadStorage(url, onHit) {
    const store = earthTileCacheStore();
    if (!store || typeof fetch === 'undefined') return false;
    const cache = earthTileCacheStorageGet();
    if (!cache || typeof cache.match !== 'function') return false;
    try {
      Promise.resolve(cache.match(url)).then((res) => {
        if (!res || typeof res.blob !== 'function') return;
        Promise.resolve(res.blob()).then((blob) => {
          if (!blob) return;
          const objUrl = (typeof URL !== 'undefined' && URL.createObjectURL)
            ? URL.createObjectURL(blob) : null;
          const finish = (img) => {
            try { if (objUrl && URL.revokeObjectURL) URL.revokeObjectURL(objUrl); } catch (e) {}
            if (img) {
              earthTileCacheTouch(url, img);
              earthTileCacheStats.storageHits += 1;
              onHit(img);
            }
          };
          if (typeof createImageBitmap === 'function' && !objUrl) {
            Promise.resolve(createImageBitmap(blob)).then((bmp) => finish(bmp), () => {});
            return;
          }
          loadEarthTileImageDirect(objUrl || url, finish, () => {
            try { if (objUrl && URL.revokeObjectURL) URL.revokeObjectURL(objUrl); } catch (e) {}
          });
        }, () => {});
      }, () => {});
      return true;
    } catch (e) { return false; }
  }
  function earthTileCacheWriteStorage(url) {
    const store = earthTileCacheStore();
    if (!store || typeof fetch === 'undefined') return;
    const cache = earthTileCacheStorage && earthTileCacheStorage !== 'pending' ? earthTileCacheStorage : null;
    const put = (store_) => {
      try {
        Promise.resolve(fetch(url, { credentials: 'include' })).then((res) => {
          if (!res || !res.ok) return;
          Promise.resolve(store_.put(url, res)).then(
            () => { earthTileCacheStats.stores += 1; }, () => {});
        }, () => {});
      } catch (e) {}
    };
    if (cache && typeof cache.put === 'function') { put(cache); return; }
    try {
      Promise.resolve(store.open('sx-map-tiles-v1')).then((opened) => {
        earthTileCacheStorage = opened || false;
        if (opened) put(opened);
      }, () => { earthTileCacheStorage = false; });
    } catch (e) {}
  }
  function loadEarthTileImageDirect(url, onLoad, onError) {
    if (earthTileImageLoader) {
      try { earthTileImageLoader(url, onLoad, onError); } catch (e) { onError(e); }
      return;
    }
    try {
      const img = new Image();
      img.onload = () => onLoad(img);
      img.onerror = () => onError(new Error('tile image failed: ' + url));
      img.src = url;
    } catch (e) { onError(e); }
  }
  function loadEarthTileImage(url, onLoad, onError) {
    const cached = earthTileCacheGet(url);
    if (cached) { try { onLoad(cached); } catch (e) {} return; }
    earthTileCacheStats.misses += 1;
    let settled = false;
    const ok = (img) => {
      if (settled) return;
      settled = true;
      earthTileCacheTouch(url, img);
      earthTileCacheWriteStorage(url);
      try { onLoad(img); } catch (e) {}
    };
    const fail = (err) => {
      if (settled) return;
      settled = true;
      try { onError(err); } catch (e) {}
    };
    if (earthTileCacheReadStorage(url, ok)) {
      // Storage lookup is async; fall through to network so a cold storage
      // never blocks the visible set. The network win calls ok() first and
      // the late storage hit is dropped by the settled guard (LRU keeps it
      // only if it arrived first).
      loadEarthTileImageDirect(url, ok, fail);
      return;
    }
    loadEarthTileImageDirect(url, ok, fail);
  }

  function earthTileLayerUrl(layer, z, x, y) {
    return '/api/reels/map-tiles/' + layer + '/' + z + '/' + x + '/' + y + '.png';
  }

  // Fetch one tile slot's layers. The base layer is authoritative (its
  // failure is the tile's failure and feeds the offline degrade); a missing
  // labels layer is non-fatal — the slot renders label-free. R5: coarse
  // parent bands (wantLabels=false) skip the labels fetch entirely — their
  // glyphs are unreadable at that scale, and it halves their HTTP + GPU.
  function loadEarthTilePair(z, x, y, onLoad, onError, wantLabels) {
    let base = null;
    let labels;
    let failed = false;
    let done = false;
    const finish = () => {
      if (done) return;
      if (base === null || labels === undefined) return;
      if (failed) { done = true; onError(); return; }
      done = true; onLoad({ base, labels });
    };
    // Decide labels before the base fetch: a synchronous base success calls
    // finish() inline, which must already see the labels verdict.
    if (wantLabels === false || !earthTileLabelsAvailable) labels = null;
    loadEarthTileImage(earthTileLayerUrl('base', z, x, y),
      (img) => { base = img; finish(); }, () => { base = false; failed = true; finish(); });
    if (wantLabels !== false && earthTileLabelsAvailable) {
      loadEarthTileImage(earthTileLayerUrl('labels', z, x, y),
        (img) => { labels = img; finish(); }, () => {
          earthTileLabelsAvailable = false;
          labels = null;
          finish();
        });
    }
  }

  // Curved sphere patch for one tile, in earthMesh-local (geographic) frame.
  // Mercator y is non-linear in latitude, so each grid row samples its own
  // latitude — the raster rows then land on their true latitudes.
  function buildEarthTileGeometry(z, tx, ty, radius, uvRect) {
    const n = 1 << z;
    const segs = EARTH_TILE_SEGMENTS;
    const positions = new Float32Array((segs + 1) * (segs + 1) * 3);
    const uvs = new Float32Array((segs + 1) * (segs + 1) * 2);
    const indices = [];
    let p = 0, u = 0;
    for (let j = 0; j <= segs; j++) {
      const lat = earthMercatorYToLat((ty + j / segs) / n);
      for (let i = 0; i <= segs; i++) {
        const lon = ((tx + i / segs) / n) * 360 - 180;
        let dir = locationToUnit(lat, lon);
        if (earthFocus && earthZoom > 1.0001) {
          dir = earthWarpLocal(dir, earthZoom, locationToUnit(earthFocus.lat, earthFocus.lon));
        }
        positions[p++] = dir.x * radius;
        positions[p++] = dir.y * radius;
        positions[p++] = dir.z * radius;
        const uu = i / segs;
        const vv = j / segs;
        uvs[u++] = uvRect ? uvRect.offsetX + uu * uvRect.extent : uu;
        uvs[u++] = uvRect ? 1 - (uvRect.offsetY + vv * uvRect.extent) : 1 - vv; // XYZ north stays texture top
      }
    }
    for (let j = 0; j < segs; j++) {
      for (let i = 0; i < segs; i++) {
        const a = j * (segs + 1) + i;
        const b = a + 1;
        const c = a + segs + 1;
        const d = c + 1;
        indices.push(a, c, b, b, c, d);
      }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
    geo.setIndex(indices);
    return geo;
  }

  function releaseEarthTileTexture(entry) {
    const owner = entry && (entry.textureOwner || entry);
    if (!owner || !owner.texture) return;
    owner.textureRefs = Math.max(0, (owner.textureRefs || 1) - 1);
    if (owner.textureRefs === 0) {
      try { owner.texture.dispose(); } catch (e) {}
      try { if (owner.labelsTexture) owner.labelsTexture.dispose(); } catch (e2) {}
      earthTileTextureBytes = Math.max(0, earthTileTextureBytes - (owner.textureBytes || 0));
      owner.texture = null;
      owner.labelsTexture = null;
      owner.textureBytes = 0;
    }
  }
  function disposeEarthTile(entry) {
    if (!entry) return;
    try {
      if (entry.mesh && earthTileGroup) earthTileGroup.remove(entry.mesh);
      if (entry.material) entry.material.dispose();
      releaseEarthTileTexture(entry);
      if (entry.geometry) entry.geometry.dispose();
      entry.geometry = null;
      entry.state = 'retired';
      entry.mesh = null;
      entry.material = null;
    } catch (e) {}
  }

  // Shared per-tile uniform block (fallback + network tiles). uTileNight
  // engages the night-chart grade for light rasters (keyless OSM); keyed dark
  // CARTO sources keep the original tint chain.
  function earthTileSourceIsLight() {
    return earthTileTheme !== 'dark';
  }
  // The grade and tint uniforms are the shared module objects (see
  // earthGradeUniforms); only the per-tile switches below are fresh.
  function makeEarthTileUniforms(labelsTexture, holo) {
    return {
      ...earthGradeUniforms,
      labelsMap: { value: labelsTexture || null },
      uTileTintStrength: { value: holo ? 1 : 0 },
      uTileHasLabels: { value: labelsTexture ? 1 : 0 },
      uTileLabelsAlpha: { value: holo ? EARTH_TILE_LABEL_ALPHA : 1 },
      uTileNight: { value: (holo && earthTileSourceIsLight()) ? 1 : 0 },
    };
  }

  function earthReadyAncestor(tile) {
    let best = null;
    for (const candidate of earthTiles.values()) {
      if (!candidate || candidate.state !== 'ready' || !candidate.texture) continue;
      const z = Number(candidate.z);
      if (!(z < tile.z) || (best && z <= best.z)) continue;
      const q = 1 << (tile.z - z);
      if (Math.floor(tile.x / q) === candidate.x && Math.floor(tile.y / q) === candidate.y) {
        best = candidate;
      }
    }
    return best;
  }

  function materializeEarthTileFallback(entry, tile, ancestor, radius) {
    if (!entry || !ancestor || !ancestor.texture || !earthTileGroup) return false;
    try {
      const subrect = earthTileAncestor(tile.z, tile.x, tile.y, ancestor.z);
      if (entry.geometry && entry.geometry.dispose) entry.geometry.dispose();
      entry.geometry = buildEarthTileGeometry(tile.z, tile.x, tile.y, radius, subrect);
      entry.texture = ancestor.texture;
      entry.labelsTexture = ancestor.labelsTexture || null;
      entry.textureOwner = ancestor;
      entry.textureBytes = 0; // shared with the ancestor (counted once)
      ancestor.textureRefs = (ancestor.textureRefs || 1) + 1;
      const holo = earthTileStyleMode() === 'holo';
      const uniforms = makeEarthTileUniforms(entry.labelsTexture, holo);
      entry.material = new THREE.MeshBasicMaterial({ map: entry.texture, transparent: true, opacity: earthTileFade(), depthWrite: false, side: THREE.FrontSide });
      installEarthTileShader(entry.material, uniforms);
      entry.mesh = new THREE.Mesh(entry.geometry, entry.material);
      entry.mesh.renderOrder = 1; // coarse fallback tile sits below fine child tiles
      entry.mesh.frustumCulled = false;
      entry.mesh.userData.lodLevel = (ancestor.lodLevel || 0) + 1;
      earthTileGroup.add(entry.mesh);
      entry.fallback = true;
      if (entry.state !== 'loading' && entry.state !== 'error') entry.state = 'fallback';
      return true;
    } catch (e) { return false; }
  }

  function retireEarthTiles(predicate) {
    try {
      for (const [key, entry] of Array.from(earthTiles.entries())) {
        if (predicate(key, entry)) {
          disposeEarthTile(entry);
          earthTiles.delete(key);
        }
      }
    } catch (e) {}
  }

  // Shared mesh builder: network-loaded tiles and idle-prefetched images
  // materialize through the same path. Prefetched entries arrive without
  // geometry (built here at band time with the live radius); queued
  // entries reuse the geometry from planning. Returns false on failure
  // with entry.img cleared so the caller can fall back to a queued fetch.
  function materializeEarthTile(entry, tile, radius) {
    const img = entry ? entry.img : null;
    if (!entry || !img || !earthTileGroup) {
      if (entry) entry.img = null;
      return false;
    }
    try {
      if (entry.fallback && entry.mesh) {
        disposeEarthTile(entry);
        entry.geometry = null;
        entry.fallback = false;
      }
      if (entry.texture && entry.textureOwner === entry) releaseEarthTileTexture(entry);
      entry.texture = null;
      entry.labelsTexture = null;
      entry.textureOwner = null;
      entry.textureBytes = 0;
      if (!entry.geometry) {
        if (!(radius > 0)) radius = EARTH_RADIUS + EARTH_TILE_RADIUS_EPS * EARTH_RADIUS / earthVisibleRadius(earthZoom);
        entry.geometry = buildEarthTileGeometry(tile.z, tile.x, tile.y, radius);
      }
      const pair = img.base ? img : { base: img, labels: null };
      const composed = composeEarthTileCanvas(pair);
      const texture = applyEarthTileSampling(composed ? new THREE.CanvasTexture(composed) : new THREE.Texture(pair.base));
      try { if (THREE.SRGBColorSpace !== undefined) texture.colorSpace = THREE.SRGBColorSpace; } catch (e2) {}
      texture.needsUpdate = true;
      entry.texture = texture;
      entry.textureOwner = entry;
      entry.textureRefs = 1;
      entry.textureBytes = earthTileEstimateBytes(texture);
      // R5 dual-texture GPU path: labels ride a second texture, composited
      // untinted in the shader. Label fetch failure stays non-fatal
      // (base-only tinted tile, uTileHasLabels=0).
      entry.labelsTexture = null;
      if (pair.labels) {
        try {
          const labelsTex = applyEarthTileSampling(new THREE.Texture(pair.labels));
          try { if (THREE.SRGBColorSpace !== undefined) labelsTex.colorSpace = THREE.SRGBColorSpace; } catch (e3) {}
          labelsTex.needsUpdate = true;
          entry.labelsTexture = labelsTex;
          entry.textureBytes += earthTileEstimateBytes(labelsTex);
        } catch (e4) { entry.labelsTexture = null; }
      }
      earthTileTextureBytes += entry.textureBytes;
      const holoTile = earthTileStyleMode() === 'holo';
      const tileUniforms = makeEarthTileUniforms(entry.labelsTexture, holoTile);
      entry.material = new THREE.MeshBasicMaterial({
        map: texture,
        transparent: true,
        opacity: earthTileFade(),
        depthWrite: false,
        side: THREE.FrontSide,
      });
      installEarthTileShader(entry.material, tileUniforms);
      entry.mesh = new THREE.Mesh(entry.geometry, entry.material);
      entry.mesh.renderOrder = (entry.lodLevel && entry.lodLevel > 0) ? 1 : 2; // fine tiles above coarse parents, below UI
      entry.mesh.frustumCulled = false;
      earthTileGroup.add(entry.mesh);
      entry.mesh.userData.lodLevel = entry.lodLevel || 0;
      entry.state = 'ready';
      entry.fallback = false;
      entry.img = null;
      return true;
    } catch (e) {
      entry.state = 'error';
      entry.img = null;
      return false;
    }
  }

  function refreshEarthTileFallbacks() {
    if (!earthTileGroup) return;
    const radius = EARTH_RADIUS + EARTH_TILE_RADIUS_EPS * EARTH_RADIUS / earthVisibleRadius(earthZoom);
    for (const entry of earthTiles.values()) {
      if (entry.state === 'ready' || entry.state === 'retired' || entry.mesh || !Number.isFinite(entry.z)) continue;
      const ancestor = earthReadyAncestor(entry);
      if (ancestor) materializeEarthTileFallback(entry, entry, ancestor, radius);
    }
  }

  function earthTileHasReady() {
    for (const entry of earthTiles.values()) {
      if (entry && entry.state === 'ready') return true;
    }
    return false;
  }
  function earthTileRetryDue() {
    for (const entry of earthTiles.values()) {
      if (entry && entry.state === 'error' && !(entry.retryAt > earthTileClock)) return true;
    }
    return false;
  }

  function pumpEarthTileQueue() {
    if (!earthTileGroup) return;
    if (earthTilePausedUntil >= 0 && earthTileClock < earthTilePausedUntil) return;
    while (earthTileInFlight < EARTH_TILE_FETCH_CONCURRENCY && earthTileQueue.length > 0) {
      const job = earthTileQueue.shift();
      const entry = earthTiles.get(job.key);
      if (!entry || (entry.state !== 'queued' && entry.state !== 'fallback')) continue;
      // R4 budget-hold: slots evicted under byte pressure stay parked (parent
      // fallback covers them) until the band changes — never refetch-churn.
      if (entry.budgetHeld) continue;
      entry.state = 'loading';
      const generation = earthTileGeneration;
      earthTileInFlight += 1;
      // R5: labels only ride the fine band (job.labels); coarse parents are
      // base-only. Decision 12-at-once: 6 slots × up to 2 requests (pair).
      loadEarthTilePair(job.z, job.x, job.y, (img) => {
        earthTileInFlight = Math.max(0, earthTileInFlight - 1);
        const current = earthTiles.get(job.key);
        if (current !== entry || generation !== earthTileGeneration || entry.state === 'retired') {
          pumpEarthTileQueue();
          return; // evicted mid-flight
        }
        if (current.state === 'ready' && current.texture) {
          pumpEarthTileQueue();
          return; // prefetch race: the warmed image materialized first
        }
        current.img = img;
        if (materializeEarthTile(current, job, 0)) {
          earthTileFailures = 0; // a success re-arms the online verdict
          current.failCount = 0;
          earthTileAvailable = true;
          refreshEarthTileFallbacks();
        }
        pumpEarthTileQueue();
      }, () => {
        earthTileInFlight = Math.max(0, earthTileInFlight - 1);
        const current = earthTiles.get(job.key);
        if (current !== entry || generation !== earthTileGeneration || entry.state === 'retired') { pumpEarthTileQueue(); return; }
        current.state = 'error';
        current.failCount = (current.failCount || 0) + 1;
        current.retryAt = earthTileClock + Math.min(EARTH_TILE_RETRY_MAX_MS,
          EARTH_TILE_RETRY_MS * Math.pow(2, current.failCount - 1));
        refreshEarthTileFallbacks();
        earthTileFailures += 1;
        if (earthTileFailures >= EARTH_TILE_FAIL_LIMIT && earthTileHasReady()) {
          // Partial outage (rate limit, flaky upstream): the map already on
          // screen stays — tiles, warp and credit — and fetching pauses for
          // one probe interval before the holes retry. Tearing everything
          // down here is what made a working map flip to MAP OFFLINE.
          earthTilePausedUntil = earthTileClock + EARTH_TILE_PROBE_MS;
          earthTileQueue = [];
        } else if (earthTileFailures >= EARTH_TILE_FAIL_LIMIT) {
          // Nothing loaded at all (offline / flag-off): degrade to the
          // hologram (§7.4), then re-probe on a slow cadence instead of
          // latching forever.
          earthTileAvailable = false;
          earthTileQueue = [];
          earthTilePrefetch.clear();
          retireEarthTiles(() => true);
          earthTileZ = -1;
          earthTileCenterKey = '';
          earthTileProbeAt = earthTileClock + EARTH_TILE_PROBE_MS;
          lastEarthLabelKey = ''; // force the MAP OFFLINE label repaint
          refreshEarthLabel();
        }
        pumpEarthTileQueue();
      }, job.labels !== false);
    }
  }

  // Per-frame (throttled) tile maintenance: keep the visible set materialized
  // at the current tile band, evict the rest, and drive the crossfade.
  function updateEarthTiles(time) {
    if (!earthTileGroup || !earthMesh) return;
    if (!debugFlags.earthmap) {
      if (earthTileZ !== -1) retireEarthTiles(() => true);
      earthTilePrefetch.clear();
      earthTileZ = -1;
      earthTileCenterKey = '';
      return;
    }
    const now = Number(time) || 0;
    const geometryKey = earthZoom + ':' + (earthFocus ? earthFocus.lat + ':' + earthFocus.lon : 'globe') + ':' + (earthEffectiveK(earthZoom) > 1 ? 'w' : 'g');
    if (geometryKey !== earthTileGeometryKey && (now - earthTileLastGeometryUpdate >= 50 || earthTileLastGeometryUpdate < 0)) {
      earthTileLastGeometryUpdate = now;
      earthTileGeometryKey = geometryKey;
      const radius = EARTH_RADIUS + EARTH_TILE_RADIUS_EPS * EARTH_RADIUS / earthVisibleRadius(earthZoom);
      for (const entry of earthTiles.values()) {
        if (!Number.isFinite(entry.z)) continue;
        const rect = entry.fallback && entry.textureOwner
          ? earthTileAncestor(entry.z, entry.x, entry.y, entry.textureOwner.z) : null;
        const tileRadius = (entry.lodLevel && entry.lodLevel > 0) || entry.fallback ? radius - 0.0002 : radius;
        const geometry = buildEarthTileGeometry(entry.z, entry.x, entry.y, tileRadius, rect);
        if (entry.geometry) entry.geometry.dispose();
        entry.geometry = geometry;
        if (entry.mesh) entry.mesh.geometry = geometry;
      }
    }
    earthTileClock = Math.max(earthTileClock, now);
    if (earthTilePausedUntil >= 0 && earthTileClock >= earthTilePausedUntil) {
      // Pause over: retry the holes; two more misses re-pause.
      earthTilePausedUntil = -1;
      earthTileFailures = Math.min(earthTileFailures, EARTH_TILE_FAIL_LIMIT - 2);
      earthTileCenterKey = '';
    }
    refreshEarthTileLoadRatio();
    // Z3: follow the zoom band with the activity fetch (debounced inside).
    scheduleEarthActivityRefetch();
    // Degraded-mode re-arm: retry once per EARTH_TILE_PROBE_MS so transient
    // network loss heals without a re-entry; failures re-degrade immediately.
    if (!earthTileAvailable) {
      if (earthZoom <= EARTH_TILE_CROSSFADE_LO) {
        earthTileProbeAt = -1; // nothing to fetch at globe scale
        return;
      }
      if (earthTileProbeAt >= 0 && now < earthTileProbeAt) return;
      earthTileAvailable = true;
      earthTileFailures = 0;
      earthTileProbeAt = -1;
      lastEarthLabelKey = ''; // repaint attribution/offline line
    }
    const fade = earthTileFade();
    updateEarthHeatSprites(fade);
    if (earthMesh.material && Math.abs(fade - earthTileBaseFade) > 0.004) {
      try {
        // The base hologram stays opaque under the tiles: Web Mercator stops
        // at ±85.05°, so the polar caps (and slots still streaming or
        // retrying) show the hologram instead of empty space. Tiles blend
        // over it with their own fade opacity.
        earthMesh.material.transparent = fade > 0.001;
        earthMesh.material.opacity = 1;
        earthMesh.material.needsUpdate = true;
        earthTileBaseFade = fade;
      } catch (e) {}
      // Sync already-ready tile opacities to the new fade weight.
      try {
        for (const entry of earthTiles.values()) {
          if (entry.material) entry.material.opacity = fade;
        }
      } catch (e) {}
    }
    if (fade <= 0.001) {
      if (earthTileZ !== -1) {
        retireEarthTiles(() => true);
        earthTilePrefetch.clear();
        earthTileQueue = [];
        earthTileZ = -1;
        earthTileCenterKey = '';
      }
      return;
    }
    if (!earthTileAvailable) return;
    // Re-plan at most ~7 Hz.
    if (earthTileLastMaintain >= 0 && time - earthTileLastMaintain < 150) return;
    earthTileLastMaintain = time;
    const anchor = earthFocus || earthFacingLatLon();
    const z = earthTileZoomAt(anchor.lat);
    const center = earthTileXY(anchor.lat, anchor.lon, z);
    const n = 1 << z;
    const centerKey = earthTileKey(z,
      Math.max(0, Math.min(n - 1, Math.floor(center.x))),
      Math.max(0, Math.min(n - 1, Math.floor(center.y))));
    if (z === earthTileZ && centerKey === earthTileCenterKey && earthTiles.size > 0 && !earthTileRetryDue()) {
      maintainEarthTilePrefetch(z, center);
      return;
    }
    earthTileZ = z;
    earthTileCenterKey = centerKey;
    // R4 budget-hold release: a new band re-arms every parked slot.
    for (const entry of earthTiles.values()) {
      if (entry && entry.budgetHeld) { entry.budgetHeld = false; entry.heldBand = -1; }
    }

    // Keep the current band plus two coarse parent bands alive. A parent is
    // a real draped tile, so it remains visible while the fine child streams;
    // this avoids the old hologram hole during every band transition.
    // R5: only the fine band (lod 0) fetches labels; coarse parents are
    // base-only (glyphs unreadable there; halves their HTTP + GPU).
    const visible = [];
    const lodLevels = [];
    for (let lod = 0; lod < 3; lod++) {
      const levelZ = Math.max(0, z - lod * 2);
      const levelRing = lod === 0 ? EARTH_TILE_RING : 2;
      const levelSet = earthTileVisibleSet(levelZ, anchor.lat, anchor.lon, levelRing);
      levelSet.forEach((item) => { item.lodLevel = lod; item.wantLabels = lod === 0; visible.push(item); });
      lodLevels.push(levelZ);
    }
    earthTileLodLevels = lodLevels;
    const radius = EARTH_RADIUS + EARTH_TILE_RADIUS_EPS / Math.max(1, earthVisibleRadius(earthZoom) / EARTH_RADIUS);
    const wanted = new Set();
    earthTileQueue = [];
    for (const tile of visible) {
      wanted.add(tile.key);
      let entry = earthTiles.get(tile.key);
      if (!entry) {
        const pre = earthTilePrefetch.get(tile.key);
        if (pre && pre.state === 'ready' && pre.img) {
          // Idle-warmed child from the previous band: adopt the image.
          entry = { state: 'queued', geometry: null, mesh: null, material: null, texture: null, img: pre.img, lodLevel: tile.lodLevel || 0 };
          earthTiles.set(tile.key, entry);
          earthTilePrefetch.delete(tile.key);
        } else {
          try {
            entry = {
              state: 'queued', z: tile.z, x: tile.x, y: tile.y,
              geometry: buildEarthTileGeometry(tile.z, tile.x, tile.y, radius),
              mesh: null, material: null, texture: null, textureOwner: null,
              fallback: false,
              lodLevel: tile.lodLevel || 0,
            };
            earthTiles.set(tile.key, entry);
          } catch (e) {
            continue;
          }
        }
      }
      entry.z = tile.z; entry.x = tile.x; entry.y = tile.y;
      if (entry.state === 'error' && !(entry.retryAt > earthTileClock)) {
        // Back-off elapsed: re-queue (an ancestor fallback mesh, if any,
        // keeps covering the slot while it refetches).
        entry.state = entry.mesh ? 'fallback' : 'queued';
      }
      if (entry.state === 'ready') {
        entry.lodLevel = tile.lodLevel || 0;
        earthTilePrefetch.delete(tile.key); // prefetch/normal race leftover
      } else if (entry.state === 'queued' && !entry.mesh) {
        const ancestor = earthReadyAncestor(tile);
        if (ancestor) materializeEarthTileFallback(entry, tile, ancestor, radius);
      }
      entry.lastUse = time;
      entry.dist = tile.dist;
      if (entry.state === 'queued' || entry.state === 'fallback') {
        entry.lodLevel = tile.lodLevel || 0;
        if (entry.img) {
          // Warmed image: materialize now. On failure the entry is 'error'
          // (img cleared) and re-plans on the next band change, like every
          // other failed tile — pumping it would be a no-op.
          materializeEarthTile(entry, tile, radius);
        } else if (entry.budgetHeld && entry.heldBand === z) {
          // Parked under byte pressure: parent fallback (above) already
          // covers this slot, so skip the refetch until the band changes.
        } else {
          entry.budgetHeld = false;
          earthTileQueue.push({ z: tile.z, x: tile.x, y: tile.y, dist: tile.dist, key: tile.key, labels: tile.wantLabels !== false, lod: tile.lodLevel || 0 });
        }
      }
    }
    // Ancestors are created after children in the priority list. Revisit the
    // queued children now that every ready coarse tile is discoverable.
    for (const tile of visible) {
      const entry = earthTiles.get(tile.key);
      if (entry && entry.state === 'queued' && !entry.mesh && !entry.img) {
        const ancestor = earthReadyAncestor(tile);
        if (ancestor) materializeEarthTileFallback(entry, tile, ancestor, radius);
      }
    }
    // Evict everything outside the visible set (also drops stale zoom bands).
    retireEarthTiles((key) => !wanted.has(key));
    earthTileQueue.sort((a, b) => a.dist - b.dist || (b.lod - a.lod));
    pumpEarthTileQueue();
    // LRU with visual-importance tiebreak: stale first, then coarse/outlying
    // tiles — the zoomed center (fine, small dist) is always evicted last.
    const earthTileEvictOrder = (a, b) =>
      ((a[1].lastUse || 0) - (b[1].lastUse || 0)) ||
      ((b[1].lodLevel || 0) - (a[1].lodLevel || 0)) ||
      ((b[1].dist || 0) - (a[1].dist || 0));
    // Hard LRU cap across bands (safety net; the visible set already bounds us).
    if (earthTiles.size > EARTH_TILE_CACHE_MAX) {
      const entries = Array.from(earthTiles.entries()).sort(earthTileEvictOrder);
      while (earthTiles.size > EARTH_TILE_CACHE_MAX && entries.length > 0) {
        const [key, entry] = entries.shift();
        disposeEarthTile(entry);
        earthTiles.delete(key);
      }
    }
    // R4 byte budget: park LRU until unique GPU textures fit 128 MB. Parked
    // wanted slots keep their entry (fallback mesh where an ancestor is
    // ready, else the base globe) and skip refetch until the band changes —
    // no holes, no refetch churn. The counter only tracks owner textures;
    // shared fallback slots cost nothing extra.
    if (earthTileTextureBytes > EARTH_TILE_TEXTURE_BUDGET) {
      const entries = Array.from(earthTiles.entries()).sort(earthTileEvictOrder);
      while (earthTileTextureBytes > EARTH_TILE_TEXTURE_BUDGET && entries.length > 0) {
        const [key, entry] = entries.shift();
        if (!entry || !entry.texture) continue;
        if (wanted.has(key)) {
          entry.budgetHeld = true;
          entry.heldBand = z;
          if (entry.mesh && earthTileGroup) earthTileGroup.remove(entry.mesh);
          if (entry.material) entry.material.dispose();
          releaseEarthTileTexture(entry);
          entry.mesh = null;
          entry.material = null;
          entry.texture = null;
          entry.labelsTexture = null;
          entry.state = 'queued';
          entry.img = null;
          const parked = earthReadyAncestor(entry);
          if (parked) materializeEarthTileFallback(entry, entry, parked, radius);
        } else {
          disposeEarthTile(entry);
          earthTiles.delete(key);
        }
      }
      refreshEarthTileLoadRatio();
    }
  }

  // Z4 idle prefetch: once the band settles, warm the 4 children of the
  // center tile one level down in a side cache (never rendered, never
  // counted in the visible-set bound). The next zoom step adopts them with
  // zero new fetches. Runs only when the main queue is fully idle so map
  // interaction always wins the fetch budget; prefetch errors are silent
  // (they must never trip the §7.4 offline degrade).
  function maintainEarthTilePrefetch(z, center) {
    if (z >= 17 || earthZoomAnim || earthZoom !== earthZoomTarget ||
        !earthTileAvailable || !debugFlags.earthmap) return;
    const n = 1 << z;
    const tcx = Math.max(0, Math.min(n - 1, Math.floor(center.x)));
    const tcy = Math.max(0, Math.min(n - 1, Math.floor(center.y)));
    const cn = 1 << (z + 1);
    const wanted = new Set();
    for (let oy = 0; oy <= 1; oy++) {
      for (let ox = 0; ox <= 1; ox++) {
        const px = Math.max(0, Math.min(cn - 1, 2 * tcx + ox));
        const py = Math.max(0, Math.min(cn - 1, 2 * tcy + oy));
        wanted.add(earthTileKey(z + 1, px, py));
      }
    }
    for (const key of Array.from(earthTilePrefetch.keys())) {
      if (!wanted.has(key)) {
        earthTilePrefetch.delete(key);
        continue;
      }
      const stale = earthTiles.get(key);
      if (stale && stale.state === 'ready') earthTilePrefetch.delete(key);
    }
    if (earthTileQueue.length > 0 || earthTileInFlight > 0 || earthTileLoadRatio < 1) return;
    for (const key of wanted) {
      if (earthTilePrefetch.has(key)) continue; // loading or ready
      const parts = key.split('/').map(Number);
      const job = { z: parts[0], x: parts[1], y: parts[2], key };
      if (earthTileInFlight >= EARTH_TILE_FETCH_CONCURRENCY) break;
      const entry = { z: job.z, x: job.x, y: job.y, state: 'loading', img: null };
      const generation = earthTileGeneration;
      earthTilePrefetch.set(key, entry);
      earthTileInFlight += 1;
      loadEarthTilePair(job.z, job.x, job.y, (img) => {
        earthTileInFlight = Math.max(0, earthTileInFlight - 1);
        const current = earthTilePrefetch.get(key);
        if (current === entry && generation === earthTileGeneration && current.state === 'loading') {
          current.state = 'ready';
          current.img = img;
          current.readyAt = earthTileClock;
        }
        pumpEarthTileQueue();
      }, () => {
        earthTileInFlight = Math.max(0, earthTileInFlight - 1);
        if (earthTilePrefetch.get(key) === entry && generation === earthTileGeneration) earthTilePrefetch.delete(key);
        pumpEarthTileQueue();
      });
    }
  }

  // ─── Globe motion policy ────────────────────────────────────────────────
  // The globe is a *showpiece when idle, a stable instrument when used*:
  //   • It drifts (3°/s) only at orbit scale with nothing to read or touch.
  //   • It STANDS STILL while: dragging, coasting from a fling, hovering or
  //     selecting a zone (the target must not slip from under the laser while
  //     its preview loads/plays), a preview is open, a zoom is animating or
  //     zoomed in, or for EARTH_SPIN_IDLE_MS after any input (drag, stick,
  //     wheel, tap, zoom) so the user's last pose is respected.
  //   • Drift eases in over EARTH_SPIN_RAMP_MS and out over ~0.25 s — it never
  //     starts or stops with a jolt.
  //   • A release while moving flings the globe: velocity (sampled over the
  //     last ~120 ms) decays with a 0.55 s time constant.
  const EARTH_SPIN_RATE = Math.PI / 60;   // rad/s, idle drift
  const EARTH_SPIN_IDLE_MS = 4500;
  const EARTH_SPIN_RAMP_MS = 2000;
  const EARTH_FLING_TAU_MS = 550;
  const EARTH_FLING_MIN = 0.03;           // rad/s below which a fling is dropped
  const EARTH_FLING_MAX = 4.5;            // rad/s cap
  let earthSpinRate = 0;                  // eased drift rate (rad/s)
  let earthFrameClock = 0;                // last frame timestamp (ms)
  let earthLastInputAt = -1e9;            // frame-clock stamp of the last input
  let earthFling = { yaw: 0, pitch: 0 };  // coasting velocity (rad/s)
  let earthDragTrail = [];                // [{t, yaw, pitch}] recent drag poses
  let earthStickLast = -1;                // last stick-rotate timestamp (ms)
  let earthStickAxis = {};                // per hand: 'yaw' | 'pitch', locked until the stick centres

  function earthTouchInput() {
    earthLastInputAt = earthFrameClock;
    // The last input also cancels any stale fling from a previous gesture.
  }
  function earthNowMs() {
    try { return (typeof performance !== 'undefined' && performance.now) ? performance.now() : earthFrameClock; }
    catch (e) { return earthFrameClock; }
  }
  // Why the globe is (not) allowed to drift right now. Exposed for tests/HUD.
  function earthSpinHoldReason() {
    if (reducedMotion) return 'reduced-motion';
    if (earthDragging) return 'dragging';
    if (earthZoomAnim) return 'zoom-animating';
    if (earthZoomTarget > 1.02 || earthZoom > 1.02) return 'zoomed';
    if (Math.abs(earthFling.yaw) > EARTH_FLING_MIN || Math.abs(earthFling.pitch) > EARTH_FLING_MIN) return 'coasting';
    if (earthHoveredIndex >= 0) return 'hovering-zone';
    if (earthSelectedIndex >= 0) return 'zone-selected';
    if (earthPreviewLocationIndex >= 0 || earthPreviewItems.length > 0) return 'preview-open';
    if (earthFrameClock - earthLastInputAt < EARTH_SPIN_IDLE_MS) return 'recent-input';
    return '';
  }

  function advanceEarthSpin(time) {
    if (reducedMotion) { earthSpinRate = 0; earthFling = { yaw: 0, pitch: 0 }; return 0; }
    earthFrameClock = Number.isFinite(Number(time)) ? Number(time) : earthFrameClock;
    if (earthLastFrameTime < 0) {
      earthLastFrameTime = time;
      return 0;
    }
    const dt = Math.max(0, Math.min(100, time - earthLastFrameTime));
    earthLastFrameTime = time;
    const sec = dt / 1000;
    // 1) Fling coast (orbit scale only — a zoomed map must never slide away).
    let delta = 0;
    const flinging = !earthDragging && (earthFling.yaw !== 0 || earthFling.pitch !== 0);
    if (flinging) {
      if (earthZoomTarget > 1.02 || earthZoomAnim) {
        earthFling = { yaw: 0, pitch: 0 };
      } else {
        const decay = Math.exp(-dt / EARTH_FLING_TAU_MS);
        earthFling = { yaw: earthFling.yaw * decay, pitch: earthFling.pitch * decay };
        if (Math.abs(earthFling.yaw) < EARTH_FLING_MIN && Math.abs(earthFling.pitch) < EARTH_FLING_MIN) {
          earthFling = { yaw: 0, pitch: 0 };
        } else {
          // fling.pitch is a viewer-axis tilt rate (see endEarthDrag).
          rotateEarth(earthFling.yaw * sec, 0);
          if (earthFling.pitch) tiltEarthViewer(earthFling.pitch * sec);
          delta += earthFling.yaw * sec;
        }
      }
    }
    // 2) Idle drift with eased start/stop.
    const hold = earthSpinHoldReason();
    if (hold) {
      earthSpinRate *= Math.exp(-dt / 250);
      if (earthSpinRate < 1e-5) earthSpinRate = 0;
    } else {
      earthSpinRate = Math.min(EARTH_SPIN_RATE, earthSpinRate + EARTH_SPIN_RATE * (dt / EARTH_SPIN_RAMP_MS));
    }
    if (earthSpinRate > 0 && !earthDragging) {
      const d = earthSpinRate * sec;
      rotateEarth(d, 0);
      delta += d;
    }
    return delta;
  }

  // The 64×64 reticle dot in the accent colour (repainted on a mode switch).
  function paintReticle(rx) {
    rx.clearRect(0, 0, 64, 64);
    const rg = rx.createRadialGradient(32, 32, 2, 32, 32, 30);
    rg.addColorStop(0, '#ffffff');
    const reticleHex = echoHex('accent', '#c2250e');
    const reticleRgb = [1, 3, 5].map((i) => parseInt(reticleHex.slice(i, i + 2), 16)).join(',');
    rg.addColorStop(0.25, reticleHex);
    rg.addColorStop(0.6, 'rgba(' + reticleRgb + ',0.55)');
    rg.addColorStop(1, 'rgba(' + reticleRgb + ',0)');
    rx.fillStyle = rg;
    rx.fillRect(0, 0, 64, 64);
    rx.strokeStyle = reticleHex;
    rx.lineWidth = 3;
    rx.beginPath();
    rx.arc(32, 32, 20, 0, Math.PI * 2);
    rx.stroke();
    rx.fillStyle = '#ffffff';
    rx.beginPath();
    rx.arc(32, 32, 5, 0, Math.PI * 2);
    rx.fill();
  }

  // ─── Three.js Scene Setup ───────────────────────────────────────────
  function initThreeScene(canvas, context) {
    ensureThree();
    if (!THREE) return null;

    // The page's mode first, so nothing below paints or clears in the wrong one.
    applyVRTheme(readPageTheme());
    applyVRLang(readPageLang());
    // A Chinese, Japanese or Korean face arrives after the first paint: paint again then.
    if (!langFontsListening && typeof document !== 'undefined' && document.fonts &&
        typeof document.fonts.addEventListener === 'function') {
      langFontsListening = true;
      try { document.fonts.addEventListener('loadingdone', () => markCanvasesDirty()); } catch (e) {}
    }
    if (!themeObserver && typeof MutationObserver === 'function' &&
        typeof document !== 'undefined' && document.documentElement) {
      try {
        // One observer for both page switches: data-theme (day / night) and lang.
        themeObserver = new MutationObserver((records) => {
          const names = Array.isArray(records) ? records.map((r) => r && r.attributeName).filter(Boolean) : [];
          if (!names.length || names.includes('data-theme')) applyVRTheme(readPageTheme());
          if (names.includes('lang')) applyVRLang(readPageLang());
        });
        themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'lang'] });
      } catch (e) { themeObserver = null; }
    }
    if (!fontGateStarted) {
      fontGateStarted = true;
      const ui = getUICanvas();
      const onFonts = () => { fontsSettled = true; markCanvasesDirty(); };
      const fontSet = typeof document !== 'undefined' ? document.fonts : undefined;
      if (ui && typeof ui.waitForFonts === 'function') ui.waitForFonts(fontSet, 3000, onFonts);
      else onFonts();
    }

    if (context) {
      glContext = context;
    }

    if (!vrProxyCanvas && typeof document !== 'undefined') {
      vrProxyCanvas = document.createElement('canvas');
      vrProxyCanvas.width = debugFlags.texCap;
      vrProxyCanvas.height = debugFlags.texCap;
      vrProxyCtx = vrProxyCanvas.getContext('2d');
    }

    if (!renderer) {
      // v8.17: the renderer follows the full/minimal stack like the session
      // (the v8.15 session-only split flashed; the proven-clean xrminimal run
      // had antialias/alpha off). ?xrfull=1 restores legacy AA-on.
      const fullStack = useFullStack();
      const opts = fullStack
        ? { canvas, alpha: true, antialias: true, powerPreference: 'high-performance' }
        : { canvas, alpha: false, antialias: previewHiFi, powerPreference: 'high-performance' };
      lastRendererOpts = { alpha: !!opts.alpha, antialias: !!opts.antialias };
      if (context) opts.context = context;
      renderer = new THREE.WebGLRenderer(opts);
      if (!glContext && renderer.getContext) {
        try { glContext = renderer.getContext(); } catch (e) {}
      }
      renderer.setPixelRatio(typeof window !== 'undefined' ? Math.max(1, Math.min(2, window.devicePixelRatio || 1)) : 1);
      updatePreviewSize(canvas);
      if (renderer.xr) renderer.xr.enabled = true;
      try {
        if (renderer.setClearColor) renderer.setClearColor(parseInt(worldClearHex().slice(1), 16), 1);
      } catch (e) {}
    }

    if (!scene) {
      scene = new THREE.Scene();
      try {
        scene.background = new THREE.Color(parseInt(worldClearHex().slice(1), 16));
      } catch (e) {}
    }

    if (!camera) {
      const aspect = (canvas.clientWidth || 960) / Math.max(1, canvas.clientHeight || 540);
      camera = new THREE.PerspectiveCamera(70, aspect, 0.1, 100);
      camera.position.set(0, 1.6, 0);
    }

    // Video Screen Mesh
    if (!videoTexture && vrProxyCanvas) {
      videoTexture = applyLinearSampling(new THREE.CanvasTexture(vrProxyCanvas));
      try { if (THREE.SRGBColorSpace !== undefined) videoTexture.colorSpace = THREE.SRGBColorSpace; } catch (e) {}
    }
    if (!screenMesh) {
      ensureScreenQuat();
      const screenGeo = createScreenGeometry(curvatureMode, screenAspect);
      const screenMat = new THREE.MeshBasicMaterial({
        map: videoTexture,
        side: THREE.DoubleSide,
      });
      screenMesh = new THREE.Mesh(screenGeo, screenMat);
      scene.add(screenMesh);
      commitScreenTransform();
    }

    // Ambilight Glow — radial-falloff quad slightly larger than the screen
    // (upstream: 1.34x, same curvature, additive, exp falloff). The old flat
    // solid-color square showed a hard border behind the reels; the alphaMap
    // gradient removes the edge entirely.
    if (typeof document !== 'undefined' && !glowAlphaTexture && THREE) {
      try {
        const glowAlphaCanvas = document.createElement('canvas');
        glowAlphaCanvas.width = 256;
        glowAlphaCanvas.height = 256;
        const gtx = glowAlphaCanvas.getContext('2d');
        if (gtx) {
          const grad = gtx.createRadialGradient(128, 128, 8, 128, 128, 128);
          grad.addColorStop(0, '#ffffff');
          grad.addColorStop(0.45, '#b0b0b0');
          grad.addColorStop(0.75, '#404040');
          grad.addColorStop(1, '#000000');
          gtx.fillStyle = grad;
          gtx.fillRect(0, 0, 256, 256);
          glowAlphaTexture = applyLinearSampling(new THREE.CanvasTexture(glowAlphaCanvas));
        }
      } catch (e) {
        glowAlphaTexture = null;
      }
    }
    if (!glowProbeCanvas && typeof document !== 'undefined') {
      try {
        glowProbeCanvas = document.createElement('canvas');
        glowProbeCanvas.width = 8;
        glowProbeCanvas.height = 8;
        // v8.11: willReadFrequently forces a software-backed canvas, so the
        // 120ms ambilight getImageData can no longer flush/sync the GPU
        // command queue inside the XR frame loop (black-flash suspect, §3.6).
        glowProbeCtx = glowProbeCanvas.getContext('2d', { willReadFrequently: true });
      } catch (e) {
        glowProbeCanvas = null;
        glowProbeCtx = null;
      }
    }
    // ?glow=0 skips the ambient glow entirely (fill-rate bisection).
    if (!ambilightMesh && debugFlags.glow) {
      const glowGeo = createScreenGeometry(curvatureMode, screenAspect, 2.4 * 1.34, 24, 24) ||
        new THREE.PlaneGeometry(3.2, 3.2);
      const glowMat = new THREE.MeshBasicMaterial({
        color: new THREE.Color(glowColor[0], glowColor[1], glowColor[2]),
        transparent: true,
        opacity: 0.85,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        side: THREE.DoubleSide,
      });
      if (glowAlphaTexture) glowMat.alphaMap = glowAlphaTexture;
      ambilightMesh = new THREE.Mesh(glowGeo, glowMat);
      scene.add(ambilightMesh);
      commitScreenTransform();
    }

    // In-screen popup comment overlay mesh (upstream overlay quad): shares
    // the screen pose/scale, drawn transparently just above the video.
    // ?overlay=0 skips it entirely (pre-overlay builds).
    const uiOverlay = getUICanvas();
    if (!overlayCanvas && typeof document !== 'undefined' && debugFlags.overlay) {
      overlayCanvas = document.createElement('canvas');
      overlayCanvas.width = uiOverlay ? uiOverlay.OVERLAY_W : 1024;
      overlayCanvas.height = uiOverlay ? uiOverlay.OVERLAY_H : 1024;
      overlayCtx = overlayCanvas.getContext('2d');
    }
    if (!overlayTexture && overlayCanvas && debugFlags.overlay) {
      overlayTexture = applyPanelSampling(new THREE.CanvasTexture(overlayCanvas));
      try { if (THREE.SRGBColorSpace !== undefined) overlayTexture.colorSpace = THREE.SRGBColorSpace; } catch (e) {}
    }
    if (!overlayMesh && overlayTexture && debugFlags.overlay) {
      const ovGeo = createOverlayGeometry();
      const ovMat = new THREE.MeshBasicMaterial({
        map: overlayTexture,
        transparent: true,
        // Legacy painter's order: UI quads always paint over the video
        // screen regardless of geometry (v5.2 drew with DEPTH_TEST off).
        depthTest: false,
        depthWrite: false,
        side: THREE.DoubleSide,
      });
      overlayMesh = new THREE.Mesh(ovGeo, ovMat);
      overlayMesh.renderOrder = 2;
      overlayMesh.visible = false;
      scene.add(overlayMesh);
      commitScreenTransform();
    }

    // Controls Dock Mesh
    const ui = getUICanvas();
    if (!controlsCanvas && typeof document !== 'undefined') {
      controlsLogicalW = ui ? ui.CONTROLS_W : 1024;
      controlsLogicalH = ui ? ui.CONTROLS_H : 384;
      ({ canvas: controlsCanvas, ctx: controlsCtx } = createPanelCanvas(controlsLogicalW, controlsLogicalH));
    }
    if (!controlsTexture && controlsCanvas) {
      controlsTexture = applyEarthTileSampling(new THREE.CanvasTexture(controlsCanvas));
      try { if (THREE.SRGBColorSpace !== undefined) controlsTexture.colorSpace = THREE.SRGBColorSpace; } catch (e) {}
    }
    if (!controlsMesh && controlsTexture) {
      const ctrlGeo = new THREE.PlaneGeometry(1.6, 0.6);
      const ctrlMat = new THREE.MeshBasicMaterial({
        map: controlsTexture,
        transparent: true,
        // Legacy painter's order (v5.2 drew with DEPTH_TEST off): the dock
        // always paints over the video screen (renderOrder ladder below).
        depthTest: false,
        side: THREE.DoubleSide,
      });
      controlsMesh = new THREE.Mesh(ctrlGeo, ctrlMat);
      controlsMesh.renderOrder = 3;
      controlsMesh.visible = controlsVisible;
      scene.add(controlsMesh);
      layoutControlsDock();
    }

    // Comments Panel Mesh
    if (!commentsCanvas && typeof document !== 'undefined') {
      ({ canvas: commentsCanvas, ctx: commentsCtx } = createPanelCanvas(
        ui ? ui.CPANEL_W : 560, ui ? ui.CPANEL_H : 920));
    }
    if (!commentsTexture && commentsCanvas) {
      commentsTexture = applyEarthTileSampling(new THREE.CanvasTexture(commentsCanvas));
      try { if (THREE.SRGBColorSpace !== undefined) commentsTexture.colorSpace = THREE.SRGBColorSpace; } catch (e) {}
    }
    if (!commentsMesh && commentsTexture) {
      const cpGeo = new THREE.PlaneGeometry(1.05, 1.28);
      const cpMat = new THREE.MeshBasicMaterial({
        map: commentsTexture,
        transparent: true,
        // Legacy painter's order: the panel always paints over the video.
        depthTest: false,
        side: THREE.DoubleSide,
      });
      commentsMesh = new THREE.Mesh(cpGeo, cpMat);
      commentsMesh.renderOrder = 4;
      commentsMesh.visible = false;
      scene.add(commentsMesh);
      layoutCommentsPanel(getHeadPosition());
    }
    createShellMeshes();

    // Controller guide mesh (upstream guide panel, RIGHT of the player).
    // ?guide=0 skips it entirely.
    if (!guideCanvas && typeof document !== 'undefined' && debugFlags.guide) {
      ({ canvas: guideCanvas, ctx: guideCtx } = createPanelCanvas(
        uiOverlay ? uiOverlay.GUIDE_W : 440, uiOverlay ? uiOverlay.GUIDE_H : 1124));
    }
    if (!guideTexture && guideCanvas && debugFlags.guide) {
      guideTexture = applyEarthTileSampling(new THREE.CanvasTexture(guideCanvas));
      try { if (THREE.SRGBColorSpace !== undefined) guideTexture.colorSpace = THREE.SRGBColorSpace; } catch (e) {}
    }
    if (!guideMesh && guideTexture && debugFlags.guide) {
      const aspect = ui ? (ui.GUIDE_H / ui.GUIDE_W) : (1124 / 440);
      const gGeo = new THREE.PlaneGeometry(1, aspect);
      const gMat = new THREE.MeshBasicMaterial({
        map: guideTexture,
        transparent: true,
        // Legacy painter's order: the guide always paints over the video.
        depthTest: false,
        side: THREE.DoubleSide,
      });
      guideMesh = new THREE.Mesh(gGeo, gMat);
      guideMesh.renderOrder = 4;
      guideMesh.visible = false;
      scene.add(guideMesh);
      if (fontsSettled && guideCtx && ui && typeof ui.renderGuideCanvas === 'function') {
        try {
          ui.renderGuideCanvas(guideCtx);
          guideTexture.needsUpdate = true;
          vrGuideUploaded = true;
        } catch (e) {}
      }
      layoutGuidePanel(getHeadPosition());
    }

    // Laser pointer + reticle (all-red, upstream drawLaserPointer look:
    // thin line from the ray origin plus a billboarded dot at the hit).
    if (!laserPositions) {
      try {
        laserPositions = new Float32Array(6);
      } catch (e) {
        laserPositions = null;
      }
    }
    if (!laserLine && laserPositions && THREE) {
      const laserGeo = new THREE.BufferGeometry();
      laserGeo.setAttribute('position', new THREE.BufferAttribute(laserPositions, 3));
      const laserMat = new THREE.LineBasicMaterial({
        color: parseInt(echoHex('accent', '#c2250e').slice(1), 16),
        transparent: true,
        opacity: 0.8,
        // Legacy parity: the beam always paints over the scene (v5.2 drew
        // the laser last with DEPTH_TEST off).
        depthTest: false,
        depthWrite: false,
      });
      laserLine = new THREE.Line(laserGeo, laserMat);
      laserLine.frustumCulled = false;
      laserLine.renderOrder = 999;
      laserLine.visible = false;
      scene.add(laserLine);
    }
    if (!reticleTexture && typeof document !== 'undefined' && THREE) {
      try {
        const rc = document.createElement('canvas');
        rc.width = 64;
        rc.height = 64;
        const rx = rc.getContext('2d');
        if (rx) {
          paintReticle(rx);
          reticleTexture = applyLinearSampling(new THREE.CanvasTexture(rc));
        }
      } catch (e) {
        reticleTexture = null;
      }
    }
    if (!reticleMesh && reticleTexture) {
      const reticleMat = new THREE.MeshBasicMaterial({
        map: reticleTexture,
        transparent: true,
        opacity: 0.9,
        // Never depth-clipped: with the pullback above, oblique hits on the
        // curved screen can't bury half the dot (the reported half circle).
        depthTest: false,
        depthWrite: false,
        side: THREE.DoubleSide,
      });
      reticleMesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), reticleMat);
      reticleMesh.renderOrder = 1000;
      reticleMesh.visible = false;
      scene.add(reticleMesh);
    }

    buildWorld();
    applyWorldMode();
    applyWorldDim();

    // Earth Subsystem — textured holographic globe (upstream visual parity):
    // dark equirect base map + painted heat zones, 3D pulsing pins at exact
    // location vectors, atmospheric rim, label + hover-preview billboards.
    if (!earthMapCanvas && typeof document !== 'undefined') {
      try {
        earthMapCanvas = document.createElement('canvas');
        earthMapCanvas.width = EARTH_MAP_W;
        earthMapCanvas.height = EARTH_MAP_H;
        earthMapCtx = earthMapCanvas.getContext('2d');
      } catch (e) {
        earthMapCanvas = null;
        earthMapCtx = null;
      }
    }
    if (!earthMapTexture && earthMapCanvas && THREE) {
      earthMapTexture = configureEarthMapTexture(new THREE.CanvasTexture(earthMapCanvas));
      earthMapDirty = true;
    }
    // Kick off the Natural Earth photo re-style (async; fallback paints now).
    loadEarthBasePhoto();
    if (!earthGroup) {
      earthGroup = new THREE.Group();
      earthGroup.position.set(earthCenter.x, earthCenter.y, earthCenter.z);

      // Legacy full-globe geometry is retained at S=1. Zoomed views switch to
      // inverse-mapped rendered-space tessellation in updateEarthBaseGeometry.
      const earthGlobe = createEarthGlobe(EARTH_RADIUS, 48, 32, earthMapTexture);
      earthMesh = earthGlobe.mesh;
      earthLegacyGeometry = earthMesh.geometry;
      earthAtmosphereMesh = earthGlobe.rim;
      earthGroup.add(earthMesh);

      earthPinsGroup = new THREE.Group();
      earthPinsGroup.frustumCulled = false;
      earthMesh.add(earthPinsGroup);
      rebuildEarthPins();

      // Z2 tile layer: child of the mesh so patches inherit the geographic
      // frame (same convention as pins/hit-test) plus the group's zoom scale.
      earthTileGroup = new THREE.Group();
      // NOTE: do NOT set renderOrder on this THREE.Group. Group.renderOrder is a
      // *group sort order* that outranks every child's own renderOrder, so a value
      // here drew the whole tile layer AFTER the scene-rooted HUD (label, preview
      // card) and buried them under the map at any zoom with tiles.
      // Tile meshes carry their own renderOrder (1 coarse / 2 fine).
      earthTileGroup.frustumCulled = false;
      earthMesh.add(earthTileGroup);
      earthTileZ = -1;
      earthTileCenterKey = '';

      // Z3 heat overlay: additive sprites that stay visible over the tiles.
      earthHeatGroup = new THREE.Group();
      earthHeatGroup.visible = false;
      earthHeatGroup.frustumCulled = false;
      earthMesh.add(earthHeatGroup);
      rebuildEarthHeatSprites();

      // NOTE: no platform deck under the globe. An early port added a dark
      // truncated cone here, but in-headset it read as a panel slicing the
      // earth into a hemisphere, so it was removed per owner request. The
      // globe floats free against the starfield.

      if (!earthLabelCanvas && typeof document !== 'undefined') {
        try {
          earthLabelCanvas = document.createElement('canvas');
          earthLabelCanvas.width = EARTH_LABEL_LOGICAL_W * 2; // 2× the logical layout (crisp in-headset)
          earthLabelCanvas.height = EARTH_LABEL_LOGICAL_H * 2;
          earthLabelCtx = earthLabelCanvas.getContext('2d');
        } catch (e) {
          earthLabelCanvas = null;
          earthLabelCtx = null;
        }
      }
      if (!earthLabelTexture && earthLabelCanvas && THREE) {
        earthLabelTexture = applyLinearSampling(new THREE.CanvasTexture(earthLabelCanvas));
        try { if (THREE.SRGBColorSpace !== undefined) earthLabelTexture.colorSpace = THREE.SRGBColorSpace; } catch (e) {}
      }
      if (!earthLabelMesh && earthLabelTexture) {
        const labelMat = new THREE.MeshBasicMaterial({
          map: earthLabelTexture,
          transparent: true,
          depthWrite: false,
          depthTest: false,
          side: THREE.DoubleSide,
        });
        earthLabelMesh = new THREE.Mesh(new THREE.PlaneGeometry(EARTH_LABEL_HALF_W * 2, EARTH_LABEL_HALF_H * 2), labelMat);
        earthLabelMesh.renderOrder = 100;
        // Scene-rooted (Z1): the zoomed globe group scales/moves, while the
        // label must stay a fixed world-size billboard. updateEarthDressing
        // stations it every frame (legacy spot at globe scale).
        earthLabelMesh.position.set(earthCenter.x, earthCenter.y + EARTH_RADIUS + 0.28, earthCenter.z);
        scene.add(earthLabelMesh);
        lastEarthLabelKey = '';
      }

      if (!earthPreviewCanvas && typeof document !== 'undefined') {
        try {
          // 512×716 keeps the 0.5 × 0.7 m billboard texel-square (no stretch).
          ({ canvas: earthPreviewCanvas, ctx: earthPreviewCtx } = createPanelCanvas(512, 716));
        } catch (e) {
          earthPreviewCanvas = null;
          earthPreviewCtx = null;
        }
      }
      if (!earthPreviewTexture && earthPreviewCanvas && THREE) {
        earthPreviewTexture = applyEarthTileSampling(new THREE.CanvasTexture(earthPreviewCanvas));
        try { if (THREE.SRGBColorSpace !== undefined) earthPreviewTexture.colorSpace = THREE.SRGBColorSpace; } catch (e) {}
      }
      if (!earthPreviewMesh && earthPreviewTexture) {
        const pvMat = new THREE.MeshBasicMaterial({
          map: earthPreviewTexture,
          transparent: true,
          depthWrite: false,
          depthTest: false,
          side: THREE.DoubleSide,
        });
        earthPreviewMesh = new THREE.Mesh(new THREE.PlaneGeometry(0.5, 0.7), pvMat);
        earthPreviewMesh.renderOrder = 100;
        // Scene-rooted like the label (Z1 zoom safety); updateEarthDressing
        // re-stations it per frame.
        earthPreviewMesh.position.set(earthCenter.x + 0.94, earthCenter.y + 0.17, earthCenter.z);
        earthPreviewMesh.visible = false;
        scene.add(earthPreviewMesh);
      }

      earthGroup.visible = (sceneMode === 'earth');
      scene.add(earthGroup);
      earthResourcesReady = true;
    }
    buildGroundGlobe();

    applySceneVisibility();
    return renderer;
  }

  // ─── Texture Blitting ───────────────────────────────────────────────
  // Uploads go through THREE.CanvasTexture (vrProxyCanvas → videoTexture).
  // The old raw-WebGL build called gl.texImage2D directly; doing that here
  // with hand-rolled args would corrupt Three's GL state tracking, so the
  // raw calls were removed. Uploads are gated (new frame / new visual /
  // time moved) instead of re-uploading 16 MiB every tick.
  // `lastUploadedSource` mirrors the upload for the Node test harness,
  // which previously spied on mock gl.texImage2D.
  let lastUploadedSource = null;
  let pendingClearedFor = '';
  // v8.10 first-frame hold: monotonic start of the current fresh (just-
  // switched) video visual. 0 when no fresh visual is pending.
  let freshVisualSince = 0;
  // Max time to hold the previous frame waiting for clean first frames
  // before showing whatever the decoder has (safety valve on slow tunnels).
  const FRESH_VISUAL_MAX_HOLD_MS = 2500;
  // fix26: in-VR loading / error state of the active video reel, drawn on the
  // overlay over the screen. A reel whose element reports a media error turns
  // 'failed' once it has waited FRESH_VISUAL_MAX_HOLD_MS; a reel that is not
  // ready yet, or stalls mid-play, shows 'loading' after LOAD_SPINNER_DELAY_MS.
  const LOAD_SPINNER_DELAY_MS = 500;
  let loadWaitSince = -1;
  let loadWaitEl = null;
  let loadWaitReel = '';
  function reelLoadState(source) {
    if (!source || source.kind !== 'video' || !source.element) {
      loadWaitSince = -1;
      return '';
    }
    const el = source.element;
    trackStalls(el);
    // Each reel waits from its own start: another reel (or another source on
    // the same element) must not inherit a failed reel's wait.
    const reel = String(source.version || '');
    if (el !== loadWaitEl || reel !== loadWaitReel) loadWaitSince = -1;
    loadWaitEl = el;
    loadWaitReel = reel;
    const failed = !!el.error || el.networkState === 3; // NETWORK_NO_SOURCE
    if (!failed && source.ready !== false && stallStart < 0) {
      loadWaitSince = -1;
      return '';
    }
    const now = nowMs();
    if (loadWaitSince < 0) loadWaitSince = now;
    const waited = now - loadWaitSince;
    if (failed) return waited >= FRESH_VISUAL_MAX_HOLD_MS ? 'failed' : 'loading';
    return waited >= LOAD_SPINNER_DELAY_MS ? 'loading' : '';
  }

  // fix26: SKIP / RETRY on the couldn't-load overlay; anything else is a
  // pop-up comment id and opens the comments panel at it.
  function handleOverlayHit(id) {
    if (id === 'load:skip') {
      loadWaitSince = -1;
      if (callbacks.onNext) callbacks.onNext();
    } else if (id === 'load:retry') {
      const el = getVisualSource().element;
      loadWaitSince = -1;
      try { if (el && el.load) el.load(); } catch (e) {}
      try {
        const p = el && el.play ? el.play() : null;
        if (p && p.catch) p.catch(() => {});
      } catch (e) {}
    } else {
      openCommentsPanelToComment(id);
    }
  }

  function nowMs() {
    try {
      if (typeof performance !== 'undefined' && performance.now) return performance.now();
    } catch (e) {}
    try {
      if (typeof Date !== 'undefined' && Date.now) return Date.now();
    } catch (e) {}
    return 0;
  }
  // v8.9 hold-last-frame: once a visual has displayed, reel switches keep
  // showing it until the new source is ready (no black-clear flash mid-
  // playlist). Clears happen only with nothing displayed yet (session start).
  let hasDisplayedVisual = false;

  function visualSourceSignature(source) {
    return String(source.kind || '') + '|' + String(source.version || '');
  }

  // 'sbsd' (prototype): colour in the left half, nearness as grey in the
  // right half; both eyes sample the colour half, shifted by that depth.
  function normalizeStereoLayout(layout) {
    return layout === 'sbs' || layout === 'tb' || layout === 'sbsd' ? layout : 'mono';
  }

  // Layout of a visual source: the per-source field wins (it follows the
  // element), else the host's setSourceStereo value. Static cards are mono.
  function sourceStereoLayout(source) {
    if (!source || source.kind === 'static-card') return 'mono';
    if (source.stereo !== undefined && source.stereo !== null) return normalizeStereoLayout(source.stereo);
    return sourceStereo;
  }

  // UV window of each eye inside a stereo frame (CanvasTexture flipY: v=1 is
  // the top row, so the top-bottom left eye sits at offset y = 0.5). Eye
  // order 'rl' (VRLens labels) has the left eye in the right / bottom half.
  function stereoEyeUv(layout, eyeOrder = 'lr') {
    let uv = { repeat: [0.5, 1], L: [0, 0], R: [0.5, 0] };
    if (layout === 'tb') uv = { repeat: [1, 0.5], L: [0, 0.5], R: [0, 0] };
    if (layout === 'sbsd') uv = { repeat: [0.5, 1], L: [0, 0], R: [0, 0] };
    return eyeOrder === 'rl' ? { repeat: uv.repeat, L: uv.R, R: uv.L } : uv;
  }

  function releaseEyeTextures() {
    if (!eyeTextures) return;
    try { eyeTextures.L.dispose(); } catch (e) {}
    try { eyeTextures.R.dispose(); } catch (e) {}
    eyeTextures = null;
  }

  // Two views of one texture: the clones share its Source, so a frame is
  // uploaded once and each eye samples its own half.
  function ensureEyeTextures(base, layout) {
    if (!base || layout === 'mono') return null;
    const eyeOrder = sourceEyeOrder;
    if (eyeTextures && eyeTextures.base === base && eyeTextures.layout === layout &&
      eyeTextures.eyeOrder === eyeOrder) return eyeTextures;
    releaseEyeTextures();
    const uv = stereoEyeUv(layout, eyeOrder);
    const make = (offset) => {
      const tex = base.clone();
      tex.repeat.set(uv.repeat[0], uv.repeat[1]);
      tex.offset.set(offset[0], offset[1]);
      tex.needsUpdate = true;
      return tex;
    };
    eyeTextures = { base, layout, eyeOrder, L: make(uv.L), R: make(uv.R) };
    return eyeTextures;
  }

  // The renderer re-uploads a texture only when that texture's own version
  // moves; bumping the shared base leaves the clones (the maps the screen and
  // eye meshes actually sample) on their first frame. Mirror every upload.
  function markEyeTexturesUploaded(base) {
    if (!eyeTextures || eyeTextures.base !== base) return;
    if (videoUploadMode === 'respec') {
      try { eyeTextures.L.dispose(); } catch (e) {}
      try { eyeTextures.R.dispose(); } catch (e) {}
    }
    eyeTextures.L.needsUpdate = true;
    eyeTextures.R.needsUpdate = true;
  }

  function evenRound(v) {
    return Math.max(2, 2 * Math.round(v / 2));
  }

  // Proxy [w, h] for an aspect: the short side at cap, the long side at most
  // VR_PROXY_LONG_MAX. A 1:1 source keeps cap x cap.
  function proxySizeFor(aspect, cap) {
    const a = Number(aspect) > 0 ? Number(aspect) : 1;
    const k = Math.min(cap, VR_PROXY_LONG_MAX / Math.max(a, 1 / a));
    return a >= 1 ? [evenRound(k * a), evenRound(k)] : [evenRound(k), evenRound(k / a)];
  }

  function readMaxTextureSize() {
    if (!maxTextureSize && renderer) {
      try {
        const gl = renderer.getContext();
        maxTextureSize = Number(gl.getParameter(gl.MAX_TEXTURE_SIZE)) || 0;
      } catch (e) {}
    }
    return maxTextureSize;
  }

  // [w, h] a still of w x h is kept at: its own shape, scaled down only, to
  // VR_STILL_LONG_MAX (or MAX_TEXTURE_SIZE) on the long side and
  // VR_STILL_MAX_PIXELS in all. A scaled size is even both ways, so an SBS
  // or TB eye split lands on a pixel edge. The host scales bitmaps with it.
  function stillTextureSize(w, h) {
    w = Number(w) || 0;
    h = Number(h) || 0;
    if (!(w > 0 && h > 0)) return null;
    const long = Math.min(VR_STILL_LONG_MAX, readMaxTextureSize() || VR_STILL_LONG_MAX);
    const k = Math.min(1, long / Math.max(w, h), Math.sqrt(VR_STILL_MAX_PIXELS / (w * h)));
    if (k >= 1) return [w, h];
    // The 1e-3 absorbs float error (11904 * 8192 / 11904 = 8191.999...).
    const even = (x) => Math.max(2, 2 * Math.floor((x + 1e-3) / 2));
    return [even(w * k), even(h * k)];
  }

  // Stereo frame [w, h]: two eyes of the source eye aspect. A frame longer
  // than the GPU's MAX_TEXTURE_SIZE scales both eyes down uniformly.
  function stereoProxySize(layout, aspect = 1) {
    const eye = debugFlags.stereoEye || VR_STEREO_EYE_CAP;
    let [ew, eh] = proxySizeFor(aspect, eye);
    const max = readMaxTextureSize();
    const long = layout === 'tb' ? Math.max(ew, eh * 2) : Math.max(ew * 2, eh);
    if (max && long > max) {
      ew = Math.max(2, 2 * Math.floor(ew * max / long / 2));
      eh = Math.max(2, 2 * Math.floor(eh * max / long / 2));
    }
    return layout === 'tb' ? [ew, eh * 2] : [ew * 2, eh];
  }

  // One stereo proxy canvas + texture, reshaped (and the GPU texture
  // recreated) only when the layout or the frame size changes.
  function ensureStereoProxy(layout, aspect = 1, fixedSize = null) {
    if (layout === 'mono' || typeof document === 'undefined' || !THREE) return null;
    const size = fixedSize || stereoProxySize(layout, aspect);
    const key = layout + ':' + size[0] + 'x' + size[1];
    if (stereoTexture && stereoCanvasLayout === key) return stereoTexture;
    if (!stereoCanvas) {
      stereoCanvas = document.createElement('canvas');
      stereoCtx = stereoCanvas.getContext('2d', { alpha: false });
    }
    stereoCanvas.width = size[0];
    stereoCanvas.height = size[1];
    if (stereoTexture) {
      if (eyeTextures && eyeTextures.base === stereoTexture) releaseEyeTextures();
      try { stereoTexture.dispose(); } catch (e) {}
    }
    stereoTexture = applyLinearSampling(new THREE.CanvasTexture(stereoCanvas));
    try { if (THREE.SRGBColorSpace !== undefined) stereoTexture.colorSpace = THREE.SRGBColorSpace; } catch (e) {}
    stereoCanvasLayout = key;
    return stereoTexture;
  }

  function releaseStereoTextures() {
    releaseEyeTextures();
    if (stereoTexture) { try { stereoTexture.dispose(); } catch (e) {} }
    stereoTexture = null;
    stereoCanvasLayout = '';
    stereoCanvas = null;
    stereoCtx = null;
    textureStereo = 'mono';
    eyeMeshL = null;
    eyeMeshR = null;
  }

  function ensureEyeMeshes() {
    if (!screenMesh || !THREE) return;
    if (eyeMeshL && eyeMeshL.parent === screenMesh) return;
    const make = (layer) => {
      const mesh = new THREE.Mesh(screenMesh.geometry, new THREE.MeshBasicMaterial({ side: THREE.DoubleSide }));
      // 'sbsd': look the colour up where the depth says this eye sees it. Far
      // content moves apart between the eyes, the nearest stays on the
      // screen plane (spatial_worker.py MAX_SHIFT with POP_OUT 0, split
      // between the eyes). Three refinements settle the lookup at depth edges.
      const shift = { value: 0 };
      const eyeSign = layer === 1 ? -1 : 1;
      mesh.onBeforeRender = function () {
        // Half the parallax per eye, in a UV space where an eye is half the texture.
        // MAX_SHIFT is a fraction of the eye width: a landscape eye scales it
        // down so the parallax stays the same physical size.
        shift.value = textureStereo === 'sbsd'
          ? eyeSign * 0.25 * DEPTH_WARP_MAX_SHIFT * depthWarpStrength / Math.max(1, screenAspect)
          : 0;
      };
      mesh.material.onBeforeCompile = function (shader) {
        shader.uniforms.uDepthShift = shift;
        shader.fragmentShader = 'uniform float uDepthShift;\n' + shader.fragmentShader.replace('#include <map_fragment>', `
          #ifdef USE_MAP
            vec2 warpUv = vMapUv;
            if ( uDepthShift != 0.0 ) {
              float sx = vMapUv.x;
              for ( int i = 0; i < 3; i ++ ) {
                float near = texture2D( map, vec2( clamp( sx, 0.001, 0.499 ) + 0.5, vMapUv.y ) ).g;
                #ifndef DECODE_VIDEO_TEXTURE
                  near = sRGBTransferOETF( vec4( near ) ).g;
                #endif
                sx = vMapUv.x - uDepthShift * ( 1.0 - near );
              }
              warpUv.x = clamp( sx, 0.001, 0.499 );
            }
            vec4 sampledDiffuseColor = texture2D( map, warpUv );
            #ifdef DECODE_VIDEO_TEXTURE
              sampledDiffuseColor = sRGBTransferEOTF( sampledDiffuseColor );
            #endif
            diffuseColor *= sampledDiffuseColor;
          #endif`);
      };
      mesh.layers.set(layer);
      mesh.visible = false;
      mesh.renderOrder = screenMesh.renderOrder || 0;
      // Clicks hit the parent screen (layer 0); eye meshes never raycast.
      mesh.raycast = function () {};
      screenMesh.add(mesh);
      return mesh;
    };
    eyeMeshL = make(1);
    eyeMeshR = make(2);
  }

  // The screen's 2D map: the left eye of a stereo frame, else the frame.
  function monoScreenMap(base) {
    if (textureStereo !== 'mono' && eyeTextures && eyeTextures.base === base) return eyeTextures.L;
    return base;
  }

  // Show per-eye meshes while an XR session presents a stereo frame; the
  // desktop preview keeps the single left-eye screen. Earth mode hides the
  // screen and with it both children.
  function applyStereoVisibility() {
    const split = !!(xrSession && textureStereo !== 'mono' && eyeTextures);
    if (split) ensureEyeMeshes();
    if (eyeMeshL && eyeMeshR) {
      eyeMeshL.visible = split;
      eyeMeshR.visible = split;
      if (split) {
        if (eyeMeshL.material.map !== eyeTextures.L) { eyeMeshL.material.map = eyeTextures.L; eyeMeshL.material.needsUpdate = true; }
        if (eyeMeshR.material.map !== eyeTextures.R) { eyeMeshR.material.map = eyeTextures.R; eyeMeshR.material.needsUpdate = true; }
      }
    }
    if (screenMesh && screenMesh.material) screenMesh.material.visible = !split;
    syncSphereMaps(split);
  }

  // Record the layout of the frame now in `base` and rebind the screen.
  // With a source, the screen also takes that source's aspect.
  function commitTextureStereo(base, layout, source) {
    if (source) applyScreenAspect(source, pendingScreenAspect(source, layout), layout);
    textureStereo = layout;
    textureProjection = sourceProjection;
    if (layout !== 'mono') ensureEyeTextures(base, layout);
    bindScreenMap(monoScreenMap(base));
    applyStereoVisibility();
  }

  function setSourceStereo(layout) {
    sourceStereo = normalizeStereoLayout(layout);
    emitPreviewState();
  }

  // Exactly 1, 16:9 or 9:16 when within ASPECT_TOLERANCE of one.
  function snapAspect(aspect) {
    for (const t of [1, 16 / 9, 9 / 16]) {
      if (Math.abs(aspect / t - 1) <= ASPECT_TOLERANCE) return t;
    }
    return aspect;
  }

  // Host hint for the post being loaded (eye-adjusted width/height).
  function setSourceAspect(aspect) {
    const a = Number(aspect);
    sourceAspectHint = Number.isFinite(a) && a > 0 ? a : 0;
  }

  // Host call for the post being loaded: true (half-width eyes), false
  // (whole eyes, even in a 16:9 frame) or null (the frame decides).
  function setSourceHalf(half) {
    sourceHalfCall = half === true || half === false ? half : null;
  }

  // Host call for the post being loaded: its geometry labels
  // (server/social/geometry.py) or null, and the shape (w/h) of one eye's
  // window of the post's own frame. The element may play a copy stretched
  // to another shape (the 2D left eye), so the labels measure the post's
  // frame. The sphere, the eye order and the pixel aspect follow them from
  // the next frame.
  function setSourceGeometry(geometry, eyeWindowAspect) {
    sourceGeometry = geometry || null;
    const a = Number(eyeWindowAspect);
    sourceEyeAspect = Number.isFinite(a) && a > 0 ? a : 0;
    sourceEyeOrder = VRLens.labels(sourceGeometry, 'flat', 'mono').eyeOrder;
  }

  // ─── 180°/360° sphere ───────────────────────────────────────────────
  // An equirect post plays on an inward sphere (360) or hemisphere (180)
  // centred on the head instead of the flat screen. It reuses the screen's
  // texture (mono) or the per-eye textures (stereo, layers 1/2). The sphere
  // keeps the yaw the head had when the post started (or on XR entry and
  // recenter); it does not follow the head-locked screen.
  const SPHERE_RADIUS_M = 25;
  // Geometry labels to texture coordinates (vr_lens.js, loaded before this file).
  const VRLens = window.VRLens;
  let sourceProjection = 'flat';
  let sphereMesh = null;
  let sphereEyeL = null;
  let sphereEyeR = null;
  let sphereBehind = null; // a back-to-back pair's second lens, drawn under sphereMesh
  let sphereKey = ''; // spherePlan key the meshes were built for
  let sphereLabels = null; // labels of the post on the sphere
  let sphereYaw = 0; // head yaw the sphere faces; a label change keeps it
  let sphereYawPending = true;
  let sphereYawPost; // host post key the yaw was last set for
  let spherePlanMemo = null; // the last spherePlan and what it was made from
  let spherePoseMemo = null; // the last sphereQuaternion and its yaw and labels

  function normalizeProjection(p) {
    return p === 'equirect180' || p === 'equirect360' ? p : 'flat';
  }

  // postKey (optional) names the host's post: the slides of one photo post
  // keep the yaw; a new post, a new projection or no key faces the head.
  function setSourceProjection(p, postKey) {
    const next = normalizeProjection(p);
    if (next !== sourceProjection || postKey === undefined || postKey !== sphereYawPost) sphereYawPending = true;
    sphereYawPost = postKey;
    sourceProjection = next;
    if (scene) applySceneVisibility();
    emitPreviewState();
  }

  function sphereActive() {
    return sourceProjection !== 'flat' && sceneMode === 'reels' && getVisualSource().kind !== 'static-card';
  }

  // What the sphere is built from: the post's labels and the shape (w/h)
  // of one eye's window of the post's frame (setSourceGeometry). Until the
  // element reports a size, or without that shape, the window is 0 and the
  // labels neutral (today's sphere). The meshes are rebuilt when key
  // changes; a tilt only turns them (sphereQuaternion). Runs every frame:
  // the same inputs return the same plan.
  function spherePlan(element, layout = sourceStereo) {
    const [w, h] = intrinsicSize(element);
    const ready = w > 0 && h > 0;
    const memo = spherePlanMemo;
    if (memo && memo.geometry === sourceGeometry && memo.eyeAspect === sourceEyeAspect &&
      memo.projection === sourceProjection && memo.layout === layout && memo.ready === ready) return memo.plan;
    const windowAspect = ready ? sourceEyeAspect : 0;
    const labels = VRLens.labels(windowAspect > 0 ? sourceGeometry : null, sourceProjection, layout);
    const key = sourceProjection + '|' + JSON.stringify(labels.lens) + '|' + (labels.lens ? windowAspect.toFixed(4) : '0');
    const plan = { key, labels, windowAspect };
    spherePlanMemo = { geometry: sourceGeometry, eyeAspect: sourceEyeAspect, projection: sourceProjection, layout, ready, plan };
    return plan;
  }

  // The sphere's turn: the head yaw it faces, then the picture's own
  // orientation (VRLens.orientation: the tilt, a top-mounted pair's roll).
  // Runs every frame: the same yaw and labels return the same quaternion.
  function sphereQuaternion(yaw, labels) {
    const memo = spherePoseMemo;
    if (memo && memo.yaw === yaw && memo.labels === labels) return memo.quaternion;
    const quaternion = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), yaw);
    if (!VRLens.isNeutral(labels)) quaternion.multiply(VRLens.orientation(THREE, labels));
    spherePoseMemo = { yaw, labels, quaternion };
    return quaternion;
  }

  // Runs every frame the sphere shows (applySceneVisibility).
  function ensureSphereMeshes() {
    if (!THREE || !scene) return;
    if (!sphereMesh) {
      const make = () => {
        const m = new THREE.Mesh(new THREE.BufferGeometry(),
          new THREE.MeshBasicMaterial({ side: THREE.FrontSide }));
        m.renderOrder = -5;
        m.frustumCulled = false;
        m.raycast = () => {};
        return m;
      };
      sphereMesh = make();
      sphereEyeL = make();
      sphereEyeR = make();
      sphereBehind = make();
      sphereEyeL.geometry = sphereEyeR.geometry = sphereMesh.geometry;
      sphereEyeL.layers.set(1);
      sphereEyeR.layers.set(2);
      // Mono (layer 0) and drawn first, so the lens ahead blends over it.
      sphereBehind.renderOrder = -6;
      sphereBehind.material.depthWrite = false;
      sphereBehind.visible = false;
      sphereMesh.add(sphereEyeL, sphereEyeR, sphereBehind);
      sphereMesh.visible = false;
      scene.add(sphereMesh);
    }
    if (sourceProjection === 'flat') return;
    const source = getVisualSource();
    const plan = spherePlan(source.element, sourceStereoLayout(source));
    sphereLabels = plan.labels;
    if (plan.key === sphereKey) return;
    sphereKey = plan.key;
    const { ahead, behind } = VRLens.buildSphere(THREE,
      { labels: plan.labels, windowAspect: plan.windowAspect, radius: SPHERE_RADIUS_M });
    sphereMesh.geometry.dispose();
    sphereMesh.geometry = sphereEyeL.geometry = sphereEyeR.geometry = ahead;
    sphereBehind.geometry.dispose();
    sphereBehind.geometry = behind || new THREE.BufferGeometry();
    sphereBehind.visible = !!behind;
    // A seam colour (alpha = the lens ahead's weight) blends over sphereBehind.
    const seam = !!ahead.attributes.color;
    for (const m of [sphereMesh, sphereEyeL, sphereEyeR]) {
      if (m.material.vertexColors === seam) continue;
      m.material.transparent = m.material.vertexColors = seam;
      m.material.depthWrite = !seam;
      m.material.needsUpdate = true;
    }
  }

  function setSphereMap(mesh, map) {
    if (mesh.material.map !== map) { mesh.material.map = map || null; mesh.material.needsUpdate = true; }
  }

  // Same rule as the flat screen: per-eye maps while a stereo frame splits.
  function syncSphereMaps(split) {
    if (!sphereMesh) return;
    const eyes = !!(split && textureStereo !== 'mono' && eyeTextures);
    setSphereMap(sphereMesh, screenMesh && screenMesh.material ? screenMesh.material.map : null);
    setSphereMap(sphereBehind, sphereMesh.material.map);
    sphereMesh.material.visible = !eyes;
    sphereEyeL.visible = eyes;
    sphereEyeR.visible = eyes;
    if (eyes) {
      setSphereMap(sphereEyeL, eyeTextures.L);
      setSphereMap(sphereEyeR, eyeTextures.R);
    }
  }

  // Translation follows the head every frame; yaw is set once per post,
  // XR entry or recenter. The labels' orientation turns on top of the yaw.
  function updateSpherePose() {
    if (!sphereMesh || !sphereMesh.visible) return;
    const h = getHeadPosition();
    sphereMesh.position.set(h.x, h.y, h.z);
    if (sphereYawPending) {
      sphereYaw = headYaw();
      sphereYawPending = false;
    }
    sphereMesh.quaternion.copy(sphereQuaternion(sphereYaw, sphereLabels));
  }

  function intrinsicSize(el) {
    if (!el) return [0, 0];
    const w = Number(el.videoWidth || el.naturalWidth || el.width) || 0;
    const h = Number(el.videoHeight || el.naturalHeight || el.height) || 0;
    return [w, h];
  }

  // Aspect (w/h) one eye of a w x h frame is shown at, as pipeline/utils.py
  // eye_aspect: a flat SBS/TB file in a 16:9 or 9:16 frame is half-width
  // (each eye squeezed to half, shown at the frame's aspect); a stereo 360°
  // eye is shown 2:1 and a stereo 180° eye 1:1. Colour+depth ('sbsd') keeps
  // its half width. tests/fixtures/eye_aspect_vectors.json keeps it in step.
  // *halfCall* is the uploader's half / full call (Post.stereo_half); null
  // follows the frame.
  function eyeAspect(w, h, layout, projection = 'flat', halfCall = null) {
    if (!(w > 0 && h > 0)) return 1;
    const stereo = layout === 'sbs' || layout === 'tb';
    if (stereo && projection === 'equirect360') return 2;
    if (stereo && projection === 'equirect180') return 1;
    const half = stereo && projection === 'flat' && (halfCall === true || halfCall === false
      ? halfCall
      : [16 / 9, 9 / 16].some((t) => Math.abs(w / h / t - 1) <= ASPECT_TOLERANCE));
    if (half) return w / h;
    if (layout === 'sbs' || layout === 'sbsd') return w / 2 / h;
    if (layout === 'tb') return w / (h / 2);
    return w / h;
  }

  // A flat screen widens by the labels' pixel aspect (non-square pixels);
  // a sphere's texture coordinates already span the frame.
  function flatPixelAspect() {
    return sourceProjection === 'flat' ? VRLens.labels(sourceGeometry, sourceProjection, 'mono').pixelAspect : 1;
  }

  // Shown width/height of one eye of the element's frame; 0 when unknown.
  function intrinsicEyeAspect(el, layout) {
    const [w, h] = intrinsicSize(el);
    if (!(w > 0 && h > 0)) return 0;
    return eyeAspect(w, h, layout, sourceProjection, sourceHalfCall) * flatPixelAspect();
  }

  // Static cards are square; else the host hint, else the element's own
  // eye-adjusted size, else square.
  function resolveScreenAspect(source, layout) {
    // A static card is square unless it says its shape (the pack queue
    // takes the paused post's shape so the screen keeps its size).
    if (!source) return 1;
    if (source.kind === 'static-card') return source.aspect > 0 ? snapAspect(source.aspect) : 1;
    const a = sourceAspectHint ? sourceAspectHint * flatPixelAspect() : intrinsicEyeAspect(source.element, layout);
    return a > 0 ? snapAspect(a) : 1;
  }

  // The aspect a commit of this source will show: the applied one while the
  // same source keeps playing in the same view, a fresh resolve for a new
  // one (a viewer screen override can change the layout or projection of
  // the same file, and both change the eye's shape).
  function aspectKey(source, layout) {
    return visualSourceSignature(source) + '|' + layout + '|' + sourceProjection;
  }

  function pendingScreenAspect(source, layout) {
    if (aspectAppliedFor === aspectKey(source, layout)) return screenAspect;
    return resolveScreenAspect(source, layout);
  }

  function applyScreenAspect(source, aspect, layout) {
    aspectAppliedFor = aspectKey(source, layout);
    if (aspect !== screenAspect) rebuildScreenGeometries(curvatureMode, aspect);
  }

  // Mono canvas proxy sized for the screen aspect. A resize clears the
  // canvas, so it only runs right before a draw; the GPU texture is
  // re-specified at the new size.
  function ensureMonoProxySize(aspect, fixedSize = null) {
    if (!vrProxyCanvas) return;
    const size = fixedSize || proxySizeFor(aspect, debugFlags.texCap);
    if (vrProxyCanvas.width === size[0] && vrProxyCanvas.height === size[1]) return;
    vrProxyCanvas.width = size[0];
    vrProxyCanvas.height = size[1];
    if (videoTexture) {
      try { videoTexture.dispose(); } catch (e) {}
      videoTexture.needsUpdate = true;
    }
  }

  // Draws the element over the whole proxy. A source whose eye shape differs
  // from the proxy's (a mixed-shape image post) is contain-fit per eye.
  function drawToProxy(ctx, el, layout, texW, texH, aspect) {
    const srcAspect = intrinsicEyeAspect(el, layout);
    if (!aspect || !srcAspect || Math.abs(srcAspect / aspect - 1) <= ASPECT_TOLERANCE) {
      ctx.drawImage(el, 0, 0, texW, texH);
      return;
    }
    const [sw, sh] = intrinsicSize(el);
    const tb = layout === 'tb';
    const eyes = layout === 'mono' ? 1 : 2;
    const ew = tb || eyes === 1 ? texW : texW / 2;
    const eh = tb ? texH / 2 : texH;
    const esw = tb || eyes === 1 ? sw : sw / 2;
    const esh = tb ? sh / 2 : sh;
    // Contain-fit at the shown eye aspect (a half-width eye is stretched).
    const dw = Math.min(ew, eh * srcAspect);
    const dh = dw / srcAspect;
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, texW, texH);
    for (let i = 0; i < eyes; i++) {
      const sx = tb ? 0 : i * esw;
      const sy = tb ? i * esh : 0;
      const ex = tb ? 0 : i * ew;
      const ey = tb ? i * eh : 0;
      ctx.drawImage(el, sx, sy, esw, esh, ex + (ew - dw) / 2, ey + (eh - dh) / 2, dw, dh);
    }
  }

  function bindScreenMap(tex) {
    try {
      if (screenMesh && screenMesh.material && screenMesh.material.map !== tex) {
        screenMesh.material.map = tex;
        screenMesh.material.needsUpdate = true;
      }
    } catch (e) {}
  }

  // A frame larger than the GPU's MAX_TEXTURE_SIZE cannot upload whole, so
  // such a video takes the canvas proxy (scaled to fit) instead.
  function directVideoTooLarge(el) {
    const max = readMaxTextureSize();
    const [w, h] = intrinsicSize(el);
    return !!(max && (w > max || h > max));
  }

  // The direct VideoTexture path shows this source.
  function usesDirectVideo(source) {
    return !!(debugFlags.vrtex && source && source.kind === 'video' && source.element &&
      !directVideoTooLarge(source.element));
  }

  function directVideoEligible(source) {
    return !!(usesDirectVideo(source) &&
      typeof THREE !== 'undefined' && THREE.VideoTexture && screenMesh && screenMesh.material);
  }

  // v8.13 (?vrtex=video): keep a direct THREE.VideoTexture of the video
  // element bound to the screen — the same hardware path other Quest video
  // sites use. Fresh elements wait for HAVE_FUTURE_DATA (v8.10 rule) so the
  // previous map holds until clean frames exist; steady elements stay bound
  // (three uploads the current frame per render, no app gating). Static
  // cards/images keep the canvas path. Returns true when this source is
  // showing through the direct texture.
  function updateDirectVideoBinding(source, force) {
    if (!directVideoEligible(source)) return false;
    const el = source.element;
    const layout = sourceStereoLayout(source);
    if (directVideoTexture && directVideoElement === el && directVideoVersion === source.version &&
        screenMesh.material.map === monoScreenMap(directVideoTexture)) {
      // A mono commit leaves eyeTextures as they were: only a split frame
      // compares their eye order, or a stale pair would recommit every frame.
      if (layout !== textureStereo || sourceProjection !== textureProjection ||
        (layout !== 'mono' && eyeTextures && eyeTextures.eyeOrder !== sourceEyeOrder)) {
        commitTextureStereo(directVideoTexture, layout, source);
      }
      return true;
    }
    const rs = Number((el && el.readyState) || 0);
    const isFresh = !directVideoTexture || directVideoElement !== el || directVideoVersion !== source.version;
    const need = isFresh ? 3 : 2;
    if (rs < need && !force) return false; // hold previous map
    try {
      if (directVideoTexture) { try { directVideoTexture.dispose(); } catch (e) {} }
      directVideoTexture = applyLinearSampling(new THREE.VideoTexture(el));
      try { if (THREE.SRGBColorSpace !== undefined) directVideoTexture.colorSpace = THREE.SRGBColorSpace; } catch (e) {}
    } catch (e) {
      directVideoTexture = null;
      return false;
    }
    directVideoElement = el;
    directVideoVersion = source.version;
    commitTextureStereo(directVideoTexture, layout, source);
    lastUploadedSource = el;
    lastVisualKind = source.kind;
    lastVisualVersion = visualSourceSignature(source);
    lastVisualElement = el;
    lastVideoTime = Number(source.currentTime) || 0;
    // NOTE: lastVideoFrameCount is intentionally NOT updated here — the
    // caller compares it to count newly decoded frames into videoUploads.
    hasNewVideoFrame = false;
    pendingClearedFor = '';
    freshVisualSince = 0;
    return true;
  }

  // three uploads a map lazily at the first draw that samples it: for the
  // screen that is midway through the left eye, after the world is drawn.
  // Quest's tiled GPU then drops the screen from some tiles of that eye (the
  // world shows through in flickering blocks), so upload before any draw.
  function uploadScreenMapsBeforeDraw() {
    for (const mesh of [screenMesh, eyeMeshL, eyeMeshR, sphereMesh, sphereEyeL, sphereEyeR]) {
      const map = mesh && mesh.visible && mesh.material.visible && mesh.material.map;
      if (map) renderer.initTexture(map);
    }
  }

  function releaseDirectVideoBinding() {
    if (eyeTextures && eyeTextures.base === directVideoTexture) releaseEyeTextures();
    if (directVideoTexture) { try { directVideoTexture.dispose(); } catch (e) {} }
    directVideoTexture = null;
    directVideoElement = null;
    directVideoVersion = '';
  }

  function shouldUploadVisual(source) {
    if (!source || !source.element) return false;
    const sig = visualSourceSignature(source);
    const visualChanged = source.kind !== lastVisualKind ||
      sig !== lastVisualVersion ||
      source.element !== lastVisualElement ||
      sourceStereoLayout(source) !== textureStereo ||
      sourceProjection !== textureProjection ||
      sourceProjection !== lastVisualProjection;
    if (visualChanged) return true;
    if (source.kind === 'video') {
      // v8.11 upload throttle: steady-playback telemetry measured 41–73/s
      // uploads against 30fps masters (~1.2 GB/s texture traffic loading the
      // GL queue behind the glow readback; §3.6). Cap video uploads at ~30/s;
      // visual changes and seek jumps bypass so nothing goes stale.
      // Frozen/unchanged clocks (test mocks) never throttle: only a positive
      // sub-interval gap blocks.
      const seekJump = Math.abs(Number(source.currentTime) - Number(lastVideoTime)) > 0.25;
      const sinceUploadMs = nowMs() - lastVideoUploadMs;
      if (!hasNewVideoFrame && !seekJump && sinceUploadMs > 0 && sinceUploadMs < VR_VIDEO_UPLOAD_MIN_MS) {
        return false;
      }
      if (hasNewVideoFrame) return true;
      const vf = decodedFrameCount(source.element);
      if (vf >= 0) {
        if (vf !== lastVideoFrameCount) return true;
        // Paused seeks can land on cached frames without new decodes or
        // rVFC pings — catch time jumps so the texture never goes stale.
        if (seekJump) return true;
        return false;
      }
      if (Number(source.currentTime) !== Number(lastVideoTime)) return true;
      return false;
    }
    // Static cards / images only re-upload when something changed.
    return false;
  }

  function uploadVideoFrame(force) {
    const source = getVisualSource();
    if (!vrProxyCtx || !source.element) return false;
    // v8.13: sources that don't use the direct texture (static cards/images,
    // or the flag off) render through the canvas proxy — make sure it is bound.
    if (!usesDirectVideo(source)) {
      bindScreenMap(monoScreenMap(textureStereo !== 'mono' && stereoTexture ? stereoTexture : videoTexture));
    }
    if (!force && !shouldUploadVisual(source)) return false;
    // Stereo frames blit whole into the two-eye stereo proxy; each eye
    // then samples its half (see ensureEyeTextures).
    const layout = sourceStereoLayout(source);
    const aspect = pendingScreenAspect(source, layout);
    let stereoBase = null;
    let ctx = vrProxyCtx;
    let texW = 0;
    let texH = 0;
    // A photo on the sphere keeps its own frame (stillTextureSize), drawn
    // whole: the sphere, not the screen, gives it its shape.
    const [stillW, stillH] = source.kind === 'image' && sourceProjection !== 'flat' ? intrinsicSize(source.element) : [0, 0];
    const sphereStill = stillTextureSize(stillW, stillH);
    // Sized right before the draw: a resize clears the canvas, so the held
    // frame stays until the new one is ready.
    const prepareProxy = () => {
      stereoBase = layout !== 'mono' ? ensureStereoProxy(layout, aspect, sphereStill) : null;
      if (!stereoBase) ensureMonoProxySize(aspect, sphereStill);
      ctx = stereoBase ? stereoCtx : vrProxyCtx;
      texW = stereoBase ? stereoCanvas.width : vrProxyCanvas.width;
      texH = stereoBase ? stereoCanvas.height : vrProxyCanvas.height;
    };
    try {
      if (source.kind === 'static-card' || source.kind === 'image') {
        // Trust the caller's ready flag: a genuinely incomplete image
        // surfaces as a drawImage exception below (→ false, retried next
        // frame). Refusing here would stall mock/test elements that carry
        // no complete/naturalWidth signals.
        if (source.ready === false && !force) return false;
        prepareProxy();
        ctx.clearRect(0, 0, texW, texH);
        try {
          // Static cards fill the screen: square, or drawn at its shape.
          drawToProxy(ctx, source.element, layout, texW, texH, source.kind === 'static-card' || sphereStill ? 0 : aspect);
        } catch (drawErr) {
          return false;
        }
      } else if (source.element.readyState >= 2) {
        // v8.10 first-frame hold: a just-switched visual waits for forward-
        // buffered data (HAVE_FUTURE_DATA) so the first shown frames are
        // past decoder resync garbage — HAVE_CURRENT_DATA alone can be a
        // corrupt partial. Steady visuals upload as before. A wall-clock
        // cap bounds the hold on slow tunnels. `force` bypasses the hold.
        const justSwitched = !force && (
          visualSourceSignature(source) !== lastVisualVersion ||
          source.element !== lastVisualElement
        );
        if (justSwitched && source.element.readyState < 3) {
          if (!freshVisualSince) freshVisualSince = nowMs();
          if (nowMs() - freshVisualSince < FRESH_VISUAL_MAX_HOLD_MS) {
            renderStats.transNotReady += 1;
            return false;
          }
        }
        prepareProxy();
        try {
          drawToProxy(ctx, source.element, layout, texW, texH, aspect);
        } catch (drawErr) {
          return false;
        }
      } else {
        return false;
      }
      const uploaded = stereoBase || videoTexture;
      if (uploaded) {
        // v8.4 A/B: 'respec' forces a full texImage2D re-specification per
        // upload (legacy behavior) instead of three's same-size
        // texSubImage2D path — decisive test for the Quest sub-image driver
        // suspicion behind the black-square glitches. Default stays subimage.
        if (videoUploadMode === 'respec') {
          try { uploaded.dispose(); } catch (e) {}
        }
        uploaded.needsUpdate = true;
        markEyeTexturesUploaded(uploaded);
        // ?vrtex=video keeps the direct texture bound for videos (it tracks
        // its own layout in updateDirectVideoBinding).
        if (!usesDirectVideo(source)) commitTextureStereo(uploaded, layout, source);
      }
      lastUploadedSource = source.element;
      lastVisualKind = source.kind;
      lastVisualVersion = visualSourceSignature(source);
      lastVisualElement = source.element;
      lastVisualProjection = sourceProjection;
      if (source.kind === 'video') {
        lastVideoTime = Number(source.currentTime) || 0;
        lastVideoFrameCount = decodedFrameCount(source.element);
        lastVideoUploadMs = nowMs();
      }
      hasNewVideoFrame = false;
      pendingClearedFor = '';
      freshVisualSince = 0;
      hasDisplayedVisual = true;
      renderStats.videoUploads += 1;
      return true;
    } catch (e) {
      return false;
    }
  }

  function clearPendingTexture() {
    const source = getVisualSource();
    const sig = visualSourceSignature(source);
    // Clear once per pending visual (old clearPendingVisual2D semantics);
    // clearing every frame while a video loads causes black flicker.
    if (pendingClearedFor === sig) return;
    pendingClearedFor = sig;
    // Hold the last displayed frame across switches instead of flashing
    // black (v8.9: the black clear is now session-start-only).
    if (hasDisplayedVisual) return;
    renderStats.transClears += 1;
    if (vrProxyCtx) {
      try {
        vrProxyCtx.clearRect(0, 0, vrProxyCanvas.width, vrProxyCanvas.height);
        vrProxyCtx.fillStyle = '#000';
        vrProxyCtx.fillRect(0, 0, vrProxyCanvas.width, vrProxyCanvas.height);
      } catch (e) {}
    }
    if (videoTexture) videoTexture.needsUpdate = true;
    lastUploadedSource = '__cleared__';
  }

  // Per-frame screen texture update, shared by the preview and XR loops.
  function updateVisualTexture(source) {
    if (usesDirectVideo(source)) {
      // v8.13 direct-texture path: no canvas blit/re-upload; three uploads
      // the current frame per render. Telemetry counts decoded frames.
      if (updateDirectVideoBinding(source, false)) {
        const vf = decodedFrameCount(source.element);
        if (vf >= 0 && vf !== lastVideoFrameCount) {
          renderStats.videoUploads += 1;
          lastVideoFrameCount = vf;
        }
        lastVideoTime = Number(source.currentTime) || 0;
        hasDisplayedVisual = true;
      } else {
        // Fresh element below HAVE_FUTURE_DATA or source not ready: hold
        // the previous map (v8.9 semantics), count the wait.
        renderStats.transNotReady += 1;
      }
    } else if (source && source.ready === false) {
      // Frames spent waiting for data (buffering/seeking at transitions):
      // counted so on-device telemetry attributes stalls to buffering.
      if (source.element) renderStats.transNotReady += 1;
      clearPendingTexture();
    } else {
      uploadVideoFrame();
    }
  }

  // Samples the playing video at 8x8 and steers the ambient glow color
  // (upstream updateAmbilightColor: average, enhance, lerp 0.08/frame).
  function updateGlowColor(time, intervalMs) {
    if (!ambilightMesh || !glowProbeCtx) return;
    // ?glowprobe=0 keeps the glow mesh but kills the getImageData readback
    // sync (diagnostic: isolates readback stalls from fill-rate cost).
    if (!debugFlags.glowprobe) return;
    if (time - lastGlowSample < intervalMs) return;
    lastGlowSample = time;
    const source = getVisualSource();
    if (!source.ready || source.kind !== 'video' || source.paused || !source.element) return;
    try {
      const layout = sourceStereoLayout(source);
      const vw = Number(source.element.videoWidth) || 0;
      const vh = Number(source.element.videoHeight) || 0;
      if (typeof createImageBitmap === 'function' && vw > 0 && vh > 0) {
        // v8.28: scale to 8x8 on the GPU and read back only that. Drawing
        // the video into the software probe canvas read back the whole
        // frame: 51–58 ms of main thread per sample on 3840² HEVC (Quest
        // 3S), a ~5-frame hitch every 800 ms. Stereo: left eye only.
        if (glowProbePending) return;
        glowProbePending = true;
        createImageBitmap(source.element, 0, 0,
          layout === 'sbs' || layout === 'sbsd' ? vw / 2 : vw, layout === 'tb' ? vh / 2 : vh,
          { resizeWidth: 8, resizeHeight: 8, resizeQuality: 'low' })
          .then((bmp) => {
            glowProbeCtx.drawImage(bmp, 0, 0);
            try { bmp.close(); } catch (e) {}
            setGlowTargetFromProbe();
          })
          .catch(() => {})
          .then(() => { glowProbePending = false; });
        return;
      }
      if (layout !== 'mono' && vw > 0 && vh > 0) {
        // Stereo: average the left eye only.
        glowProbeCtx.drawImage(source.element, 0, 0,
          layout === 'sbs' || layout === 'sbsd' ? vw / 2 : vw, layout === 'tb' ? vh / 2 : vh, 0, 0, 8, 8);
      } else {
        glowProbeCtx.drawImage(source.element, 0, 0, 8, 8);
      }
      setGlowTargetFromProbe();
    } catch (e) {}
  }

  // Average the 8x8 probe canvas into the glow target (enhanced).
  function setGlowTargetFromProbe() {
    const d = glowProbeCtx.getImageData(0, 0, 8, 8).data;
    let r = 0, g = 0, b = 0;
    for (let i = 0; i < d.length; i += 4) { r += d[i]; g += d[i + 1]; b += d[i + 2]; }
    const n = (d.length / 4) * 255;
    glowTarget = [
      Math.min(1, (r / n) * 1.35 + 0.03),
      Math.min(1, (g / n) * 1.35 + 0.05),
      Math.min(1, (b / n) * 1.45 + 0.09),
    ];
  }

  function applyGlowColor() {
    if (!ambilightMesh || !ambilightMesh.material || !ambilightMesh.material.color) return;
    glowColor[0] += (glowTarget[0] - glowColor[0]) * 0.08;
    glowColor[1] += (glowTarget[1] - glowColor[1]) * 0.08;
    glowColor[2] += (glowTarget[2] - glowColor[2]) * 0.08;
    try {
      ambilightMesh.material.color.setRGB(glowColor[0], glowColor[1], glowColor[2]);
    } catch (e) {}
  }

  function getAutoNext() {
    try {
      if (callbacks.getAutoNext) return callbacks.getAutoNext() !== false;
    } catch (e) {}
    return true;
  }

  // Max scroll for the comments list (upstream renderCommentsPanelCanvas math).
  function refreshPanelScrollBounds(comments) {
    const ui = getUICanvas();
    if (!ui || ui.CP_LIST_TOP === undefined) return;
    const filtered = ui.filterPanelComments(comments, cPanelTab);
    const listH = ui.CP_LIST_BOTTOM - (ui.commentsListTop ? ui.commentsListTop() : ui.CP_LIST_TOP);
    const contentH = filtered.length * (ui.CP_ITEM_H + ui.CP_ITEM_GAP);
    cPanelMaxScroll = Math.max(0, contentH - listH);
    if (cPanelScrollY > cPanelMaxScroll) cPanelScrollY = cPanelMaxScroll;
    if (cPanelScrollY < 0) cPanelScrollY = 0;
  }

  function clampPanelScroll(v) {
    return Math.max(0, Math.min(cPanelMaxScroll, Number(v) || 0));
  }

  function clearPanelHighlight() {
    if (cPanelHighlightTimer) {
      try { clearTimeout(cPanelHighlightTimer); } catch (e) {}
      cPanelHighlightTimer = null;
    }
    cPanelHighlightId = null;
  }

  // Re-renders + re-uploads the popup-comment overlay ONLY when dirty: the
  // visible popup set changed, or the hover changed. Fade animation repaints
  // at the UI interval while popups are visible; with zero popups nothing
  // re-renders and the texture is never re-uploaded (v8.4: the old
  // currentTime-driven key re-spec'd 1024² ~10×/s during ALL playback —
  // the exact upload-churn class flagged in the playback investigation).
  function refreshOverlayTexture(time, force) {
    const ui = getUICanvas();
    if (!debugFlags.overlay) {
      if (overlayHasPopups) {
        overlayHasPopups = false;
        overlayRegions = [];
        overlayHoverId = null;
        applySceneVisibility();
      }
      return false;
    }
    if (!fontsSettled) return overlayHasPopups;
    if (!ui || !overlayCtx || typeof ui.renderOverlayCanvas !== 'function' ||
        typeof ui.filterOverlayComments !== 'function') {
      if (overlayHasPopups) {
        overlayHasPopups = false;
        overlayRegions = [];
        overlayHoverId = null;
        applySceneVisibility();
      }
      return false;
    }
    const source = getVisualSource();
    const loadState = reelLoadState(source);
    // Suppressed while the comments panel is open (upstream parity).
    const comments = (commentsPanelVisible || source.kind !== 'video' || !callbacks.getComments)
      ? []
      : (callbacks.getComments() || []);
    let activeIds = '';
    try {
      activeIds = ui.filterOverlayComments(comments, source.currentTime)
        .map((c) => String(c.id)).join(',');
    } catch (e) { activeIds = ''; }
    // The reel's auto caption (the 2D CC switch applies), on the same overlay;
    // a cue change is a new key, so the texture re-uploads once per cue.
    let caption = '';
    if (!commentsPanelVisible && source.kind === 'video' && callbacks.getCaption) {
      try { caption = String(callbacks.getCaption() || ''); } catch (e) { caption = ''; }
    }
    const key = activeIds + '|' + (overlayHoverId || '') + '|' + loadState + '|' + caption;
    const hasActive = activeIds.length > 0;
    const due = (time === undefined) || (lastOverlayUploadT < 0) ||
      ((time - lastOverlayUploadT) >= VR_UI_MIN_INTERVAL);
    if (!force && key === lastOverlayKey) {
      // Same set, same hover: repaint only for the fade (or the loading
      // spinner) while visible.
      if ((!hasActive && loadState !== 'loading') || !due) return overlayHasPopups;
    }
    lastOverlayKey = key;
    if (time !== undefined) lastOverlayUploadT = time;
    let regions = [];
    try {
      regions = ui.renderOverlayCanvas(overlayCtx, {
        comments,
        currentTime: source.currentTime,
        overlayHoverId,
        loadState,
        nowMs: nowMs(),
        caption,
      }) || [];
    } catch (e) { regions = []; }
    overlayRegions = regions;
    if (overlayHoverId && !regions.some((r) => r.id === overlayHoverId)) overlayHoverId = null;
    const had = overlayHasPopups;
    overlayHasPopups = regions.length > 0 || !!loadState || !!caption;
    if (overlayTexture) {
      overlayTexture.needsUpdate = true;
      renderStats.overlayUploads = (renderStats.overlayUploads || 0) + 1;
    }
    if (had !== overlayHasPopups) applySceneVisibility();
    return overlayHasPopups;
  }

  // Readout block for the Earth Atlas dock (drawn by vr_ui_canvas).
  function earthDockStatus() {
    try {
      const zoomed = earthZoom > 1.02 || earthZoomTarget > 1.02;
      const tier = EARTH_TIERS[earthTierIndex(earthZoom)];
      const tileOffline = (!earthTileAvailable || earthTileFailures >= EARTH_TILE_FAIL_LIMIT) && zoomed;
      const streaming = zoomed && earthTileFade() > 0.02 && earthTileLoadRatio < 0.995;
      let mapStatus = 'ORBITAL';
      if (tileOffline) mapStatus = 'OFFLINE';
      else if (streaming) mapStatus = 'STREAMING ' + Math.round(earthTileLoadRatio * 100) + '%';
      else if (earthTileFade() > 0.02) mapStatus = 'LIVE TILES';
      const featured = earthLocations[earthHoveredIndex] || earthLocations[earthSelectedIndex] || null;
      let scaleCaption = '—';
      if (zoomed) {
        const bar = earthScaleBar(earthZoom, earthFocus || earthFacingLatLon());
        if (bar && bar.caption) scaleCaption = bar.caption;
      }
      return {
        tier: tier.name,
        tierColor: echoHex(tier.tone, '#c2250e'),
        zoomPct: earthZoomPercent(),
        scaleCaption,
        mapStatus,
        mapOffline: !!tileOffline,
        location: featured ? (featured.name || featured.slug) : (zoomed ? 'WORLD' : 'EARTH ACTIVITY'),
        canOpenFeed: !!featured,
      };
    } catch (e) { return {}; }
  }

  function updateUiTextures() {
    const ui = getUICanvas();
    if (!ui || !fontsSettled) return;
    const source = getVisualSource();
    let itemState = {};
    if (callbacks.getCurrentItemState) {
      try { itemState = callbacks.getCurrentItemState() || {}; } catch (e) {}
    }

    // ?dockfreeze=1 paints the dock once per session, then freezes its
    // texture re-uploads (diagnostic: isolates dock sub-image tears).
    if (controlsCtx && !(debugFlags.dockfreeze && dockFreezePainted)) {
      const playlist = (callbacks.getPlaylist && callbacks.getPlaylist()) || [];
      const idx = callbacks.getCurrentIndex ? callbacks.getCurrentIndex() : 0;
      const packMode = isPackExperience();
      const packContext = getPackContext();
      const screenPicker = screenDockState();
      const size = ui.controlsCanvasSize({
        source, itemState, sceneMode, packMode, screenPicker,
      });
      const comments = callbacks.getComments ? callbacks.getComments() : [];
      const commentCount = callbacks.getCommentCount ? callbacks.getCommentCount() : comments.length;
      const earth = sceneMode === 'earth' ? earthDockStatus() : null;
      const autoNext = getAutoNext();
      const stereo = textureStereo !== 'mono' && eyeTextures ? textureStereo : 'mono';
      // The 180° / 360° chip names what is on screen: a sphere, not a still card.
      const projection = sphereActive() ? sourceProjection : 'flat';
      const spatial = spatialDockState();
      const item = playlist[idx] || null;
      const duration = Number(source.duration) || 0;
      const currentTime = Number(source.currentTime) || 0;
      // Every input the dock draws. The seek thumb is quantised to 1/1024 of
      // the track (finer than its 632 px) and the clocks to whole seconds,
      // so a playing reel repaints only when those pixels can change.
      const dockSeek = duration > 0 ? Math.floor(Math.max(0, Math.min(1, currentTime / duration)) * 1024) : 0;
      const dockKey = [
        source.kind, source.paused !== false, source.muted !== false,
        size.w, size.h, Math.floor(duration), Math.floor(currentTime),
        itemState.liked, itemState.saved, itemState.following, itemState.available,
        item ? (item.title || item.filename || item.path || item.rel_path || '') : '',
        commentCount, hoveredButton, pressedButton, isCurved, curvatureMode,
        lockToViewer, autoNext, sceneMode, packMode, playlist.length, idx, guidePanelVisible,
        packContext ? (packContext.title || '') + '/' + !!packContext.queueOpen : '',
        stereo, projection, earth ? JSON.stringify(earth) : '',
        spatial ? spatial.on + '/' + spatial.available : '',
        screenPicker ? screenPicker.projection + '/' + screenPicker.stereo + '/' + !!screenPicker.overridden : '',
        notificationText && notificationUntil > nowMs() ? notificationText : '',
      ].join('|');
      // Playback moves the thumb by the wall time since the last paint;
      // anything else (scrub, jump, paused move) is a seek and skips the gate.
      // Frozen clocks (test mocks) never throttle: only a positive gap blocks.
      const sinceDockPaintMs = nowMs() - lastDockPaintMs;
      const seekJump = source.paused !== false ||
        Math.abs(currentTime - lastDockPaintTime - Math.max(0, sinceDockPaintMs) / 1000) > 0.5;
      const seekDue = dockSeek !== lastDockSeek &&
        (seekJump || !(sinceDockPaintMs > 0 && sinceDockPaintMs < VR_DOCK_SEEK_MIN_MS));
      if (dockKey !== lastDockKey || seekDue) {
        lastDockKey = dockKey;
        lastDockSeek = dockSeek;
        lastDockPaintTime = currentTime;
        lastDockPaintMs = nowMs();
        resizeControlsCanvas(size);
        ui.renderControlsCanvas(controlsCtx, {
          source,
          itemState,
          packMode,
          packContext,
          playlist,
          idx,
          item,
          comments,
          commentCount,
          hoveredButton,
          pressedButton,
          isCurved,
          curvatureMode,
          lockToViewer,
          autoNext,
          sceneMode,
          earth,
          notificationText,
          notificationUntil,
          stereo,
          projection,
          spatial,
          guideVisible: guidePanelVisible,
          screenPicker,
          callbacks,
        });
        if (controlsTexture) {
          controlsTexture.needsUpdate = true;
          renderStats.dockUploads += 1;
        }
      }
      dockFreezePainted = true;
    }

    // Guide panel is static artwork: render once (covers late creation
    // ordering; vrGuideUploaded is reset on session entry/cleanup). The
    // controller photo arrives asynchronously — re-render + re-upload while
    // the artwork-dirty flag is set (legacy vrGuideUploaded=false semantics).
    let guideDirty = false;
    try {
      guideDirty = !!(ui.isGuideArtworkDirty && ui.isGuideArtworkDirty());
    } catch (e) { guideDirty = false; }
    if (guideCtx && guideTexture && (!vrGuideUploaded || guideDirty) &&
        typeof ui.renderGuideCanvas === 'function') {
      try {
        ui.renderGuideCanvas(guideCtx);
        guideTexture.needsUpdate = true;
        renderStats.guideUploads += 1;
        vrGuideUploaded = true;
        if (ui.clearGuideArtworkDirty) ui.clearGuideArtworkDirty();
      } catch (e) {}
    }

    if (commentsCtx && commentsPanelVisible) {
      const comments = callbacks.getComments ? callbacks.getComments() : [];
      refreshPanelScrollBounds(comments);
      const panel = {
        comments,
        commentCount: callbacks.getCommentCount ? callbacks.getCommentCount() : comments.length,
        cPanelTab,
        cPanelScrollY,
        cPanelHover,
        cPanelHighlightId,
        user: callbacks.getCurrentUser ? callbacks.getCurrentUser() : null,
        currentTime: source.currentTime,
        ...commentsPanelItem(),
      };
      // Every input the panel draws, by value (likes change in place), but not
      // currentTime, which it does not draw. The minute keeps the reel's
      // "5M AGO" age current. A key that cannot be built repaints every tick.
      let panelKey = '';
      try {
        panelKey = JSON.stringify([comments, panel.commentCount, cPanelTab, cPanelScrollY, cPanelHover, cPanelHighlightId,
          panel.user, panel.item, panel.itemState, Math.floor(nowMs() / 60000)]);
      } catch (e) { panelKey = ''; }
      if (!panelKey || panelKey !== lastCommentsPanelKey) {
        lastCommentsPanelKey = panelKey;
        ui.renderCommentsPanelCanvas(commentsCtx, panel);
        if (commentsTexture) {
          commentsTexture.needsUpdate = true;
          renderStats.panelUploads += 1;
        }
      }
    }
    updateShellTextures();
  }

  // <vr-shell-glue>
  // In-VR shell: a curved main panel and a nav bar that let the viewer browse
  // the site without ending the XR session. Routing/state live in
  // vr_shell.js (window.VRShell), drawing in vr_shell_canvas.js
  // (window.VRShellCanvas); this block only owns meshes, rays and visibility.
  const SHELL_MAIN_RADIUS = 2.2;
  const SHELL_MAIN_DROP = 0.15;
  const SHELL_MAIN_SIZE = { w: 2.0, h: 1.125 };
  // The nav sits this far lower than flush under a 1.125 m panel (about 10% of
  // the Quest's view height at the bend radius); the main panel keeps its top
  // edge and scales up to fill the gap.
  const SHELL_NAV_DROP = 0.35;
  const SHELL_MAIN_SCALE = (SHELL_MAIN_SIZE.h + SHELL_NAV_DROP) / SHELL_MAIN_SIZE.h;
  const SHELL_NAV_SIZE = { w: 1.5, h: 0.16 };
  const SHELL_KB_SIZE = { w: 1.2, h: 0.54 };
  const SHELL_IMAGE_CAP = 96;
  const SHELL_TYPING_IDLE_MS = 400;
  // While grid tiles play their preview loops, the main panel repaints at about 12 fps.
  const SHELL_VIDEO_FRAME_MS = 80;
  // Scan viewfinder: the camera <video> as a VideoTexture on its own mesh
  // behind a hole in the main panel, so it runs at camera rate with no panel
  // redraw or upload (a 2048x1152 upload per camera frame dropped VR frames).
  let shellScanMesh = null, shellScanTexture = null, shellScanVideo = null, shellScanShown = false;
  // Black until the camera's first frame. A map from the start means swapping
  // in the VideoTexture needs no shader recompile.
  let shellScanBlank = null;
  // The blurred sides: SCAN_BODY behind the sharp box, the same camera
  // texture sampled from a tiny mip level (the blur happens on the GPU). Any
  // CPU copy of the camera (2D canvas, ImageBitmap) dropped VR frames on a Quest.
  const SHELL_SCAN_SIDE_LOD_BIAS = 5.5;
  let shellScanSide = null, shellScanSideUv = null;
  let shell = null;
  let shellWasOpen = false;
  let shellDirtyContent = -1;
  let shellResumePlayback = false;
  let shellMainCanvas = null, shellMainCtx = null, shellMainTexture = null, shellMainMesh = null;
  let shellNavCanvas = null, shellNavCtx = null, shellNavTexture = null, shellNavMesh = null;
  let shellKbCanvas = null, shellKbCtx = null, shellKbTexture = null, shellKbMesh = null;
  let shellRewardCanvas = null, shellRewardCtx = null, shellRewardTexture = null, shellRewardMesh = null;
  // Reel-reward popup under the nav: { amount, jackpot, until } on the nowMs() clock, null when hidden.
  let shellReward = null;
  let shellRewardPainted = null;
  const SHELL_REWARD_MS = 4200;
  const SHELL_JACKPOT_MS = 6000;
  let shellKbWasShown = false;
  let shellPainted = { mainVersion: -1, mainContent: -1, navVersion: -1, kbVersion: -1, kbKeys: '', mainHover: null, navHover: null, kbHover: null, seenVersion: -1, seenAt: 0 };
  // Grid thumbnails: url → { img, ok }, oldest first (Map order) for LRU eviction.
  const shellImages = new Map();
  // Tile preview loops: url → { vid, ok, used }. A paint that no longer draws one releases it.
  const shellVideos = new Map();
  let shellVideoPaintAt = 0;
  let shellStick = { dir: 0, t: 0 };
  let shellStickScroll = null;
  let shellWheelT = 0;
  let shellHover = { panel: '', key: '' };
  // Main-panel drag scroll with fling; shellMainY is the canvas y under the ray.
  let shellDrag = null;
  let shellMainY = null;

  function getShellCanvas() {
    return (typeof window !== 'undefined' && window.VRShellCanvas) || null;
  }

  function ensureShell() {
    if (shell) return shell;
    const core = typeof window !== 'undefined' && window.VRShell;
    if (!debugFlags.vrshell || !core || !getShellCanvas()) return null;
    shellDrag = core.createDragScroll({ whole: () => !(shell && shell.smoothScroll()) });
    shellStickScroll = core.createStickScroll();
    shell = core.create({
      exitAndNavigate: shellHandoff,
      getUser: () => (callbacks.getCurrentUser ? callbacks.getCurrentUser() : null),
      request: shellRequest,
      send: (method, path, body) => (callbacks.shellSend
        ? callbacks.shellSend(method, path, body) : Promise.reject(new Error('shell requests unavailable'))),
      getScene: () => sceneMode,
      scanner: (shellScanner = createShellScanner()),
      gridMaxScroll: (route) => getShellCanvas().gridMaxScroll(route),
      earthAvailable: () => !isPackExperience(),
      setTheme: setVRTheme,
      setLang: setVRLang,
      // REELS from the open shell just returns to the feed; from the dock it
      // is the main feed, so it also leaves a location feed.
      setScene(mode, wasOpen) {
        if (mode === 'reels' && !wasOpen && sceneMode !== 'earth' && locationFeedActive()) restoreAllLocations();
        else setSceneMode(mode);
      },
      playFeed(feed) {
        // The new feed autoplays; closing must not toggle it back to paused.
        shellResumePlayback = false;
        // From Earth, leave it first as a location pick does (the old reel is
        // not resumed); after, the host's earth close would abort this feed.
        if (sceneMode === 'earth') {
          earthResumePlayback = false;
          setSceneMode('reels');
        }
        if (callbacks.onShellPlayFeed) {
          try { callbacks.onShellPlayFeed(feed); } catch (e) {}
        }
      },
    });
    shell.onDirty(onShellDirty);
    return shell;
  }

  // The shell's QR scan camera (vr_qr_scan.js): one scanner per scan, links
  // checked against this page's origin.
  function createShellScanner() {
    const qr = typeof window !== 'undefined' && window.VRQrScan;
    if (!qr) return null;
    let current = null;
    // The first press on a camera not granted yet only warns that the
    // browser's prompt leaves VR (Quest bug 6); the next press asks.
    let warned = false;
    return {
      available: () => qr.canScan(),
      start(handlers) {
        if (current) current.stop();
        current = qr.createScanner(Object.assign({ origin: window.location.origin, askFirst: !!xrSession && !warned }, handlers));
        return current.start().catch((err) => {
          if (err && err.code === 'ask') warned = true;
          throw err;
        });
      },
      stop() {
        if (current) current.stop();
        current = null;
      },
      frame: () => (current ? current.frame() : null),
      stats: () => (current ? current.stats() : null),
    };
  }

  let shellScanner = null;

  function isShellOpen() { return !!(shell && shell.isOpen()); }

  function shellRequest(path, query) {
    if (!callbacks.shellRequest) return Promise.reject(new Error('shell requests unavailable'));
    const qs = Object.keys(query || {}).filter((k) => query[k] !== '' && query[k] != null)
      .map((k) => encodeURIComponent(k) + '=' + encodeURIComponent(query[k])).join('&');
    return callbacks.shellRequest(qs ? path + '?' + qs : path);
  }

  function isShellKeyboardShown() {
    if (!shell || !shell.isOpen()) return false;
    const f = shell.getRenderState().field;
    return !!(f && f.focused);
  }

  // LRU thumbnail cache; a finished load redraws the grid. Cross-origin
  // images without CORS fail to load and fall back to initials.
  function getShellImage(url, kind) {
    if (kind === 'video') return getShellVideo(url);
    let entry = shellImages.get(url);
    if (entry) {
      shellImages.delete(url);
      shellImages.set(url, entry);
      return entry.ok ? entry.img : null;
    }
    if (typeof Image === 'undefined') return null;
    const img = new Image();
    entry = { img, ok: false };
    img.crossOrigin = 'anonymous';
    img.onload = () => { entry.ok = true; if (shell && shellImages.get(url) === entry) shell.touch(); };
    img.onerror = () => {};
    img.src = url;
    shellImages.set(url, entry);
    while (shellImages.size > SHELL_IMAGE_CAP) shellImages.delete(shellImages.keys().next().value);
    return null;
  }

  // Muted looping preview for a tile on screen, as the 2D ExploreTile plays it. null until it
  // has a frame (the tile shows its poster meanwhile) and always null under reduced motion.
  function getShellVideo(url) {
    if (reducedMotion || typeof document === 'undefined') return null;
    let entry = shellVideos.get(url);
    if (!entry) {
      const vid = document.createElement('video');
      entry = { vid, ok: false, used: false };
      vid.crossOrigin = 'anonymous';
      vid.muted = true;
      vid.loop = true;
      vid.playsInline = true;
      vid.preload = 'auto';
      vid.onloadeddata = () => { entry.ok = true; if (shell && shellVideos.get(url) === entry) shell.touch(); };
      vid.src = url;
      shellVideos.set(url, entry);
    }
    entry.used = true;
    if (entry.vid.paused) entry.vid.play().catch(() => {});
    return entry.ok ? entry.vid : null;
  }

  // After a main-panel paint: stop and drop the previews it did not draw.
  function sweepShellVideos(all) {
    shellVideos.forEach((entry, url) => {
      if (!all && entry.used) { entry.used = false; return; }
      try { entry.vid.pause(); entry.vid.removeAttribute('src'); entry.vid.load(); } catch (e) {}
      shellVideos.delete(url);
    });
  }

  // Thumbstick Y scrolls a tile grid smoothly, at a speed set by the
  // deflection; lists move one row per flick, repeating while held.
  function shellStickInput(sources, hasRightInput) {
    const src = sources.find((x) => x && x.handedness === 'right' && x.gamepad) ||
      (!hasRightInput ? sources.find((x) => x && x.gamepad) : null);
    const axes = (src && src.gamepad && src.gamepad.axes) || [];
    const y = axes.length >= 4 ? (axes[3] || 0) : (axes[1] || 0);
    const dir = y > 0.6 ? 1 : (y < -0.6 ? -1 : 0);
    const now = Date.now();
    if (shell.smoothScroll()) {
      const n = shellStickScroll.update(y, now);
      if (n) shell.scroll(n);
      return;
    }
    if (Math.abs(y) < 0.3) { shellStick = { dir: 0, t: 0 }; return; }
    if (!dir || (dir === shellStick.dir && now - shellStick.t < 350)) return;
    shellStick = { dir, t: now };
    if (shell.scroll(dir)) pulseInput(src, 0.12, 20);
  }

  // Trigger/mouse press on the main panel starts a drag; nav and keyboard
  // still click on press. Closing the fingers moves a hand's ray, so a pinch gets
  // about 1.5 degrees (48 canvas px) before it counts as a drag, not 12 px.
  function beginShellDrag(hit, source) {
    if (!shellDrag || !hit || hit.panel !== 'main' || shellMainY === null) return false;
    const pinch = !!source && (!!source.hand || source.targetRayMode === 'transient-pointer');
    shellDrag.begin(shellMainY, Date.now(), pinch ? 48 : 0);
    return true;
  }

  // Every frame: follow the drag, or coast after a fling. A step that hits
  // the end of the list stops the fling.
  function updateShellDrag() {
    if (!shellDrag || !isShellOpen()) return;
    const now = Date.now();
    const n = shellDrag.active()
      ? (shellMainY === null ? 0 : shellDrag.move(shellMainY, now))
      : shellDrag.tick(now);
    if (!n) return;
    if (shell.scroll(n)) {
      // Smooth grids move every frame: no haptic tick per step there.
      if (xrSession && !shell.smoothScroll()) pulseInput(activeRayInputSource, 0.1, 15);
    } else if (!shellDrag.active()) {
      shellDrag.stop();
    }
  }

  // true when the gesture was a drag, so the release must not click.
  function endShellDrag() {
    return !!(shellDrag && shellDrag.active() && shellDrag.end(Date.now()));
  }

  // Preview wheel over the main panel: one scroll step per notch, throttled.
  function shellWheel(deltaY) {
    const now = Date.now();
    if (!deltaY || now - shellWheelT < 120) return;
    shellWheelT = now;
    shell.scroll(deltaY > 0 ? 1 : -1);
  }

  // Preview physical keys type into the focused field.
  function shellKeyDown(event) {
    if (!isShellKeyboardShown() || event.metaKey || event.ctrlKey || event.altKey) return false;
    const k = event.key;
    const map = { Backspace: 'backspace', Enter: 'enter', Escape: 'close', ' ': 'space' };
    const key = map[k] || (typeof k === 'string' && k.length === 1 ? k : '');
    if (!key || !shell.type(key)) return false;
    if (event.preventDefault) { try { event.preventDefault(); } catch (e) {} }
    return true;
  }

  function onShellDirty() {
    // Keystrokes change only the keyboard texture, repainted on the next frame;
    // layout, visibility and preview state stay as they were.
    const content = shell.getRenderState().contentVersion;
    if (content === shellDirtyContent) { vrLastUiUploadT = -1; return; }
    shellDirtyContent = content;
    const open = shell.isOpen();
    if (open && !shellWasOpen) {
      // Covering the reel pauses it; closing resumes only what was playing.
      const source = getVisualSource();
      shellResumePlayback = sceneMode === 'reels' && !source.paused &&
        (source.kind === 'video' || source.kind === 'image');
      if (shellResumePlayback && callbacks.onTogglePlay) {
        try { callbacks.onTogglePlay(); } catch (e) {}
      }
      layoutShellMain(getHeadPosition());
    } else if (!open && shellWasOpen) {
      shellStick = { dir: 0, t: 0 };
      const resume = shellResumePlayback;
      shellResumePlayback = false;
      if (resume && getVisualSource().paused && callbacks.onTogglePlay) {
        try { callbacks.onTogglePlay(); } catch (e) {}
      }
    }
    shellWasOpen = open;
    layoutShellNav();
    const kb = isShellKeyboardShown();
    if (kb && !shellKbWasShown) layoutShellKeyboard(getHeadPosition());
    shellKbWasShown = kb;
    applySceneVisibility();
    vrLastUiUploadT = -1;
    emitPreviewState();
  }

  // "Exit VR & open": leave XR first so the host's navigation is not intercepted.
  function shellHandoff(path) {
    shellResumePlayback = false;
    Promise.resolve(exitVR()).then(() => {
      if (callbacks.onShellHandoff) {
        try { callbacks.onShellHandoff(path); } catch (e) {}
      }
    });
  }

  function makeShellPanel(w, h, cw, ch, segments, order) {
    const canvas = document.createElement('canvas');
    canvas.width = cw;
    canvas.height = ch;
    const texture = applyLinearSampling(new THREE.CanvasTexture(canvas));
    try { if (THREE.SRGBColorSpace !== undefined) texture.colorSpace = THREE.SRGBColorSpace; } catch (e) {}
    const geo = new THREE.PlaneGeometry(w, h, segments, 1);
    if (segments > 1) {
      // Bend around the viewer (UVs untouched, so hit math stays planar).
      const pos = geo.attributes.position;
      for (let i = 0; i < pos.count; i++) {
        const a = pos.getX(i) / SHELL_MAIN_RADIUS;
        pos.setX(i, SHELL_MAIN_RADIUS * Math.sin(a));
        pos.setZ(i, SHELL_MAIN_RADIUS * (1 - Math.cos(a)));
      }
      pos.needsUpdate = true;
    }
    const mat = new THREE.MeshBasicMaterial({
      map: texture, transparent: true, depthTest: false, side: THREE.DoubleSide,
    });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.renderOrder = order;
    mesh.visible = false;
    scene.add(mesh);
    return { canvas, ctx: canvas.getContext('2d'), texture, mesh };
  }

  function createShellMeshes() {
    const sc = getShellCanvas();
    if (!sc || !ensureShell() || !scene || !THREE || typeof document === 'undefined') return;
    if (!shellMainMesh) {
      const p = makeShellPanel(SHELL_MAIN_SIZE.w, SHELL_MAIN_SIZE.h, sc.MAIN_W, sc.MAIN_H, 24, 6);
      shellMainCanvas = p.canvas; shellMainCtx = p.ctx; shellMainTexture = p.texture; shellMainMesh = p.mesh;
      if (shellScanner && shellScanner.available()) prewarmShellScan(sc);
    }
    if (!shellNavMesh) {
      const p = makeShellPanel(SHELL_NAV_SIZE.w, SHELL_NAV_SIZE.h, sc.NAV_W, sc.NAV_H, 1, 6);
      shellNavCanvas = p.canvas; shellNavCtx = p.ctx; shellNavTexture = p.texture; shellNavMesh = p.mesh;
    }
    if (!shellKbMesh) {
      const p = makeShellPanel(SHELL_KB_SIZE.w, SHELL_KB_SIZE.h, sc.KB_W, sc.KB_H, 1, 7);
      shellKbCanvas = p.canvas; shellKbCtx = p.ctx; shellKbTexture = p.texture; shellKbMesh = p.mesh;
    }
    if (!shellRewardMesh) {
      const p = makeShellPanel(SHELL_NAV_SIZE.w * sc.REWARD_W / sc.NAV_W, SHELL_NAV_SIZE.h * sc.REWARD_H / sc.NAV_H,
        sc.REWARD_W, sc.REWARD_H, 1, 7);
      shellRewardCanvas = p.canvas; shellRewardCtx = p.ctx; shellRewardTexture = p.texture; shellRewardMesh = p.mesh;
      shellRewardPainted = null;
    }
    shellPainted = { mainVersion: -1, mainContent: -1, navVersion: -1, kbVersion: -1, kbKeys: '', mainHover: null, navHover: null, kbHover: null, seenVersion: -1, seenAt: 0 };
    shell.refreshUnread();
    shell.refreshCredits();
  }

  function headYaw() {
    try {
      if (camera && THREE) {
        const v = new THREE.Vector3();
        camera.getWorldDirection(v);
        if (Math.hypot(v.x, v.z) > 1e-4) return Math.atan2(-v.x, -v.z);
      }
    } catch (e) {}
    return 0;
  }

  // Posed once per open, level, at the bend radius straight ahead.
  function layoutShellMain(headPos) {
    if (!shellMainMesh) return;
    const yaw = headYaw();
    shellMainMesh.position.set(
      headPos.x - Math.sin(yaw) * SHELL_MAIN_RADIUS,
      headPos.y - SHELL_MAIN_DROP - SHELL_NAV_DROP / 2,
      headPos.z - Math.cos(yaw) * SHELL_MAIN_RADIUS
    );
    shellMainMesh.scale.set(SHELL_MAIN_SCALE, SHELL_MAIN_SCALE, SHELL_MAIN_SCALE);
    faceViewerLevel(shellMainMesh, headPos, 0);
  }

  // The nav bar is one piece with the dock: closed, it hangs flush under it
  // (same width and tilt, shared edge); open, the dock is hidden and the bar
  // keeps that same size under the main panel.
  let shellNavK = 1;
  let shellNavDist = 0;
  function layoutShellNav() {
    if (!shellNavMesh || !THREE) return;
    const anchor = isShellOpen() ? shellMainMesh : controlsMesh;
    if (!anchor) return;
    const open = anchor === shellMainMesh;
    const head = getHeadPosition();
    // controlsMesh is a 1.6x0.6 plane scaled to the dock's world size.
    if (!open) shellNavK = (1.6 * anchor.scale.x) / SHELL_NAV_SIZE.w;
    const anchorH = open ? SHELL_MAIN_SIZE.h * anchor.scale.y : 0.6 * anchor.scale.y;
    const place = (k) => {
      const navH = SHELL_NAV_SIZE.h * k;
      const gap = open ? navH * 0.5 : 0;
      shellNavMesh.scale.set(k, k, 1);
      shellNavMesh.quaternion.copy(anchor.quaternion);
      shellNavMesh.position.copy(anchor.position)
        .add(new THREE.Vector3(0, -(anchorH + navH) / 2 - gap, 0).applyQuaternion(anchor.quaternion));
      if (shellRewardMesh) {
        // The reward popup hangs a quarter nav height under the bar, at its scale.
        const sc = getShellCanvas();
        const rewardH = navH * sc.REWARD_H / sc.NAV_H;
        shellRewardMesh.scale.set(k, k, 1);
        shellRewardMesh.quaternion.copy(anchor.quaternion);
        shellRewardMesh.position.copy(shellNavMesh.position)
          .add(new THREE.Vector3(0, -(navH + rewardH) / 2 - navH * 0.25, 0).applyQuaternion(anchor.quaternion));
      }
    };
    place(shellNavK);
    const dist = shellNavMesh.position.distanceTo(head);
    if (!open) {
      shellNavDist = dist;
    } else if (shellNavDist > 0) {
      // Open, the bar keeps the angular size it has under the dock, so it reads
      // the same on every page even though the main panel may sit further away.
      // On a locked reel the closed bar already sits where this places it.
      place(shellNavK * dist / shellNavDist);
    }
  }

  // Keyboard: below the main panel, closer, tilted up toward the viewer.
  function layoutShellKeyboard(headPos) {
    if (!shellKbMesh) return;
    const yaw = headYaw();
    shellKbMesh.position.set(headPos.x - Math.sin(yaw) * 1.3, headPos.y - 0.55, headPos.z - Math.cos(yaw) * 1.3);
    faceViewerLevel(shellKbMesh, headPos, -0.44);
  }

  function applyShellVisibility() {
    const pointerActive = !!(xrSession || previewRunning);
    const open = pointerActive && isShellOpen();
    // fix24: the nav strip hides together with the dock (open shell keeps it).
    if (shellNavMesh) shellNavMesh.visible = pointerActive && (controlsVisible || open);
    // The popup shows even with the dock auto-hidden: rewards land mid-playback.
    if (shellRewardMesh) shellRewardMesh.visible = pointerActive && !!shellReward;
    if (shellMainMesh) shellMainMesh.visible = open;
    if (shellKbMesh) shellKbMesh.visible = open && isShellKeyboardShown();
    if (!open) return;
    // The open shell replaces the reel screen, every reel-side panel and the
    // Earth location card / preview (they would float over the shell).
    [screenMesh, eyeMeshL, eyeMeshR, sphereMesh, ambilightMesh, overlayMesh, controlsMesh, commentsMesh, guideMesh,
      earthLabelMesh, earthPreviewMesh]
      .forEach((m) => { if (m) m.visible = false; });
  }

  // Ray pre-pass shared by the laser, XR select and the preview mouse.
  // Returns { panel, distance, action } for a hit on a visible shell panel.
  function shellRaycast(origin, direction) {
    const sc = getShellCanvas();
    let found = null;
    if (sc && raycaster && shell) {
      const targets = [];
      if (shellKbMesh && shellKbMesh.visible) targets.push(shellKbMesh);
      if (shellMainMesh && shellMainMesh.visible) targets.push(shellMainMesh);
      if (shellNavMesh && shellNavMesh.visible) targets.push(shellNavMesh);
      if (targets.length) {
        try {
          raycaster.set(origin, direction);
          const hits = raycaster.intersectObjects(targets, false);
          const h = hits.find((x) => x.uv);
          if (h && h.object === shellKbMesh) {
            const action = sc.resolveKeyboardHit(h.uv.x * sc.KB_W, (1 - h.uv.y) * sc.KB_H, shell.getRenderState().field);
            found = { panel: 'kb', distance: h.distance, action };
          } else if (h) {
            const main = h.object === shellMainMesh;
            const cx = h.uv.x * (main ? sc.MAIN_W : sc.NAV_W);
            const cy = (1 - h.uv.y) * (main ? sc.MAIN_H : sc.NAV_H);
            const action = main ? sc.resolveMainHit(shell.getRenderState(), cx, cy) : sc.resolveNavHit(cx, cy);
            found = { panel: main ? 'main' : 'nav', distance: h.distance, action, y: cy };
          }
        } catch (e) {}
      }
    }
    const key = found && sc ? sc.hoverKey(found.action) : '';
    const panel = found ? found.panel : '';
    shellMainY = panel === 'main' ? found.y : null;
    if (key !== shellHover.key || panel !== shellHover.panel) {
      // Light tick as the laser lands on a new shell control (XR only).
      if (key && xrSession && !(shellDrag && shellDrag.moved() && shellDrag.active())) {
        pulseInput(activeRayInputSource, 0.15, 25);
      }
      shellHover = { panel, key };
      vrLastUiUploadT = -1;
    }
    return found;
  }

  function activateShellHit(hit) {
    if (!hit || !hit.action || !shell) return false;
    return shell.handleHit(hit.action);
  }

  // Redraws only what changed (state version or hover), so an idle shell uploads nothing.
  // Keystrokes repaint only the keyboard, whose strip echoes the field; the main
  // panel's copy of the field catches up once typing pauses.
  function updateShellTextures() {
    const sc = getShellCanvas();
    if (!sc || !shell) return;
    const state = shell.getRenderState();
    if (shellPainted.seenVersion !== state.version) {
      shellPainted.seenVersion = state.version;
      shellPainted.seenAt = vrLastUiUploadT;
    }
    const mainHover = shellHover.panel === 'main' ? shellHover.key : '';
    const navHover = shellHover.panel === 'nav' ? shellHover.key : '';
    const kbHover = shellHover.panel === 'kb' ? shellHover.key : '';
    const kbKeys = state.field.layout + ':' + !!state.field.shift;
    if (shellKbCtx && shellKbMesh && shellKbMesh.visible &&
        (shellPainted.kbHover !== kbHover || shellPainted.kbVersion !== state.version)) {
      // The keys repaint on hover, layout or shift; otherwise only the strip's text changed.
      if (shellPainted.kbHover !== kbHover || shellPainted.kbKeys !== kbKeys) {
        sc.renderKeyboard(shellKbCtx, kbHover, state.field);
      } else {
        sc.renderKeyboardField(shellKbCtx, state.field);
      }
      shellKbTexture.needsUpdate = true;
      renderStats.panelUploads += 1;
      shellPainted.kbHover = kbHover;
      shellPainted.kbKeys = kbKeys;
      shellPainted.kbVersion = state.version;
    } else if (shellKbMesh && !shellKbMesh.visible) {
      shellPainted.kbHover = null;
    }
    const now = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
    let themeT;
    if (themeSwitchAnim) {
      if (themeSwitchAnim.start === null) themeSwitchAnim.start = now;
      const k = Math.min(1, (now - themeSwitchAnim.start) / THEME_SWITCH_MS);
      themeT = themeSwitchAnim.to ? k : 1 - k;
      if (k >= 1) themeSwitchAnim = null;
    }
    if (shellReward && now >= shellReward.until) {
      shellReward = null;
      applyShellVisibility();
    }
    if (shellRewardCtx && shellRewardMesh && shellRewardMesh.visible &&
        (themeT !== undefined || shellRewardPainted !== shellReward)) {
      sc.renderRewardPopup(shellRewardCtx, shellReward);
      shellRewardTexture.needsUpdate = true;
      renderStats.panelUploads += 1;
      shellRewardPainted = shellReward;
    }
    if (shellNavCtx && shellNavMesh && shellNavMesh.visible && (themeT !== undefined ||
        shellPainted.navVersion !== state.contentVersion || shellPainted.navHover !== navHover)) {
      sc.renderNavBar(shellNavCtx, state, navHover, themeT);
      shellNavTexture.needsUpdate = true;
      renderStats.panelUploads += 1;
      shellPainted.navHover = navHover;
      shellPainted.navVersion = state.contentVersion;
    }
    const mainShown = !!(shellMainCtx && shellMainMesh && shellMainMesh.visible);
    if (!mainShown && shellVideos.size) sweepShellVideos(true);
    // A scroll is not a content change; its offset alone repaints the main panel.
    const mainScroll = state.route ? state.route.scroll : 0;
    if (mainShown &&
        (shellPainted.mainContent !== state.contentVersion || shellPainted.mainHover !== mainHover ||
          shellPainted.mainScroll !== mainScroll ||
          (shellPainted.mainVersion !== state.version && vrLastUiUploadT - shellPainted.seenAt >= SHELL_TYPING_IDLE_MS) ||
          (shellVideos.size && now - shellVideoPaintAt >= SHELL_VIDEO_FRAME_MS))) {
      sc.renderMainPanel(shellMainCtx, shellScanShown ? Object.assign({}, state, { scanHole: true }) : state,
        mainHover, getShellImage);
      sweepShellVideos(false);
      shellVideoPaintAt = now;
      shellMainTexture.needsUpdate = true;
      renderStats.panelUploads += 1;
      shellPainted.mainHover = mainHover;
      shellPainted.mainVersion = state.version;
      shellPainted.mainContent = state.contentVersion;
      shellPainted.mainScroll = mainScroll;
    }
  }

  // A rect of the main panel canvas (px) as geometry bent like the panel.
  function shellBentRect(sc, r, segments) {
    const W = SHELL_MAIN_SIZE.w;
    const H = SHELL_MAIN_SIZE.h;
    const cx = ((r.x + r.w / 2) / sc.MAIN_W - 0.5) * W;
    const cy = (0.5 - (r.y + r.h / 2) / sc.MAIN_H) * H;
    const geo = new THREE.PlaneGeometry((r.w / sc.MAIN_W) * W, (r.h / sc.MAIN_H) * H, segments, 1);
    const pos = geo.attributes.position;
    for (let i = 0; i < pos.count; i++) {
      const a = (pos.getX(i) + cx) / SHELL_MAIN_RADIUS;
      pos.setX(i, SHELL_MAIN_RADIUS * Math.sin(a));
      pos.setY(i, pos.getY(i) + cy);
      pos.setZ(i, SHELL_MAIN_RADIUS * (1 - Math.cos(a)));
    }
    pos.needsUpdate = true;
    return geo;
  }

  // The scan meshes: the sharp camera over SCAN_BOX, the blurred, dimmed copy
  // over SCAN_BODY behind it. Both sit behind the main panel's hole.
  function ensureShellScanMesh(sc) {
    if (shellScanMesh || !shellMainMesh || !THREE || !THREE.VideoTexture || !sc.SCAN_BOX || !sc.SCAN_BODY) return shellScanMesh;
    shellScanBlank = new THREE.DataTexture(new Uint8Array([0, 0, 0, 255]), 1, 1);
    try { if (THREE.SRGBColorSpace !== undefined) shellScanBlank.colorSpace = THREE.SRGBColorSpace; } catch (e) {}
    shellScanBlank.needsUpdate = true;
    const mat = new THREE.MeshBasicMaterial({ map: shellScanBlank, transparent: true, depthTest: false, side: THREE.DoubleSide });
    shellScanMesh = new THREE.Mesh(shellBentRect(sc, sc.SCAN_BOX, 12), mat);
    // Drawn just before the main panel (order 6), which shows it through its hole.
    shellScanMesh.renderOrder = 5.9;
    shellScanMesh.visible = false;
    shellMainMesh.add(shellScanMesh);

    const sideMat = new THREE.MeshBasicMaterial({
      map: shellScanBlank, color: 0x8c8c8c, transparent: true, depthTest: false, side: THREE.DoubleSide,
    });
    sideMat.onBeforeCompile = (shader) => {
      shader.fragmentShader = shader.fragmentShader.replace('#include <map_fragment>',
        THREE.ShaderChunk.map_fragment.replace('texture2D( map, vMapUv )', 'texture2D( map, vMapUv, ' + SHELL_SCAN_SIDE_LOD_BIAS.toFixed(1) + ' )'));
    };
    sideMat.customProgramCacheKey = () => 'echo-scan-side';
    const sideGeo = shellBentRect(sc, sc.SCAN_BODY, 24);
    shellScanSideUv = Float32Array.from(sideGeo.attributes.uv.array);
    shellScanSide = new THREE.Mesh(sideGeo, sideMat);
    shellScanSide.renderOrder = 5.8;
    shellScanSide.visible = false;
    shellMainMesh.add(shellScanSide);
    return shellScanMesh;
  }

  // Builds the scan meshes with the shell and compiles their shaders now, so
  // opening SCAN later does not stall a VR frame on the blurred sides' shader.
  function prewarmShellScan(sc) {
    if (!ensureShellScanMesh(sc) || !renderer || !camera || typeof renderer.compile !== 'function') return;
    // Twice: with the black placeholder (shown on open) and with a video
    // texture (three builds a separate shader to decode sRGB video).
    let video = null;
    try {
      video = new THREE.VideoTexture(document.createElement('video'));
      if (THREE.SRGBColorSpace !== undefined) video.colorSpace = THREE.SRGBColorSpace;
    } catch (e) { video = null; }
    shellScanMesh.visible = shellScanSide.visible = true;
    for (const map of [shellScanBlank, video]) {
      if (!map) continue;
      shellScanMesh.material.map = shellScanSide.material.map = map;
      try {
        // compileAsync (parallel shader compile) where three has it; it walks
        // the mesh before returning, so it can change again straight after.
        // Each mesh on its own: the main panel they hang from is still hidden.
        for (const mesh of [shellScanSide, shellScanMesh]) {
          if (typeof renderer.compileAsync === 'function') renderer.compileAsync(mesh, camera).catch(() => {});
          else renderer.compile(mesh, camera);
        }
      } catch (e) {}
    }
    shellScanMesh.material.map = shellScanSide.material.map = shellScanBlank;
    shellScanMesh.visible = shellScanSide.visible = false;
    if (video) { try { video.dispose(); } catch (e) {} }
  }

  // Points the side mesh's UVs at the camera picture cropped to cover
  // SCAN_BODY, through the texture's own repeat/offset (set for the box).
  function fitShellScanSide(sc, tex, vw, vh) {
    const body = sc.SCAN_BODY;
    const k = Math.max(body.w / vw, body.h / vh);
    const su = body.w / k / vw;
    const sv = body.h / k / vh;
    const uv = shellScanSide.geometry.attributes.uv;
    for (let i = 0; i < uv.count; i++) {
      const u = (1 - su) / 2 + su * shellScanSideUv[i * 2];
      const v = (1 - sv) / 2 + sv * shellScanSideUv[i * 2 + 1];
      uv.setXY(i, (u - tex.offset.x) / tex.repeat.x, (v - tex.offset.y) / tex.repeat.y);
    }
    uv.needsUpdate = true;
  }

  function dropShellScanTexture() {
    if (shellScanTexture) { try { shellScanTexture.dispose(); } catch (e) {} }
    shellScanTexture = null;
    shellScanVideo = null;
    if (shellScanMesh) shellScanMesh.material.map = shellScanBlank;
    if (shellScanSide) shellScanSide.material.map = shellScanBlank;
  }

  // Every frame, before the UI tick: while the scan route is on top, show the
  // viewfinder mesh (black, then the camera). The panel's hole is cut from the
  // route's first paint, so opening SCAN costs one panel redraw, not two.
  // The VideoTexture uploads each new camera frame on its own.
  function updateShellScanFrame() {
    const sc = getShellCanvas();
    const show = !!(sc && shell && shellMainMesh && shellMainMesh.visible && shell.section() === 'scan' &&
      ensureShellScanMesh(sc));
    const video = show && shellScanner ? shellScanner.frame() : null;
    // A camera that stopped (an error, a retry) leaves the box black.
    if (!video && shellScanVideo) dropShellScanTexture();
    if (video && shellScanVideo !== video) {
      dropShellScanTexture();
      const tex = applyLinearSampling(new THREE.VideoTexture(video));
      try { if (THREE.SRGBColorSpace !== undefined) tex.colorSpace = THREE.SRGBColorSpace; } catch (e) {}
      // Cover the box, centred (as the canvas viewfinder did).
      const b = sc.SCAN_BOX;
      const k = Math.max(b.w / video.videoWidth, b.h / video.videoHeight);
      const rx = b.w / k / video.videoWidth;
      const ry = b.h / k / video.videoHeight;
      tex.repeat.set(rx, ry);
      tex.offset.set((1 - rx) / 2, (1 - ry) / 2);
      // Mipmaps for the blurred sides, which sample a tiny level of it.
      tex.generateMipmaps = true;
      tex.minFilter = THREE.LinearMipmapLinearFilter;
      shellScanMesh.material.map = tex;
      fitShellScanSide(sc, tex, video.videoWidth, video.videoHeight);
      shellScanSide.material.map = tex;
      shellScanTexture = tex;
      shellScanVideo = video;
    }
    if (show === shellScanShown) return;
    shellScanShown = show;
    if (shellScanMesh) shellScanMesh.visible = show;
    if (shellScanSide) shellScanSide.visible = show;
    if (!show) dropShellScanTexture();
    // Cut or fill the panel's hole on the next UI tick.
    if (shellPainted) shellPainted.mainContent = -1;
  }

  // Session end or teardown: drop the shell without replaying a handoff.
  function resetShell(resume) {
    if (shell && shell.isOpen()) {
      if (!resume) shellResumePlayback = false;
      shell.close();
    }
    if (shellDrag) shellDrag.stop();
    shellHover = { panel: '', key: '' };
  }

  function disposeShellMeshes() {
    if (shellMainTexture) { try { shellMainTexture.dispose(); } catch (e) {} }
    if (shellNavTexture) { try { shellNavTexture.dispose(); } catch (e) {} }
    shellMainCanvas = shellMainCtx = shellMainTexture = shellMainMesh = null;
    dropShellScanTexture();
    if (shellScanBlank) { try { shellScanBlank.dispose(); } catch (e) {} }
    shellScanMesh = shellScanBlank = null;
    shellScanSide = shellScanSideUv = null;
    shellScanShown = false;
    if (shellKbTexture) { try { shellKbTexture.dispose(); } catch (e) {} }
    if (shellRewardTexture) { try { shellRewardTexture.dispose(); } catch (e) {} }
    shellRewardCanvas = shellRewardCtx = shellRewardTexture = shellRewardMesh = null;
    shellReward = shellRewardPainted = null;
    shellNavCanvas = shellNavCtx = shellNavTexture = shellNavMesh = null;
    shellKbCanvas = shellKbCtx = shellKbTexture = shellKbMesh = null;
    shellKbWasShown = false;
    shellImages.clear();
    sweepShellVideos(true);
  }

  const shellFacade = {
    // false when the shell modules are not loaded (caller falls back to 2D).
    open(path, opts) {
      if (!ensureShell()) return false;
      shell.open(path, opts);
      return true;
    },
    handoff(path, title, message) {
      if (!ensureShell()) return false;
      shell.showHandoff(path, title, message);
      return true;
    },
    close() { if (shell) shell.close(); },
    // SCAN QR, as the header tile does; false without the shell or a camera API.
    scan() { return !!(ensureShell() && shell.startScan()); },
    // The running scan's decode stats, or null.
    scanStats() { return shellScanner && shellScanner.stats ? shellScanner.stats() : null; },
    isOpen: isShellOpen,
    section() { return shell ? shell.section() : null; },
    getRenderState() { return shell ? shell.getRenderState() : null; },
    scroll(delta) { return shell ? shell.scroll(delta) : false; },
    type(key) { return shell ? shell.type(key) : false; },
    // Share sheet for a reel or pack ({kind, target_id, title}), by default the
    // current reel; false without the shell.
    share(opts) {
      if (!ensureShell()) return false;
      let o = opts;
      if (!o) {
        const list = (callbacks.getPlaylist && callbacks.getPlaylist()) || [];
        const item = list[callbacks.getCurrentIndex ? callbacks.getCurrentIndex() : 0] || {};
        o = { kind: 'reel', target_id: item.post_id, title: item.title || item.filename || 'Shared reel' };
      }
      return !!shell.share(o);
    },
    refreshUnread() { if (shell) shell.refreshUnread(); },
    noteReward(result) {
      if (shell) shell.noteReward(result);
      if (!result || !result.credit_awarded) return;
      shellReward = {
        amount: Math.max(1, Number(result.credits_awarded_amount) || 1),
        jackpot: result.jackpot || null,
        until: nowMs() + (result.jackpot ? SHELL_JACKPOT_MS : SHELL_REWARD_MS),
      };
      applyShellVisibility();
      vrLastUiUploadT = -1;
    },
  };
  // </vr-shell-glue>

  // ─── Telemetry Event Dispatcher ─────────────────────────────────────
  function emitPreviewState() {
    if (typeof window === 'undefined') return;
    const state = getPreviewState();
    try {
      window.dispatchEvent(new CustomEvent('echo:webxr-preview-state', { detail: state }));
    } catch (e) {}
  }

  function getPreviewState() {
    return {
      running: !!previewRunning,
      presenting: !!xrSession,
      xrCompat: xrCompatStatus,
      cameraMode: previewCameraMode,
      sceneMode,
      shell: shell ? shell.section() : null,
      stereo: stereoMode,
      sourceStereo,
      textureStereo,
      projection: sourceProjection,
      reducedMotion,
      curvatureMode: getCurvatureMode(),
      lockToViewer,
      controlsVisible,
      hoveredButton,
      pressedButton,
      renderStats: { ...renderStats },
      earthState: getEarthState(),
      world: { theme: readVRTheme(), dim: worldDim },
    };
  }

  function readVRTheme() {
    const ui = getUICanvas();
    return ui && typeof ui.getTheme === 'function' ? ui.getTheme() : readPageTheme();
  }

  // ─── Frame Rendering Loop ───────────────────────────────────────────
  let vrLastUiUploadT = -1;
  let lastRenderError = '';
  let renderErrorWarned = false;

  function renderStereoPair() {
    const cssW = (previewCanvas && previewCanvas.clientWidth) || 960;
    const cssH = (previewCanvas && previewCanvas.clientHeight) || 540;
    const halfW = cssW / 2;
    // A stereo source shows each eye's half like the headset does: the eye
    // meshes (layers 1/2) replace the left-eye screen for the pair.
    const sphereShown = !!(sphereMesh && sphereMesh.visible);
    const perEye = !!(textureStereo !== 'mono' && eyeTextures &&
      ((screenMesh && screenMesh.visible) || sphereShown));
    if (perEye && sphereShown) syncSphereMaps(true);
    if (perEye) {
      ensureEyeMeshes();
      eyeMeshL.material.map = eyeTextures.L;
      eyeMeshR.material.map = eyeTextures.R;
      eyeMeshL.visible = true;
      eyeMeshR.visible = true;
      screenMesh.material.visible = false;
    }
    const baseMask = camera.layers.mask;
    renderer.setScissorTest(true);
    camera.position.x -= 0.032;
    camera.updateMatrixWorld();
    if (perEye) camera.layers.mask = baseMask | 0b010;
    renderer.setViewport(0, 0, halfW, cssH);
    renderer.setScissor(0, 0, halfW, cssH);
    renderer.render(scene, camera);
    camera.position.x += 0.064;
    camera.updateMatrixWorld();
    if (perEye) camera.layers.mask = baseMask | 0b100;
    renderer.setViewport(halfW, 0, cssW - halfW, cssH);
    renderer.setScissor(halfW, 0, cssW - halfW, cssH);
    renderer.render(scene, camera);
    camera.layers.mask = baseMask;
    camera.position.x -= 0.032;
    camera.updateMatrixWorld();
    renderer.setScissorTest(false);
    renderer.setViewport(0, 0, cssW, cssH);
    if (perEye) applyStereoVisibility();
  }

  function onPreviewFrame(time) {
    if (!previewRunning) return;

    updatePreviewSize(previewCanvas);
    applySceneVisibility();
    updateWorld(time);
    updateGroundGlobe(time);
    updateScreenLookFade();

    if (sceneMode === 'reels') {
      updateVisualTexture(getVisualSource());
      updateGlowColor(time, 120);
      applyGlowColor();
      refreshOverlayTexture(time);
      // Paused reels reveal the dock (same rule as the XR loop).
      if (getVisualSource().paused && !controlsVisible) showControls();
      renderStats.earthDrawCalls = 0;
      renderStats.reelDrawCalls = 1;
    } else if (sceneMode === 'earth') {
      advanceEarthZoom(time);
      advanceEarthSpin(time);
      updateEarthDressing(time);
      renderStats.earthDrawCalls = 1;
      renderStats.starDrawCalls = 1;
      renderStats.reelDrawCalls = 0;
      if (earthPreviewLocationIndex >= 0 && earthPreviewItems.length > 0) {
        renderStats.earthPreviewUploads = (renderStats.earthPreviewUploads || 0) + 1;
      }
    }

    updateShellDrag();
    // UI canvases redraw at ~10 Hz (old VR_UI_MIN_INTERVAL semantics);
    // every-frame 1024×384 redraws stall software GL.
    updateShellScanFrame();
    if (vrLastUiUploadT < 0 || (time - vrLastUiUploadT) >= 100) {
      vrLastUiUploadT = time;
      updateUiTextures();
    }

    if (previewCameraMode === 'orbit') {
      if (orbitControls) orbitControls.update();
      else applyPreviewCamera();
    } else {
      applyPreviewCamera();
    }
    // Headset POV mirrors the XR lock: the screen stays perpendicular and
    // centered on the simulated gaze (upstream parity).
    if (sceneMode === 'reels' && lockApplies() && previewCameraMode === 'headset' && !isPackExperience()) {
      applyLockToViewer();
    } else {
      followAngles = null; // the next lock snaps to the gaze
    }
    commitScreenTransform();
    layoutControlsDock();
    updatePreviewLaser();
    updateSpherePose();

    if (renderer && scene && camera) {
      if (stereoMode && previewCanvas) {
        try {
          renderStereoPair();
        } catch (e) {
          lastRenderError = String((e && e.message) || e);
          if (!renderErrorWarned) {
            renderErrorWarned = true;
            console.warn('[WebXRVR] Stereo preview render failed:', e);
          }
          try {
            renderer.setScissorTest(false);
            renderer.render(scene, camera);
          } catch (e2) {
            lastRenderError = String((e2 && e2.message) || e2);
          }
        }
      } else {
        try {
          renderer.setScissorTest(false);
          renderer.render(scene, camera);
        } catch (e) {
          lastRenderError = String((e && e.message) || e);
          if (!renderErrorWarned) {
            renderErrorWarned = true;
            console.warn('[WebXRVR] Preview render failed:', e);
          }
        }
      }
    }

    // Throttle telemetry event dispatches (every 250ms)
    if (time - lastPreviewEmitTime >= 250) {
      lastPreviewEmitTime = time;
      emitPreviewState();
    }

    if (typeof window !== 'undefined' && previewRunning) {
      previewAnimId = window.requestAnimationFrame(onPreviewFrame);
    }
  }

  // ─── Preview Management ─────────────────────────────────────────────
  function ensureOrbitControls(canvas) {
    ensureThree();
    if (!THREE || !THREE.OrbitControls || orbitControls || !camera) return orbitControls;
    try {
      const hasDocListener = typeof document !== 'undefined' && typeof document.addEventListener === 'function';
      const hasCanvasOwner = canvas && canvas.ownerDocument && typeof canvas.ownerDocument.addEventListener === 'function';
      if (!hasDocListener && !hasCanvasOwner) return null;
      orbitControls = new THREE.OrbitControls(camera, canvas);
      orbitControls.enableDamping = true;
      orbitControls.dampingFactor = 0.05;
      orbitControls.enabled = (previewCameraMode === 'orbit');
    } catch (e) {
      orbitControls = null;
    }
    return orbitControls;
  }

  // Raycasts a client-pixel pointer into the shared scene. Restores the old
  // preview hover behavior (controls dock UV hit → button index, earth
  // heat-zone hit) that the first shrink dropped.
  function previewRayAt(clientX, clientY) {
    if (!previewCanvas || !camera || !THREE) return null;
    let rect = null;
    try {
      rect = previewCanvas.getBoundingClientRect ? previewCanvas.getBoundingClientRect() : null;
    } catch (e) { rect = null; }
    const w = (rect && rect.width) || previewCanvas.clientWidth || 960;
    const h = (rect && rect.height) || previewCanvas.clientHeight || 540;
    if (!raycaster) ensureThree();
    if (!raycaster) return null;
    const ndc = new THREE.Vector2(
      (((clientX - (rect ? rect.left : 0)) / Math.max(1, w)) * 2) - 1,
      -(((clientY - (rect ? rect.top : 0)) / Math.max(1, h)) * 2) + 1
    );
    try {
      raycaster.setFromCamera(ndc, camera);
      return { origin: raycaster.ray.origin.clone(), direction: raycaster.ray.direction.clone() };
    } catch (e) {
      return null;
    }
  }

  function updatePreviewHover(clientX, clientY) {
    const ray = previewRayAt(clientX, clientY);
    if (!ray) return null;
    // Cache for the persistent preview head-ray (Workstream D).
    previewHoverRay = { origin: ray.origin, direction: ray.direction };
    const shellHit = shellRaycast(ray.origin, ray.direction);
    if (shellHit) {
      hoveredButton = -1;
      return { ray, hit: null, controlIndex: -1, panelDesc: '', shell: shellHit };
    }
    let controlIndex = -1;
    if (controlsVisible && controlsMesh && controlsMesh.visible !== false && controlsCanvas) {
      try {
        raycaster.set(ray.origin, ray.direction);
        const hits = raycaster.intersectObject(controlsMesh, false);
        if (hits.length > 0 && hits[0].uv) {
          controlIndex = controlIndexFromUV(hits[0].uv);
        }
      } catch (e) {}
    }
    hoveredButton = controlIndex;
    // Comments panel hover (shared region resolver; also feeds cPanelHover
    // for stick-scroll targeting in preview).
    let panelDesc = '';
    if (sceneMode !== 'earth' && controlIndex < 0 && commentsPanelVisible &&
        commentsMesh && commentsMesh.visible !== false && raycaster) {
      try {
        raycaster.set(ray.origin, ray.direction);
        const hits = raycaster.intersectObject(commentsMesh, false);
        if (hits.length > 0 && hits[0].uv) {
          panelDesc = commentsRegionFromUV(hits[0].uv);
          cPanelHover = panelDesc;
        }
      } catch (e) {}
    }
    if (sceneMode === 'earth' && controlIndex < 0) {
      const earthPanel = earthHudPanelHit(ray.origin, ray.direction);
      if (earthPanel) {
        updateEarthHoverFromRay(ray.origin, ray.direction); // keeps the location + button highlight
        return { ray, hit: null, controlIndex, panelDesc, earthPanel };
      }
      const hit = hitTestEarth(ray.origin, ray.direction);
      updateEarthHoverFromRay(ray.origin, ray.direction);
      return { ray, hit, controlIndex, panelDesc };
    }
    return { ray, hit: null, controlIndex, panelDesc };
  }

  // Resizes the dock canvas to the fitted logical size. The texture is
  // disposed so three reallocates its (immutable) GPU storage at the new size,
  // and the mesh is rescaled to keep the controls' physical size.
  function resizeControlsCanvas(size) {
    if (!controlsCanvas || !size) return;
    if (size.w === controlsLogicalW && size.h === controlsLogicalH) return;
    controlsLogicalW = size.w;
    controlsLogicalH = size.h;
    controlsCanvas.width = size.w * UI_PANEL_RES;
    controlsCanvas.height = size.h * UI_PANEL_RES;
    if (controlsCtx && controlsCtx.setTransform) controlsCtx.setTransform(UI_PANEL_RES, 0, 0, UI_PANEL_RES, 0, 0);
    if (controlsTexture) { try { controlsTexture.dispose(); } catch (e) {} }
    layoutControlsDock();
  }

  // Maps a controls-dock UV hit to a button index (shared by preview
  // hover, XR hover, and XR select handling).
  function controlIndexFromUV(uv) {
    if (!uv) return -1;
    const ui = getUICanvas();
    if (!ui) return -1;
    const w = controlsLogicalW;
    const h = controlsLogicalH;
    const cx = uv.x * w;
    const cy = (1 - uv.y) * h;
    const source = getVisualSource();
    let itemState = {};
    if (callbacks.getCurrentItemState) {
      try { itemState = callbacks.getCurrentItemState() || {}; } catch (e) {}
    }
    try {
      return ui.resolveControlsHit(cx, cy, {
        source,
        itemState,
        sceneMode,
        packMode: isPackExperience(),
        screenPicker: screenDockState(),
      });
    } catch (e) {
      return -1;
    }
  }

  // Shared per-frame laser updater (both loops). Raycast order mirrors
  // upstream: reels → dock, comments panel, screen; earth → dock, globe.
  // Returns the hovered dock button index (or -1).
  function updateLaserPointer(origin, direction) {
    if (!laserLine || !reticleMesh || !origin || !direction || !raycaster) return -1;
    let dist = 3;
    let hovering = -1;
    let overScreen = false;
    let onDome = false;
    let screenHitUv = null;
    // Panel hover region is recomputed from the ray every frame (drives
    // hover highlighting + stick-scroll targeting in both loops).
    cPanelHover = '';
    try {
      raycaster.set(origin, direction);
      const shellHit = shellRaycast(origin, direction);
      if (shellHit) {
        dist = shellHit.distance;
        hovering = -2; // shell panel hover (lit laser; highlight is drawn on the panel)
      } else if (sceneMode === 'earth') {
        if (controlsVisible && controlsMesh && controlsMesh.visible !== false) {
          const hits = raycaster.intersectObject(controlsMesh, false);
          if (hits.length > 0) {
            dist = hits[0].distance;
            hovering = hits[0].uv ? controlIndexFromUV(hits[0].uv) : -1;
          }
        }
        let carded = false;
        if (hovering < 0) {
          const card = earthHudPanelHit(origin, direction);
          if (card) {
            dist = card.distance;
            hovering = -2; // card hover (lit laser; button highlight is drawn on the card)
            carded = true;
          }
          raycaster.set(origin, direction);
        }
        if (hovering < 0 && !carded && earthMesh && earthGroup && earthGroup.visible !== false) {
          const hit = hitTestEarth(origin, direction);
          if (hit.hit) {
            dist = hit.dist;
            hovering = hit.zoneIndex >= 0 ? -2 : -1; // -2 = globe hover (no dock button)
          }
        }
      } else {
        if (controlsVisible && controlsMesh && controlsMesh.visible !== false) {
          const hits = raycaster.intersectObject(controlsMesh, false);
          if (hits.length > 0) {
            dist = hits[0].distance;
            hovering = hits[0].uv ? controlIndexFromUV(hits[0].uv) : -1;
          }
        }
        if (hovering < 0 && commentsMesh && commentsMesh.visible !== false) {
          const hits = raycaster.intersectObject(commentsMesh, false);
          if (hits.length > 0) {
            dist = hits[0].distance;
            hovering = -2;
            // Resolve the panel region (tab / scroll / like / seek / ...).
            try {
              const ui = getUICanvas();
              if (hits[0].uv && ui && typeof ui.resolveCommentsPanelRegion === 'function') {
                const w = ui.CPANEL_W;
                const h = ui.CPANEL_H;
                lastCommentsCanvasX = hits[0].uv.x * w;
                lastCommentsCanvasY = (1 - hits[0].uv.y) * h;
                const comments = callbacks.getComments ? callbacks.getComments() : [];
                cPanelHover = ui.resolveCommentsPanelRegion(
                  lastCommentsCanvasX, lastCommentsCanvasY,
                  { comments, cPanelTab, cPanelScrollY, ...commentsPanelItem() }) || '';
              }
            } catch (e) {}
          }
        }
        if (hovering < 0 && screenMesh && screenMesh.visible !== false) {
          const hits = raycaster.intersectObject(screenMesh, false);
          if (hits.length > 0) {
            dist = hits[0].distance;
            overScreen = true;
            screenHitUv = hits[0].uv || null;
          }
        }
        // A 180/360 post hides the flat screen behind its dome. Nothing else
        // hit: end on the dome, where the wearer looks, not 3 m out where the
        // dot shows double.
        if (hovering < 0 && !overScreen && sphereMesh && sphereMesh.visible) {
          const domeDist = raySphereHit(origin, direction, sphereMesh.position, SPHERE_RADIUS_M);
          if (domeDist > 0) {
            dist = domeDist;
            onDome = true;
          }
        }
      }
      // Track hover over a pop-up comment on the reels screen (panel closed).
      overlayHoverId = null;
      if (!commentsPanelVisible && overScreen && screenHitUv && overlayRegions.length > 0) {
        overlayHoverId = overlayCommentFromUV(screenHitUv);
      }
    } catch (e) {}
    const isHover = hovering >= 0 || overScreen || hovering === -2;
    dist = Math.max(0.2, Math.min(30, dist));
    try {
      laserPositions[0] = origin.x;
      laserPositions[1] = origin.y;
      laserPositions[2] = origin.z;
      laserPositions[3] = origin.x + direction.x * dist;
      laserPositions[4] = origin.y + direction.y * dist;
      laserPositions[5] = origin.z + direction.z * dist;
      laserLine.geometry.attributes.position.needsUpdate = true;
      laserLine.material.opacity = isHover ? 1.0 : 0.7;
      // The billboarded reticle floats just off the surface (never buried in
      // it) and ignores depth like the legacy always-on-top dot, so oblique
      // hits on the curved screen can never clip it into a half circle.
      const pull = Math.min(RETICLE_PULLBACK, Math.max(0, dist - 0.05));
      reticleMesh.position.set(
        origin.x + direction.x * (dist - pull),
        origin.y + direction.y * (dist - pull),
        origin.z + direction.z * (dist - pull)
      );
      if (camera) {
        try { reticleMesh.quaternion.copy(camera.quaternion); } catch (e2) {}
      }
      // On the dome the dot grows with distance to look as big as at 3 m.
      const s = (isHover ? 0.07 : 0.045) * (onDome ? dist / 3 : 1);
      reticleMesh.scale.set(s, s, 1);
      reticleMesh.material.opacity = isHover ? 1.0 : 0.85;
    } catch (e) {}
    return hovering;
  }

  // Persistent preview head-ray: follows the cached mouse hover ray, else
  // fires from the head straight ahead (always visible per requirement).
  function updatePreviewLaser() {
    let origin = null;
    let direction = null;
    if (previewHoverRay && previewHoverRay.origin && previewHoverRay.direction) {
      origin = previewHoverRay.origin;
      direction = previewHoverRay.direction;
    } else if (camera && THREE) {
      origin = camera.position;
      try {
        if (!scratchVec2) scratchVec2 = new THREE.Vector3();
        direction = scratchVec2.set(0, 0, -1).applyQuaternion(camera.quaternion).normalize().clone();
      } catch (e) {
        direction = null;
      }
    }
    if (origin && direction) {
      const hovered = updateLaserPointer(origin, direction);
      if (hovered >= 0) hoveredButton = hovered;
    }
  }

  // Shared-laser source preference (upstream pointerEligible): the right
  // hand drives the laser/hover when tracked, else the first source. A visionOS
  // pinch wins over both: it is the input that clicks, the hands never do. Pure
  // (testable) — handedness comes straight from the XR input source.
  function pickPointerSource(sources) {
    const list = (sources || []).filter(Boolean);
    if (list.length === 0) return null;
    const pinch = list.find((s) => s.targetRayMode === 'transient-pointer');
    const right = list.find((s) => s && s.handedness === 'right');
    return pinch || right || list[0];
  }

  // The ray the laser currently shows (per-frame copy). Trigger clicks from
  // the same hand reuse it, so a click always honors the visible highlight
  // instead of a fresh (moved) ray.
  function chooseSelectRay(evHandedness) {
    try {
      if (activeRayOrigin && activeRayDir && activeRayHandedness &&
          evHandedness && evHandedness === activeRayHandedness) {
        return { origin: activeRayOrigin, direction: activeRayDir, reused: true };
      }
    } catch (e) {}
    return null;
  }

  // XR per-frame: the preferred controller drives the shared laser and
  // hover highlight (upstream processInput, single active ray). The ray is
  // stored so onVRSelect can reuse exactly what the user saw highlighted.
  function updateControllerLasers(frame, sessionOverride) {
    if (!renderer || !raycaster || !THREE) return;
    try {
      if (!activeRayOrigin) activeRayOrigin = new THREE.Vector3();
      if (!activeRayDir) activeRayDir = new THREE.Vector3();
      const session = sessionOverride || xrSession;
      let origin = null, direction = null, handedness = '';
      let noInputSources = false;
      if (session) {
        let sources = [];
        try { sources = Array.from(session.inputSources || []); } catch (e) {}
        noInputSources = sources.length === 0;
        const preferred = pickPointerSource(sources);
        activeRayInputSource = preferred || null;
        if (preferred) {
          const pose = sourceTargetPose(preferred, frame);
          if (pose && pose.dir) {
            origin = pose.pos;
            direction = pose.dir;
            handedness = preferred.handedness || '';
          }
        }
      }
      // No controller or hand in the session: the controller object still sits at the
      // identity pose, so a ray from it would draw a laser out of the world origin.
      if (noInputSources) {
        if (laserLine) laserLine.visible = false;
        if (reticleMesh) reticleMesh.visible = false;
        return;
      }
      if (laserLine && !laserLine.visible) laserLine.visible = true;
      if (reticleMesh && !reticleMesh.visible) reticleMesh.visible = true;
      if ((!origin || !direction) && vrControllers.length > 0) {
        // Fallback: first tracked controller matrix (frame pose unavailable).
        const controller = vrControllers[0];
        if (controller) {
          if (!scratchMat4) scratchMat4 = new THREE.Matrix4();
          if (!scratchVec) scratchVec = new THREE.Vector3();
          if (!scratchVec2) scratchVec2 = new THREE.Vector3();
          scratchMat4.identity().extractRotation(controller.matrixWorld);
          scratchVec.setFromMatrixPosition(controller.matrixWorld);
          scratchVec2.set(0, 0, -1).applyMatrix4(scratchMat4).normalize();
          origin = { x: scratchVec.x, y: scratchVec.y, z: scratchVec.z };
          direction = { x: scratchVec2.x, y: scratchVec2.y, z: scratchVec2.z };
          handedness = '';
        }
      }
      if (!origin || !direction) return;
      activeRayOrigin.set(origin.x, origin.y, origin.z);
      activeRayDir.set(direction.x, direction.y, direction.z).normalize();
      activeRayHandedness = handedness;
      const hovered = updateLaserPointer(activeRayOrigin, activeRayDir);
      hoveredButton = hovered >= 0 ? hovered : -1;
      // XR hover highlight + preview fetch follow the same controller ray
      // (the laser helper only reports globe-vs-dock for its visuals).
      // Change-guarded inside: holding still never refetches.
      updateEarthHoverFromRay(activeRayOrigin, activeRayDir);
      if (earthDragging && earthXrGrabActive && sceneMode === 'earth') {
        const grabHit = hitTestEarth(activeRayOrigin, activeRayDir);
        if (grabHit.hit && grabHit.local) updateEarthDrag(grabHit, earthDragSource);
      }
    } catch (e) {}
  }

  function toggleControlsVisibility() {
    controlsVisible = !controlsVisible;
    applySceneVisibility();
    vrLastUiUploadT = -1;
    emitPreviewState();
    return controlsVisible;
  }

  // ─── Controls visibility (upstream show/hide + 5 s auto-hide) ────────
  // The B button (and empty-space taps) toggle the dock + guide together.
  function resetAutoHideTimer() {
    clearAutoHideTimer();
    if (!getVisualSource().paused) {
      try {
        controlsAutoHideTimer = setTimeout(function() {
          // fix24: a pointer resting on the dock or nav strip keeps them up.
          if (hoveredButton >= 0 || shellHover.panel === 'nav') { resetAutoHideTimer(); return; }
          controlsVisible = false;
          applySceneVisibility();
        }, CONTROLS_AUTO_HIDE_MS);
      } catch (e) { controlsAutoHideTimer = null; }
    }
  }

  function clearAutoHideTimer() {
    if (controlsAutoHideTimer) {
      try { clearTimeout(controlsAutoHideTimer); } catch (e) {}
      controlsAutoHideTimer = null;
    }
  }

  function showControls() {
    controlsVisible = true;
    applySceneVisibility();
    resetAutoHideTimer();
  }

  function hideControls() {
    controlsVisible = false;
    screenPickerOpen = false;
    applySceneVisibility();
    clearAutoHideTimer();
  }

  function toggleControls() {
    if (controlsVisible) hideControls();
    else showControls();
  }

  // v8.4 XR telemetry (playback-investigation §4 workflow): per-frame
  // intervals + upload counters POSTed ~1 Hz to the existing
  // /api/reels/diag endpoint while presenting. dtMaxMs spikes attribute
  // stalls to upload vs idle frames (uploadMaxMs measures JS return only).
  let xrDiagFrames = 0;
  let xrDiagMaxDt = 0;
  let xrDiagLastT = -1;
  let xrDiagLastPost = 0;
  const xrDiagBases = {};

  function resetXRDiag() {
    xrDiagFrames = 0;
    xrDiagMaxDt = 0;
    xrDiagLastT = -1;
    xrDiagLastPost = 0;
    for (const k of ['videoUploads', 'overlayUploads', 'dockUploads', 'panelUploads',
                     'guideUploads', 'transChanges', 'transClears', 'transNotReady']) {
      xrDiagBases[k] = renderStats[k] || 0;
    }
  }

  function xrDiagDelta(k) {
    return (renderStats[k] || 0) - (xrDiagBases[k] || 0);
  }

  // Last reel switch: load start to first decoded frame, reported by the host
  // page (docs/vr-playback-reverse-engineering.md, step 0.5 baseline).
  let lastSwitchTiming = null;
  function noteSwitchTiming(ms, src, fromCache) {
    lastSwitchTiming = {
      ms: Math.round(Number(ms) || 0),
      src: String(src || '').split('?')[0].split('/').pop().slice(-80),
      fromCache: !!fromCache,
    };
  }

  // Mid-play stalls of the active video: a 'waiting' after playback started
  // (not while seeking), timed until it plays again or the source changes.
  // Startup waits are switchMs. Bound every frame by the loading state
  // (fix26); only the diag POST stays behind ?xrdiag=1.
  let stallEl = null;
  let stallStart = -1;
  let stallCount = 0;
  let stallMs = 0;
  let stallPosted = { count: 0, ms: 0 };
  function stallNow() { return typeof performance !== 'undefined' ? performance.now() : Date.now(); }
  function onStallWaiting() {
    if (!stallEl || stallStart >= 0 || stallEl.seeking || !(Number(stallEl.currentTime) > 0)) return;
    stallStart = stallNow();
    stallCount += 1;
  }
  function onStallEnd() {
    if (stallStart < 0) return;
    stallMs += stallNow() - stallStart;
    stallStart = -1;
  }
  function trackStalls(el) {
    if (el === stallEl) return;
    const events = { waiting: onStallWaiting, playing: onStallEnd, emptied: onStallEnd };
    if (stallEl && stallEl.removeEventListener) {
      for (const k in events) stallEl.removeEventListener(k, events[k]);
    }
    onStallEnd();
    stallEl = el && el.addEventListener ? el : null;
    if (stallEl) for (const k in events) stallEl.addEventListener(k, events[k]);
  }

  function postXRDiag(time) {
    // Debug-only: never sends anything unless ?xrdiag=1 opted in.
    if (!debugFlags.xrdiag) return;
    try {
      try {
        const vs = getVisualSource();
        trackStalls(vs && vs.kind === 'video' ? vs.element : null);
      } catch (e) {}
      if (xrDiagLastT >= 0) {
        const dt = time - xrDiagLastT;
        xrDiagFrames += 1;
        if (dt > xrDiagMaxDt) xrDiagMaxDt = dt;
      }
      xrDiagLastT = time;
      if (time - xrDiagLastPost < 1000) return;
      // v8.12: current video source basename so capture sessions are
      // self-describing (condition + file need no out-of-band narration).
      // v8.17: requested vs granted session features — on-device proof of
      // the session configuration behind each run.
      let visualSrc = '';
      try {
        const vs = typeof getVisualSource === 'function' ? getVisualSource() : null;
        const raw = (vs && vs.element && (vs.element.currentSrc || vs.element.src)) || '';
        visualSrc = String(raw).split('?')[0].split('/').pop().slice(-80);
      } catch (e) { visualSrc = ''; }
      let grantedFeatures = null;
      try {
        const ef = xrSession && xrSession.enabledFeatures;
        grantedFeatures = ef ? Array.from(ef) : null;
      } catch (e) { grantedFeatures = null; }
      const payload = {
        engine: VR_VERSION,
        src: visualSrc,
        sessionFeatures: {
          requested: lastSessionRequestedFeatures,
          granted: grantedFeatures,
          renderer: lastRendererOpts,
        },
        xrFrames: xrDiagFrames,
        dtMaxMs: Math.round(xrDiagMaxDt * 10) / 10,
        videoUploads: xrDiagDelta('videoUploads'),
        overlayUploads: xrDiagDelta('overlayUploads'),
        dockUploads: xrDiagDelta('dockUploads'),
        panelUploads: xrDiagDelta('panelUploads'),
        guideUploads: xrDiagDelta('guideUploads'),
        transChanges: xrDiagDelta('transChanges'),
        transClears: xrDiagDelta('transClears'),
        transNotReady: xrDiagDelta('transNotReady'),
        screenScale,
        screenDistance,
        uploadMode: videoUploadMode,
        locked: lockToViewer,
        flags: { ...debugFlags },
        switchMs: lastSwitchTiming ? lastSwitchTiming.ms : null,
        switchSrc: lastSwitchTiming ? lastSwitchTiming.src : null,
        switchFromCache: lastSwitchTiming ? lastSwitchTiming.fromCache : null,
      };
      // Stalls since the last post; an ongoing stall counts up to now.
      const stallTotal = stallMs + (stallStart >= 0 ? stallNow() - stallStart : 0);
      payload.stalls = stallCount - stallPosted.count;
      payload.stallMs = Math.round(stallTotal - stallPosted.ms);
      payload.stalling = stallStart >= 0;
      stallPosted = { count: stallCount, ms: stallTotal };
      xrDiagFrames = 0;
      xrDiagMaxDt = 0;
      resetXRDiag();
      xrDiagLastT = time;
      xrDiagLastPost = time;
      if (typeof fetch === 'function') {
        fetch('/api/reels/diag', {
          method: 'POST',
          keepalive: true,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        }).catch(() => {});
      }
    } catch (e) {}
  }

  // Haptic click on XR interactions (upstream pulseInput).
  function pulseInput(source, strength, ms) {
    const actuator = source && source.gamepad && source.gamepad.hapticActuators &&
      source.gamepad.hapticActuators[0];
    if (!actuator || typeof actuator.pulse !== 'function') return;
    try {
      const r = actuator.pulse(strength === undefined ? 0.45 : strength, ms === undefined ? 120 : ms);
      if (r && typeof r.catch === 'function') r.catch(() => {});
    } catch (e) {}
  }

  // OrbitControls moves the orbit camera itself, so read its angles back before adding a key step.
  function syncOrbitFromCamera() {
    if (!orbitControls || !orbitControls.enabled || !camera) return;
    const ox = camera.position.x - PREVIEW_ORBIT_TARGET.x;
    const oy = camera.position.y - PREVIEW_ORBIT_TARGET.y;
    const oz = camera.position.z - PREVIEW_ORBIT_TARGET.z;
    const d = Math.sqrt(ox * ox + oy * oy + oz * oz);
    if (!d) return;
    previewOrbitDistance = d;
    previewOrbitPitch = Math.asin(oy / d);
    previewOrbitYaw = Math.atan2(ox, oz);
  }

  // A drag of (dx, dy) CSS pixels: look around (headset POV) or orbit (orbit inspect).
  function lookPreviewBy(dx, dy) {
    const sensitivity = 0.006;
    if (previewCameraMode === 'orbit') {
      syncOrbitFromCamera();
      previewOrbitYaw -= dx * sensitivity;
      previewOrbitPitch = Math.max(-1.35, Math.min(1.35, previewOrbitPitch + dy * sensitivity));
    } else {
      previewYaw -= dx * sensitivity;
      previewPitch = Math.max(-1.35, Math.min(1.35, previewPitch - dy * sensitivity));
    }
    applyPreviewCamera();
  }

  // Keys on the focused preview canvas. An arrow acts like a short drag that way: it looks
  // around or orbits, and in the Earth scene it turns the globe (Shift+arrow looks, as
  // Shift-drag does). + and − zoom like the wheel. Other keys fall through to the player's
  // own shortcuts (Space, N/P, A/D, M).
  const PREVIEW_KEY_DRAG_PX = 30;
  function previewKeyDown(event) {
    if (event.metaKey || event.ctrlKey || event.altKey) return false;
    const arrow = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[event.key];
    const zoom = { '+': 1, '=': 1, '-': -1, '_': -1 }[event.key] || 0;
    if (arrow) {
      const dx = arrow[0] * PREVIEW_KEY_DRAG_PX;
      const dy = arrow[1] * PREVIEW_KEY_DRAG_PX;
      if (sceneMode === 'earth' && !event.shiftKey) {
        // The globe's surface moves the way the arrow points, as it follows a drag.
        earthTouchInput();
        earthFling = { yaw: 0, pitch: 0 };
        if (earthFocus && earthZoom > 1.0001 && earthTopdownActive()) {
          // Zoomed in: pan the map by what the thumbstick covers in 0.1 s (0.09 m of surface).
          earthTopdownNudge(arrow[0], -arrow[1], 0.09 / (Math.max(1, earthEffectiveK(earthZoom)) * earthVisibleRadius(earthZoom)));
        } else {
          const step = 0.12 / Math.max(1, Math.sqrt(earthZoom));
          rotateEarth(arrow[0] * step, arrow[1] * step);
        }
      } else {
        lookPreviewBy(dx, dy);
      }
    } else if (zoom && sceneMode === 'earth') {
      adjustEarthZoom(zoom > 0 ? EARTH_ZOOM_STEP : 1 / EARTH_ZOOM_STEP);
    } else if (zoom && previewCameraMode === 'orbit') {
      syncOrbitFromCamera();
      previewOrbitDistance = Math.max(1.2, Math.min(12, previewOrbitDistance * (zoom > 0 ? 0.85 : 1 / 0.85)));
      applyPreviewCamera();
    } else {
      return false;
    }
    // Handled here, so the page does not scroll and the player's arrow shortcuts stay out of it.
    if (event.preventDefault) { try { event.preventDefault(); } catch (e) {} }
    return true;
  }

  function installPreviewListeners() {
    if (!previewCanvas || previewListeners) return;
    if (typeof previewCanvas.addEventListener !== 'function') return;
    const onPointerDown = function (event) {
      try {
      if (event.button !== undefined && event.button !== 0) return;
      if (event.preventDefault) { try { event.preventDefault(); } catch (e) {} }
      try { if (previewCanvas.focus) previewCanvas.focus(); } catch (e) {}
      try { if (previewCanvas.setPointerCapture) previewCanvas.setPointerCapture(event.pointerId); } catch (e) {}
      const target = updatePreviewHover(event.clientX, event.clientY);
      const source = 'preview-pointer-' + (event.pointerId === undefined ? 'mouse' : event.pointerId);
      previewPointer = { id: event.pointerId, x: event.clientX, y: event.clientY, moved: false, source };
      if (target && target.shell) {
        previewPointer.control = true;
        // Main panel clicks on release so a drag can scroll instead.
        if (beginShellDrag(target.shell)) previewPointer.shellHit = target.shell;
        else activateShellHit(target.shell);
        return;
      }
      if (target && target.controlIndex >= 0) {
        executeControlButton(target.controlIndex);
        vrLastUiUploadT = -1;
        previewPointer.control = true;
        return;
      }
      // Location card: buttons click on press; the card body swallows the
      // press so it never grabs the globe behind it.
      if (sceneMode === 'earth' && target && target.earthPanel) {
        previewPointer.control = true;
        if (target.earthPanel.region) executeEarthPanelAction(target.earthPanel.region);
        return;
      }
      // Press on the comments panel: list/scrollbar begins a drag-scroll,
      // every other region clicks on release.
      if (sceneMode !== 'earth' && target && target.panelDesc) {
        previewPointer.panel = true;
        previewPointer.panelDesc = target.panelDesc;
        if (target.panelDesc === 'list' || target.panelDesc === 'scrollbar') {
          executeCommentAction(target.panelDesc);
          cPanelDragMoved = false;
        }
        vrLastUiUploadT = -1;
        return;
      }
      // Shift-drag looks around instead, so the dock below the globe stays
      // reachable when a zoomed globe fills the view.
      if (sceneMode === 'earth' && target && target.hit && !event.shiftKey) {
        beginEarthDrag(source, target.hit);
        previewPointer.earth = true;
      }
      } catch (e) { capturePointerError('pointerdown', e); }
    };
    const onPointerMove = function (event) {
      try {
      const target = updatePreviewHover(event.clientX, event.clientY);
      if (!previewPointer || previewPointer.id !== event.pointerId) return;
      const dx = event.clientX - previewPointer.x;
      const dy = event.clientY - previewPointer.y;
      if (Math.abs(dx) + Math.abs(dy) > 2) previewPointer.moved = true;
      previewPointer.x = event.clientX;
      previewPointer.y = event.clientY;
      if (previewPointer.control) return;
      // Continue a mouse-drag scroll on the comments list (content follows
      // the cursor); the drag owns the gesture until release.
      if (previewPointer.panel && sceneMode !== 'earth') {
        if (cPanelDrag && cPanelHover) {
          const before = cPanelScrollY;
          cPanelScrollY = clampPanelScroll(cPanelDragStartScroll - (lastCommentsCanvasY - cPanelDragStartCanvasY));
          if (cPanelScrollY !== before) {
            cPanelDragMoved = true;
            previewPointer.moved = true;
            vrLastUiUploadT = -1;
          }
        }
        return;
      }
      if (sceneMode === 'earth' && previewPointer.earth) {
        if (target && target.hit && target.hit.hit && target.hit.local) {
          updateEarthDrag(target.hit, previewPointer.source);
        }
        return;
      }
      // In orbit mode OrbitControls owns the drag; otherwise custom yaw/pitch.
      if (previewCameraMode === 'orbit' && orbitControls && orbitControls.enabled) return;
      lookPreviewBy(dx, dy);
      } catch (e) { capturePointerError('pointermove', e); }
    };
    const finishPointer = function (event) {
      try {
      if (!previewPointer || previewPointer.id !== event.pointerId) return;
      const target = updatePreviewHover(event.clientX, event.clientY);
      if (previewPointer.shellHit && !endShellDrag() && target && target.shell) {
        activateShellHit(target.shell);
      }
      if (sceneMode === 'earth' && previewPointer.earth) {
        endEarthDrag(previewPointer.source, target && target.hit);
      } else if (!previewPointer.control && target) {
        if (previewPointer.panel) {
          // Release on the panel: a real drag scroll consumes the gesture,
          // otherwise the pressed region clicks.
          const wasDrag = cPanelDragMoved;
          cPanelDrag = false;
          cPanelDragMoved = false;
          if (!wasDrag) {
            const desc = (target && target.panelDesc) || previewPointer.panelDesc || cPanelHover;
            if (desc) executeCommentAction(desc);
          }
          vrLastUiUploadT = -1;
        } else if (!previewPointer.moved) {
          if (target.hit && target.hit.hit) {
            if (callbacks.onTogglePlay) { try { callbacks.onTogglePlay(); } catch (e) {} }
          } else if (target.controlIndex < 0 && raycaster && screenMesh && screenMesh.visible !== false) {
            // Tap on the video screen: a pop-up comment opens the panel at
            // it, otherwise playback toggles (static pack cards and image
            // posts' prev/next thirds route through the select handler first).
            let screenHit = null;
            try {
              const ray = previewRayAt(event.clientX, event.clientY);
              if (ray) {
                raycaster.set(ray.origin, ray.direction);
                const hits = raycaster.intersectObject(screenMesh, false);
                if (hits.length > 0) screenHit = hits[0];
              }
            } catch (e) {}
            if (screenHit) {
              const source = getVisualSource();
              let handled = false;
              if (!commentsPanelVisible && screenHit.uv) {
                const cid = overlayCommentFromUV(screenHit.uv);
                if (cid) {
                  handleOverlayHit(cid);
                  handled = true;
                }
              }
              if (!handled && (source.kind === 'static-card' || source.kind === 'image') && callbacks.onMainScreenSelect && screenHit.uv) {
                try {
                  handled = callbacks.onMainScreenSelect({
                    u: screenHit.uv.x,
                    v: 1 - screenHit.uv.y,
                  });
                } catch (e) { handled = false; }
              }
              if (!handled && callbacks.onTogglePlay) {
                try { callbacks.onTogglePlay(); } catch (e) {}
              }
            } else {
              toggleControlsVisibility();
            }
          } else if (target.controlIndex < 0) {
            toggleControlsVisibility();
          }
        }
      }
      pressedButton = -1;
      cPanelDrag = false;
      cPanelDragMoved = false;
      vrLastUiUploadT = -1;
      try { if (previewCanvas.releasePointerCapture) previewCanvas.releasePointerCapture(event.pointerId); } catch (e) {}
      previewPointer = null;
      } catch (e) { capturePointerError('pointerup', e); }
    };
    const onWheel = function (event) {
      try {
      if (event.preventDefault) { try { event.preventDefault(); } catch (e) {} }
      if (shell && shellHover.panel === 'main') { shellWheel(event.deltaY || 0); return; }
      if (sceneMode === 'earth') {
        // Wheel Y = map zoom (Google-Maps convention), wheel X = yaw.
        if (event.deltaY) {
          const ray = previewRayAt(event.clientX, event.clientY);
          adjustEarthZoom(Math.exp(-(event.deltaY || 0) * 0.0016), ray);
        }
        if (event.deltaX) { earthTouchInput(); earthFling = { yaw: 0, pitch: 0 }; rotateEarth((event.deltaX || 0) * 0.0025 / Math.max(1, Math.sqrt(earthZoom)), 0); }
        return;
      }
      // Wheel over the comments panel scrolls the list (upstream parity).
      if (commentsPanelVisible && cPanelHover) {
        cPanelScrollY = clampPanelScroll(cPanelScrollY + (event.deltaY || 0) * 0.5);
        vrLastUiUploadT = -1;
        return;
      }
      // Wheel on an open card list (pack queue) steps its rows.
      if (callbacks.onMainScreenScroll && getVisualSource().kind === 'static-card') {
        cardWheelCarry += event.deltaY || 0;
        const steps = Math.trunc(cardWheelCarry / 60);
        if (callbacks.onMainScreenScroll(0)) {
          if (steps) { cardWheelCarry -= steps * 60; callbacks.onMainScreenScroll(steps); }
          return;
        }
        cardWheelCarry = 0;
      }
      if (previewCameraMode === 'orbit') {
        previewOrbitDistance = Math.max(1.2, Math.min(12, previewOrbitDistance + (event.deltaY || 0) * 0.006));
        applyPreviewCamera();
      }
      } catch (e) { capturePointerError('wheel', e); }
    };
    const onPointerLeave = function () {
      if (previewPointer) return;
      hoveredButton = -1;
      if (sceneMode === 'earth') setEarthHoveredIndex(-1);
    };
    const onContextMenu = function (event) { if (event.preventDefault) event.preventDefault(); };
    const onKeyDown = function (event) {
      try {
        if (!shellKeyDown(event)) previewKeyDown(event);
      } catch (e) { capturePointerError('keydown', e); }
    };
    previewListeners = { onPointerDown, onPointerMove, finishPointer, onWheel, onPointerLeave, onContextMenu, onKeyDown };
    try { previewCanvas.style.touchAction = 'none'; } catch (e) {}
    previewCanvas.addEventListener('pointerdown', onPointerDown);
    previewCanvas.addEventListener('pointermove', onPointerMove);
    previewCanvas.addEventListener('pointerup', finishPointer);
    previewCanvas.addEventListener('pointercancel', finishPointer);
    previewCanvas.addEventListener('pointerleave', onPointerLeave);
    previewCanvas.addEventListener('wheel', onWheel, { passive: false });
    previewCanvas.addEventListener('contextmenu', onContextMenu);
    previewCanvas.addEventListener('keydown', onKeyDown);
  }

  function removePreviewListeners() {
    if (!previewCanvas || !previewListeners) {
      previewListeners = null;
      return;
    }
    const listeners = previewListeners;
    try {
      previewCanvas.removeEventListener('pointerdown', listeners.onPointerDown);
      previewCanvas.removeEventListener('pointermove', listeners.onPointerMove);
      previewCanvas.removeEventListener('pointerup', listeners.finishPointer);
      previewCanvas.removeEventListener('pointercancel', listeners.finishPointer);
      previewCanvas.removeEventListener('pointerleave', listeners.onPointerLeave);
      previewCanvas.removeEventListener('wheel', listeners.onWheel);
      previewCanvas.removeEventListener('contextmenu', listeners.onContextMenu);
      previewCanvas.removeEventListener('keydown', listeners.onKeyDown);
    } catch (e) {}
    previewListeners = null;
  }
  function stopVideoFrameTracking() {
    videoFrameTrackingGeneration += 1;
    if (videoElement && videoFrameCallbackId !== null &&
        typeof videoElement.cancelVideoFrameCallback === 'function') {
      try { videoElement.cancelVideoFrameCallback(videoFrameCallbackId); } catch (e) {}
    }
    videoFrameCallbackId = null;
  }

  function setupVideoFrameTracking() {
    stopVideoFrameTracking();
    if (!videoElement || typeof videoElement.requestVideoFrameCallback !== 'function') return;
    const generation = videoFrameTrackingGeneration;
    function onFrame() {
      if (generation !== videoFrameTrackingGeneration) return;
      hasNewVideoFrame = true;
      if (xrSession || previewRunning) {
        videoFrameCallbackId = videoElement.requestVideoFrameCallback(onFrame);
      } else {
        videoFrameCallbackId = null;
      }
    }
    videoFrameCallbackId = videoElement.requestVideoFrameCallback(onFrame);
  }

  function startPreview(canvas, options = {}) {
    if (!canvas || typeof canvas.getContext !== 'function') {
      throw new Error('A canvas element is required for immersive preview.');
    }
    if (xrSession) {
      throw new Error('Exit the immersive XR session before starting desktop preview.');
    }
    ensureThree();
    if (!THREE) {
      throw new Error('Three.js runtime did not load (three.min.js missing?).');
    }
    const opts = options || {};
    // Tear down any previous preview so the singleton renderer/scene is
    // rebuilt with fresh (non-disposed) textures — restarting on a disposed
    // CanvasTexture rendered black.
    if (previewRunning || renderer) stopPreview();

    previewCanvas = canvas;
    previewCameraMode = opts.cameraMode === 'orbit' ? 'orbit' : 'headset';
    previewHiFi = !!opts.hiFi;
    stereoMode = !!opts.stereo;
    if (typeof opts.reducedMotion === 'boolean') reducedMotion = opts.reducedMotion;
    controlsVisible = opts.showControls !== false;
    previewYaw = 0;
    previewPitch = 0;
    previewOrbitYaw = 0;
    previewOrbitPitch = -0.08;
    previewOrbitDistance = 4.8;
    renderStats.earthDrawCalls = 0;
    renderStats.reelDrawCalls = 0;
    renderStats.starDrawCalls = 0;
    renderStats.videoUploads = 0;
    renderStats.earthPreviewUploads = 0;
    lastVisualKind = '';
    lastVisualVersion = '';
    lastVisualElement = null;
    lastVideoTime = -1;
    lastUploadedSource = null;
    pendingClearedFor = '';
    hasNewVideoFrame = true;
    vrLastUiUploadT = -1;
    sceneMode = 'reels';

    initThreeScene(canvas, opts.gl || null);
    if (!renderer || !scene || !camera) {
      throw new Error('WebGL context creation failed. Enable hardware acceleration (Chrome: Settings → System → Use graphics acceleration), disable --disable-gpu, and reload. Headless/software-GL browsers need SwiftShader (`--use-gl=swiftshader`).');
    }

    ensureOrbitControls(canvas);
    applyPreviewCamera();
    installPreviewListeners();
    if (typeof window !== 'undefined' && previewResizeHandler === null &&
        typeof window.addEventListener === 'function') {
      previewResizeHandler = function () { updatePreviewSize(previewCanvas); };
      window.addEventListener('resize', previewResizeHandler);
    }

    setupVideoFrameTracking();
    previewRunning = true;
    lockToViewer = previewCameraMode === 'headset' && !isPackExperience();
    if (controlsMesh) controlsMesh.visible = controlsVisible;
    if (opts.sceneMode === 'earth' && !isPackExperience()) {
      setSceneMode('earth');
    }
    emitPreviewState();

    if (typeof window !== 'undefined') {
      previewAnimId = window.requestAnimationFrame(onPreviewFrame);
    }

    return getPreviewState();
  }

  function stopPreview() {
    previewRunning = false;
    if (typeof window !== 'undefined' && previewAnimId) {
      window.cancelAnimationFrame(previewAnimId);
      previewAnimId = null;
    }
    stopVideoFrameTracking();
    cleanup();
    // Reset to the known-good baseline so the next mount, route, or XR
    // session never inherits stale mode, canvas, or camera state. The SPA
    // keeps this module singleton across routes (upstream forced
    // sceneMode='reels' in cleanup for the same reason).
    sceneMode = 'reels';
    earthPanelPins = {};
    earthPanelGrab = null;
    previewCanvas = null;
    controlsVisible = true;
    commentsPanelVisible = false;
    guidePanelVisible = false;
    screenPickerOpen = false;
    previewCameraMode = 'headset';
    stereoMode = false;
    previewYaw = 0;
    previewPitch = 0;
    // Reset the screen transform + panel state to the known-good baseline.
    screenPos = { x: DEFAULT_POS.x, y: DEFAULT_POS.y, z: DEFAULT_POS.z };
    screenScale = DEFAULT_SCALE;
    screenDistance = -DEFAULT_POS.z;
    layoutTuning = defaultLayoutTuning();
    previewHiFi = false;
    lockToViewer = false;
    cPanelTab = 'all';
    cPanelScrollY = 0;
    cPanelMaxScroll = 0;
    cPanelHover = '';
    clearPanelHighlight();
    emitPreviewState();
  }

  function resetPreview() {
    previewYaw = 0;
    previewPitch = 0;
    previewOrbitYaw = 0;
    previewOrbitPitch = -0.08;
    previewOrbitDistance = 4.8;
    earthYaw = 0;
    earthPitch = 0;
    earthRoll = 0;
    earthPoseQuat = false;
    earthLastFrameTime = -1;
    earthSpinRate = 0;
    earthFling = { yaw: 0, pitch: 0 };
    applyEarthRotation();
    if (orbitControls && typeof orbitControls.reset === 'function') {
      try { orbitControls.reset(); } catch (e) {}
    }
    applyPreviewCamera();
    emitPreviewState();
  }

  function setPreviewCameraMode(mode) {
    previewCameraMode = mode === 'orbit' ? 'orbit' : 'headset';
    lockToViewer = previewCameraMode === 'headset' && !isPackExperience();
    if (previewCanvas) ensureOrbitControls(previewCanvas);
    if (orbitControls) {
      orbitControls.enabled = (previewCameraMode === 'orbit');
      if (previewCameraMode === 'orbit' && camera) {
        camera.position.set(0, 1.6, 2.5);
        try {
          orbitControls.target.set(0, 1.4, -2.0);
          orbitControls.update();
        } catch (e) {}
      } else {
        previewYaw = 0;
        previewPitch = 0;
      }
    }
    applyPreviewCamera();
    emitPreviewState();
    return previewCameraMode;
  }

  function getLayoutTuning() {
    return { ...layoutTuning };
  }

  // Preview-only: an XR session keeps the shipped layout. Screen size and
  // distance go through the same clamps as the in-headset scale gestures.
  function setLayoutTuning(patch) {
    if (xrSession || !patch) return getLayoutTuning();
    const next = { ...layoutTuning };
    for (const key of Object.keys(next)) {
      const value = Number(patch[key]);
      if (patch[key] !== undefined && Number.isFinite(value)) next[key] = value;
    }
    next.screenScale = clampScreenScale(next.screenScale);
    next.screenDistance = clampScreenDistance(next.screenDistance);
    const reshape = next.longEdgeMaxDeg !== layoutTuning.longEdgeMaxDeg;
    layoutTuning = next;
    if (reshape) rebuildScreenGeometries(curvatureMode, screenAspect);
    screenScale = next.screenScale;
    screenDistance = next.screenDistance;
    screenPos = { x: DEFAULT_POS.x, y: next.screenHeight, z: -next.screenDistance };
    commitScreenTransform();
    layoutControlsDock();
    return getLayoutTuning();
  }

  function resetLayoutTuning() {
    return setLayoutTuning(defaultLayoutTuning());
  }

  // Vertical FOV of the desktop preview camera (three.js fov is vertical).
  function setPreviewFov(degrees) {
    const fov = Number(degrees);
    if (xrSession || !camera || !Number.isFinite(fov)) return camera ? camera.fov : null;
    camera.fov = Math.max(30, Math.min(120, fov));
    camera.updateProjectionMatrix();
    return camera.fov;
  }

  async function requestPreviewFullscreen(target) {
    const element = target || (previewCanvas && previewCanvas.parentElement) || previewCanvas;
    if (!element) return false;
    try {
      if (typeof document !== 'undefined' && document.fullscreenElement) {
        await document.exitFullscreen();
      } else if (element.requestFullscreen) {
        await element.requestFullscreen();
      } else if (element.webkitRequestFullscreen) {
        element.webkitRequestFullscreen();
      }
      return true;
    } catch (error) {
      console.warn('[WebXRVR] Preview fullscreen request failed:', error);
      return false;
    }
  }

  function setCurvatureMode(mode) {
    if (typeof mode === 'string') {
      const key = mode.toLowerCase();
      // 'curved' is the legacy alias kept for older CDP probes/callers.
      mode = key === 'dome' ? 1 : (key === 'sq_curve' || key === 'curved' ? 2 : 0);
    }
    rebuildScreenGeometries(Number(mode) || 0, screenAspect);
    emitPreviewState();
  }

  // Rebuilds the screen, stereo eye, overlay and glow meshes for a curvature
  // mode and screen aspect. Shared by setCurvatureMode and the per-post
  // aspect change (applied at texture commit, never mid-post).
  function maxLocalZ(geo) {
    const pos = geo.attributes.position;
    let z = -Infinity;
    for (let i = 0; i < pos.count; i++) z = Math.max(z, pos.getZ(i));
    return z;
  }

  function rebuildScreenGeometries(mode, aspect) {
    curvatureMode = mode;
    isCurved = (curvatureMode !== 0);
    screenAspect = aspect;
    if (screenMesh) {
      if (screenMesh.geometry) screenMesh.geometry.dispose();
      screenMesh.geometry = createScreenGeometry(curvatureMode, screenAspect);
      screenBulgeExtra = 0;
      // No point of the dome comes nearer than its eye distance: no push.
      if (screenAspect !== 1 && curvatureMode !== 1) {
        const square = createScreenGeometry(curvatureMode, 1);
        screenBulgeExtra = Math.max(0, maxLocalZ(screenMesh.geometry) - maxLocalZ(square));
        square.dispose();
      }
      // Stereo eye meshes share the screen's geometry.
      if (eyeMeshL) eyeMeshL.geometry = screenMesh.geometry;
      if (eyeMeshR) eyeMeshR.geometry = screenMesh.geometry;
    }
    if (overlayMesh) {
      if (overlayMesh.geometry) overlayMesh.geometry.dispose();
      overlayMesh.geometry = createOverlayGeometry();
    }
    if (ambilightMesh) {
      if (ambilightMesh.geometry) ambilightMesh.geometry.dispose();
      ambilightMesh.geometry = createScreenGeometry(curvatureMode, screenAspect, 2.4 * 1.34, 24, 24) ||
        new THREE.PlaneGeometry(3.2, 3.2);
    }
    commitScreenTransform();
  }

  function getCurvatureMode() {
    return curvatureMode === 1 ? 'dome' : (curvatureMode === 2 ? 'sq_curve' : 'flat');
  }

  function setSceneMode(mode) {
    const next = mode === 'earth' && !isPackExperience() ? 'earth' : 'reels';
    const prev = sceneMode;
    sceneMode = next;
    if (shell && prev !== next) shell.touch();
    applySceneVisibility();
    if (next === 'earth' && prev !== 'earth') {
      openEarthPlayback();
    } else if (next !== 'earth' && prev === 'earth') {
      closeEarthPlayback();
      earthPanelPins = {};
      earthPanelGrab = null;
      // Re-entry always starts at the full globe (Z1): no stale deep zoom.
      resetEarthZoomImmediate();
    }
    emitPreviewState();
    return sceneMode;
  }

  // Playback handoff (upstream openEarthMode/closeEarthMode parity): earth
  // entry freezes whatever is actually playing (video element, image dwell
  // handled by the host via onEarthOpen) and records whether to resume;
  // reels return resumes exactly that via onEarthClose.
  function openEarthPlayback() {
    const source = getVisualSource();
    earthResumePlayback = (source.kind === 'video' || source.kind === 'image') && !source.paused;
    const el = source.element;
    if (el && typeof el.pause === 'function' && !source.paused) {
      try { el.pause(); } catch (e) {}
    }
    if (callbacks.onPause) {
      try { callbacks.onPause(); } catch (e) {}
    }
    if (callbacks.onEarthOpen) {
      try { callbacks.onEarthOpen(earthResumePlayback); } catch (e) {}
    }
    loadEarthActivity();
  }

  function closeEarthPlayback(resume) {
    const shouldResume = resume !== false && earthResumePlayback;
    earthResumePlayback = false;
    if (callbacks.onEarthClose) {
      try { callbacks.onEarthClose(shouldResume); } catch (e) {}
    } else if (shouldResume) {
      const source = getVisualSource();
      const el = source.element;
      if (el && typeof el.play === 'function' && source.kind === 'video') {
        try {
          const r = el.play();
          if (r && typeof r.catch === 'function') r.catch(() => {});
        } catch (e) {}
      }
    }
  }

  // ─── Scene visibility (single source of truth) ──────────────────────
  // Mirrors upstream renderSceneView branches: reels shows screen + glow +
  // dock; earth shows globe + dock. Previously flags were written in three
  // places (creation, setSceneMode, mesh defaults) and enterVR inherited
  // stale state — the globe leaked into reels mode in-headset. Enforced
  // here, from setSceneMode, initThreeScene, and both frame loops.
  function applySceneVisibility() {
    const isEarth = (sceneMode === 'earth');
    if (earthGroup) earthGroup.visible = isEarth;
    if (groundGlobe) groundGlobe.mesh.visible = !isEarth;
    if (groundTag && isEarth) groundTag.mesh.visible = false;
    // Label/preview are scene-rooted (Z1 zoom), so they gate explicitly.
    if (earthLabelMesh) earthLabelMesh.visible = isEarth;
    if (earthPreviewMesh && !isEarth) earthPreviewMesh.visible = false;
    if (!isEarth) {
      earthHudSlide.label = null;
      earthHudSlide.preview = null;
      earthHudLastT = -1;
    }
    // A 180/360 post replaces the flat screen (and its glow, overlay and
    // ground globe) with the sphere.
    const sphere = !isEarth && sphereActive();
    if (sphere) ensureSphereMeshes();
    if (groundGlobe && sphere) groundGlobe.mesh.visible = false;
    if (sphereMesh) sphereMesh.visible = sphere;
    if (screenMesh) screenMesh.visible = !isEarth && !sphere;
    applyStereoVisibility();
    if (ambilightMesh) ambilightMesh.visible = !isEarth && !sphere && debugFlags.glow && readVRTheme() === 'dark';
    if (overlayMesh) {
      const source = getVisualSource();
      overlayMesh.visible = !isEarth && !sphere && !commentsPanelVisible && overlayHasPopups &&
        source.kind === 'video' && debugFlags.overlay;
    }
    if (controlsMesh) controlsMesh.visible = controlsVisible;
    if (commentsMesh) commentsMesh.visible = (!isEarth && commentsPanelVisible);
    if (guideMesh) guideMesh.visible = (!isEarth && controlsVisible && guidePanelVisible && debugFlags.guide);
    applyWorldMode();
    const pointerActive = !!(xrSession || previewRunning);
    if (laserLine) laserLine.visible = pointerActive;
    if (reticleMesh) reticleMesh.visible = pointerActive;
    applyShellVisibility();
  }

  function setPreviewStereo(enabled) {
    stereoMode = !!enabled;
    emitPreviewState();
    // The host may swap a 3D post to its stereo file for the split preview.
    if (callbacks.onPreviewStereo) {
      try { callbacks.onPreviewStereo(stereoMode); } catch (e) {}
    }
  }

  function setReducedMotion(enabled) {
    reducedMotion = !!enabled;
    emitPreviewState();
  }

  function showNotification(message) {
    notificationText = String(message || '');
    const now = (typeof performance !== 'undefined' && performance.now) ? performance.now() : 0;
    notificationUntil = (Number(now) || 0) + 5000;
  }

  // ─── Earth Mode Logic ───────────────────────────────────────────────
  function setLocationActivity(rows) {
    earthLocations = Array.isArray(rows) ? rows.slice(0, 128) : [];
    earthMapDirty = true;
    lastEarthLabelKey = '';
    earthSelectedIndex = -1;
    earthSelectionGeneration += 1;
    rebuildEarthPins();
    rebuildEarthHeatSprites();
  }

  // Z3: the activity request follows the zoom band (null = legacy city rows).
  // Server keeps city rows for z ≥ 12 (privacy floor), so the client simply
  // mirrors the slippy band that drives the tile layer.
  function earthActivityRequestZoom() {
    if (earthZoom <= EARTH_TILE_CROSSFADE_LO) return null;
    return earthTileZoom();
  }

  // Z3b: visible-patch bbox for the activity window. Same anchor and
  // ring as the tile layer (updateEarthTiles) so clustered heat covers
  // exactly the rendered map; null at globe scale (legacy full-set fetch).
  // R4: the tile set wraps at the dateline, so Pacific views emit a crossing
  // box (west > east); the ≥350° guard remains for truly global low-z sets
  // (the server degrades those to the full set anyway).
  function earthVisibleBbox() {
    const zoomParam = earthActivityRequestZoom();
    if (zoomParam === null) return null;
    const anchor = earthFocus || earthFacingLatLon();
    const lat = Math.max(-90, Math.min(90, Number(anchor && anchor.lat) || 0));
    const lon = Number(anchor && anchor.lon) || 0;
    const bandZ = earthTileZoomAt(lat);
    const visible = earthTileVisibleSet(bandZ, lat, lon, EARTH_TILE_RING);
    if (!visible.length) return null;
    const n = 1 << bandZ;
    let minX = n, maxX = -1, minY = n, maxY = -1;
    for (const t of visible) {
      if (t.x < minX) minX = t.x;
      if (t.x > maxX) maxX = t.x;
      if (t.y < minY) minY = t.y;
      if (t.y > maxY) maxY = t.y;
    }
    const west = minX / n * 360 - 180;
    const east = (maxX + 1) / n * 360 - 180;
    // R4 dateline wrap: when the set covers both x=0 and x=n-1 the tiles form
    // one continuous wrapped interval — emit a crossing box (west > east) so
    // activity fetch stays scoped instead of degrading to global. The server
    // treats west > east as lon >= west OR lon <= east. Check before the
    // global-span guard: a wrapped set trivially spans minX=0..maxX=n-1.
    if (maxX - minX > n / 2) {
      const highs = [], lows = [];
      for (const t of visible) (t.x >= n / 2 ? highs : lows).push(t.x);
      if (highs.length && lows.length) {
        const outWest = Math.min(...highs) / n * 360 - 180;
        const outEast = (Math.max(...lows) + 1) / n * 360 - 180;
        const north = earthMercatorYToLat(minY / n);
        const south = earthMercatorYToLat((maxY + 1) / n);
        const round4 = (v) => Math.round(Number(v) * 10000) / 10000;
        return { west: round4(outWest), south: round4(south), east: round4(outEast), north: round4(north) };
      }
    }
    if (east - west >= 350) return null;
    const north = earthMercatorYToLat(minY / n);
    const south = earthMercatorYToLat((maxY + 1) / n);
    const round4 = (v) => Math.round(Number(v) * 10000) / 10000;
    return { west: round4(west), south: round4(south), east: round4(east), north: round4(north) };
  }

  function earthActivityUrl(zoomParam) {
    let url = '/api/reels/locations/activity?window_days=7&limit=128' +
      (zoomParam === null ? '' : '&zoom=' + zoomParam);
    if (zoomParam !== null) {
      const bbox = earthVisibleBbox();
      if (bbox) {
        url += '&bbox=' + bbox.west + ',' + bbox.south + ',' + bbox.east + ',' + bbox.north;
      }
    }
    return url;
  }

  // Debounced refetch when the zoom band crosses (Snap's per-zoom heat).
  // Runs every frame from updateEarthTiles, so it must never re-arm a
  // pending countdown (that would starve the fetch while frames run):
  // the first frame in a new band arms the timer, which fires once with
  // the band read live — fetch-what-you-see, skipping bands zoomed past
  // and zooms that settled back before the window elapsed.
  function scheduleEarthActivityRefetch() {
    if (sceneMode !== 'earth') return;
    const wanted = earthActivityRequestZoom();
    if (wanted === earthActivityZoom) return;
    if (earthActivityRefetchTimer) return; // countdown already running
    try {
      earthActivityRefetchTimer = setTimeout(() => {
        earthActivityRefetchTimer = null;
        if (earthActivityRequestZoom() === earthActivityZoom) return;
        loadEarthActivity();
      }, 300);
    } catch (e) {
      loadEarthActivity();
    }
  }

  async function loadEarthActivity() {
    if (earthActivityAbort) {
      try { earthActivityAbort.abort(); } catch (e) {}
    }
    const generation = ++earthActivityGeneration;
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    earthActivityAbort = controller;
    const zoomParam = earthActivityRequestZoom();
    try {
      const fetchFn = typeof fetch !== 'undefined' ? fetch : null;
      if (!fetchFn) return;
      const response = await fetchFn(earthActivityUrl(zoomParam), {
        credentials: 'include',
        signal: controller ? controller.signal : undefined,
      });
      if (!response.ok) throw new Error('Activity request failed (' + response.status + ')');
      const payload = await response.json();
      if (generation !== earthActivityGeneration || sceneMode !== 'earth') return;
      earthActivityZoom = zoomParam;
      setLocationActivity(payload.locations || []);
    } catch (error) {
      if (error && error.name === 'AbortError') return;
      if (generation !== earthActivityGeneration || sceneMode !== 'earth') return;
      console.error('[WebXRVR] Earth activity load failed:', error);
    } finally {
      if (earthActivityAbort === controller) earthActivityAbort = null;
    }
  }

  // Single choke point for hover detection on every input path (desktop
  // mouse ray, XR controller lasers): ray-cast the globe, publish the
  // hovered zone index, and let setEarthHoveredIndex drive the label
  // highlight + preview fetch (change-guarded, so per-frame calls are
  // cheap). Returns the zone index or -1. Previously only the desktop
  // path resolved zones — the XR laser collapsed everything to "globe",
  // so hover highlight + previews never fired on Quest.
  // Ray → floating earth panels (reel card, WORLD › location panel):
  // { panel: 'card'|'label', region, distance } for the nearest one hit
  // (region '' off the buttons), else null. Panels sit in front of the
  // globe, so they take the pointer first.
  // Nearest Earth panel under the ray for a grip grab: 'dock' (the nav bar
  // docked under it moves with it), 'label' or 'card'.
  function earthPanelGrabHit(origin, direction) {
    if (!raycaster) return null;
    const cands = [
      ['dock', controlsMesh], ['dock', shellNavMesh],
      ['label', earthLabelMesh], ['card', earthPreviewMesh],
    ];
    let best = null;
    try {
      raycaster.set(origin, direction);
      for (const [key, mesh] of cands) {
        if (!mesh || mesh.visible === false) continue;
        const hits = raycaster.intersectObject(mesh, false);
        if (hits.length && (!best || hits[0].distance < best.distance)) {
          best = { key, distance: hits[0].distance, point: hits[0].point };
        }
      }
    } catch (e) { return null; }
    return best;
  }

  function applyEarthPanelPins() {
    const head = getHeadPosition();
    const place = (mesh, p) => {
      if (!mesh || !p) return;
      mesh.position.set(p.x, p.y, p.z);
      mesh.lookAt(head.x, head.y, head.z);
    };
    place(earthLabelMesh, earthPanelPins.label);
    place(earthPreviewMesh, earthPanelPins.card);
  }

  // Grip on the pointing controller while its laser is on an Earth panel
  // grabs that panel. A grip already held (zooming) never starts a grab.
  // Returns true while a grab owns the grip.
  function updateEarthPanelGrab(gripPressed, wasPressed) {
    if (!gripPressed || !activeRayOrigin || !activeRayDir) {
      earthPanelGrab = null;
      return false;
    }
    if (!earthPanelGrab) {
      if (wasPressed) return false;
      const hit = earthPanelGrabHit(activeRayOrigin, activeRayDir);
      if (!hit) return false;
      const base = hit.key === 'dock'
        ? computeDockPose(getHeadPosition(), 'earth').pos
        : (hit.key === 'label' ? earthLabelMesh : earthPreviewMesh).position;
      earthPanelGrab = {
        key: hit.key,
        dist: hit.distance,
        off: { x: base.x - hit.point.x, y: base.y - hit.point.y, z: base.z - hit.point.z },
      };
      pulseInput(activeRayInputSource, 0.3, 30);
    }
    const g = earthPanelGrab;
    earthPanelPins[g.key] = {
      x: activeRayOrigin.x + activeRayDir.x * g.dist + g.off.x,
      y: activeRayOrigin.y + activeRayDir.y * g.dist + g.off.y,
      z: activeRayOrigin.z + activeRayDir.z * g.dist + g.off.z,
    };
    if (g.key === 'dock') layoutControlsDock();
    else applyEarthPanelPins();
    return true;
  }

  function earthHudPanelHit(origin, direction) {
    if (!raycaster || !origin || !direction) return null;
    let best = null;
    try {
      raycaster.set(origin, direction);
      if (earthPreviewMesh && earthPreviewMesh.visible) {
        const hits = raycaster.intersectObject(earthPreviewMesh, false);
        if (hits.length) {
          const ui = getUICanvas();
          const uv = hits[0].uv;
          let region = '';
          if (uv && ui && typeof ui.resolveEarthPreviewHit === 'function') {
            region = ui.resolveEarthPreviewHit(uv.x * ui.EARTH_PREVIEW_W, (1 - uv.y) * ui.EARTH_PREVIEW_H) || '';
          }
          best = { panel: 'card', region, distance: hits[0].distance };
        }
      }
      if (earthLabelMesh && earthLabelMesh.visible !== false) {
        const hits = raycaster.intersectObject(earthLabelMesh, false);
        if (hits.length && (!best || hits[0].distance < best.distance)) {
          const uv = hits[0].uv;
          best = { panel: 'label', region: '', distance: hits[0].distance };
        }
      }
    } catch (e) { return null; }
    return best;
  }
  function setEarthPreviewHoverRegion(region) {
    const next = region || '';
    if (next === earthPreviewHoverRegion) return;
    earthPreviewHoverRegion = next;
    lastEarthPreviewUpdate = -1e9; // repaint the hover highlight now
  }
  function setEarthLabelHoverRegion(region) {
    const next = region || '';
    if (next === earthLabelHoverRegion) return;
    earthLabelHoverRegion = next;
    lastEarthLabelKey = ''; // repaint the hover highlight now
  }
  function setEarthPanelHover(panelHit) {
    setEarthPreviewHoverRegion(panelHit && panelHit.panel === 'card' ? panelHit.region : '');
    setEarthLabelHoverRegion(panelHit && panelHit.panel === 'label' ? panelHit.region : '');
  }
  // What RESET ROTATION turns to: the location the panel is showing
  // (hovered, else selected), else the current zoomed focus, else — the
  // EARTH ACTIVITY globe — the whole globe stood upright.
  function earthResetTarget() {
    const idx = earthHoveredIndex >= 0 ? earthHoveredIndex : earthSelectedIndex;
    const row = (idx >= 0 && idx < earthLocations.length) ? earthLocations[idx] : null;
    if (row && Number.isFinite(Number(row.lat)) && Number.isFinite(Number(row.lon))) {
      return { kind: 'location', lat: Number(row.lat), lon: Number(row.lon), name: row.name || '' };
    }
    if (earthFocus && earthZoomTarget > 1.0001) return { kind: 'focus', lat: earthFocus.lat, lon: earthFocus.lon, name: '' };
    return { kind: 'globe' };
  }
  // EARTH ACTIVITY reset: north up, equator level, no twist. Yaw is kept so
  // the side of the planet facing the viewer stays the same.
  function resetEarthGlobeUpright() {
    earthFaceAnim = null;
    releaseEarthPose();
    earthTouchInput();
    earthFling = { yaw: 0, pitch: 0 };
    const t0 = earthNowMs();
    earthZoomAnim = {
      t0, dur: EARTH_FACE_ANIM_MS,
      fromZoom: earthZoom, toZoom: earthZoomTarget,
      fromYaw: earthYaw || 0, toYaw: earthYaw || 0,
      fromPitch: earthPitch || 0, toPitch: 0,
    };
    if (reducedMotion) advanceEarthZoom(t0 + EARTH_FACE_ANIM_MS);
    return true;
  }
  // Panel actions: 'face' (dock RESET ROTATION); 'feed' (reel card) → OPEN
  // FEED, same routing as the dock (clusters drill in first).
  function executeEarthPanelAction(action) {
    if (sceneMode !== 'earth') return false;
    if (action === 'face') {
      const target = earthResetTarget();
      if (!target) return false;
      if (target.kind === 'globe') resetEarthGlobeUpright();
      else if (!faceEarthLocation(target.lat, target.lon)) return false;
      showNotification('RESET ROTATION');
      return true;
    }
    if (action === 'feed') {
      const idx = earthPreviewLocationIndex;
      const row = (idx >= 0 && idx < earthLocations.length) ? earthLocations[idx] : null;
      if (!row) return false;
      if (row.kind === 'cluster' && Number(row.location_count) > 1) handleEarthTap(idx, null);
      else selectEarthLocation(idx);
      return true;
    }
    return false;
  }

  function updateEarthHoverFromRay(origin, direction) {
    const result = updateEarthHoverFromRayNow(origin, direction);
    tickEarthPreviewDwell(); // after this frame's hover is settled
    return result;
  }

  function updateEarthHoverFromRayNow(origin, direction) {
    if (sceneMode !== 'earth' || !origin || !direction) return -1;
    // Pointing at a panel keeps its location: the ray leaving the zone to
    // reach a button must not close the card or blank the WORLD › title. A
    // sweep that crossed bare globe on the way restores the zone it just
    // left (short grace).
    const panelHit = earthHudPanelHit(origin, direction);
    setEarthPanelHover(panelHit);
    if (panelHit) {
      const recent = earthRecentHover;
      if (earthHoveredIndex < 0 && !recent.used && recent.index >= 0 &&
          recent.index < earthLocations.length &&
          earthNowMs() - recent.at < EARTH_PANEL_HOVER_GRACE_MS) {
        setEarthHoveredIndex(recent.index);
        // One restore per departure, and it must not renew its own grace:
        // the panels move with the hover state (pin keep-out, card
        // separation), so a ray resting on a panel edge can flip panel ↔
        // bare globe every frame, and a self-renewing grace re-hovered (and
        // refetched) on every flip.
        earthRecentHover = { index: recent.index, at: recent.at, used: true };
      }
      return panelHit.panel === 'card' ? 'preview' : 'label';
    }
    let hit = null;
    try {
      hit = hitTestEarth(origin, direction);
    } catch (e) {
      return -1;
    }
    const idx = hit && hit.hit ? hit.zoneIndex : -1;
    setEarthHoveredIndex(idx);
    return idx;
  }

  function setEarthHoveredIndex(index) {
    index = Number(index);
    if (index >= 0) earthRecentHover = { index, at: earthNowMs() };
    const changed = index !== earthHoveredIndex;
    earthHoveredIndex = index;
    earthPreviewLocationIndex = index;
    if (changed) {
      earthPreviewPending = null; // any hover change abandons a dwell in progress
      earthPreviewHoverSince = index >= 0 ? earthNowMs() : -1;
      earthPreviewVideoFailed = '';
      if (earthPreviewVideo) disposeEarthPreviewVideo();
      // Light haptic tick as the laser lands on a zone (XR only).
      if (index >= 0 && sceneMode === 'earth' && xrSession) pulseInput(activeRayInputSource, 0.18, 35);
    }
    if (index < 0) {
      // Leaving does not abort: the server finishes a sync handler anyway,
      // so the late result is kept in the cache for a re-hover. The
      // generation bump keeps it off the closed card.
      if (changed) earthPreviewGeneration += 1;
      earthPreviewStatus = 'idle';
      earthPreviewItems = [];
      resetEarthPreviewYaw(null);
    } else if (changed && sceneMode === 'earth') {
      // Hovering a new zone shows its reels on the 3D billboard (upstream
      // scheduleEarthPreview; change-guarded, no per-move spam). A cached or
      // already-loading zone applies/shares at once; an uncached one waits
      // out the dwell first, so sweeping across N zones sends no request
      // (the server cannot cancel a sync handler once it has started).
      earthPreviewGeneration += 1;
      if (earthPreviewWouldFetch(index)) {
        earthPreviewPending = { index, generation: earthPreviewGeneration };
        earthPreviewStatus = 'loading';
      } else {
        loadEarthPreviewForIndex(index, earthPreviewGeneration);
      }
    }
  }

  // Hover previews are cached per location (TTL + LRU, like the poster
  // cache) and an in-flight request is shared, so a hover flip-flop
  // (A → -1 → A, zone-edge jitter, panel grace) never refetches. Client
  // aborts do not stop the server's work, so only a different location
  // starting abandons a request. Failures are held briefly too, so a
  // struggling backend is not retried every frame.
  const EARTH_PREVIEW_CACHE_TTL_MS = 30000;
  const EARTH_PREVIEW_ERROR_TTL_MS = 5000;
  const EARTH_PREVIEW_CACHE_MAX = 32;
  // Rest time on an uncached zone before its first request; the per-frame
  // hover path (tickEarthPreviewDwell) checks it against earthPreviewHoverSince.
  const EARTH_PREVIEW_FETCH_DWELL_MS = 200;
  let earthPreviewPending = null;      // { index, generation } waiting out the dwell
  const earthPreviewCache = new Map(); // key → { items, error, at, promise }
  let earthPreviewInflight = null;     // { key, entry, controller }
  function earthPreviewKey(loc) {
    if (!loc) return '';
    if (loc.slug) return 'slug:' + loc.slug;
    return 'loc:' + (loc.name || '') + '@' + loc.lat + ',' + loc.lon;
  }
  function earthPreviewCacheStore(key, entry) {
    earthPreviewCache.delete(key); // re-insert = most recently used
    earthPreviewCache.set(key, entry);
    if (earthPreviewCache.size > EARTH_PREVIEW_CACHE_MAX) earthPreviewCache.delete(earthPreviewCache.keys().next().value);
  }
  // True when loading this zone would send a new request: no fresh cache
  // entry (result or held failure) and nothing in flight to share.
  function earthPreviewWouldFetch(index) {
    if (index < 0 || index >= earthLocations.length || !callbacks.onPreviewLocation) return false;
    const entry = earthPreviewCache.get(earthPreviewKey(earthLocations[index]));
    if (!entry) return true;
    if (entry.promise) return false;
    return earthNowMs() - entry.at >= (entry.error ? EARTH_PREVIEW_ERROR_TTL_MS : EARTH_PREVIEW_CACHE_TTL_MS);
  }
  function tickEarthPreviewDwell() {
    const pending = earthPreviewPending;
    if (!pending) return;
    if (sceneMode !== 'earth' || earthHoveredIndex !== pending.index || earthPreviewGeneration !== pending.generation) {
      earthPreviewPending = null;
      return;
    }
    if (earthPreviewHoverSince < 0 || earthNowMs() - earthPreviewHoverSince < EARTH_PREVIEW_FETCH_DWELL_MS) return;
    earthPreviewPending = null;
    loadEarthPreviewForIndex(pending.index, pending.generation);
  }
  function isEarthPreviewAbort(error, signal) {
    return !!((error && error.name === 'AbortError') || (signal && signal.aborted));
  }
  function applyEarthPreviewItems(items) {
    earthPreviewItems = Array.isArray(items) ? items.slice(0, 3) : [];
    earthPreviewIndex = 0;
    earthPreviewCycleAt = -1;
    earthPreviewStatus = earthPreviewItems.length ? 'ready' : 'idle';
  }

  function loadEarthPreviewForIndex(index, generation) {
    if (index < 0 || index >= earthLocations.length) return Promise.resolve([]);
    if (!callbacks.onPreviewLocation) return Promise.resolve([]);
    const loc = earthLocations[index];
    const key = earthPreviewKey(loc);
    const now = earthNowMs();
    let entry = earthPreviewCache.get(key) || null;
    if (entry && !entry.promise) {
      const ttl = entry.error ? EARTH_PREVIEW_ERROR_TTL_MS : EARTH_PREVIEW_CACHE_TTL_MS;
      if (now - entry.at < ttl) {
        // Fresh hit: applied synchronously, no request.
        earthPreviewCacheStore(key, entry);
        if (earthPreviewGeneration === generation) {
          if (entry.error) earthPreviewStatus = 'error';
          else applyEarthPreviewItems(entry.items);
        }
        return Promise.resolve(entry.error ? [] : earthPreviewItems);
      }
      entry = null;
    }
    if (!entry) {
      const inflight = earthPreviewInflight;
      if (inflight && inflight.key !== key) {
        // A different location supersedes the one still loading.
        earthPreviewInflight = null;
        if (earthPreviewCache.get(inflight.key) === inflight.entry) earthPreviewCache.delete(inflight.key);
        if (inflight.controller) { try { inflight.controller.abort(); } catch (e) {} }
      }
      const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const signal = controller ? controller.signal : null;
      const created = { items: null, error: false, at: now, promise: null };
      let request;
      try { request = Promise.resolve(callbacks.onPreviewLocation(loc, { signal })); }
      catch (e) { request = Promise.reject(e); }
      created.promise = request.then((items) => {
        const list = Array.isArray(items) ? items.slice(0, 3) : [];
        if (earthPreviewCache.get(key) === created) {
          created.items = list;
          created.at = earthNowMs();
          created.promise = null;
        }
        return list;
      }, (error) => {
        if (earthPreviewCache.get(key) === created) {
          if (isEarthPreviewAbort(error, signal)) {
            earthPreviewCache.delete(key);
          } else {
            created.error = true;
            created.at = earthNowMs();
            created.promise = null;
          }
        }
        throw error;
      }).finally(() => {
        if (earthPreviewInflight && earthPreviewInflight.entry === created) earthPreviewInflight = null;
      });
      earthPreviewInflight = { key, entry: created, controller };
      earthPreviewCacheStore(key, created);
      entry = created;
    }
    if (earthPreviewGeneration === generation) earthPreviewStatus = 'loading';
    return entry.promise.then((list) => {
      if (earthPreviewGeneration === generation) applyEarthPreviewItems(list);
      return earthPreviewItems;
    }, (error) => {
      if (earthPreviewGeneration === generation) earthPreviewStatus = isEarthPreviewAbort(error) ? 'idle' : 'error';
      return [];
    });
  }

  // Zone tap → location reel playlist (upstream selectEarthLocation
  // parity): the host page swaps the feed (2D switchToLocationFeed); on
  // accept we return to reels mode so the new playlist plays in-VR, on
  // reject we stay on the globe with a status message.
  function selectEarthLocation(index) {
    const location = earthLocations[index];
    if (!location || typeof callbacks.onSelectLocation !== 'function') {
      return Promise.resolve(false);
    }
    const generation = ++earthSelectionGeneration;
    earthSelectedIndex = index;
    earthMapDirty = true;
    lastEarthLabelKey = '';
    let accepted;
    try {
      accepted = callbacks.onSelectLocation(location);
    } catch (error) {
      console.error('[WebXRVR] Location feed switch failed:', error);
      showNotification('LOCATION FEED ERROR');
      return Promise.resolve(false);
    }
    return Promise.resolve(accepted).then(
      (result) => {
        if (generation !== earthSelectionGeneration || sceneMode !== 'earth') return result;
        if (result === false) {
          showNotification('NO RECENT REELS IN THIS LOCATION');
          return false;
        }
        showNotification(String(location.name || location.slug || '').toUpperCase().slice(0, 30));
        // The new location feed takes over playback; never resume the old reel.
        earthResumePlayback = false;
        setSceneMode('reels');
        return true;
      },
      (error) => {
        if (generation !== earthSelectionGeneration || sceneMode !== 'earth') return false;
        console.error('[WebXRVR] Location feed switch failed:', error);
        showNotification('LOCATION FEED ERROR');
        return false;
      }
    );
  }

  function beginEarthDrag(source, hit) {
    if (!hit) return false;
    const hitObj = hit.hit ? hit : (hit.x !== undefined ? { hit: true, local: hit } : null);
    if (!hitObj || !hitObj.hit) return false;
    earthDragging = true;
    earthFaceAnim = null; // a grab takes the globe from the RESET ROTATION turn
    earthDragSource = source || 'pointer';
    earthFling = { yaw: 0, pitch: 0 }; // a new grab catches a coasting globe
    earthDragTrail = [];
    earthTouchInput();
    const initialVec = hitObj.local || (hitObj.x !== undefined ? hitObj : (hitObj.point || null));
    earthDragLastDir = initialVec ? { ...initialVec } : null;
    earthDragStartDir = initialVec ? { ...initialVec } : null;
    earthDragMoved = false;
    earthDragEngaged = false;
    earthDragCumX = 0;
    earthDragCumY = 0;
    earthDragAxis = null;
    earthDragTurn = { yaw: 0, tilt: 0 };
    earthDragStill = null;
    try {
      earthPressTime = (typeof performance !== 'undefined' && performance.now) ? performance.now() : 0;
    } catch (e) {
      earthPressTime = 0;
    }
    earthPressZone = (hitObj && hitObj.zoneIndex >= 0) ? hitObj.zoneIndex : -1;
    earthTopdownGrab = null;
    if (hitObj.local && earthTopdownActive() && earthZoom > 1.0001) {
      // Zoomed top-down: the world turns under the fixed viewing spot, so the
      // grab is tracked as a geographic reference only (no group translation).
      earthTopdownGrab = { geo: { ...hitObj.local }, point: hitObj.point ? { ...hitObj.point } : null };
      earthPointerZoom = null;
      earthGrabGeo = null;
      earthGrabAnchor = null;
    } else if (hitObj.local) {
      earthGrabGeo = { ...hitObj.local };
      earthPointerZoom = null;
      earthGrabAnchor = hitObj.point ? { ...hitObj.point } : null;
    }
    return true;
  }

  // Turn the world so geographic point `grab` shows where `cursor` shows now:
  // earthQuat ← earthQuat·R with R = rot(grab→cursor), and the focus (the
  // point at the anchor) moves by R⁻¹, so its world direction — and the
  // comfort anchor — stay exactly put. One minimal rotation per step: no
  // lat/lon bookkeeping, so the pole is just another point (no clamp, no
  // spin) and the map bearing carries through.
  function earthTopdownTurn(grab, cursor) {
    if (!earthFocus) return false;
    earthFaceAnim = null;
    const R = qFromUnitVectors(grab, cursor);
    const focus = qRotate(qConjugate(R), locationToUnit(earthFocus.lat, earthFocus.lon));
    const ll = unitToLatLon(focus);
    earthFocus.lat = ll.lat;
    earthFocus.lon = ll.lon;
    earthQuat = qMultiply(earthQuat, R);
    earthPoseQuat = true;
    earthNorthUp = false;
    earthZoomAnim = null; // the gesture owns the pose now (cancels any tap anim)
    if (earthMesh) earthMesh.quaternion.set(earthQuat.x, earthQuat.y, earthQuat.z, earthQuat.w);
    applyEarthRotation(); // re-pins the anchor
    return true;
  }

  // Pause check for a held, axis-locked drag: true once the pointer (its hit
  // direction in the world, fixed while the hand is still) has rested for
  // EARTH_RELOCK_STILL_MS. The lock is then cleared so the next move picks
  // the axis again; the caller re-anchors the grab under the pointer.
  function earthDragPauseUnlock(worldDir) {
    const now = earthNowMs();
    const s = earthDragStill;
    if (!s || vLen(vSub(worldDir, s.dir)) > EARTH_RELOCK_EPS) {
      earthDragStill = { dir: { ...worldDir }, t: now };
      return false;
    }
    if (!earthDragAxis || now - s.t < EARTH_RELOCK_STILL_MS) return false;
    earthDragAxis = null;
    return true;
  }

  // Grab step (closed loop, like the full-globe grab): the world turns so the
  // pressed point shows under the ray, on one screen axis per drag (Quest
  // check 2026-12-15: a zoomed grab still moved on both axes). The axis is
  // the dominant one of the first travel past EARTH_AXIS_LOCK in the
  // rendered (warped) view; on the other axis the grab keeps its screen
  // coordinate every step. Returns true when consumed.
  function updateEarthTopdownPan(local) {
    if (!earthFocus || !earthTopdownGrab) return false;
    const grab = earthSafeUnit(earthTopdownGrab.geo);
    let cursor = earthSafeUnit(local);
    if (earthZoomAnchor) {
      const head = getHeadPosition();
      const f = vNorm({ x: earthZoomAnchor.x - head.x, y: earthZoomAnchor.y - head.y, z: earthZoomAnchor.z - head.z });
      let right = vCross(f, { x: 0, y: 1, z: 0 });
      if (vLen(right) < 1e-6) right = { x: 1, y: 0, z: 0 };
      right = vNorm(right);
      const up = vNorm(vCross(right, f));
      const focusLocal = locationToUnit(earthFocus.lat, earthFocus.lon);
      const grabW = qRotate(earthQuat, earthWarpLocal(grab, earthZoom, focusLocal));
      const cursorW = qRotate(earthQuat, earthWarpLocal(cursor, earthZoom, focusLocal));
      if (earthDragPauseUnlock(cursorW)) {
        earthTopdownGrab.geo = { ...cursor };
        return true;
      }
      if (vDot(grab, cursor) > 1 - 1e-15) return true;
      const gr = vDot(grabW, right), gu = vDot(grabW, up);
      const cr = vDot(cursorW, right), cu = vDot(cursorW, up);
      if (!earthDragAxis) {
        if (Math.max(Math.abs(cr - gr), Math.abs(cu - gu)) < EARTH_AXIS_LOCK) return true;
        earthDragAxis = Math.abs(cr - gr) >= Math.abs(cu - gu) ? 'yaw' : 'pitch';
      }
      // The point on the sphere with the cursor's screen coordinate on the
      // locked axis and the grab's on the other, on the grab's (near) side.
      const a = earthDragAxis === 'yaw' ? cr : gr;
      const b = earthDragAxis === 'yaw' ? gu : cu;
      const c2 = 1 - a * a - b * b;
      if (!(c2 > 0)) return true; // past the limb
      const c = (vDot(grabW, f) > 0 ? 1 : -1) * Math.sqrt(c2);
      const lockedW = {
        x: right.x * a + up.x * b + f.x * c,
        y: right.y * a + up.y * b + f.y * c,
        z: right.z * a + up.z * b + f.z * c,
      };
      cursor = earthUnwarpLocal(qRotate(qConjugate(earthQuat), lockedW), earthZoom, focusLocal);
    }
    if (vDot(grab, cursor) > 1 - 1e-15) return true;
    return earthTopdownTurn(grab, cursor) || true;
  }

  // Stick / programmatic nudge: move the content by (cx, cy) screen units of
  // `arc` radians of the local rendered surface. The viewer-facing right/up
  // axes are mapped onto the focus's east/north tangents, so "right" is right
  // on screen whatever the map bearing is.
  function earthTopdownNudge(cx, cy, arc) {
    if (!earthFocus || !earthZoomAnchor) return false;
    const head = getHeadPosition();
    const f = vNorm({ x: earthZoomAnchor.x - head.x, y: earthZoomAnchor.y - head.y, z: earthZoomAnchor.z - head.z });
    let right = vCross(f, { x: 0, y: 1, z: 0 });
    if (vLen(right) < 1e-6) right = { x: 1, y: 0, z: 0 };
    right = vNorm(right);
    const up = vNorm(vCross(right, f));
    const m = { x: right.x * cx + up.x * cy, y: right.y * cx + up.y * cy, z: right.z * cx + up.z * cy };
    // Content moves along m: the point `ang` behind the focus (against m,
    // on the surface) is brought to the anchor.
    const F = locationToUnit(earthFocus.lat, earthFocus.lon);
    const mLocal = qRotate(qConjugate(earthQuat), m);
    const t = vSub(mLocal, vScale(F, vDot(mLocal, F)));
    const ang = Math.hypot(cx, cy) * arc;
    if (!(ang > 0) || vLen(t) < 1e-12) return false;
    const tn = vNorm(t);
    const behind = earthSafeUnit({
      x: F.x * Math.cos(ang) - tn.x * Math.sin(ang),
      y: F.y * Math.cos(ang) - tn.y * Math.sin(ang),
      z: F.z * Math.cos(ang) - tn.z * Math.sin(ang),
    });
    return earthTopdownTurn(behind, F);
  }

  function updateEarthDrag(direction, source) {
    if (!earthDragging || !direction) return;
    // R3: ignore hand-switch mid-drag. A second controller's move/release
    // must not hijack the active grab (source recorded in beginEarthDrag).
    if (source && earthDragSource && source !== earthDragSource) return;
    if (earthTopdownGrab && earthFocus && earthZoom > 1.0001) {
      const tl = (direction.local && direction.local.x !== undefined) ? direction.local
        : (direction.x !== undefined ? direction : null);
      if (!tl) return;
      const n = vNorm(tl);
      if (!earthDragEngaged) {
        // Engage as soon as the pointer leaves the tap tolerance: measured in
        // world metres when the hit carries a surface point, else as a chord
        // scaled by the local magnification (the same hand motion spans far
        // less ground the deeper you are zoomed).
        const g = earthTopdownGrab;
        const away = (direction.point && g.point)
          ? vLen(vSub(direction.point, g.point)) > 0.03
          : vLen(vSub(n, vNorm(g.geo))) * Math.max(1, earthEffectiveK(earthZoom)) > EARTH_TAP_CHORD;
        if (away) {
          earthDragMoved = earthDragEngaged = true;
          earthTopdownGrab.geo = n; // re-anchor here: engaging never jumps the world
          earthZoomAnim = null;
          earthTouchInput();
        }
        return;
      }
      earthTouchInput();
      updateEarthTopdownPan(n);
      return;
    }
    if (direction.hit && direction.point && earthFocus && earthZoom > 1.0001 && earthGrabGeo) {
      const hit = direction;
      if (vLen(vSub(hit.point, earthGrabAnchor)) > 0.002) {
        earthDragMoved = earthDragEngaged = true;
        earthZoomAnim = null;
        earthGrabAnchor = { ...hit.point };
        applyEarthZoom();
      }
      return;
    }
    const dirVec = (direction.local && direction.local.x !== undefined) ? direction.local
                 : (direction.x !== undefined ? direction
                 : (direction.point && direction.point.x !== undefined ? direction.point : null));
    if (!dirVec) return;
    const len = Math.sqrt(
      (dirVec.x || 0) * (dirVec.x || 0) +
      (dirVec.y || 0) * (dirVec.y || 0) +
      (dirVec.z || 0) * (dirVec.z || 0)
    ) || 1;
    const normalized = { x: (dirVec.x || 0) / len, y: (dirVec.y || 0) / len, z: (dirVec.z || 0) / len };
    if (earthDragLastDir) {
      const dx = normalized.x - earthDragLastDir.x;
      const dy = normalized.y - earthDragLastDir.y;
      // Cumulative travel decides the locked axis; tremor roughly cancels
      // while deliberate motion dominates.
      earthDragCumX += dx;
      earthDragCumY += dy;
      // Tap-vs-drag is measured from the press point, not accumulated.
      let chord = -1;
      if (earthDragStartDir) {
        const sx = normalized.x - earthDragStartDir.x;
        const sy = normalized.y - earthDragStartDir.y;
        const sz = normalized.z - earthDragStartDir.z;
        chord = Math.sqrt(sx * sx + sy * sy + sz * sz);
        if (!earthDragMoved && chord > EARTH_TAP_CHORD) earthDragMoved = true;
      }
      // Rotation engages on hold (>=280 ms) or deliberate flick; until
      // then the globe stays frozen so clicks can't fight zone selection.
      const globeGrab = !(earthFocus && earthZoom > 1.0001);
      if (!earthDragEngaged) {
        if (globeGrab) {
          // Orbit scale: a drag begins the instant the pointer leaves the tap
          // tolerance (no 280 ms hold). The grab point is re-anchored HERE, so
          // engaging never jumps the globe by the dead-zone distance.
          if (chord > EARTH_TAP_CHORD) {
            earthDragEngaged = true;
            earthGrabGeo = { ...normalized };
            earthDragTrail = [];
            // Single-axis lock per drag, decided here from the press-to-engage
            // travel in the viewer-facing frame (across, up): the dominant
            // one wins for the whole drag.
            const travel = vSub(qRotate(earthQuat, normalized), qRotate(earthQuat, vNorm(earthDragStartDir)));
            earthDragAxis = Math.abs(vDot(travel, earthViewerRight())) >= Math.abs(travel.y) ? 'yaw' : 'pitch';
          }
        } else {
          let heldLong = false;
          try {
            heldLong = (typeof performance !== 'undefined' && performance.now)
              ? (performance.now() - earthPressTime) >= EARTH_DRAG_HOLD_MS
              : false;
          } catch (e) {}
          if (heldLong || chord > EARTH_DRAG_CHORD) earthDragEngaged = true;
        }
      }
      if (earthDragEngaged) {
        earthTouchInput();
        // Single-axis lock decided once per drag from cumulative travel
        // (the orbit-scale grab decides its own, below).
        if (!earthDragAxis && !globeGrab) {
          const ax = Math.abs(earthDragCumX);
          const ay = Math.abs(earthDragCumY);
          if (ax > EARTH_AXIS_LOCK || ay > EARTH_AXIS_LOCK) {
            earthDragAxis = ax >= ay ? 'yaw' : 'pitch';
          }
        }
        // v2 grab-pan: keep the pressed geographic point under the current
        // ray at every zoomed level. The quaternion delta is derived from
        // rendered surface directions, so warp and roll are both respected.
        if (earthFocus && earthZoom > 1.0001 && earthGrabGeo) {
          const focusLocal = locationToUnit(earthFocus.lat, earthFocus.lon);
          const oldRendered = earthWarpLocal(earthGrabGeo, earthZoom, focusLocal);
          const cursorRendered = earthWarpLocal(normalized, earthZoom, focusLocal);
          const oldWorld = qRotate(earthQuat, oldRendered);
          const cursorWorld = qRotate(earthQuat, cursorRendered);
          // R3: near-antipodal deltas carry no stable rotation axis —
          // reject instead of 180°-jumping via an arbitrary orthogonal axis.
          const panDot = vDot(vNorm(oldWorld), vNorm(cursorWorld));
          if (panDot < -1 + 1e-6) {
            earthDragLastDir = normalized;
            return;
          }
          earthQuat = qMultiply(qFromUnitVectors(oldWorld, cursorWorld), earthQuat);
          earthNorthUp = false;
          if (earthMesh) earthMesh.quaternion.set(earthQuat.x, earthQuat.y, earthQuat.z, earthQuat.w);
          applyEarthZoom();
        } else if (globeGrab && earthGrabGeo) {
          // TRUE GRAB at orbit scale, one axis per drag: a yaw drag turns the
          // globe about the vertical so the grabbed point follows the pointer
          // sideways at its height; a pitch drag tilts it about the viewer's
          // horizontal axis (tiltEarthViewer) so the point follows it up or
          // down, at any yaw. The pole stays within 1.2 rad of up.
          const cursorWorld = vNorm(qRotate(earthQuat, normalized));
          if (earthDragPauseUnlock(cursorWorld)) {
            earthGrabGeo = { ...normalized };
            earthDragLastDir = normalized;
            return;
          }
          const grabW = vNorm(qRotate(earthQuat, earthGrabGeo));
          if (!earthDragAxis) {
            // Re-pick after a pause: the dominant travel from the re-anchored grab.
            const travel = vSub(cursorWorld, grabW);
            const across = vDot(travel, earthViewerRight());
            if (Math.max(Math.abs(across), Math.abs(travel.y)) < EARTH_AXIS_LOCK) {
              earthDragLastDir = normalized;
              return;
            }
            earthDragAxis = Math.abs(across) >= Math.abs(travel.y) ? 'yaw' : 'pitch';
          }
          const wrap = (a) => ((a + Math.PI * 3) % (Math.PI * 2)) - Math.PI;
          if (earthDragAxis === 'yaw') {
            const dYaw = wrap(Math.atan2(cursorWorld.x, cursorWorld.z) - Math.atan2(grabW.x, grabW.z));
            rotateEarth(dYaw, 0);
            earthDragTurn.yaw += dYaw;
          } else {
            const toward = vCross(earthViewerRight(), { x: 0, y: 1, z: 0 });
            earthDragTurn.tilt += tiltEarthViewer(wrap(
              Math.atan2(vDot(cursorWorld, toward), cursorWorld.y) - Math.atan2(vDot(grabW, toward), grabW.y)));
          }
          // The trail holds this drag's turn so far: the fling coasts on it.
          earthDragTrail.push({ t: earthNowMs(), yaw: earthDragTurn.yaw, pitch: earthDragTurn.tilt });
          if (earthDragTrail.length > 12) earthDragTrail.shift();
        } else if (earthDragAxis === 'pitch') {
          rotateEarth(0, dy * EARTH_PITCH_SENSITIVITY);
        } else if (earthDragAxis === 'yaw') {
          rotateEarth(dx * EARTH_YAW_SENSITIVITY, 0);
        } else {
          // Engaged but no dominant direction yet: yaw only, so
          // hold-still never tilts the globe.
          rotateEarth(dx * EARTH_YAW_SENSITIVITY, 0);
        }
      }
    }
    earthDragLastDir = normalized;
  }

  function endEarthDrag(source, hit) {
    if (!earthDragging) return false;
    // R3: a different hand's release must not end the active drag.
    if (source && earthDragSource && source !== earthDragSource) return false;
    if (hit && hit.hit) updateEarthDrag(hit.point ? hit : hit.local, source);
    // Tap-to-select with press/hover/release fallback: a clean tap (never
    // moved past the tap chord) selects the release zone, else the press
    // zone, else the hovered zone.
    const releaseZone = (hit && hit.hit && hit.zoneIndex >= 0) ? hit.zoneIndex : -1;
    let selected = -1;
    if (!earthDragMoved) {
      if (releaseZone >= 0) selected = releaseZone;
      else if (earthPressZone >= 0) selected = earthPressZone;
      else if (earthHoveredIndex >= 0) selected = earthHoveredIndex;
    }
    // Fling: velocity over the last ~120 ms of pose samples, only if the
    // pointer was still moving at release (a deliberate stop does not coast).
    earthFling = { yaw: 0, pitch: 0 };
    try {
      const now = earthNowMs();
      const recent = earthDragTrail.filter((p) => now - p.t <= 120);
      if (earthDragMoved && earthDragEngaged && recent.length >= 2 && now - recent[recent.length - 1].t <= 60 &&
          !(earthFocus && earthZoom > 1.0001)) {
        const a = recent[0], b = recent[recent.length - 1];
        const span = Math.max(16, b.t - a.t) / 1000;
        let dYaw = b.yaw - a.yaw;
        dYaw = ((dYaw + Math.PI * 3) % (Math.PI * 2)) - Math.PI;
        const clampV = (v) => Math.max(-EARTH_FLING_MAX, Math.min(EARTH_FLING_MAX, v));
        const vy = clampV(dYaw / span), vp = clampV((b.pitch - a.pitch) / span);
        if (Math.hypot(vy, vp) > EARTH_FLING_MIN * 4) earthFling = { yaw: vy, pitch: vp };
      }
    } catch (e) { earthFling = { yaw: 0, pitch: 0 }; }
    earthDragTrail = [];
    earthTouchInput();
    earthDragging = false;
    earthDragSource = null;
    earthDragLastDir = null;
    earthDragStartDir = null;
    earthDragEngaged = false;
    earthDragCumX = 0;
    earthDragCumY = 0;
    earthDragAxis = null;
    earthPressZone = -1;
    earthTopdownGrab = null; // next drag re-grabs
    if (earthGrabGeo && earthGrabAnchor && earthFocus) {
      const center = earthLiveCenter();
      const dir = qRotate(earthQuat, locationToUnit(earthFocus.lat,earthFocus.lon));
      const radius = earthVisibleRadius(earthZoom);
      earthZoomAnchor = { x:center.x+dir.x*radius,y:center.y+dir.y*radius,z:center.z+dir.z*radius };
    }
    earthGrabGeo = null;
    earthGrabAnchor = null;
    // The quaternion is authoritative after a drag. Do not reconstruct or
    // reset it here: doing so caused a one-frame jump and discarded roll.
    if (selected >= 0) {
      // Z1 tap dispatch: below the city band this zooms into the zone;
      // at/above the band it selects the location feed (legacy behavior).
      return handleEarthTap(selected, hit) !== 'none';
    }
    if (!earthDragMoved && hit && hit.hit) {
      // Clean tap on open ocean/land: zoom one step toward the tapped point.
      return handleEarthTap(-1, hit) !== 'none';
    }
    return false;
  }

  function getEarthState() {
    return {
      center: { ...earthCenter },
      liveCenter: earthLiveCenter(),
      yaw: earthYaw,
      pitch: earthPitch,
      quaternion: { ...earthQuat },
      northUp: earthNorthUp,
      dragging: earthDragging,
      zoom: earthZoom,
      zoomTarget: earthZoomTarget,
      tileZoom: earthTileZoom(),
      focus: earthFocus ? { ...earthFocus } : null,
      anchor: earthZoomAnchor ? { ...earthZoomAnchor } : null,
      animating: !!earthZoomAnim,
      tileLodLevels: earthTileLodLevels.slice(),
      tiles: {
        available: !!earthTileAvailable && !!debugFlags.earthmap,
        fade: earthTileFade(),
        band: earthTileZ,
        loaded: Array.from(earthTiles.values()).filter((e) => e.state === 'ready').length,
        queued: earthTileQueue.length,
        inFlight: earthTileInFlight,
        failures: earthTileFailures,
        tracked: earthTiles.size,
      },
      zoneCount: earthLocations.length,
      visualStyle: 'holographic-zones',
      previewLocationIndex: earthPreviewLocationIndex,
      previewStatus: earthPreviewStatus,
      previewItemCount: earthPreviewItems.length,
      resourcesReady: earthResourcesReady,
      locationSlugs: earthLocations.map((l) => l.slug),
      renderStats: { ...renderStats },
      notificationText,
      notificationUntil,
    };
  }

  // ─── WebXR Lifecycle ────────────────────────────────────────────────
  let vrControllers = [];
  // Dedicated immersive canvas (rebuilt per entry, removed on rebuild).
  // Never reuse the preview canvas: it may be detached after SPA route
  // changes, which made entry succeed-or-fail depending on browse history.
  let xrCanvas = null;
  // Preview resume snapshot: captured before enterVR tears the preview
  // down, restored on session end so the desktop inspector comes back.
  let previewResumeOpts = null;
  // Last xrCompatible outcome for diagnostics ('unknown' | 'compatible' |
  // 'made-compatible' | 'unavailable' | 'failed:<msg>').
  let xrCompatStatus = 'unknown';

  // Roll-free quaternion facing the head from a world position
  // (upstream quatFaceViewerLevel, Three.js port).
  function levelQuatFacingHead(pos, head) {
    ensureThree();
    if (!THREE) return null;
    try {
      const dx = head.x - pos.x, dy = head.y - pos.y, dz = head.z - pos.z;
      const e = new THREE.Euler(
        -Math.atan2(dy, Math.hypot(dx, dz)), Math.atan2(dx, dz), 0, 'YXZ');
      return new THREE.Quaternion().setFromEuler(e);
    } catch (e2) { return null; }
  }

  function sourceTargetPose(source, frame) {
    if (!source || !source.targetRaySpace || !frame || !xrRefSpace) return null;
    try {
      const rayPose = frame.getPose(source.targetRaySpace, xrRefSpace);
      if (!rayPose) return null;
      const t = rayPose.transform;
      const m = t.matrix;
      return {
        pos: { x: t.position.x, y: t.position.y, z: t.position.z },
        quat: { x: t.orientation.x, y: t.orientation.y, z: t.orientation.z, w: t.orientation.w },
        dir: m ? { x: -m[8], y: -m[9], z: -m[10] } : null,
      };
    } catch (e) { return null; }
  }

  // ─── Controller Input Processing (upstream processInput, v8.3) ──────
  // Gamepad mappings: grip+stickY = scale, grip+stickX = distance (v8.3),
  // stickY flick = next/prev, stickX flick = seek, A = play/pause,
  // B = toggle dock+guide, grip = 6DOF grab when unlocked. Pointer hover
  // itself stays in updateControllerLasers (shared laser path).
  function processXRInput(frame, sessionOverride) {
    const session = sessionOverride || xrSession;
    if (!session) return;
    let sources = [];
    try { sources = Array.from(session.inputSources || []); } catch (e) { sources = []; }
    if (sources.length === 0) return;
    ensureThree();
    const headPos = getHeadPosition();
    const hasRightInput = sources.some((s) => s && s.handedness === 'right');
    // The open shell owns the stick (scrolling); the scene underneath stays put.
    if (isShellOpen()) { shellStickInput(sources, hasRightInput); return; }

    if (sceneMode === 'earth') {
      const grabSource = activeRayInputSource || pickPointerSource(sources);
      const grabGp = grabSource && grabSource.gamepad;
      const grabGrip = !!(grabGp && grabGp.buttons && grabGp.buttons.length > 1 && grabGp.buttons[1].pressed);
      const panelGrabbed = updateEarthPanelGrab(grabGrip, prevBtnState.earthGrip);
      prevBtnState.earthGrip = grabGrip;
      for (const source of sources) {
        const gp = source && source.gamepad;
        if (!gp) continue;
        // The grabbing controller's stick stays out of zoom and rotation.
        if (panelGrabbed && source === grabSource) continue;
        const axes = gp.axes || [];
        const thumbX = axes.length >= 4 ? (axes[2] || 0) : (axes[0] || 0);
        const thumbY = axes.length >= 4 ? (axes[3] || 0) : (axes[1] || 0);
        const gripPressed = gp.buttons.length > 1 && !!gp.buttons[1].pressed;
        if (gripPressed && Math.abs(thumbY) > 0.12) {
          // Grip + stickY = map zoom (stick up = zoom in), exponential like
          // map apps. Grip+stickX stays unbound in earth mode; while
          // grip-zooming the stick never rotates the globe.
          adjustEarthZoom(Math.exp(-thumbY * 0.045), activeRayOrigin && activeRayDir
            ? { origin: activeRayOrigin, direction: activeRayDir } : null);
          continue;
        }
        if (Math.abs(thumbX) > 0.12 || Math.abs(thumbY) > 0.12) {
          // Frame-rate independent, dead-zone-remapped, eased stick rotation:
          // gentle near centre, slower the deeper you zoom.
          const shape = (v) => {
            const m = (Math.abs(v) - 0.12) / 0.88;
            return m <= 0 ? 0 : Math.sign(v) * Math.pow(Math.min(1, m), 1.6);
          };
          const nowT = earthNowMs();
          const sdt = earthStickLast > 0 ? Math.max(0.004, Math.min(0.1, (nowT - earthStickLast) / 1000)) : 1 / 72;
          earthStickLast = nowT;
          const slow = 1 / Math.max(1, Math.sqrt(Math.max(1, earthZoom)));
          earthTouchInput();
          earthFling = { yaw: 0, pitch: 0 };
          if (earthFocus && earthZoom > 1.0001 && earthTopdownActive()) {
            // Zoomed: turn the world under the fixed viewing spot. Speed is a
            // constant ~0.9 m/s of surface at full deflection whatever the zoom
            // (arc = distance / (magnification × visible radius)).
            const arc = 0.9 * sdt / (Math.max(1, earthEffectiveK(earthZoom)) * earthVisibleRadius(earthZoom));
            earthTopdownNudge(shape(thumbX), shape(thumbY), arc);
          } else {
            // Full globe: one axis at a time, like the grab-drag. The larger
            // stick axis on leaving the dead zone wins until the stick centres.
            const hand = source.handedness || 'none';
            if (!earthStickAxis[hand]) earthStickAxis[hand] = Math.abs(thumbX) >= Math.abs(thumbY) ? 'yaw' : 'pitch';
            // Up/down tilts about the viewer's horizontal axis (tiltEarthViewer),
            // like the vertical grab-drag, so it never looks diagonal at any yaw.
            if (earthStickAxis[hand] === 'yaw') rotateEarth(shape(thumbX) * 1.7 * sdt * slow, 0);
            else tiltEarthViewer(-shape(thumbY) * 1.2 * sdt * slow);
          }
        } else {
          earthStickLast = -1;
          earthStickAxis[source.handedness || 'none'] = null;
        }
      }
      // A / X (face button 1): the Quest "confirm". On a hovered zone it opens
      // that location's feed straight away (no need to zoom to the city band
      // first); on empty space it steps the map back out one level.
      let faceDown = false, faceSource = null;
      for (const source of sources) {
        const gp = source && source.gamepad;
        if (gp && gp.buttons && gp.buttons.length > 4 && gp.buttons[4].pressed) { faceDown = true; faceSource = source; }
      }
      if (faceDown && !prevBtnState.rightA) {
        earthTouchInput();
        if (earthHoveredIndex >= 0 && earthHoveredIndex < earthLocations.length) {
          selectEarthLocation(earthHoveredIndex);
        } else {
          adjustEarthZoom(1 / EARTH_ZOOM_STEP);
        }
        pulseInput(faceSource);
      }
      prevBtnState.rightA = faceDown;
    } else {
      // ── Grip: 6DOF Natural Grab & Reposition (DeoVR / Skybox style) ──
      for (const source of sources) {
        const gp = source && source.gamepad;
        if (!gp || !THREE) continue;
        const hand = source.handedness;
        const pose = sourceTargetPose(source, frame);
        const gripPressed = gp.buttons.length > 1 && !!gp.buttons[1].pressed;
        if (lockToViewer) {
          isGrabbing = false;
          grabControllerIdx = -1;
        } else if (gripPressed && pose) {
          const idx = hand === 'right' ? 1 : 0;
          if (!isGrabbing) {
            isGrabbing = true;
            grabControllerIdx = idx;
            try {
              const cq = new THREE.Quaternion(pose.quat.x, pose.quat.y, pose.quat.z, pose.quat.w);
              const inv = cq.clone().invert();
              const rel = new THREE.Vector3(
                screenPos.x - pose.pos.x, screenPos.y - pose.pos.y, screenPos.z - pose.pos.z
              ).applyQuaternion(inv);
              grabRelPos = { x: rel.x, y: rel.y, z: rel.z };
              ensureScreenQuat();
              const relQ = screenQuat ? inv.clone().multiply(screenQuat) : inv.clone();
              grabRelQuat = { x: relQ.x, y: relQ.y, z: relQ.z, w: relQ.w };
            } catch (e) { isGrabbing = false; grabControllerIdx = -1; }
          }
          if ((hand === 'right' && grabControllerIdx === 1) ||
              (hand === 'left' && grabControllerIdx === 0)) {
            try {
              const cq = new THREE.Quaternion(pose.quat.x, pose.quat.y, pose.quat.z, pose.quat.w);
              const rotated = new THREE.Vector3(grabRelPos.x, grabRelPos.y, grabRelPos.z)
                .applyQuaternion(cq);
              screenPos = {
                x: pose.pos.x + rotated.x,
                y: pose.pos.y + rotated.y,
                z: pose.pos.z + rotated.z,
              };
              // Rotate screen tangent to viewer POV (facing head, level).
              ensureScreenQuat();
              const lq = levelQuatFacingHead(screenPos, headPos);
              if (lq && screenQuat) screenQuat.copy(lq);
            } catch (e) {}
          }
        } else if (isGrabbing && ((hand === 'right' && grabControllerIdx === 1) ||
                   (hand === 'left' && grabControllerIdx === 0))) {
          isGrabbing = false;
          grabControllerIdx = -1;
        }
      }

      // Continue a trigger-drag scroll on the comments list (content
      // follows the hand; the laser pass refreshes lastCommentsCanvasY).
      // Before the gamepad check below: with hand tracking on, the pinch that
      // drags can sit beside a right hand that has no gamepad.
      if (cPanelDrag && cPanelHover) {
        const before = cPanelScrollY;
        cPanelScrollY = clampPanelScroll(cPanelDragStartScroll - (lastCommentsCanvasY - cPanelDragStartCanvasY));
        if (cPanelScrollY !== before) {
          cPanelDragMoved = true;
          vrLastUiUploadT = -1;
        }
      }
    }

    // Prefer the right controller, but keep every core action usable with
    // only a left controller connected.
    const eligible = sources.find((s) => s && s.handedness === 'right' && s.gamepad) ||
      (!hasRightInput ? sources.find((s) => s && s.gamepad) : null);
    if (!eligible || !eligible.gamepad) return;
    const gp = eligible.gamepad;
    const axes = gp.axes || [];
    const thumbY = axes.length >= 4 ? (axes[3] || 0) : (axes[1] || 0);
    const thumbX = axes.length >= 4 ? (axes[2] || 0) : (axes[0] || 0);
    const gripPressed = gp.buttons.length > 1 && !!gp.buttons[1].pressed;
    const pointerOverPanel = commentsPanelVisible && !!cPanelHover;
    const cardOpen = sceneMode !== 'earth' && getVisualSource().kind === 'static-card';

    if (sceneMode !== 'earth') {
      if (gripPressed) {
        // A) GRIP HELD + stick Y up/down -> scale screen larger / smaller.
        if (Math.abs(thumbY) > FLICK_THRESHOLD) {
          screenScale = clampScreenScale(screenScale + (-thumbY) * SCALE_SPEED);
        }
        // A2) GRIP HELD + stick X right/left -> screen further / closer.
        if (Math.abs(thumbX) > 0.18) {
          if (lockToViewer) {
            screenDistance = clampScreenDistance(screenDistance + thumbX * DIST_SPEED);
          } else {
            const hx = headPos.x, hy = headPos.y, hz = headPos.z;
            const dx = screenPos.x - hx, dy = screenPos.y - hy, dz = screenPos.z - hz;
            const len = Math.hypot(dx, dy, dz) || screenDistance;
            const newLen = clampScreenDistance(len + thumbX * DIST_SPEED);
            const k = newLen / len;
            screenPos = { x: hx + dx * k, y: hy + dy * k, z: hz + dz * k };
          }
        }
        // While gripped, stick X drives distance — never a seek flick.
        if (Math.abs(thumbX) >= FLICK_RESET) flickedX = true;
        else if (Math.abs(thumbX) < FLICK_RESET) flickedX = false;
      } else if (pointerOverPanel) {
        // B1) Pointing at the comments panel -> scroll the list with Y.
        if (Math.abs(thumbY) > 0.18) {
          cPanelScrollY = clampPanelScroll(cPanelScrollY + thumbY * 6);
          vrLastUiUploadT = -1;
        }
      } else if (cardOpen && callbacks.onMainScreenScroll && Math.abs(thumbY) > FLICK_THRESHOLD) {
        // B1b) A card with a list (pack queue) -> stick Y steps the rows,
        // repeating while held. Other cards return false and stay inert.
        const now = Date.now();
        if (!flickedY || now >= cardScrollRepeatAt) {
          const first = !flickedY;
          flickedY = true;
          cardScrollRepeatAt = now + (first ? 380 : 140);
          if (callbacks.onMainScreenScroll(thumbY > 0 ? 1 : -1)) pulseInput(eligible, 0.12, 20);
          showControls();
        }
      } else {
        // B2) NORMAL stick Y up/down -> next / previous reel navigation.
        if (Math.abs(thumbY) > FLICK_THRESHOLD && !flickedY) {
          flickedY = true;
          if (!cardOpen) {
            if (thumbY > 0) {
              if (callbacks.onNext) callbacks.onNext();
            } else {
              if (callbacks.onPrev) callbacks.onPrev();
            }
          }
          showControls();
        } else if (Math.abs(thumbY) < FLICK_RESET) {
          flickedY = false;
        }
      }

      // C) Stick X left/right -> seek ±5s (never while gripped: distance).
      if (!gripPressed) {
        if (Math.abs(thumbX) > FLICK_THRESHOLD && !flickedX) {
          flickedX = true;
          if (!cardOpen && callbacks.onSeek) callbacks.onSeek(thumbX > 0 ? 5 : -5);
          showControls();
        } else if (Math.abs(thumbX) < FLICK_RESET) {
          flickedX = false;
        }
      }

      // ── A button: toggle play / pause (disabled on static cards) ──
      const aPressed = gp.buttons.length > 4 && !!gp.buttons[4].pressed;
      if (aPressed && !prevBtnState.rightA) {
        if (!cardOpen && callbacks.onTogglePlay) callbacks.onTogglePlay();
        showControls();
      }
      prevBtnState.rightA = aPressed;
    }

    // ── B button: toggle guide & controls panel ──
    const bPressed = gp.buttons.length > 5 && !!gp.buttons[5].pressed;
    if (bPressed && !prevBtnState.rightB) {
      toggleControls();
      controlsHiddenByB = !controlsVisible;
    }
    prevBtnState.rightB = bPressed;
  }

  // Screen UV → comments-panel region descriptor (shared XR/preview).
  function commentsRegionFromUV(uv) {
    const ui = getUICanvas();
    if (!uv || !ui || typeof ui.resolveCommentsPanelRegion !== 'function') return '';
    try {
      const w = ui.CPANEL_W;
      const h = ui.CPANEL_H;
      lastCommentsCanvasX = uv.x * w;
      lastCommentsCanvasY = (1 - uv.y) * h;
      const comments = callbacks.getComments ? callbacks.getComments() : [];
      return ui.resolveCommentsPanelRegion(lastCommentsCanvasX, lastCommentsCanvasY,
        { comments, cPanelTab, cPanelScrollY, ...commentsPanelItem() }) || '';
    } catch (e) { return ''; }
  }

  // Current reel + its follow state for the comments panel creator block.
  function commentsPanelItem() {
    const playlist = (callbacks.getPlaylist && callbacks.getPlaylist()) || [];
    const idx = callbacks.getCurrentIndex ? callbacks.getCurrentIndex() : 0;
    let itemState = {};
    if (callbacks.getCurrentItemState) {
      try { itemState = callbacks.getCurrentItemState() || {}; } catch (e) {}
    }
    return { item: playlist[idx] || null, itemState };
  }

  // Screen UV -> overlay canvas UV. The square overlay canvas covers the
  // screen's central short-side square; outside it is u or v beyond [0, 1].
  function overlayUV(u, v, aspect = screenAspect) {
    return aspect >= 1 ? [0.5 + (u - 0.5) * aspect, v] : [u, 0.5 + (v - 0.5) / aspect];
  }

  // The overlay mesh samples the canvas through the same map; ClampToEdge
  // carries the canvas edge (the failed-load scrim) over the rest of the screen.
  function createOverlayGeometry() {
    const geo = createScreenGeometry(curvatureMode, screenAspect);
    if (geo && screenAspect !== 1) {
      const uv = geo.attributes.uv;
      for (let i = 0; i < uv.count; i++) {
        const [u, v] = overlayUV(uv.getX(i), uv.getY(i));
        uv.setXY(i, u, v);
      }
    }
    return geo;
  }

  // Screen UV → pop-up overlay comment id (shared XR/preview).
  function overlayCommentFromUV(uv) {
    const ui = getUICanvas();
    if (!uv || !ui || typeof ui.resolveOverlayCommentAt !== 'function') return null;
    if (!overlayRegions || overlayRegions.length === 0) return null;
    const [u, v] = overlayUV(uv.x, uv.y);
    if (u < 0 || u > 1 || v < 0 || v > 1) return null;
    try {
      const w = overlayCanvas ? overlayCanvas.width : ui.OVERLAY_W;
      const h = overlayCanvas ? overlayCanvas.height : ui.OVERLAY_H;
      return ui.resolveOverlayCommentAt(u * w, (1 - v) * h, overlayRegions);
    } catch (e) { return null; }
  }

  function setupVRControllers() {
    if (!renderer || !renderer.xr || vrControllers.length > 0) return;
    // Four, not two: with hand tracking granted on visionOS the hands hold inputs
    // 0 and 1 without ever firing select, and the pinches arrive as 2 and 3.
    for (let i = 0; i < 4; i++) {
      const controller = renderer.xr.getController(i);
      controller.addEventListener('selectstart', onVRSelectStart);
      controller.addEventListener('selectend', onVRSelectEnd);
      controller.addEventListener('select', onVRSelect);
      scene.add(controller);
      vrControllers.push(controller);
    }
  }

  // A visionOS pinch exists only while the fingers are closed, so at the press the
  // stored ray is still the last pinch's (or a hand's). Aim it at this pinch, or the
  // jump on the next frame counts as a drag and swallows the click.
  function aimAtPinch(ev) {
    const source = ev && ev.data;
    if (!source || source.targetRayMode !== 'transient-pointer' || !ev.target) return;
    ev.target.updateMatrixWorld();
    const m = ev.target.matrixWorld.elements;
    if (!activeRayOrigin) activeRayOrigin = new THREE.Vector3();
    if (!activeRayDir) activeRayDir = new THREE.Vector3();
    activeRayOrigin.set(m[12], m[13], m[14]);
    activeRayDir.set(-m[8], -m[9], -m[10]).normalize();
    activeRayHandedness = source.handedness || '';
    activeRayInputSource = source;
    hoveredButton = Math.max(-1, updateLaserPointer(activeRayOrigin, activeRayDir));
  }

  // XR trigger on the globe = GRAB (same drag machine as the mouse): hold the
  // trigger and sweep the controller to turn the planet under the laser; a
  // clean press-release is still a tap (zoom / select), dispatched by
  // endEarthDrag. Dock buttons keep their own click path.
  let earthXrGrabActive = false; // WebXR order: selectstart → select → selectend
  function onVRSelectStart(ev) {
    aimAtPinch(ev);
    if (sceneMode === 'earth' && earthMesh && activeRayOrigin && activeRayDir && hoveredButton < 0 &&
        !shellHover.panel &&
        !earthHudPanelHit(activeRayOrigin, activeRayDir)) {
      const hit = hitTestEarth(activeRayOrigin, activeRayDir);
      if (hit.hit) {
        const hand = (ev && ev.data && ev.data.handedness) || activeRayHandedness || 'xr';
        if (beginEarthDrag(hand, hit)) earthXrGrabActive = true;
      }
    }
    pressedButton = hoveredButton;
    // A new press stops any fling; on the main panel it starts a drag.
    if (shellDrag) shellDrag.stop();
    if (shellHover.panel === 'main' && activeRayOrigin && activeRayDir) {
      beginShellDrag(shellRaycast(activeRayOrigin, activeRayDir), ev && ev.data);
    }
    // Begin a trigger-drag scroll when pressing on the panel list/scrollbar.
    if (commentsPanelVisible && cPanelHover &&
        (cPanelHover === 'list' || cPanelHover === 'scrollbar')) {
      executeCommentAction(cPanelHover);
      cPanelDragMoved = false;
    }
    emitPreviewState();
  }

  function onVRSelectEnd(ev) {
    if (earthXrGrabActive) {
      earthXrGrabActive = false;
      let hit = null;
      try { if (activeRayOrigin && activeRayDir) hit = hitTestEarth(activeRayOrigin, activeRayDir); } catch (e) {}
      const hand = (ev && ev.data && ev.data.handedness) || activeRayHandedness || 'xr';
      if (earthDragging) {
        const acted = endEarthDrag(hand, hit && hit.hit ? hit : null);
        if (acted) pulseInput(ev && ev.data);
      }
    }
    pressedButton = -1;
    cPanelDrag = false;
    cPanelDragMoved = false;
    endShellDrag();
    emitPreviewState();
  }

  // XR click priority (upstream onSelectStart): comments panel → dock →
  // pop-up overlay comment → video screen → empty space. Clicks from the
  // hand the laser is showing reuse that exact ray, so the action always
  // matches the visible highlight; other hands raycast fresh.
  function onVRSelect(ev) {
    const controller = ev.target;
    let handled = false;
    const evHand = ev.data && ev.data.handedness;
    const stored = chooseSelectRay(evHand);
    let rayOrigin = stored ? stored.origin : null;
    let rayDir = stored ? stored.direction : null;
    if ((!rayOrigin || !rayDir) && raycaster && controller && scene) {
      try {
        const tempMatrix = new THREE.Matrix4();
        tempMatrix.identity().extractRotation(controller.matrixWorld);
        rayOrigin = new THREE.Vector3().setFromMatrixPosition(controller.matrixWorld);
        rayDir = new THREE.Vector3(0, 0, -1).applyMatrix4(tempMatrix).normalize();
      } catch (e) { rayOrigin = null; rayDir = null; }
    }
    if (raycaster && scene && rayOrigin && rayDir) {
      raycaster.set(rayOrigin, rayDir);

      const shellHit = shellRaycast(rayOrigin, rayDir);
      // 'select' fires before 'selectend': a drag on the main panel ends here
      // and swallows the click.
      const dragged = endShellDrag() || (shellDrag && shellDrag.moved());
      if (shellHit) {
        if (!dragged && activateShellHit(shellHit)) pulseInput(ev.data);
        handled = true;
      } else if (sceneMode === 'earth' && earthMesh && earthXrGrabActive) {
        // The trigger gesture was owned by the grab machine (tap or drag) and
        // already dispatched — never double-fire zoom/select.
        handled = true;
      } else if (sceneMode === 'earth' && earthMesh) {
        // Dock buttons first, the same order the laser hover resolves.
        if (controlsVisible && controlsMesh && controlsMesh.visible !== false) {
          const hits = raycaster.intersectObject(controlsMesh, false);
          const index = hits.length > 0 && hits[0].uv ? controlIndexFromUV(hits[0].uv) : -1;
          if (index >= 0) {
            executeControlButton(index);
            pulseInput(ev.data);
            handled = true;
          }
        }
        // Floating panels next (reel card, location panel): they sit in
        // front of the globe.
        const card = !handled && earthHudPanelHit(rayOrigin, rayDir);
        if (card) {
          if (card.region && executeEarthPanelAction(card.region)) pulseInput(ev.data);
          handled = true;
        }
        raycaster.set(rayOrigin, rayDir);
        if (!handled) {
          const hit = hitTestEarth(rayOrigin, rayDir);
          if (hit.hit) {
            // Z1 tap dispatch: zone taps zoom below the city band and select
            // at/above it; clean taps on open globe zoom one step.
            const tapAction = handleEarthTap(hit.zoneIndex, hit);
            if (tapAction !== 'none') {
              pulseInput(ev.data);
              handled = true;
            }
          }
        }
      } else {
        // 1. Comments panel — highest priority.
        if (!handled && commentsPanelVisible && commentsMesh && commentsMesh.visible !== false) {
          const hits = raycaster.intersectObject(commentsMesh, false);
          if (hits.length > 0 && hits[0].uv) {
            const desc = commentsRegionFromUV(hits[0].uv) || cPanelHover;
            if (desc) {
              if ((desc === 'list' || desc === 'scrollbar') && cPanelDragMoved) {
                // A scroll drag just ended — consume, don't click.
                cPanelDragMoved = false;
                cPanelDrag = false;
              } else {
                executeCommentAction(desc);
                pulseInput(ev.data);
                vrLastUiUploadT = -1;
              }
              handled = true;
            }
          }
        }
        // 2. Controls dock buttons.
        if (!handled && controlsMesh && controlsMesh.visible) {
          const hits = raycaster.intersectObject(controlsMesh);
          if (hits.length > 0 && hits[0].uv) {
            const index = controlIndexFromUV(hits[0].uv);
            if (index >= 0) {
              executeControlButton(index);
              pulseInput(ev.data);
              handled = true;
            }
          }
        }
        // 3. Pop-up overlay comment (panel closed) → open the panel at it.
        // 4. Main video screen tap; 5. empty space toggles the UI.
        if (!handled && screenMesh && screenMesh.visible !== false) {
          const hits = raycaster.intersectObject(screenMesh, false);
          if (hits.length > 0) {
            if (!commentsPanelVisible && hits[0].uv) {
              const cid = overlayCommentFromUV(hits[0].uv);
              if (cid) {
                handleOverlayHit(cid);
                pulseInput(ev.data);
                handled = true;
              }
            }
            if (!handled) {
              const visualSource = getVisualSource();
              if (visualSource.kind === 'static-card' && callbacks.onMainScreenSelect && hits[0].uv) {
                let cardHandled = false;
                try {
                  cardHandled = callbacks.onMainScreenSelect({
                    u: hits[0].uv.x,
                    v: 1 - hits[0].uv.y,
                  });
                } catch (e) { cardHandled = false; }
                if (cardHandled) {
                  pulseInput(ev.data);
                  showControls();
                  handled = true;
                } else {
                  // Card shown but tap missed all card buttons — show
                  // controls only (upstream: never toggle the hidden clock).
                  pulseInput(ev.data);
                  showControls();
                  handled = true;
                }
              } else if (visualSource.kind === 'static-card') {
                pulseInput(ev.data);
                showControls();
                handled = true;
              } else if (visualSource.kind === 'image' && callbacks.onMainScreenSelect && hits[0].uv
                && (function () {
                  // Left/right third of an image post steps its images.
                  try {
                    return !!callbacks.onMainScreenSelect({ u: hits[0].uv.x, v: 1 - hits[0].uv.y });
                  } catch (e) { return false; }
                })()) {
                pulseInput(ev.data);
                showControls();
                handled = true;
              } else {
                if (callbacks.onTogglePlay) callbacks.onTogglePlay();
                pulseInput(ev.data);
                toggleControls();
                handled = true;
              }
            }
          }
        }
      }
    }

    if (!handled) toggleControls();
  }

  // Phase 4 gate logic (mirrored in ui/assets/reels.html click handler):
  // supported → always attempt; localhost/127.0.0.1 or ?forceXR=1 →
  // attempt anyway so DevTools / Immersive Web Emulator sessions that
  // report isSessionSupported=false can still try requestSession;
  // otherwise block with HEADSET NOT DETECTED.
  function shouldAttemptXR(opts) {
    const o = opts || {};
    if (o.isSupported) return true;
    if (o.forceXR) return true;
    const host = String(o.hostname || '').toLowerCase();
    if (host === 'localhost' || host === '127.0.0.1' || host === '[::1]') return true;
    return false;
  }

  // Quest Browser requires an XR-compatible GL context. Three.js r186
  // creates a WebGL2 context internally, so the supported path is:
  // renderer.getContext().makeXRCompatible() before setSession.
  // Best-effort: records outcome in xrCompatStatus, never throws.
  async function ensureXRCompatibleContext() {
    let gl = null;
    try {
      gl = renderer && renderer.getContext ? renderer.getContext() : (glContext || null);
    } catch (e) { gl = null; }
    if (!gl) {
      xrCompatStatus = 'unavailable';
      return false;
    }
    try {
      if (typeof gl.makeXRCompatible === 'function') {
        await gl.makeXRCompatible();
        xrCompatStatus = 'made-compatible';
        return true;
      }
      const attrs = (typeof gl.getContextAttributes === 'function') ? gl.getContextAttributes() : null;
      if (attrs && attrs.xrCompatible) {
        xrCompatStatus = 'compatible';
        return true;
      }
      // No makeXRCompatible API (e.g. mock contexts in tests): treat the
      // existing context as usable rather than blocking entry.
      xrCompatStatus = 'compatible';
      return true;
    } catch (e) {
      xrCompatStatus = 'failed:' + String((e && e.message) || e).slice(0, 120);
      return false;
    }
  }

  // Machine-readable entry failure: logs, notifies the host page via
  // callbacks.onVRError(reason, detail) for user-visible feedback, and
  // returns null (legacy callers only check truthiness).
  function notifyVRError(reason, detail) {
    try {
      console.error('[WebXRVR] enterVR failed (' + reason + '):', detail || '');
    } catch (e) {}
    // Set by ui/assets/client_errors.js while browser error reports are on.
    if (detail && detail.message && window.__echoReportError) window.__echoReportError(detail);
    if (callbacks && typeof callbacks.onVRError === 'function') {
      try {
        callbacks.onVRError(reason, detail ? String((detail && detail.message) || detail) : '');
      } catch (e) {}
    }
    return null;
  }

  // fix27: true exactly once per browser (localStorage flag), when the guide
  // panel is enabled; false when storage is unavailable.
  const VR_GUIDE_SEEN_KEY = 'echo_vr_guide_seen_v1';
  function takeFirstEntryGuide() {
    try {
      if (!debugFlags.guide || typeof localStorage === 'undefined' || localStorage.getItem(VR_GUIDE_SEEN_KEY)) return false;
      localStorage.setItem(VR_GUIDE_SEEN_KEY, '1');
      return true;
    } catch (e) { return false; }
  }

  // Fresh-session state (upstream enterVR reset block): the screen returns
  // to its default pose/scale, feed playback keeps its head lock while
  // pack cards stay room-stable, and all interaction state is cleared.
  function resetXRSessionState() {
    screenPos = { x: DEFAULT_POS.x, y: DEFAULT_POS.y, z: DEFAULT_POS.z };
    ensureScreenQuat();
    if (screenQuat) {
      try { screenQuat.identity(); } catch (e) {}
    }
    screenScale = DEFAULT_SCALE;
    screenDistance = -DEFAULT_POS.z;
    layoutTuning = defaultLayoutTuning();
    isInitialPoseSet = false;
    sessionEyeY = null;
    groundEyeY = null;
    followAngles = null;
    lockToViewer = !isPackExperience();
    controlsVisible = false;
    commentsPanelVisible = false;
    guidePanelVisible = false;
    screenPickerOpen = false;
    cPanelScrollY = 0;
    cPanelMaxScroll = 0;
    cPanelTab = 'all';
    cPanelHover = '';
    cPanelDrag = false;
    clearPanelHighlight();
    overlayRegions = [];
    overlayHoverId = null;
    overlayHasPopups = false;
    lastOverlayKey = '';
    lastOverlayUploadT = -1;
    lastCommentsPanelKey = '';
    hoveredButton = -1;
    pressedButton = -1;
    isGrabbing = false;
    grabControllerIdx = -1;
    flickedX = false;
    flickedY = false;
    prevBtnState.rightA = false;
    prevBtnState.rightB = false;
    controlsHiddenByB = false;
    vrGuideUploaded = false;
    clearAutoHideTimer();
    resetXRDiag();
    commitScreenTransform();
  }

  // Best-effort restore of the desktop preview torn down on entry.
  // Clears the snapshot; skips silently if the canvas detached (SPA
  // navigated away). Shared by the bind-failure path and session end.
  function restorePreviewSnapshot() {
    const resume = previewResumeOpts;
    previewResumeOpts = null;
    if (resume && resume.canvas && typeof resume.canvas.getContext === 'function') {
      try {
        if (resume.canvas.isConnected === false) return false;
        startPreview(resume.canvas, resume.options || {});
        return true;
      } catch (e) {
        console.warn('[WebXRVR] Preview restore after XR session failed:', e);
        return false;
      }
    }
    return false;
  }

  async function enterVR(options = {}) {
    if (xrSession) return xrSession;
    const xr = (options && options.xr) || getXR();
    if (!xr) {
      return notifyVRError('webxr-unavailable', 'navigator.xr is absent (needs HTTPS or localhost)');
    }

    ensureThree();
    if (!THREE) {
      return notifyVRError('three-missing', 'three.min.js did not load');
    }

    // Fail fast: request the session BEFORE tearing down the desktop
    // preview or building GL resources, so a rejection leaves any running
    // preview untouched.
    // DOM overlay root must exist before the session request so the Quest
    // virtual keyboard can be summoned for VR comment posting (?domoverlay=0
    // skips it entirely — diagnostic for compositor-layer glitch suspects).
    // ?xrminimal=1 requests the minimal feature set the three.js
    // webxr_vr_video standard uses — the AB page (§3.8) proved it clean.
    // v8.15: minimal is the default (§3.10); ?xrfull=1 restores legacy.
    // v8.17: the whole stack (session + renderer) follows useFullStack().
    const useFullSession = useFullStack();
    if (debugFlags.domoverlay && useFullSession) initDomOverlay();
    let session = null;
    const sessionOpts = useFullSession
      ? { optionalFeatures: ['local-floor', 'local', 'bounded-floor', 'hand-tracking'] }
      : { optionalFeatures: ['local-floor', 'local', 'hand-tracking'] }; // fix27: pinch selects
    if (debugFlags.domoverlay && useFullSession) {
      sessionOpts.optionalFeatures.push('dom-overlay');
      if (domOverlayRoot) sessionOpts.domOverlay = { root: domOverlayRoot };
    }
    // v8.17: device-grounded proof of what was requested (answers "is the
    // flag applied" permanently — see diag sessionFeatures).
    try {
      lastSessionRequestedFeatures = (sessionOpts.optionalFeatures || []).slice();
    } catch (e) { lastSessionRequestedFeatures = null; }

    try {
      session = await xr.requestSession('immersive-vr', sessionOpts);
    } catch (e1) {
      console.warn('[WebXRVR] Session request with optionalFeatures failed, trying minimal:', e1);
      try {
        session = await xr.requestSession('immersive-vr');
      } catch (e2) {
        return notifyVRError('session-rejected', e2);
      }
    }

    // Snapshot a running desktop preview BEFORE teardown so the session
    // end handler (or a bind failure) can restore it. Null when entering
    // from the 2D page (no preview to restore).
    previewResumeOpts = null;
    if (previewRunning && previewCanvas) {
      try {
        previewResumeOpts = {
          canvas: previewCanvas,
          options: {
            cameraMode: previewCameraMode,
            sceneMode: sceneMode,
            stereo: stereoMode,
            reducedMotion: reducedMotion,
            showControls: controlsVisible,
          },
        };
      } catch (e) { previewResumeOpts = null; }
    }
    // A desktop preview owns the singleton renderer/loop; tear it down so
    // the immersive session starts from a clean slate (upstream parity).
    if (previewRunning) {
      try { stopPreview(); } catch (e) {}
    }

    // Always build a fresh XR canvas. Never reuse previewCanvas (possibly
    // detached after SPA route changes) and never render blind: an
    // unattached canvas still renders, attachment is best-effort.
    if (xrCanvas) {
      try {
        if (xrCanvas.parentNode) xrCanvas.parentNode.removeChild(xrCanvas);
      } catch (e) {}
      xrCanvas = null;
    }
    let canvas = null;
    if (typeof document !== 'undefined') {
      try {
        const old = document.getElementById ? document.getElementById('webxrVrCanvas') : null;
        if (old && old.parentNode) {
          try { old.parentNode.removeChild(old); } catch (e) {}
        }
        canvas = document.createElement('canvas');
        canvas.id = 'webxrVrCanvas';
        canvas.width = 1280;
        canvas.height = 720;
        canvas.style.cssText = 'position:fixed;top:0;left:0;width:100vw;height:100vh;z-index:99999;pointer-events:none;';
        try {
          if (document.body) document.body.appendChild(canvas);
        } catch (e) {}
      } catch (e) {
        canvas = null;
      }
    }
    if (!canvas) {
      return notifyVRError('canvas-unavailable', 'could not create XR canvas');
    }
    xrCanvas = canvas;
    try {
      initThreeScene(canvas);
    } catch (e) {
      return notifyVRError('webgl-unavailable', e);
    }
    if (!renderer || !scene || !camera) {
      return notifyVRError('webgl-unavailable', 'WebGL context creation failed');
    }

    // Quest Browser rejects setSession on a non-XR-compatible context.
    // Standard Three.js path: makeXRCompatible() before setSession.
    // Non-blocking on failure: record status and let setSession decide,
    // so desktops without the API still enter.
    try {
      await ensureXRCompatibleContext();
    } catch (e) {
      xrCompatStatus = 'failed:' + String((e && e.message) || e).slice(0, 120);
    }

    xrSession = session;
    resetXRSessionState();
    // fix27: the first VR entry on this browser shows the dock and controller
    // guide, with no auto-hide timer, until the viewer's first input.
    if (takeFirstEntryGuide()) controlsVisible = true;

    if (renderer && renderer.xr) {
      renderer.xr.enabled = true;
      try {
        renderer.xr.setReferenceSpaceType('local-floor');
      } catch (e) {
        try { renderer.xr.setReferenceSpaceType('local'); } catch (e2) {}
      }
      // Fixed foveation (?vrfov=); three applies it to the layer setSession creates.
      if (typeof renderer.xr.setFoveation === 'function') {
        try { renderer.xr.setFoveation(debugFlags.fov); } catch (e) {}
      }
      // Eye-buffer resolution (?vrfbs=); three passes it to the projection layer.
      if (typeof renderer.xr.setFramebufferScaleFactor === 'function') {
        try { renderer.xr.setFramebufferScaleFactor(debugFlags.fbs); } catch (e) {}
      }

      try {
        await renderer.xr.setSession(session);
      } catch (e) {
        try {
          renderer.xr.setReferenceSpaceType('local');
          await renderer.xr.setSession(session);
        } catch (e2) {
          try { session.end(); } catch (e3) {}
          xrSession = null;
          restorePreviewSnapshot();
          return notifyVRError('bind-failed', e2);
        }
      }

      xrRefSpace = renderer.xr.getReferenceSpace();
      // A 180/360 sphere faces the head on entry and after a system recenter.
      sphereYawPending = true;
      try { if (xrRefSpace) xrRefSpace.addEventListener('reset', () => { sphereYawPending = true; }); } catch (e) {}
      setupVRControllers();
      setupVideoFrameTracking();
      // Explicit entry mode (default reels): never inherit a stale mode
      // from a previous preview, route, or session.
      const entryMode = (options && options.mode === 'earth' && !isPackExperience()) ? 'earth' : 'reels';
      setSceneMode(entryMode);
      console.log('[WebXRVR] Entered immersive session in scene mode:', sceneMode);

      if (sceneMode === 'reels') {
        if (videoElement) {
          videoElement.muted = false;
          if (callbacks.onUnmute) callbacks.onUnmute();
          // Entering VR keeps the play/pause state: a reel paused in 2D
          // stays paused in the headset.
        }
      }

      if (typeof document !== 'undefined') {
        document.documentElement.classList.add('sx-vr-active');
        if (document.body) document.body.classList.add('sx-vr-active');
      }
      // The host may now swap 3D posts to their stereo file.
      if (callbacks.onEnterVR) {
        try { callbacks.onEnterVR(); } catch (e) {}
      }

      // Single animation loop: clear any stale loop before installing the
      // XR one (preview uses rAF and was torn down above, but be explicit).
      try {
        if (renderer.setAnimationLoop) renderer.setAnimationLoop(null);
      } catch (e) {}
      renderer.setAnimationLoop((time, frame) => {
        captureSessionEye(frame);
        applySceneVisibility();
        updateWorld(time);
        updateGroundGlobe(time);
    updateScreenLookFade();
        if (sceneMode === 'reels') {
          updateVisualTexture(getVisualSource());
          updateGlowColor(time, 800);
          applyGlowColor();
          // Head lock: the screen follows the gaze every frame
          // (skipped under ?lock=0 for bisection).
          if (lockApplies()) applyLockToViewer();
          else followAngles = null; // the next lock snaps to the gaze
          // Paused reels reveal the dock (upstream parity), unless B hid it
          // during this pause.
          if (!getVisualSource().paused || controlsVisible) controlsHiddenByB = false;
          else if (!controlsHiddenByB) showControls();
        } else {
          followAngles = null;
          advanceEarthZoom(time);
          advanceEarthSpin(time);
          updateEarthDressing(time);
        }
        updateControllerLasers(frame);
        processXRInput(frame);
        updateShellDrag();
        commitScreenTransform();
        layoutControlsDock();
        updateSpherePose();
        refreshOverlayTexture(time);
        // Transport controls: 10Hz re-render is smooth in VR and avoids a
        // full canvas re-raster on every XR frame (upstream stride).
        updateShellScanFrame();
        if (vrLastUiUploadT < 0 || (time - vrLastUiUploadT) >= VR_UI_MIN_INTERVAL) {
          vrLastUiUploadT = time;
          updateUiTextures();
        }
        uploadScreenMapsBeforeDraw();
        renderer.render(scene, camera);
        postXRDiag(time);
      });
    }

    session.addEventListener('end', () => {
      try {
        xrSession = null;
        resetShell(true);
        if (renderer) {
          try { renderer.setAnimationLoop(null); } catch (e) {}
        }
        stopVideoFrameTracking();
        if (xrCanvas) {
          try {
            if (xrCanvas.parentNode) xrCanvas.parentNode.removeChild(xrCanvas);
          } catch (e) {}
          xrCanvas = null;
        }
        if (typeof document !== 'undefined') {
          document.documentElement.classList.remove('sx-vr-active');
          if (document.body) document.body.classList.remove('sx-vr-active');
        }
        if (callbacks.onExitVR) {
          try { callbacks.onExitVR(); } catch (e) {}
        }
        // Restore the desktop preview torn down on entry, if its canvas is
        // still attached (SPA may have navigated away — then skip silently).
        restorePreviewSnapshot();
      } finally {
        settleXrExit();
      }
    });

    return session;
  }

  function settleXrExit() {
    const pending = xrExit;
    xrExit = null;
    if (pending) pending.settle();
  }

  // Resolves once the session has ended AND the 'end' handler has finished
  // (canvas removed, sx-vr-active cleared, onExitVR run), so DOM UI that
  // browsers block while immersive (prompt, dialogs) can open safely after
  // `await exitVR()`. Resolves immediately without a session; never rejects.
  function exitVR() {
    if (xrExit) return xrExit.promise;
    const session = xrSession;
    if (!session) return Promise.resolve();
    const pending = {};
    pending.promise = new Promise((resolve) => {
      // Some runtimes never fire 'end' for a dead session: don't hang the UI.
      const timer = setTimeout(settleXrExit, XR_EXIT_TIMEOUT_MS);
      pending.settle = () => { clearTimeout(timer); resolve(); };
    });
    // Set before end(): a synchronous 'end' event must find it.
    xrExit = pending;
    try {
      const ended = session.end();
      if (ended && typeof ended.catch === 'function') ended.catch(settleXrExit);
    } catch (e) {
      settleXrExit();
    }
    xrSession = null;
    return pending.promise;
  }

  // ─── Resource Cleanup ───────────────────────────────────────────────
  function cleanup() {
    removePreviewListeners();
    clearAutoHideTimer();
    closeVrKeyboard();
    dockFreezePainted = false;
    lastDockKey = '';
    lastCommentsPanelKey = '';
    hasDisplayedVisual = false;
    freshVisualSince = 0;
    cPanelDrag = false;
    cPanelDragMoved = false;
    cPanelHover = '';
    isGrabbing = false;
    grabControllerIdx = -1;
    flickedX = false;
    flickedY = false;
    prevBtnState.rightA = false;
    prevBtnState.rightB = false;
    controlsHiddenByB = false;
    overlayRegions = [];
    overlayHoverId = null;
    overlayHasPopups = false;
    lastOverlayKey = '';
    if (typeof window !== 'undefined' && previewResizeHandler) {
      try { window.removeEventListener('resize', previewResizeHandler); } catch (e) {}
      previewResizeHandler = null;
    }
    if (themeObserver) {
      try { themeObserver.disconnect(); } catch (e) {}
      themeObserver = null;
    }
    // Dispose Three-managed GPU resources. Textures are nulled (not just
    // disposed) so the next startPreview() rebuilds them — reusing a
    // disposed CanvasTexture rendered black after restart.
    if (worldUniforms) {
      try { worldUniforms.uCloudTex.value.dispose(); } catch (e) {}
    }
    if (scene) {
      try {
        scene.traverse((obj) => {
          if (obj.geometry) { try { obj.geometry.dispose(); } catch (e) {} }
          if (obj.material) {
            const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
            mats.forEach((m) => {
              if (m) {
                if (m.map && m.map !== videoTexture && m.map !== controlsTexture &&
                    m.map !== commentsTexture && m.map !== overlayTexture &&
                    m.map !== guideTexture && m.map !== earthPreviewTexture &&
                    m.map !== shellMainTexture && m.map !== shellNavTexture &&
                    m.map !== shellRewardTexture) {
                  try { m.map.dispose(); } catch (e) {}
                }
                try { m.dispose(); } catch (e) {}
              }
            });
          }
        });
      } catch (e) {}
    }
    if (videoTexture) { try { videoTexture.dispose(); } catch (e) {} videoTexture = null; }
    releaseDirectVideoBinding();
    releaseStereoTextures();
    screenMapBeforeDebug = null;
    if (controlsTexture) { try { controlsTexture.dispose(); } catch (e) {} controlsTexture = null; }
    if (commentsTexture) { try { commentsTexture.dispose(); } catch (e) {} commentsTexture = null; }
    resetShell(false);
    disposeShellMeshes();
    shell = null;
    shellWasOpen = false;
    shellDirtyContent = -1;
    if (overlayTexture) { try { overlayTexture.dispose(); } catch (e) {} overlayTexture = null; }
    if (guideTexture) { try { guideTexture.dispose(); } catch (e) {} guideTexture = null; }
    if (earthPreviewTexture) { try { earthPreviewTexture.dispose(); } catch (e) {} earthPreviewTexture = null; }
    const gl = glContext || (renderer && renderer.getContext ? renderer.getContext() : null);
    if (gl && gl.deleteBuffer) {
      try {
        gl.deleteBuffer({});
        gl.deleteTexture({});
        gl.deleteProgram({});
      } catch (e) {}
    }
    if (renderer) {
      try { renderer.dispose(); } catch (e) {}
      renderer = null;
    }
    glContext = null;
    scene = null;
    camera = null;
    orbitControls = null;
    raycaster = null;
    screenMesh = null;
    if (sphereMesh) { try { sphereMesh.geometry.dispose(); sphereBehind.geometry.dispose(); } catch (e) {} }
    sphereMesh = sphereEyeL = sphereEyeR = sphereBehind = null;
    sphereKey = '';
    ambilightMesh = null;
    overlayMesh = null;
    guideMesh = null;
    controlsMesh = null;
    commentsMesh = null;
    worldSky = null;
    worldMountains = null;
    worldStars = null;
    worldLines = null;
    worldMeteor = null;
    worldUniforms = null;
    worldMeteorUniforms = null;
    worldNight = -1;
    worldMeteorFlight = null;
    worldMeteorNext = -1;
    worldLastT = -1;
    earthGroup = null;
    earthGlobes.length = 0;
    groundGlobe = groundGlobeTexture = groundHighlight = groundTag = null;
    groundSeek = groundPlace = groundKey = null;
    groundSpinning = true;
    groundHighlightAlpha = groundHighlightTarget = 0;
    groundBaseVersion = groundLastT = -1;
    if (earthLegacyGeometry) earthLegacyGeometry.dispose();
    if (earthAdaptiveGeometry) earthAdaptiveGeometry.dispose();
    earthLegacyGeometry = earthAdaptiveGeometry = earthAdaptiveTemplate = null;
    earthAdaptiveKey = '';
    earthMesh = null;
    earthPinsGroup = null;
    earthPreviewMesh = null;
    disposeEarthPreviewVideo();
    earthPreviewVideoFailed = '';
    earthPreviewHoverSince = -1;
    earthPreviewPending = null;
    reticleMesh = null;
    laserLine = null;
    controlsCanvas = null;
    controlsCtx = null;
    commentsCanvas = null;
    commentsCtx = null;
    overlayCanvas = null;
    overlayCtx = null;
    guideCanvas = null;
    guideCtx = null;
    earthPreviewCanvas = null;
    earthPreviewCtx = null;
    glowAlphaTexture = null;
    glowProbeCanvas = null;
    glowProbeCtx = null;
    glowColor = [0.10, 0.24, 0.62];
    glowTarget = [0.10, 0.24, 0.62];
    lastGlowSample = -1;
    earthMapTexture = null;
    earthMapCanvas = null;
    earthMapCtx = null;
    earthBaseCanvas = null;
    earthBaseCtx = null;
    earthBaseBuildToken++;
    earthHeatPaintedAt = -1e9;
    earthMapDirty = true;
    earthBaseSource = 'fallback';
    earthBaseTried = false;
    earthBaseStale = true;
    earthLabelTexture = null;
    earthLabelCanvas = null;
    earthLabelCtx = null;
    earthLabelMesh = null;
    lastEarthLabelKey = '';
    lastEarthPreviewUpdate = -1;
    pinSharedGeo = null;
    laserPositions = null;
    reticleTexture = null;
    previewHoverRay = null;
    scratchMat4 = null;
    scratchVec = null;
    scratchVec2 = null;
    scratchVec3 = null;
    earthResourcesReady = false;
    vrControllers = [];
    previewPointer = null;
    previewListeners = null;
    hoveredButton = -1;
    pressedButton = -1;
    lastPointerError = '';
    // Reset the earth drag machine: a teardown mid-drag (route change,
    // preview restart, XR entry) must never strand dragging=true, which
    // would freeze idle spin and swallow the next gesture.
    earthDragging = false;
    earthDragLastDir = null;
    earthDragStartDir = null;
    earthDragMoved = false;
    earthDragEngaged = false;
    earthDragCumX = 0;
    earthDragCumY = 0;
    earthDragAxis = null;
    earthPressTime = 0;
    earthPressZone = -1;
    earthDragSource = null;
    // Reset the earth zoom machine: teardown mid-gesture must never strand a
    // scaled globe or a pinned focus into the next session/route.
    earthZoom = 1;
    earthZoomTarget = 1;
    earthFocus = null;
    earthZoomAnchor = null;
    earthTopdownGrab = null;
    earthPoseQuat = false;
    earthRoll = 0;
    earthFaceAnim = null;
    earthPreviewHoverRegion = '';
    earthLabelHoverRegion = '';
    earthRecentHover = { index: -1, at: -1e9 };
    earthGrabGeo = earthGrabAnchor = earthPointerZoom = null;
    earthZoomAnim = null;
    earthZoomApplied = -1;
    resetEarthPreviewYaw(null);
    // Z2 tile teardown: dispose every patch + texture; the layer rebuilds
    // from scratch on the next earth entry.
    try { retireEarthTiles(() => true); } catch (e) {}
    earthTilePrefetch.clear();
    earthTileQueue = [];
    earthTileGeneration += 1;
    earthTileGroup = null;
    earthTileZ = -1;
    earthTileCenterKey = '';
    earthTileLastMaintain = -1;
    earthTileBaseFade = -1;
    earthTileClock = -1;
    earthTileProbeAt = -1;
    earthTilePausedUntil = -1;
    earthTileLoadRatio = 1;
    earthTileFailures = 0;
    earthTileAvailable = true;
    earthTileLabelsAvailable = callbacks.mapLabels !== false;
    earthAttributionText = OSM_ATTRIBUTION_TEXT_OSM_ONLY;
    earthAttributionFetched = false;
    earthTileTheme = 'light';
    // Z3 teardown: heat overlay + band-tracked activity fetch.
    disposeEarthHeatSprites();
    earthHeatGroup = null;
    heatSpriteGeo = null;
    earthHeatTexture = null;
    earthActivityZoom = null;
    if (earthActivityRefetchTimer) {
      try { clearTimeout(earthActivityRefetchTimer); } catch (e) {}
      earthActivityRefetchTimer = null;
    }
    lastUploadedSource = null;
    lastVisualKind = '';
    lastVisualVersion = '';
    lastVisualElement = null;
    lastVideoTime = -1;
    pendingClearedFor = '';
    vrLastUiUploadT = -1;
  }

  function isPackExperience() {
    return !!(callbacks.isPackMode && callbacks.isPackMode());
  }

  function getPackContext() {
    return callbacks.getPackContext ? callbacks.getPackContext() : null;
  }

  // {on, available} for the dock's 3D button; null hides it (hosts without spatial).
  function spatialDockState() {
    if (!callbacks.getSpatialState) return null;
    try { return callbacks.getSpatialState() || null; } catch (e) { return null; }
  }

  // {projection, stereo, overridden} of the current video post for the
  // dock's screen picker; null when the post has no screen to override.
  function hostScreenState() {
    if (!callbacks.getScreenState) return null;
    try { return callbacks.getScreenState() || null; } catch (e) { return null; }
  }

  // The open picker's state; it closes itself when the post changes.
  function screenDockState() {
    if (!screenPickerOpen) return null;
    const state = hostScreenState();
    const idx = callbacks.getCurrentIndex ? callbacks.getCurrentIndex() : 0;
    if (!state || idx !== screenPickerIdx) screenPickerOpen = false;
    return screenPickerOpen ? state : null;
  }

  // Screen-local hit (meters, upstream overlayCommentAtHit convention) →
  // normalized UV. Divided by the live screenScale so grip-scaled screens
  // keep mapping the full canvas.
  function visualPointFromHit(hitLocal) {
    if (!hitLocal) return null;
    const s = (Number(screenScale) > 0 ? Number(screenScale) : DEFAULT_SCALE);
    return {
      u: Math.max(0, Math.min(1, (hitLocal.x / s) + 0.5)),
      v: Math.max(0, Math.min(1, 0.5 - (hitLocal.y / s))),
    };
  }

  // A location picked on the globe filters the feed; the dock's Earth button
  // then reads ALL LOCATIONS and brings the full feed back (upstream parity).
  function locationFeedActive() {
    // A pack the shell opened counts (REELS goes back); the dock's pack control is the queue.
    if (typeof callbacks.isLocationFeedActive !== 'function') return false;
    try { return !!callbacks.isLocationFeedActive(); } catch (e) { return false; }
  }

  function restoreAllLocations() {
    if (typeof callbacks.onRestoreAllLocations !== 'function') return;
    Promise.resolve()
      .then(() => callbacks.onRestoreAllLocations())
      .catch((error) => console.error('[WebXRVR] All locations restore failed:', error));
  }

  function executeControlButton(index) {
    const ui = getUICanvas();
    const btns = ui ? ui.CTRL_BUTTONS : [];
    if (index < 0 || index >= btns.length) return;
    const action = btns[index].action;
    pressedButton = index;
    vrLastUiUploadT = -1;
    switch (action) {
      case 'prev': callbacks.onPrev && callbacks.onPrev(); break;
      case 'next': callbacks.onNext && callbacks.onNext(); break;
      case 'play': callbacks.onTogglePlay && callbacks.onTogglePlay(); break;
      case 'rew':  callbacks.onSeek && callbacks.onSeek(-5); break;
      case 'fwd':  callbacks.onSeek && callbacks.onSeek(5); break;
      case 'mode': callbacks.onToggleMode && callbacks.onToggleMode(); break;
      case 'curve':
        // The sphere has no screen to reshape; the dock greys the pill out.
        if (!sphereActive()) setCurvatureMode((curvatureMode + 1) % 3);
        break;
      case 'lock':
        if (!debugFlags.lock) {
          showNotification('LOCK DISABLED (?lock=0)');
          break;
        }
        lockToViewer = !lockToViewer;
        if (lockToViewer) {
          isGrabbing = false;
          grabControllerIdx = -1;
        }
        break;
      case 'mute':
        if (callbacks.onToggleMute) callbacks.onToggleMute();
        else if (videoElement) videoElement.muted = !videoElement.muted;
        break;
      case 'comments': toggleCommentsPanel(); break;
      case 'guide':
        guidePanelVisible = !guidePanelVisible;
        applySceneVisibility();
        break;
      case 'spatial': if (callbacks.onToggleSpatial) callbacks.onToggleSpatial(); break;
      case 'screen':
      case 'screen_pack':
        if (screenPickerOpen) screenPickerOpen = false;
        else if (hostScreenState()) {
          screenPickerOpen = true;
          screenPickerIdx = callbacks.getCurrentIndex ? callbacks.getCurrentIndex() : 0;
        }
        break;
      case 'screen_flat': case 'screen_180': case 'screen_360':
        if (callbacks.onSetScreen) callbacks.onSetScreen({ projection: ui.SCREEN_PICK_PROJECTION[action] });
        break;
      case 'screen_2d': case 'screen_sbs': case 'screen_tb':
        if (callbacks.onSetScreen) callbacks.onSetScreen({ stereo: ui.SCREEN_PICK_STEREO[action] });
        break;
      case 'screen_reset': if (callbacks.onResetScreen) callbacks.onResetScreen(); break;
      case 'earth':
        if (isPackExperience() && callbacks.onTogglePackQueue) callbacks.onTogglePackQueue();
        else if (sceneMode !== 'earth' && locationFeedActive()) restoreAllLocations();
        else setSceneMode(sceneMode === 'earth' ? 'reels' : 'earth');
        break;
      // Earth zoom map dock actions (earth mode only, Z1).
      case 'earth_zoom_out':
        if (sceneMode === 'earth') adjustEarthZoom(1 / EARTH_ZOOM_STEP);
        break;
      case 'earth_reset':
        if (sceneMode === 'earth') resetEarthZoom();
        break;
      case 'earth_face':
        executeEarthPanelAction('face');
        break;
      case 'earth_open_feed':
        if (sceneMode === 'earth') {
          const feedIdx = earthHoveredIndex >= 0 ? earthHoveredIndex : earthSelectedIndex;
          const row = (feedIdx >= 0 && feedIdx < earthLocations.length) ? earthLocations[feedIdx] : null;
          if (row && row.kind === 'cluster' && Number(row.location_count) > 1) {
            // Clusters have no feed of their own — drill into the cell first.
            handleEarthTap(feedIdx, null);
          } else if (row) {
            selectEarthLocation(feedIdx);
          } else {
            showNotification('POINT AT A ZONE FIRST');
          }
        }
        break;
      case 'like': callbacks.onLike && callbacks.onLike(); break;
      case 'save_reel': callbacks.onSaveReel && callbacks.onSaveReel(); break;
      case 'share_reel': callbacks.onShareReel && callbacks.onShareReel(); break;
      case 'follow': callbacks.onFollow && callbacks.onFollow(); break;
      case 'profile': callbacks.onOpenCurrentProfile && callbacks.onOpenCurrentProfile(); break;
      case 'report': callbacks.onReportReel && callbacks.onReportReel(); break;
      case 'save_pack': callbacks.onSavePack && callbacks.onSavePack(); break;
      case 'share_pack': callbacks.onSharePack && callbacks.onSharePack(); break;
      case 'collect': callbacks.onCollectReel && callbacks.onCollectReel(); break;
      case 'exit': xrSession ? exitVR() : stopPreview(); break;
    }
    // fix24: changing the reel hides the dock at once; any other press is
    // input, so the timer restarts after the action (a play press now sees
    // the new paused state).
    if (action === 'prev' || action === 'next') hideControls();
    else if (action !== 'exit' && controlsVisible) resetAutoHideTimer();
  }

  // ─── Comments panel actions (upstream executeCommentAction verbatim) ─
  function executeCommentAction(desc) {
    if (!desc) return false;
    if (desc === 'panel') return true; // consume non-interactive panel presses
    if (desc === 'list' || desc === 'scrollbar') {
      cPanelDrag = true;
      cPanelDragStartCanvasY = lastCommentsCanvasY;
      cPanelDragStartScroll = cPanelScrollY;
      return true;
    }
    if (desc.indexOf('tab:') === 0) {
      cPanelTab = desc.slice(4);
      cPanelScrollY = 0;
      clearPanelHighlight();
      vrLastUiUploadT = -1;
      return true;
    }
    if (desc === 'close') {
      commentsPanelVisible = false;
      cPanelHover = null;
      applySceneVisibility();
      return true;
    }
    if (desc === 'add') {
      // fix28: signed out, the footer reads SIGN IN TO COMMENT and opens sign-in.
      const user = callbacks.getCurrentUser ? callbacks.getCurrentUser() : null;
      if (!user && callbacks.getCurrentUser && callbacks.onOpenAccount) callbacks.onOpenAccount();
      else openVrKeyboard();
      return true;
    }
    if (desc === 'scrollup') {
      const ui = getUICanvas();
      const step = ui ? (ui.CP_ITEM_H + ui.CP_ITEM_GAP) : 112;
      cPanelScrollY = clampPanelScroll(cPanelScrollY - step);
      vrLastUiUploadT = -1;
      return true;
    }
    if (desc === 'scrolldown') {
      const ui = getUICanvas();
      const step = ui ? (ui.CP_ITEM_H + ui.CP_ITEM_GAP) : 112;
      cPanelScrollY = clampPanelScroll(cPanelScrollY + step);
      vrLastUiUploadT = -1;
      return true;
    }
    if (desc.indexOf('seek:') === 0) {
      const id = desc.slice(5);
      const comments = callbacks.getComments ? callbacks.getComments() : [];
      const c = comments.find((x) => x.id === id);
      if (c && c.timestamp !== null && c.timestamp !== undefined && callbacks.onSeekTo) {
        callbacks.onSeekTo(Number(c.timestamp));
      }
      return true;
    }
    if (desc.indexOf('like:') === 0) {
      const id = desc.slice(5);
      if (callbacks.onLikeComment) callbacks.onLikeComment(id);
      return true;
    }
    if (desc.indexOf('reply:') === 0) {
      // Signed out, replying opens sign-in, like the footer's add button.
      const user = callbacks.getCurrentUser ? callbacks.getCurrentUser() : null;
      if (!user && callbacks.getCurrentUser && callbacks.onOpenAccount) {
        callbacks.onOpenAccount();
        return true;
      }
      const id = desc.slice(6);
      const comments = callbacks.getComments ? callbacks.getComments() : [];
      const c = comments.find((x) => x.id === id);
      if (c) {
        setPanelHighlight(id);
        openVrKeyboard(c);
        vrLastUiUploadT = -1;
      }
      return true;
    }
    if (desc.indexOf('profile:') === 0) {
      const username = desc.slice(8);
      if (username && callbacks.onOpenProfile) callbacks.onOpenProfile(username);
      return true;
    }
    if (desc === 'follow') {
      if (callbacks.onFollow) callbacks.onFollow();
      vrLastUiUploadT = -1;
      return true;
    }
    if (desc === 'creator') {
      if (callbacks.onOpenCurrentProfile) callbacks.onOpenCurrentProfile();
      return true;
    }
    if (desc === 'account') {
      if (callbacks.onOpenAccount) callbacks.onOpenAccount();
      return true;
    }
    return false;
  }

  function toggleCommentsPanel() {
    commentsPanelVisible = !commentsPanelVisible;
    if (!commentsPanelVisible) {
      cPanelDrag = false;
      cPanelHover = null;
      clearPanelHighlight();
      closeVrKeyboard();
    }
    applySceneVisibility();
    vrLastUiUploadT = -1;
  }

  // Open the comments panel, scroll to and highlight a specific comment
  // (usually triggered by clicking a pop-up overlay comment).
  function openCommentsPanelToComment(commentId) {
    commentsPanelVisible = true;
    cPanelTab = 'all';
    const ui = getUICanvas();
    const comments = callbacks.getComments ? callbacks.getComments() : [];
    // Row order is the panel's threaded order, not the raw list's.
    const rows = ui && ui.filterPanelComments ? ui.filterPanelComments(comments, cPanelTab) : comments;
    const idx = rows.findIndex((c) => c.id === commentId);
    const listH = ui ? (ui.CP_LIST_BOTTOM - (ui.commentsListTop ? ui.commentsListTop() : ui.CP_LIST_TOP)) : 520;
    const itemH = ui ? (ui.CP_ITEM_H + ui.CP_ITEM_GAP) : 112;
    if (idx >= 0) {
      const itemTop = idx * itemH;
      cPanelScrollY = Math.max(0, itemTop - (listH - (itemH - 8)) / 2);
    }
    setPanelHighlight(commentId);
    applySceneVisibility();
    vrLastUiUploadT = -1;
  }

  function setPanelHighlight(commentId) {
    clearPanelHighlight();
    cPanelHighlightId = commentId;
    try {
      cPanelHighlightTimer = setTimeout(() => {
        cPanelHighlightId = null;
        cPanelHighlightTimer = null;
      }, 4000);
    } catch (e) { cPanelHighlightTimer = null; }
  }

  // ── Quest virtual keyboard (DOM Overlay) for posting comments ──
  // Colours only, so a mode switch never touches the input's display or layout.
  function styleDomInput() {
    if (!domOverlayInput || !domOverlayInput.style) return;
    domOverlayInput.style.color = echoHex('ink', '#17140f');
    domOverlayInput.style.background = echoHex('surface', '#faf7f0');
    domOverlayInput.style.border = '2px solid ' + echoHex('accent', '#c2250e');
  }

  function initDomOverlay() {
    if (domOverlayRoot || typeof document === 'undefined') return;
    try {
      domOverlayRoot = document.createElement('div');
      domOverlayRoot.id = 'vrCommentDomOverlay';
      domOverlayRoot.style.cssText = 'position:fixed;left:0;right:0;bottom:0;top:auto;height:360px;z-index:2147483646;pointer-events:none;';
      domOverlayInput = document.createElement('input');
      domOverlayInput.type = 'text';
      domOverlayInput.autocomplete = 'off';
      domOverlayInput.setAttribute('enterkeyhint', 'send');
      domOverlayInput.placeholder = vrText('vrc.type_a_vr_comment', 'Type a VR comment…');
      domOverlayInput.style.cssText = 'position:absolute;left:50%;bottom:24px;transform:translateX(-50%);width:460px;max-width:80vw;padding:14px 16px;font-family:' + uiFont('sans', 'system-ui,sans-serif') + ';font-size:16px;border-radius:0;outline:none;pointer-events:auto;display:none;box-shadow:0 8px 32px rgba(0,0,0,0.9);';
      styleDomInput();
      domOverlayInput.addEventListener('keydown', onCommentInputKeydown);
      domOverlayInput.addEventListener('blur', onCommentInputBlur);
      domOverlayRoot.appendChild(domOverlayInput);
      (document.body || document.documentElement).appendChild(domOverlayRoot);
    } catch (e) { domOverlayRoot = null; domOverlayInput = null; }
  }

  // replyTo: the comment to reply to; omitted for a new top-level comment.
  function openVrKeyboard(replyTo) {
    if (!debugFlags.domoverlay) {
      showNotification('KEYBOARD DISABLED (?domoverlay=0)');
      return;
    }
    // Quest Browser 26.1+ summons the system keyboard for any focused DOM
    // text input during an immersive session (XRSession.isSystemKeyboardSupported),
    // so the minimal session needs no dom-overlay layer. The legacy dom-overlay
    // layer (?xrfull=1) is the fallback for older browsers.
    let keyboardAvailable = false;
    try {
      keyboardAvailable = !!(xrSession && (xrSession.isSystemKeyboardSupported ||
        (xrSession.enabledFeatures && xrSession.enabledFeatures.includes('dom-overlay'))));
    } catch (e) { keyboardAvailable = false; }
    if (!keyboardAvailable) {
      showNotification('KEYBOARD NEEDS QUEST BROWSER 26.1+');
      return;
    }
    initDomOverlay();
    if (!domOverlayInput) return;
    // A field still focused/open (keyboard dismissed by a path that never
    // blurred it) would make focus() a no-op: send what it holds, blur, reopen.
    if (vrKeyboardOpen || (typeof document !== 'undefined' && document.activeElement === domOverlayInput)) {
      closeVrKeyboard(true);
    }
    const source = getVisualSource();
    pendingSyncTime = source.kind === 'static-card' ? null : Math.round(source.currentTime * 10) / 10;
    // Replying to a reply joins the same thread; the "@name" prefill says who it answers.
    const replyName = replyTo ? (replyTo.author_name || '') : '';
    pendingReplyTo = replyTo
      ? { id: replyTo.id, author_name: replyName, prefill: replyTo.parent_id && replyName ? '@' + replyName : '' }
      : null;
    domOverlayInput.placeholder = pendingReplyTo
      ? (replyName ? vrText('vrc.reply_to_name', 'Reply to {name}…', { name: '@' + replyName }) : vrText('vrc.type_a_reply', 'Type a reply…'))
      : vrText('vrc.type_a_vr_comment', 'Type a VR comment…');
    domOverlayInput.value = pendingReplyTo && pendingReplyTo.prefill ? pendingReplyTo.prefill + ' ' : '';
    domOverlayInput.style.display = 'block';
    vrKeyboardOpen = true;
    try { domOverlayInput.focus(); } catch (e) {}
  }

  // Closes the field; post=true sends whatever was typed. Idempotent: the
  // blur fired by hiding the field must not post a second time.
  function closeVrKeyboard(post) {
    const wasOpen = vrKeyboardOpen;
    vrKeyboardOpen = false;
    const text = post && wasOpen && domOverlayInput ? domOverlayInput.value.trim() : '';
    if (domOverlayInput) {
      domOverlayInput.style.display = 'none';
      try { domOverlayInput.blur(); } catch (e) {}
    }
    const reply = pendingReplyTo;
    pendingReplyTo = null;
    if (!text || !callbacks.onPostComment) return;
    // Replies are general: no sync time. One still only its "@name" prefill is not sent.
    if (reply) {
      if (text !== reply.prefill) callbacks.onPostComment(text, null, reply.id);
    } else {
      callbacks.onPostComment(text, pendingSyncTime);
    }
  }

  function onCommentInputKeydown(e) {
    if (e.key === 'Enter') {
      if (e.preventDefault) e.preventDefault();
      closeVrKeyboard(true);
    } else if (e.key === 'Escape') {
      if (e.preventDefault) e.preventDefault();
      closeVrKeyboard(false);
    }
  }

  // The system keyboard raises no key events (Quest Browser): its Done key,
  // dismiss button or an outside click just blur the field. Blur sends.
  function onCommentInputBlur() {
    closeVrKeyboard(true);
  }

  // v8.4 video upload path A/B ('subimage' default | 'respec' forces full
  // texImage2D re-spec per upload — decisive on-device test for the Quest
  // sub-image driver suspicion). Also honours ?vrTexMode=respec.
  function setVideoUploadMode(mode) {
    videoUploadMode = (mode === 'respec') ? 'respec' : 'subimage';
    return videoUploadMode;
  }

  // ─── Public Module API ──────────────────────────────────────────────
  return {
    init(video, cbs) {
      videoElement = video;
      callbacks = cbs || {};
      earthTileLabelsAvailable = callbacks.mapLabels !== false;
      lockToViewer = !isPackExperience();
      try {
        const q = (typeof location !== 'undefined' && location.search) || '';
        if (/(?:\?|&)vrTexMode=respec(?:&|$)/.test(q)) videoUploadMode = 'respec';
      } catch (e) {}
      readDebugFlags();
      console.log('[WebXRVR] Initialised', VR_VERSION);
    },
    setVideoUploadMode,
    noteSwitchTiming,

    async isSupported() {
      const xr = getXR();
      if (!xr) return false;
      try { return await xr.isSessionSupported('immersive-vr'); } catch { return false; }
    },

    enterVR,
    exitVR,
    isPresenting() { return !!xrSession; },
    shell: shellFacade,
    isPreviewRunning() { return !!previewRunning; },
    startPreview,
    stopPreview,
    resetPreview,
    setPreviewCameraMode,
    setPreviewFov,
    getLayoutTuning,
    setLayoutTuning,
    resetLayoutTuning,
    setPreviewStereo,
    setReducedMotion,
    setSceneMode,
    requestPreviewFullscreen,
    toggleControls: toggleControlsVisibility,
    version: VR_VERSION,
    getCurvatureMode,
    setCurvatureMode,
    getThree() { return THREE || (typeof window !== 'undefined' && window.THREE) || null; },
    get THREE() { return THREE || (typeof window !== 'undefined' && window.THREE) || null; },
    getPreviewState,
    onVideoChange() {
      hasNewVideoFrame = true;
      renderStats.transChanges += 1;
      const source = getVisualSource();
      if (source && source.ready === false) {
        // Held when a visual is already displayed (no black flash, no
        // wasteful re-upload of the unchanged canvas).
        clearPendingTexture();
      } else if (videoTexture) {
        videoTexture.needsUpdate = true;
      }
    },
    showNotification,
    // Desktop preview split-screen (two camera views), not the content layout.
    setStereo(enabled) { stereoMode = !!enabled; },
    // Stereo layout of the loaded visual: 'mono' | 'sbs' | 'tb'.
    setSourceStereo,
    getSourceStereo() { return sourceStereo; },
    // Per-post screen aspect hint (eye width/height); applied at the first
    // committed frame of the next source.
    setSourceAspect,
    // The post's half / full call for a flat SBS / TB eye (Post.stereo_half).
    setSourceHalf,
    // The post's geometry labels (fisheye, EAC, eye order, tilt, pixel aspect) or
    // null, and the shape (w/h) of one eye's window of the post's own frame.
    setSourceGeometry,
    getScreenAspect() { return screenAspect; },
    // Projection of the loaded visual: 'flat' | 'equirect180' | 'equirect360'.
    setSourceProjection,
    stillTextureSize,
    getSourceProjection() { return sourceProjection; },
    // Depth multiplier of a colour+depth ('sbsd') source; 0 is flat.
    setDepthStrength(value) { depthWarpStrength = Math.max(0, Math.min(4, Number(value) || 0)); },

    __test: {
      eyeAspect,
      setVRTheme,
      domeSphere,
      // Eye distance (screen-local units) the dome is built for; set returns the old one.
      domeEye(D) { const old = domeEyeLocal; if (D !== undefined) domeEyeLocal = D; return old; },
      earthGradeColors,
      makeEarthTileUniforms,
      buildEarthBase: (image) => buildHolographicEarthBase(image),
      eyeMeshes: () => ({ L: eyeMeshL, R: eyeMeshR }),
      // The unlabelled sphere of a projection.
      sphereGeometry: (projection) => VRLens.buildSphere(THREE,
        { labels: VRLens.labels(null, projection, 'mono'), windowAspect: 0, radius: SPHERE_RADIUS_M }).ahead,
      spherePlan,
      sphereQuaternion,
      stereoEyeUv,
      resolveScreenAspect,
      earthAtmosphere() {
        const m = earthAtmosphereMesh && earthAtmosphereMesh.material;
        return m ? { color: m.color.getHexString(), blending: m.blending } : null;
      },
      worldDimTarget,
      stepDim,
      DIM_AMOUNT,
      DIM_FADE_MS,
      worldMeshes: worldObjectMeshes,
      worldNight() {
        return {
          night: worldNight,
          uNight: worldUniforms ? worldUniforms.uNight.value : null,
          reveal: worldUniforms ? worldUniforms.uReveal.value : null,
          meteor: worldMeteorFlight ? { S: worldMeteorFlight.S, T: worldMeteorFlight.T, arc: worldMeteorFlight.arc } : null,
        };
      },
      worldStarGeometry: () => (worldStars ? worldStars.geometry : null),
      celestialDir,
      planMeteor,
      meteorPoint,
      METEOR_CLEAR_DEG,
      METEOR_OVER_DEG,
      worldObjects() {
        return {
          sky: !!(worldSky && worldSky.visible),
          mountains: !!(worldMountains && worldMountains.visible),
          stars: !!(worldStars && worldStars.visible),
          lines: !!(worldLines && worldLines.visible),
          meteor: !!(worldMeteor && worldMeteor.visible),
          glow: !!(ambilightMesh && ambilightMesh.visible),
        };
      },
      groundGlobeState() {
        if (!groundGlobe) return null;
        const mesh = groundGlobe.mesh;
        mesh.updateMatrixWorld(true);
        const world = (obj, y) => {
          const v = new THREE.Vector3(0, y, 0);
          obj.updateMatrixWorld(true);
          return obj.localToWorld(v);
        };
        const parts = groundHighlight && groundHighlight.userData;
        return {
          visible: !!mesh.visible,
          globe: groundGlobe,
          texture: groundGlobeTexture,
          baseCanvas: earthBaseCanvas,
          quat: { ...groundQuat },
          seeking: !!groundSeek,
          spinning: groundSpinning,
          highlight: groundHighlightAlpha,
          screenFade: groundScreenFade,
          highlightVisible: !!(groundHighlight && groundHighlight.visible),
          placeText: groundPlace ? groundPlace.text : null,
          pinColor: parts && parts.pin ? parts.pin.material.color.getHexString() : null,
          tagKey: groundTag ? groundTag.key : null,
          beamTopWorld: parts && parts.beam ? world(parts.beam, GROUND_BEAM_H) : null,
          tagTopWorld: groundTag && groundTag.mesh.visible
            ? world(groundTag.mesh, groundTag.mesh.geometry.parameters.height / 2) : null,
        };
      },
      groundTargetQuat,
      GROUND_REST_DEG,
      screenFadeState() {
        const mat = screenMesh && screenMesh.material;
        return {
          fade: screenLookFade,
          opacity: mat ? mat.opacity : null,
          transparent: mat ? mat.transparent : null,
          depthWrite: mat ? mat.depthWrite : null,
          visible: !!(screenMesh && screenMesh.visible),
        };
      },
      earthGlobes: () => earthGlobes.slice(),
      // Lowest point of the video, in degrees below the eye (negative = below).
      screenLowestDeg() {
        const low = screenLowestElevation(getHeadPosition());
        return low === null ? null : low * 180 / Math.PI;
      },
      postXRDiag,
      createScreenGeometry,
      screenSpan,
      stereoProxySize,
      proxySizeFor,
      locationToUnit,
      earthZoneAngularRadius,
      earthZoneUV,
      classifyEarthPixel,
      earthHeatStyle,
      earthHeatRamp,
      computeDockPose,
      getHeadPosition,
      captureSessionEye,
      controlIndexFromUV,
      // v8.3 lock/scale/distance/panel seams.
      computeLockedPose,
      clampScreenScale,
      clampScreenDistance,
      dockTargetSize,
      commentsPanelTargetSize,
      guideTargetSize,
      getCommentsPanelLayout,
      getGuidePanelLayout,
      applyLockToViewer,
      lazyFollowAngles,
      lockDistance,
      getFollowAngles: () => (followAngles ? { ...followAngles } : null),
      commitScreenTransform,
      lockApplies,
      pickPointerSource,
      updateLaserPointer,
      updateControllerLasers,
      getActiveRay() {
        return {
          origin: activeRayOrigin
            ? { x: activeRayOrigin.x, y: activeRayOrigin.y, z: activeRayOrigin.z } : null,
          direction: activeRayDir
            ? { x: activeRayDir.x, y: activeRayDir.y, z: activeRayDir.z } : null,
          handedness: activeRayHandedness,
        };
      },
      setActiveRay(origin, direction, handedness) {
        ensureThree();
        if (!THREE) return false;
        try {
          if (!activeRayOrigin) activeRayOrigin = new THREE.Vector3();
          if (!activeRayDir) activeRayDir = new THREE.Vector3();
          if (origin) activeRayOrigin.set(origin.x, origin.y, origin.z);
          if (direction) activeRayDir.set(direction.x, direction.y, direction.z).normalize();
          activeRayHandedness = handedness || '';
          return true;
        } catch (e) { return false; }
      },
      fireVRSelect(ev) { onVRSelect(ev || {}); },
      getDebugFlags() { return { ...debugFlags }; },
      setDebugFlags(patch) {
        const p = patch || {};
        for (const k of ['lock', 'overlay', 'guide', 'glow', 'dockfreeze', 'glowprobe', 'domoverlay', 'vrtex', 'xrminimal', 'xrfull', 'earthmap', 'topdown', 'xrdiag', 'vrshell']) {
          if (p[k] !== undefined) debugFlags[k] = !!p[k];
        }
        if (p.earthstyle !== undefined) debugFlags.earthstyle = p.earthstyle === 'raw' ? 'raw' : 'holo';
        if (p.stereoEye !== undefined) {
          debugFlags.stereoEye = Math.max(256, Math.min(VR_STEREO_EYE_CAP, Number(p.stereoEye) || VR_STEREO_EYE_CAP));
        }
        return { ...debugFlags };
      },
      processXRInput,
      executeControlButton,
      executeCommentAction,
      toggleCommentsPanel,
      openCommentsPanelToComment,
      refreshPanelScrollBounds,
      commentsRegionFromUV,
      overlayCommentFromUV,
      overlayUV,
      refreshOverlayTexture,
      getRendererOpts() { return lastRendererOpts; },
      getTextureFilterInfo() {
        const describe = (tex) => tex ? {
          minFilter: tex.minFilter,
          magFilter: tex.magFilter,
          generateMipmaps: !!tex.generateMipmaps,
          size: tex.image && tex.image.width ? [tex.image.width, tex.image.height] : null,
        } : null;
        return {
          video: describe(videoTexture),
          controls: describe(controlsTexture),
          comments: describe(commentsTexture),
          overlay: describe(overlayTexture),
          guide: describe(guideTexture),
          earthPreview: describe(earthPreviewTexture),
        };
      },
      getScreenState() {
        return {
          pos: { ...screenPos },
          scale: screenScale,
          distance: screenDistance,
          locked: lockToViewer,
          grabbing: isGrabbing,
          uploadMode: videoUploadMode,
          overlayUploads: renderStats.overlayUploads || 0,
          controlsVisible,
          commentsPanelVisible,
          cPanelTab,
          cPanelScrollY,
          cPanelMaxScroll,
          cPanelHover,
          overlayPopups: overlayRegions.length,
          guideUploaded: vrGuideUploaded,
        };
      },
      setScreenState(patch) {
        const p = patch || {};
        if (p.pos) screenPos = { x: p.pos.x, y: p.pos.y, z: p.pos.z };
        if (p.scale !== undefined) screenScale = clampScreenScale(p.scale);
        if (p.distance !== undefined) screenDistance = clampScreenDistance(p.distance);
        if (p.locked !== undefined) lockToViewer = !!p.locked;
      },
      shouldAttemptXR,
      getXrCompatStatus() { return xrCompatStatus; },
      activateShellHit,
      hasPreviewResume() { return !!previewResumeOpts; },
      getLastPointerError() { return lastPointerError; },
      // Test seam: engine ray for a client pixel (null when no preview).
      previewRayFor(clientX, clientY) {
        const ray = previewRayAt(clientX, clientY);
        if (!ray) return null;
        return {
          origin: { x: ray.origin.x, y: ray.origin.y, z: ray.origin.z },
          direction: { x: ray.direction.x, y: ray.direction.y, z: ray.direction.z },
        };
      },
      // Test seam: invoke a stored preview pointer handler with a synthetic
      // event (the mock canvas swallows listeners, so this drives the
      // pointer→raycast→action chain in Node).
      firePreviewPointer(type, event) {
        if (!previewListeners) return false;
        const map = {
          pointerdown: 'onPointerDown',
          pointermove: 'onPointerMove',
          pointerup: 'finishPointer',
          pointercancel: 'finishPointer',
          wheel: 'onWheel',
        };
        const fn = previewListeners[map[type]];
        if (typeof fn !== 'function') return false;
        fn(event || {});
        return true;
      },
      getLastUploadedSource() { return lastUploadedSource; },
      getLastRenderError() { return lastRenderError; },
      // Stereo seams: what each eye samples and which meshes draw.
      getStereoState() {
        const eye = (mesh, tex) => mesh ? {
          layers: mesh.layers.mask,
          visible: !!mesh.visible,
          parentIsScreen: mesh.parent === screenMesh,
          sharesGeometry: !!(screenMesh && mesh.geometry === screenMesh.geometry),
          repeat: tex ? [tex.repeat.x, tex.repeat.y] : null,
          offset: tex ? [tex.offset.x, tex.offset.y] : null,
          version: tex ? tex.version : null,
          mapIsEye: !!(tex && mesh.material.map === tex),
        } : null;
        return {
          sourceStereo,
          textureStereo,
          canvas: stereoCanvas ? [stereoCanvas.width, stereoCanvas.height] : null,
          screenShowsLeftEye: !!(eyeTextures && screenMesh && screenMesh.material.map === eyeTextures.L),
          screenMaterialVisible: !!(screenMesh && screenMesh.material && screenMesh.material.visible),
          screenVisible: !!(screenMesh && screenMesh.visible),
          eyesAreVideo: !!(eyeTextures && eyeTextures.L.isVideoTexture && eyeTextures.R.isVideoTexture),
          left: eye(eyeMeshL, eyeTextures && eyeTextures.L),
          right: eye(eyeMeshR, eyeTextures && eyeTextures.R),
        };
      },
      // 180/360 sphere: what draws and what each part samples.
      getSphereState() {
        const part = (mesh) => mesh ? {
          visible: !!mesh.visible,
          materialVisible: !!mesh.material.visible,
          layers: mesh.layers.mask,
          mapIsScreen: !!(screenMesh && mesh.material.map && mesh.material.map === screenMesh.material.map),
          mapIsLeftEye: !!(eyeTextures && mesh.material.map === eyeTextures.L),
          mapIsRightEye: !!(eyeTextures && mesh.material.map === eyeTextures.R),
          transparent: !!mesh.material.transparent,
        } : null;
        return {
          projection: sourceProjection,
          geometryFor: sphereKey.split('|')[0],
          position: sphereMesh ? [sphereMesh.position.x, sphereMesh.position.y, sphereMesh.position.z] : null,
          yaw: sphereMesh ? sphereYaw : null,
          quaternion: sphereMesh ? sphereMesh.quaternion.toArray() : null,
          screenVisible: !!(screenMesh && screenMesh.visible),
          groundGlobeVisible: !!(groundGlobe && groundGlobe.mesh.visible),
          mono: part(sphereMesh),
          left: part(sphereEyeL),
          right: part(sphereEyeR),
          behind: part(sphereBehind),
        };
      },
      // Run the renderer's real upload check on both eye maps (what a draw
      // that samples them does): a texture re-uploads only when its version moved.
      initEyeTexturesForTest() {
        if (!renderer || !eyeTextures) return;
        renderer.initTexture(eyeTextures.L);
        renderer.initTexture(eyeTextures.R);
      },
      // Pretend an XR session presents (stereo visibility keys off it).
      setXrSessionForTest(session) { xrSession = session || null; applyStereoVisibility(); },
      // Downsampled mean/variance of the earth base canvas: photo re-style
      // has high variance (land/ocean/edges), flat fallback has low variance.
      // Proves an arrived photo survives subsequent zone repaints.
      getEarthBaseSample() {
        try {
          if (!earthMapCtx || typeof document === 'undefined') return { err: 'no-canvas' };
          const probe = document.createElement('canvas');
          probe.width = 8;
          probe.height = 8;
          const pctx = probe.getContext('2d');
          if (!pctx) return { err: 'no-2d' };
          pctx.drawImage(earthMapCanvas, 0, 0, 8, 8);
          const d = pctx.getImageData(0, 0, 8, 8).data;
          let n = 0, sum = 0, sum2 = 0;
          for (let i = 0; i < d.length; i += 4) {
            const v = (d[i] + d[i + 1] + d[i + 2]) / 3;
            sum += v;
            sum2 += v * v;
            n++;
          }
          const mean = sum / n;
          return { mean: Math.round(mean), variance: Math.round(sum2 / n - mean * mean) };
        } catch (e) {
          return { err: String((e && e.message) || e) };
        }
      },
      // Pixel-level proof for CDP probes: renders once and reads back the
      // center 8x8 synchronously in the same task (works without
      // preserveDrawingBuffer, unlike readPixels-after-present or screenshots
      // in headless compositing where WebGL layers may not be captured).
      readCenterPixels() {
        try {
          if (!renderer || !scene || !camera) return { err: 'no-renderer' };
          renderer.render(scene, camera);
          const gl = renderer.getContext();
          const w = gl.drawingBufferWidth || 1;
          const h = gl.drawingBufferHeight || 1;
          const px = new Uint8Array(8 * 8 * 4);
          gl.readPixels(Math.floor(w / 2) - 4, Math.floor(h / 2) - 4, 8, 8, gl.RGBA, gl.UNSIGNED_BYTE, px);
          let r = 0, g = 0, b = 0;
          for (let i = 0; i < px.length; i += 4) { r += px[i]; g += px[i + 1]; b += px[i + 2]; }
          const n = px.length / 4;
          return { mean: [Math.round(r / n), Math.round(g / n), Math.round(b / n)], size: [w, h] };
        } catch (e) {
          return { err: String((e && e.message) || e) };
        }
      },
      // CDP/manual diagnosis only: tint the video screen a solid color
      // (pass null/undefined to restore the video texture). Proves whether
      // the mesh+camera path renders when the picture stays black.
      setScreenDebugColor(hex) {
        if (!screenMesh || !screenMesh.material) return false;
        try {
          if (hex === null || hex === undefined) {
            screenMesh.material.color.set(0xffffff);
            // Restore whichever map the current path uses (v8.13 direct or
            // canvas proxy) instead of assuming the canvas texture.
            screenMesh.material.map = screenMapBeforeDebug || videoTexture;
            screenMapBeforeDebug = null;
          } else {
            if (!screenMapBeforeDebug) screenMapBeforeDebug = screenMesh.material.map;
            screenMesh.material.map = null;
            screenMesh.material.color.set(hex);
          }
          screenMesh.material.needsUpdate = true;
          return true;
        } catch (e) {
          return false;
        }
      },
      // Scene-graph introspection for the Node harness and live CDP probes:
      // reports real THREE renderer stats (not the telemetry counters).
      getSceneInfo() {
        const info = { hasRenderer: !!renderer, hasScene: !!scene, hasCamera: !!camera };
        try {
          if (renderer && THREE) {
            const sz = new THREE.Vector2();
                            try { renderer.getSize(sz); } catch (e) {}
            info.rendererSize = [sz.x, sz.y];
            try { info.pixelRatio = renderer.getPixelRatio ? renderer.getPixelRatio() : 1; } catch (e) {}
            info.drawCalls = renderer.info && renderer.info.render ? { ...renderer.info.render } : null;
          }
          if (camera) {
            info.camera = {
              pos: [camera.position.x, camera.position.y, camera.position.z],
              rot: [camera.rotation.x, camera.rotation.y, camera.rotation.z],
              fov: camera.fov,
              aspect: camera.aspect,
            };
          }
          if (scene) info.sceneChildren = scene.children.length;
          if (screenMesh) {
            info.screen = {
              visible: screenMesh.visible,
              pos: [screenMesh.position.x, screenMesh.position.y, screenMesh.position.z],
              verts: screenMesh.geometry && screenMesh.geometry.attributes && screenMesh.geometry.attributes.position
                ? screenMesh.geometry.attributes.position.count
                : -1,
              hasMap: !!(screenMesh.material && screenMesh.material.map),
              mapSize: (screenMesh.material && screenMesh.material.map && screenMesh.material.map.image)
                ? (screenMesh.material.map.isVideoTexture
                  ? [screenMesh.material.map.image.videoWidth, screenMesh.material.map.image.videoHeight]
                  : [screenMesh.material.map.image.width, screenMesh.material.map.image.height])
                : null,
              directVideo: !!(directVideoTexture && screenMesh.material &&
                screenMesh.material.map === monoScreenMap(directVideoTexture)),
              stereo: textureStereo,
              eyeMeshes: !!(eyeMeshL && eyeMeshL.visible && eyeMeshR && eyeMeshR.visible),
            };
          }
          // UI paint-order ladder (legacy painter's order): screen 0, overlay
          // 2, dock 3, comments/guide 4 — all UI quads depthTest:false so they
          // always paint over the video screen.
          const paintFlags = (mesh) => mesh ? {
            visible: mesh.visible,
            renderOrder: mesh.renderOrder,
            depthTest: !!(mesh.material && mesh.material.depthTest),
          } : null;
          if (screenMesh) info.screen.paint = paintFlags(screenMesh);
          if (controlsMesh) info.controls = paintFlags(controlsMesh);
          if (commentsMesh) info.comments = paintFlags(commentsMesh);
          if (overlayMesh) {
            info.overlay = paintFlags(overlayMesh);
            info.overlay.popups = overlayRegions.length;
          }
          if (guideMesh) info.guide = paintFlags(guideMesh);
          info.screenState = {
            pos: { ...screenPos },
            scale: screenScale,
            distance: screenDistance,
            locked: lockToViewer,
          };
          if (earthGroup) info.earth = { visible: earthGroup.visible };
          if (controlsMesh) {
            info.dock = {
              pos: [controlsMesh.position.x, controlsMesh.position.y, controlsMesh.position.z],
              rot: [controlsMesh.rotation.x, controlsMesh.rotation.y, controlsMesh.rotation.z],
              scale: [controlsMesh.scale.x, controlsMesh.scale.y],
            };
          }
          info.glow = {
            visible: !!(ambilightMesh && ambilightMesh.visible),
            color: glowColor.map((c) => Math.round(c * 1000) / 1000),
          };
          info.laser = { visible: !!(laserLine && laserLine.visible) };
          // Pointer diagnostics: beam endpoints, always-on-top flags, and
          // the reticle pose (proves the pullback + billboard live).
          try {
            if (laserLine) {
              info.pointer = {
                renderOrder: laserLine.renderOrder,
                depthTest: !!(laserLine.material && laserLine.material.depthTest),
                beam: laserPositions ? {
                  start: [laserPositions[0], laserPositions[1], laserPositions[2]],
                  end: [laserPositions[3], laserPositions[4], laserPositions[5]],
                } : null,
              };
            }
            if (reticleMesh) {
              info.reticle = {
                visible: reticleMesh.visible,
                renderOrder: reticleMesh.renderOrder,
                depthTest: !!(reticleMesh.material && reticleMesh.material.depthTest),
                pos: [reticleMesh.position.x, reticleMesh.position.y, reticleMesh.position.z],
                scale: [reticleMesh.scale.x, reticleMesh.scale.y],
              };
            }
          } catch (e) {}
          info.xr = {
            presenting: !!xrSession,
            previewRunning: !!previewRunning,
            compat: xrCompatStatus,
            hasResume: !!previewResumeOpts,
          };
          info.earthMap = {
            hasTexture: !!(earthMesh && earthMesh.material && earthMesh.material.map),
            base: earthBaseSource,
            baseTried: !!earthBaseTried,
            mapOffset: earthMapTexture ? earthMapTexture.offset.x : null,
            pinCount: earthPinsGroup ? earthPinsGroup.children.length : 0,
            hasLabel: !!earthLabelMesh,
            // Z1 counter-scale probes: world size must stay constant across
            // zoom (pinScale · groupScale invariant), pins hug the surface.
            groupScale: earthGroup && earthGroup.scale ? earthGroup.scale.x : 1,
            pinScale: (earthPinsGroup && earthPinsGroup.children[0]) ? earthPinsGroup.children[0].scale.x : null,
            pinRadius: (earthPinsGroup && earthPinsGroup.children[0]) ? Math.sqrt(
              earthPinsGroup.children[0].position.x ** 2 +
              earthPinsGroup.children[0].position.y ** 2 +
              earthPinsGroup.children[0].position.z ** 2
            ) : null,
            zoom: earthZoom,
            labelWorldPos: earthLabelMesh ? {
              x: earthLabelMesh.position.x, y: earthLabelMesh.position.y, z: earthLabelMesh.position.z,
            } : null,
            labelTitle: earthLabelTitle,
            labelDetail: earthLabelDetail,
            labelScale: earthLabelMesh ? earthLabelMesh.scale.x : null,
            labelVisible: !!(earthLabelMesh && earthLabelMesh.visible),
            labelRenderOrder: earthLabelMesh ? earthLabelMesh.renderOrder : null,
            hasPreview: !!earthPreviewMesh,
            previewVisible: !!(earthPreviewMesh && earthPreviewMesh.visible),
            previewWorldPos: earthPreviewMesh ? {
              x: earthPreviewMesh.position.x, y: earthPreviewMesh.position.y, z: earthPreviewMesh.position.z,
            } : null,
            previewScale: earthPreviewMesh ? earthPreviewMesh.scale.x : null,
            previewRenderOrder: earthPreviewMesh ? earthPreviewMesh.renderOrder : null,
            heatSpriteCount: earthHeatSprites.length,
            heatSpriteScale: earthHeatSprites.length > 0 ? earthHeatSprites[0].mesh.scale.x : null,
            heatSpriteVisible: !!(earthHeatGroup && earthHeatGroup.visible),
            heatSpriteOpacity: earthHeatSprites.length > 0 ? earthHeatSprites[0].material.opacity : null,
          };
          // Mean brightness of the 2048^2 proxy canvas (16x16 downsample).
          // Distinguishes "proxy never painted" from "texture/mesh path broken".
          // Not meaningful while the direct video texture is bound.
          try {
            if (directVideoTexture && screenMesh && screenMesh.material &&
                screenMesh.material.map === monoScreenMap(directVideoTexture)) {
              info.proxyMean = 'direct';
            } else if (vrProxyCanvas && typeof document !== 'undefined' && document.createElement) {
              const probe = document.createElement('canvas');
              probe.width = 16;
              probe.height = 16;
              const pctx = probe.getContext('2d');
              if (pctx && vrProxyCtx) {
                pctx.drawImage(vrProxyCanvas, 0, 0, 16, 16);
                const d = pctx.getImageData(0, 0, 16, 16).data;
                let sum = 0;
                for (let i = 0; i < d.length; i += 4) sum += d[i] + d[i + 1] + d[i + 2];
                info.proxyMean = Math.round(sum / ((d.length / 4) * 3));
              }
            }
          } catch (e) {
            info.proxyMean = 'err:' + String((e && e.message) || e);
          }
        } catch (e) {
          info.error = String((e && e.message) || e);
        }
        return info;
      },
      getControlButton(action) {
        const ui = getUICanvas();
        const btns = ui ? ui.CTRL_BUTTONS : [];
        const button = btns.find((item) => item.action === action);
        return button ? { ...button } : null;
      },
      getVisibleControlActions() {
        const ui = getUICanvas();
        const btns = ui ? ui.CTRL_BUTTONS : [];
        const source = getVisualSource();
        let itemState = {};
        if (callbacks.getCurrentItemState) {
          try { itemState = callbacks.getCurrentItemState() || {}; } catch (e) {}
        }
        return btns
          .filter((button) => ui.isControlVisible(button.action, source, itemState, isPackExperience(), sceneMode))
          .map((button) => button.action);
      },
      getVisualSourceState() {
        const source = getVisualSource();
        return {
          kind: source.kind,
          ready: source.ready,
          paused: source.paused,
          muted: source.muted,
          currentTime: source.currentTime,
          duration: source.duration,
          version: source.version,
        };
      },
      visualPointFromHit,
      executeControl(action) {
        const ui = getUICanvas();
        const btns = ui ? ui.CTRL_BUTTONS : [];
        const index = btns.findIndex((b) => b.action === action);
        if (index >= 0) executeControlButton(index);
      },
      raySphereHit,
      hitTestEarth,
      updateEarthHoverFromRay,
      setLocationActivity,
      setEarthHoveredIndex,
      tickEarthPreviewDwell,
      selectEarthLocation,
      beginEarthDrag,
      updateEarthDrag,
      endEarthDrag,
      advanceEarthSpin,
      // Earth zoom map seams (Z1).
      clampEarthZoom,
      earthTileZoom,
      earthTileZoomAt,
      unitToLatLon,
      rotateEarthDir,
      earthGeographicBasis,
      solveEarthFocusRotation,
      earthFacingLatLon,
      applyEarthZoom,
      advanceEarthZoom,
      zoomEarthTo,
      adjustEarthZoom,
      resetEarthZoom,
      resetEarthNorthUp,
      earthTopdownNudge,
      earthEulerYXZ,
      faceEarthLocation,
      executeEarthPanelAction,
      earthHudPanelHit,
      earthResetTarget,
      earthLabelHoverRegion() { return earthLabelHoverRegion; },
      earthLabelMeshForTest() { return earthLabelMesh; },
      earthPreviewHoverRegion() { return earthPreviewHoverRegion; },
      earthFaceAnimating() { return !!earthFaceAnim; },
      earthNowMs,
      earthPreviewMeshForTest() { return earthPreviewMesh; },
      earthPolarRowFilter,
      resetEarthZoomImmediate,
      handleEarthTap,
      // Earth tile layer seams (Z2).
      earthTileXY,
      earthTileKey,
      earthMercatorYFrac,
      earthMercatorYToLat,
      earthTileVisibleSet,
      earthTileAncestor,
      earthGreatCircleKm,
      earthNiceScaleDistance,
      earthWarpCapFade,
      earthRenderedDirection,
      earthTileFade,
      buildEarthTileGeometry,
      updateEarthTiles,
      pumpEarthTileQueue,
      setEarthTileImageLoader(fn) {
        earthTileImageLoader = (typeof fn === 'function') ? fn : null;
      },
      // Z3 seams: band-tracked activity fetch + heat overlay.
      earthTopdownActive,
      earthGeohashCellBounds,
      earthGeohashCellAngularRadius,
      earthVisibleBbox,
      earthActivityRequestZoom,
      earthActivityUrl,
      scheduleEarthActivityRefetch,
      loadEarthActivity,
      earthActivityFetchState() {
        return { zoom: earthActivityZoom, pending: !!earthActivityRefetchTimer };
      },
      rebuildEarthHeatSprites,
      updateEarthHeatSprites,
      earthHeatInk() {
        const hex = (m) => '#' + m.color.getHexString();
        return {
          pins: earthPinsGroup ? earthPinsGroup.children.map((mesh) => hex(mesh.material)) : [],
          sprites: earthHeatSprites.map((s) => ({ hex: hex(s.material), additive: s.material.blending === THREE.AdditiveBlending })),
        };
      },
      earthHeatStats() {
        return {
          count: earthHeatSprites.length,
          visible: !!(earthHeatGroup && earthHeatGroup.visible),
          opacity: earthHeatSprites.length > 0 ? earthHeatSprites[0].material.opacity : null,
          scale: earthHeatSprites.length > 0 ? earthHeatSprites[0].mesh.scale.x : null,
        };
      },
      earthTileEntries() { return Array.from(earthTiles.values()); },
      earthTileGeometrySnapshot() {
        return Array.from(earthTiles.values()).filter((entry) => entry.geometry).map((entry) => ({
          z: entry.z, x: entry.x, y: entry.y, positions: Array.from(entry.geometry.attributes.position.array),
        }));
      },
      earthTileStats() {
        return {
          available: !!earthTileAvailable,
          fade: earthTileFade(),
          band: earthTileZ,
          tracked: earthTiles.size,
          queued: earthTileQueue.length,
          inFlight: earthTileInFlight,
          failures: earthTileFailures,
          ready: Array.from(earthTiles.values()).filter((e) => e.state === 'ready').length,
          probeAt: earthTileProbeAt,
          pausedUntil: earthTilePausedUntil,
          errored: Array.from(earthTiles.values()).filter((e) => e.state === 'error').length,
          loadRatio: earthTileLoadRatio,
        };
      },
      // R4 byte budget seam: unique GPU texture bytes + budget.
      earthTileMemoryStats() {
        return {
          bytes: earthTileTextureBytes,
          budget: EARTH_TILE_TEXTURE_BUDGET,
          perTexture: EARTH_TILE_TEXTURE_BYTES,
        };
      },
      getEarthLabelDetail() { return earthLabelDetail; },
      getEarthLabelTitle() { return earthLabelTitle; },
      earthZoomPercent,
      easeEarthZoom,
      earthVisibleRadius,
      earthWarpK,
      earthEffectiveK,
      earthWarpTilesLive,
      earthWarpLocal,
      earthUnwarpLocal,
      earthWarpCapFade,
      earthScaleDistanceKm,
      earthScaleBar,
      earthBaseGeometry() { return earthMesh && earthMesh.geometry; },
      drawEarthScaleBar,
      tableTilt,
      resetEarthNorthUp,
      composeEarthTileCanvas,
      refreshEarthAttribution,
      earthAttributionText() { return earthAttributionText; },
      setEarthTileCanvasFactory(fn) { earthTileCanvasFactory = typeof fn === 'function' ? fn : null; },
      applyEarthTileSampling,
      earthTileLayerUrl,
      earthTileStyleMode,
      setEarthTileImageLoader(fn) { earthTileImageLoader = typeof fn === 'function' ? fn : null; },
      earthTileCacheStats() { return { ...earthTileCacheStats, size: earthTileImageCache.size }; },
      earthTileCacheClear() {
        earthTileImageCache.clear();
        earthTileCacheStats = { memoryHits: 0, storageHits: 0, misses: 0, stores: 0 };
      },
      stepEarthPreviewYaw,
      resetEarthPreviewYaw,
      earthPreviewYawState() {
        return { offset: earthPreviewYawOffset, velocity: earthPreviewYawVelocity, anchor: earthPreviewYawAnchor };
      },
      __loadTileImageForTest(url, onLoad, onError) { loadEarthTileImage(url, onLoad, onError); },
      __advanceEarthZoomForTest(time) { return advanceEarthZoom(time); },
      earthPinPosition(index) {
        try {
          const kids = (earthPinsGroup && earthPinsGroup.children) || [];
          const p = kids[Number(index) || 0];
          if (!p || !p.position) return null;
          return { x: p.position.x, y: p.position.y, z: p.position.z };
        } catch (e) { return null; }
      },
      earthTierIndex,
      earthMapBearing,
      setPreviewLook(yaw, pitch) { previewYaw = Number(yaw) || 0; previewPitch = Number(pitch) || 0; applyPreviewCamera(); },
      earthPreviewVideoState() { return { url: earthPreviewVideoUrl, failed: earthPreviewVideoFailed, hoverSince: earthPreviewHoverSince, now: earthNowMs(), index: earthPreviewIndex, hasMesh: !!earthPreviewMesh, lastUpdate: lastEarthPreviewUpdate }; },
      earthGazeClamp,
      earthSeparatePanel,
      earthAvoidKeepOuts,
      earthHudKeepOuts,
      earthViewAngles,
      earthRectOverlapsPanel,
      earthViewHalfFov,
      earthSpinHoldReason,
      earthTouchInput,
      earthFlingState() { return { yaw: earthFling.yaw, pitch: earthFling.pitch, spinRate: earthSpinRate }; },
      earthViewBasis,
      earthDockStatus,
      earthPreviewPosterImages,
      earthTileSourceIsLight,
      EARTH_TIERS,
      earthTilePrefetchStats() {
        let ready = 0;
        try {
          for (const entry of earthTilePrefetch.values()) {
            if (entry && entry.state === 'ready' && entry.img) ready += 1;
          }
        } catch (e) {}
        return { size: earthTilePrefetch.size, ready };
      },
      earthZoomConstants() {
        return {
          max: EARTH_ZOOM_MAX,
          city: EARTH_ZOOM_CITY,
          step: EARTH_ZOOM_STEP,
          animMs: EARTH_ZOOM_ANIM_MS,
          surfaceDist: EARTH_ZOOM_SURFACE_DIST,
        };
      },
      setEarthZoom(z, focus) {
        earthZoom = clampEarthZoom(z);
        earthZoomTarget = earthZoom;
        earthZoom = earthZoomTarget;
        earthZoomAnim = null;
        earthZoomFrameTime = null;
        earthNorthUp = false;
        earthPoseQuat = false;
        earthRoll = 0;
        earthFaceAnim = null;
        earthFocus = focus ? { lat: Number(focus.lat) || 0, lon: Number(focus.lon) || 0 } : null;
        if (!earthFocus) earthZoomAnchor = null;
        else if (!earthZoomAnchor) earthZoomAnchor = { x: 0, y: 1.3, z: -1.15 };
        applyEarthRotation();
        applyEarthZoom();
        return earthZoom;
      },
      cleanup,
      loadEarthPreviewNow(index) {
        setEarthHoveredIndex(index);
        earthPreviewGeneration += 1;
        return loadEarthPreviewForIndex(index, earthPreviewGeneration);
      },
      setEarthPose(yaw, pitch, center) {
        earthPoseQuat = false;
        earthRoll = 0;
        earthYaw = Number(yaw) || 0;
        earthPitch = Math.max(-1.2, Math.min(1.2, Number(pitch) || 0));
        if (center) earthCenter = { x: center.x, y: center.y, z: center.z };
        earthLastFrameTime = -1;
        earthSpinRate = 0;
        earthFling = { yaw: 0, pitch: 0 };
        earthLastInputAt = -1e9;
        applyEarthRotation();
      },
      getEarthState,
      getScene() { return scene; },
      getCamera() { return camera; },
      getLabelMesh() { return earthLabelMesh; },
      getPreviewMesh() { return earthPreviewMesh; },
    },
  };
})();
