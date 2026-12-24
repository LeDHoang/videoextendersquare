/*
 * The look-around page: one 180° or 360° video or photo on a sphere round the viewer. LookView shows it in
 * a web view and talks to it with JSON messages (LookMessage and LookCommand in ../types.ts). The picture is
 * drawn by one small WebGL program, as the home page's look window does; the sphere, and with it every lens
 * and tilt a post can carry, comes from ui/assets/vr_lens.js.
 */
/* global VRLens, LookGeometry, LookAngles */
(() => {
  const config = JSON.parse(document.getElementById('config').textContent);
  const canvas = document.getElementById('view');
  const look = LookAngles.createLook({ projection: config.projection, still: config.still });
  const state = { muted: config.muted, paused: config.paused };

  function post(message) {
    const text = JSON.stringify(message);
    if (window.ReactNativeWebView) window.ReactNativeWebView.postMessage(text);
    else window.parent.postMessage(text, '*');
  }

  // ---- The picture ----

  const VERTEX = `
    attribute vec3 place; attribute vec2 spot; attribute float weight;
    uniform mat3 turn; uniform vec2 reach;
    varying vec2 at; varying float alpha;
    void main() {
      vec3 seen = turn * place;
      at = vec2(spot.x, 1. - spot.y);
      alpha = weight;
      gl_Position = vec4(seen.xy / reach, 0., seen.z);
    }`;
  const FRAGMENT = `
    precision highp float;
    varying vec2 at; varying float alpha;
    uniform sampler2D frame; uniform vec4 eye;
    void main() { gl_FragColor = vec4(texture2D(frame, eye.xy + at * eye.zw).rgb, alpha); }`;

  const labels = VRLens.labels(config.windowAspect > 0 ? config.geometry : null, config.projection, 'mono');

  // The post's own turn (its tilt) as a matrix of rows, from the quaternion vr_lens.js gives.
  const tilt = (() => {
    const { x, y, z, w } = VRLens.orientation(LookGeometry, labels);
    return [
      [1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)],
      [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)],
      [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)],
    ];
  })();

  // The half of a 3D frame that holds the left eye, as the flat copy shows it: x, y, width, height from the top left.
  function eyeOf(layout) {
    const second = labels.eyeOrder === 'rl' ? 0.5 : 0;
    if (layout === 'sbs') return [second, 0, 0.5, 1];
    if (layout === 'tb') return [0, second, 1, 0.5];
    return [0, 0, 1, 1];
  }

  let gl = null;
  let uniforms = null;
  let parts = []; // the meshes to draw, back to front

  function setUp() {
    // Version 2 where there is one: some phones give version 1 a smaller texture limit.
    gl = canvas.getContext('webgl2', { alpha: false, antialias: false })
      || canvas.getContext('webgl', { alpha: false, antialias: false });
    if (!gl) return false;
    const program = gl.createProgram();
    for (const [type, source] of [[gl.VERTEX_SHADER, VERTEX], [gl.FRAGMENT_SHADER, FRAGMENT]]) {
      const shader = gl.createShader(type);
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      gl.attachShader(program, shader);
    }
    ['place', 'spot', 'weight'].forEach((name, i) => {
      gl.bindAttribLocation(program, i, name);
      gl.enableVertexAttribArray(i);
    });
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return false;
    gl.useProgram(program);
    uniforms = Object.fromEntries(['turn', 'reach', 'eye'].map((name) => [name, gl.getUniformLocation(program, name)]));

    const { ahead, behind } = VRLens.buildSphere(LookGeometry, { labels, windowAspect: config.windowAspect, radius: 1 });
    const buffer = (target, data) => {
      const made = gl.createBuffer();
      gl.bindBuffer(target, made);
      gl.bufferData(target, data, gl.STATIC_DRAW);
      return made;
    };
    parts = [behind, ahead].filter(Boolean).map(({ attributes: { position, uv, color }, index }) => ({
      // vr_lens.js puts the blend of two lenses in the colour's fourth number.
      buffers: [
        [buffer(gl.ARRAY_BUFFER, position.array), 3],
        [buffer(gl.ARRAY_BUFFER, uv.array), 2],
        [buffer(gl.ARRAY_BUFFER, Float32Array.from({ length: position.count }, (_, i) => (color ? color.array[i * 4 + 3] : 1))), 1],
      ],
      index: buffer(gl.ELEMENT_ARRAY_BUFFER, index),
      count: index.length,
      blended: !!color,
    }));

    gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
    for (const [name, value] of [
      [gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR],
      [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE],
    ]) gl.texParameteri(gl.TEXTURE_2D, name, value);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    return true;
  }

  function draw() {
    const scale = Math.min(window.devicePixelRatio || 1, 2);
    const width = Math.round(canvas.clientWidth * scale);
    const height = Math.round(canvas.clientHeight * scale);
    if (canvas.width !== width || canvas.height !== height) Object.assign(canvas, { width, height });
    gl.viewport(0, 0, width, height);
    gl.clear(gl.COLOR_BUFFER_BIT);
    const { lon, lat, fov } = look.at();
    const rad = Math.PI / 180;
    const [sx, cx, sy, cy] = [Math.sin(lon * rad), Math.cos(lon * rad), Math.sin(lat * rad), Math.cos(lat * rad)];
    // Rows: the viewer's right, up and ahead, in the sphere's frame (-z ahead).
    const viewer = [[cx, 0, sx], [-sx * sy, cy, cx * sy], [sx * cy, sy, -cx * cy]];
    const turn = [];
    for (let column = 0; column < 3; column += 1) {
      for (const row of viewer) turn.push(row[0] * tilt[0][column] + row[1] * tilt[1][column] + row[2] * tilt[2][column]);
    }
    gl.uniformMatrix3fv(uniforms.turn, false, turn);
    const tall = Math.tan((fov / 2) * rad);
    gl.uniform2f(uniforms.reach, (tall * width) / height, tall);
    gl.uniform4fv(uniforms.eye, eyeOf(source.layout));
    for (const part of parts) {
      part.buffers.forEach(([data, size], i) => {
        gl.bindBuffer(gl.ARRAY_BUFFER, data);
        gl.vertexAttribPointer(i, size, gl.FLOAT, false, 0, 0);
      });
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, part.index);
      if (part.blended) gl.enable(gl.BLEND);
      else gl.disable(gl.BLEND);
      gl.drawElements(gl.TRIANGLES, part.count, gl.UNSIGNED_SHORT, 0);
    }
  }

  // A photo larger than the phone's texture limit is scaled down first.
  function fitted(image) {
    const most = Math.min(gl.getParameter(gl.MAX_TEXTURE_SIZE), 4096);
    const scale = most / Math.max(image.naturalWidth, image.naturalHeight);
    if (scale >= 1) return image;
    const small = document.createElement('canvas');
    small.width = Math.round(image.naturalWidth * scale);
    small.height = Math.round(image.naturalHeight * scale);
    small.getContext('2d').drawImage(image, 0, 0, small.width, small.height);
    return small;
  }

  // ---- The post's file ----

  const sources = config.sources.slice();
  let source = null;
  let media = null;
  let fresh = false; // a new picture waits to be drawn
  let shown = false;

  function next(code) {
    source = sources.shift();
    if (!source) {
      post({ type: 'failed', reason: 'media', code });
      return;
    }
    if (config.kind === 'image') openPhoto();
    else openVideo();
  }

  function openPhoto() {
    media = new Image();
    media.crossOrigin = 'anonymous';
    media.onload = () => { fresh = true; };
    media.onerror = () => next(0);
    media.src = source.url;
  }

  function openVideo() {
    const from = media ? media.currentTime : config.start;
    if (media) media.remove();
    const video = document.createElement('video');
    media = video;
    Object.assign(video, { crossOrigin: 'anonymous', playsInline: true, loop: true, muted: state.muted, preload: 'auto' });
    video.addEventListener('loadedmetadata', () => {
      if (from > 0 && from < video.duration) video.currentTime = from;
    });
    if (video.requestVideoFrameCallback) {
      const onFrame = () => {
        fresh = true;
        video.requestVideoFrameCallback(onFrame);
      };
      video.requestVideoFrameCallback(onFrame);
    }
    video.addEventListener('waiting', () => post({ type: 'waiting' }));
    video.addEventListener('playing', () => post({ type: 'playing' }));
    video.addEventListener('timeupdate', () => post({ type: 'time', seconds: video.currentTime, duration: video.duration || 0 }));
    // A call or another app stopped it; a pause of ours has already set state.paused.
    video.addEventListener('pause', () => {
      if (media === video && !state.paused && !document.hidden) post({ type: 'paused' });
    });
    video.addEventListener('error', () => {
      if (media === video) next(video.error ? video.error.code : 0);
    });
    video.src = source.url;
    document.body.append(video);
    sync();
  }

  // A video plays while the page is on screen and the app has not paused it.
  function sync() {
    if (config.kind === 'image' || !media) return;
    media.muted = state.muted;
    if (state.paused || document.hidden) {
      media.pause();
      return;
    }
    media.play().catch((error) => {
      // iOS in Low Power Mode starts a video only from a touch on the page itself.
      if (error.name === 'NotAllowedError') post({ type: 'blocked' });
    });
  }

  document.addEventListener('visibilitychange', sync);
  window.addEventListener('touchend', () => {
    if (config.kind === 'video' && media && media.paused) sync();
  });

  // ---- Fingers ----

  const fingers = new Map();
  let touched = false;

  function middle() {
    const all = [...fingers.values()];
    const x = all.reduce((sum, finger) => sum + finger.x, 0) / all.length;
    const y = all.reduce((sum, finger) => sum + finger.y, 0) / all.length;
    return { x, y, spread: all.reduce((sum, finger) => sum + Math.hypot(finger.x - x, finger.y - y), 0) };
  }

  let moved = true; // the view changed: draw again

  canvas.addEventListener('pointerdown', (event) => {
    canvas.setPointerCapture(event.pointerId);
    fingers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    look.hold();
    if (!touched) post({ type: 'touched' });
    touched = true;
  });
  canvas.addEventListener('pointermove', (event) => {
    if (!fingers.has(event.pointerId)) return;
    const before = middle();
    fingers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    const after = middle();
    if (before.spread > 0 && after.spread > 0) look.pinch(after.spread / before.spread);
    look.drag(after.x - before.x, after.y - before.y, canvas.clientHeight, event.timeStamp);
    moved = true;
  });
  for (const name of ['pointerup', 'pointercancel']) {
    canvas.addEventListener(name, (event) => {
      if (fingers.delete(event.pointerId) && !fingers.size) look.release(event.timeStamp);
    });
  }

  // ---- The app ----

  const commands = {
    state({ muted, paused }) {
      Object.assign(state, { muted, paused });
      sync();
    },
    phone({ yaw, pitch }) { look.phone({ yaw, pitch }); },
    phoneOff() { look.phone(null); },
    recentre() { look.recentre(); },
  };
  function onMessage(event) {
    if (typeof event.data !== 'string') return;
    const message = JSON.parse(event.data);
    if (commands[message.type]) commands[message.type](message);
  }
  // Messages from the app arrive on the window on iOS and in a frame, on the document on Android.
  window.addEventListener('message', onMessage);
  document.addEventListener('message', onMessage);

  // ---- The loop: draws only when there is something new to see ----

  let lost = 0;
  let size = '';
  let last = performance.now();

  function frame(now) {
    requestAnimationFrame(frame);
    if (look.step(Math.min(Math.max(now - last, 0), 100))) moved = true;
    last = now;
    const box = [canvas.clientWidth, canvas.clientHeight].join();
    if (box !== size) {
      size = box;
      look.fit(canvas.clientWidth / Math.max(1, canvas.clientHeight));
      moved = true;
    }
    if (lost || !media) return;
    if (config.kind === 'video' && media.readyState >= 2 && !media.requestVideoFrameCallback) fresh = true;
    if (fresh) {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, config.kind === 'image' ? fitted(media) : media);
    }
    if (shown || fresh) {
      if (fresh || moved) draw();
      if (!shown) post({ type: 'shown' });
      shown = true;
    }
    fresh = false;
    moved = false;
  }

  canvas.addEventListener('webglcontextlost', (event) => {
    event.preventDefault(); // asks for the context back
    lost = setTimeout(() => post({ type: 'failed', reason: 'webgl' }), 5000);
  });
  canvas.addEventListener('webglcontextrestored', () => {
    clearTimeout(lost);
    lost = 0;
    if (!setUp()) post({ type: 'failed', reason: 'webgl' });
    fresh = config.kind === 'image' ? media.complete : media.readyState >= 2;
  });

  if (!setUp()) {
    post({ type: 'failed', reason: 'webgl' });
    return;
  }
  post({ type: 'hello' });
  next(0);
  requestAnimationFrame(frame);
})();
