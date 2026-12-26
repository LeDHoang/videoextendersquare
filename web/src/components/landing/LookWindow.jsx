import { useEffect, useRef, useState } from 'react';

/*
 * A 360° frame you can drag, the way a reel works on a flat screen. It draws one picture with a few
 * lines of WebGL, so the page does not load three.js. The still below it is the same view: it shows
 * first, and stays when there is no WebGL.
 */

const DRIFT = 2.2; // degrees a second, until the visitor takes over
const KEY_STEP = 12;
const MAX_PITCH = 60;
const MAX_PITCH_HALF = 20;

const VERTEX = 'attribute vec2 a; varying vec2 p; void main() { p = a; gl_Position = vec4(a, 0., 1.); }';
const FRAGMENT = `precision highp float;
varying vec2 p; uniform sampler2D frame; uniform vec2 look; uniform vec2 reach; uniform float turns;
void main() {
  vec3 d = normalize(vec3(p * reach, -1.));
  float c = cos(look.y), s = sin(look.y);
  d = vec3(d.x, d.y * c - d.z * s, d.y * s + d.z * c);
  gl_FragColor = texture2D(frame, vec2((atan(d.x, -d.z) + look.x) * turns / 6.2831853 + .5, .5 - asin(clamp(d.y, -1., 1.)) / 3.1415927));
}`;

const rad = (degrees) => (degrees * Math.PI) / 180;

/** How far a VR180 view may turn to each side before the edge of the half dome shows. */
export function halfTurn(fov, width, height) {
  const across = Math.atan((Math.tan(rad(fov) / 2) * width) / height) * (180 / Math.PI);
  return Math.max(0, 87 - across);
}

/** Returns draw(yaw, pitch, fov), or null when the browser cannot run it. */
function makeRenderer(canvas, picture, half) {
  // WebGL 2: version 1 draws black when a repeating texture is not a power of two (3840 x 1920).
  const gl = canvas.getContext('webgl2', { alpha: false, antialias: false });
  if (!gl || gl.getParameter(gl.MAX_TEXTURE_SIZE) < picture.naturalWidth) return null;
  const program = gl.createProgram();
  for (const [type, source] of [[gl.VERTEX_SHADER, VERTEX], [gl.FRAGMENT_SHADER, FRAGMENT]]) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    gl.attachShader(program, shader);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return null;
  gl.useProgram(program);
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  const corner = gl.getAttribLocation(program, 'a');
  gl.enableVertexAttribArray(corner);
  gl.vertexAttribPointer(corner, 2, gl.FLOAT, false, 0, 0);
  gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB, gl.RGB, gl.UNSIGNED_BYTE, picture);
  const look = gl.getUniformLocation(program, 'look');
  const reach = gl.getUniformLocation(program, 'reach');
  gl.uniform1f(gl.getUniformLocation(program, 'turns'), half ? 2 : 1);
  return (yaw, pitch, fov) => {
    const scale = Math.min(window.devicePixelRatio || 1, 2);
    const width = Math.round(canvas.clientWidth * scale);
    const height = Math.round(canvas.clientHeight * scale);
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
      gl.viewport(0, 0, width, height);
    }
    const tall = Math.tan(rad(fov) / 2);
    gl.uniform2f(look, rad(yaw), rad(pitch));
    gl.uniform2f(reach, (tall * width) / height, tall);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  };
}

/* scene: { frame, still, alt, credit, yaw, pitch, fov, half } - the view must match the still; half: a VR180 frame. */
export default function LookWindow({ scene }) {
  const canvasRef = useRef(null);
  const lookRef = useRef({ yaw: scene.yaw, pitch: scene.pitch, held: null, drift: true, way: 1 });
  const [live, setLive] = useState(false);

  useEffect(() => {
    const canvas = canvasRef.current;
    const look = lookRef.current;
    const still = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    let raf = 0;
    let last = 0;
    let shown = '';
    let draw = null;
    let seen = false;
    const tick = (now) => {
      if (look.drift && !still && last) look.yaw += (look.way * DRIFT * Math.min(now - last, 100)) / 1000;
      last = now;
      if (scene.half) {
        const limit = halfTurn(scene.fov, canvas.clientWidth, canvas.clientHeight);
        if (Math.abs(look.yaw) > limit) {
          look.way = -Math.sign(look.yaw);
          look.yaw = Math.sign(look.yaw) * limit;
        }
      }
      const view = [look.yaw, look.pitch, canvas.clientWidth, canvas.clientHeight].join();
      if (view !== shown) draw(look.yaw, look.pitch, scene.fov);
      shown = view;
      raf = requestAnimationFrame(tick);
    };
    const run = () => {
      cancelAnimationFrame(raf);
      last = 0;
      if (draw && seen) raf = requestAnimationFrame(tick);
    };
    const picture = new Image();
    picture.onload = () => {
      draw = makeRenderer(canvas, picture, scene.half);
      if (!draw) return;
      draw(look.yaw, look.pitch, scene.fov); // an undrawn canvas is black
      setLive(true);
      run();
    };
    // Starts the big picture only when the window is on screen, and rests when it is not.
    const watcher = window.IntersectionObserver && new IntersectionObserver(([entry]) => {
      seen = entry.isIntersecting;
      if (seen && !picture.src) picture.src = scene.frame;
      run();
    });
    watcher?.observe(canvas);
    const lost = () => { draw = null; run(); setLive(false); };
    canvas.addEventListener('webglcontextlost', lost);
    return () => {
      cancelAnimationFrame(raf);
      picture.onload = null;
      watcher?.disconnect();
      canvas.removeEventListener('webglcontextlost', lost);
    };
  }, [scene]);

  const turn = (yaw, pitch) => {
    const look = lookRef.current;
    look.drift = false;
    look.yaw += yaw;
    const steepest = scene.half ? MAX_PITCH_HALF : MAX_PITCH;
    look.pitch = Math.max(-steepest, Math.min(steepest, look.pitch + pitch));
  };
  const onPointerDown = (event) => {
    lookRef.current.held = { x: event.clientX, y: event.clientY };
    lookRef.current.drift = false;
    event.currentTarget.setPointerCapture?.(event.pointerId);
  };
  const onPointerMove = (event) => {
    const { held } = lookRef.current;
    if (!held) return;
    const perPixel = scene.fov / event.currentTarget.clientHeight;
    turn((held.x - event.clientX) * perPixel, (event.clientY - held.y) * perPixel);
    lookRef.current.held = { x: event.clientX, y: event.clientY };
  };
  const release = () => { lookRef.current.held = null; };
  const onKeyDown = (event) => {
    const step = { ArrowLeft: [-KEY_STEP, 0], ArrowRight: [KEY_STEP, 0], ArrowUp: [0, KEY_STEP], ArrowDown: [0, -KEY_STEP] }[event.key];
    if (!step) return;
    event.preventDefault();
    turn(...step);
  };

  return (
    <figure className="sx-ld-look">
      <div
        className={'sx-ld-look-view' + (live ? ' is-live' : '')}
        {...(live ? {
          tabIndex: 0, role: 'group', 'aria-label': `${scene.alt}. Drag or use the arrow keys to look around.`,
          onPointerDown, onPointerMove, onPointerUp: release, onPointerCancel: release, onKeyDown,
        } : {})}
      >
        <img src={scene.still} alt={scene.alt} width="1920" height="800" fetchPriority="high" draggable="false" />
        <canvas ref={canvasRef} aria-hidden="true" />
        {live ? <span className="sx-ld-look-hint" aria-hidden="true">Drag to look around</span> : null}
      </div>
      <figcaption><span>{scene.alt}</span><span>{scene.credit}</span></figcaption>
    </figure>
  );
}
