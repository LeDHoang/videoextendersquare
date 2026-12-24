/*
 * Where the viewer looks. All angles are degrees; 0, 0 is the middle of the picture. The limits and the
 * drag speed are the web player's (LOOK AROUND in ui/assets/reels.html); the drift until the first touch
 * is the home page's (web/src/components/landing/LookWindow.jsx).
 */
const LookAngles = (() => {
  const FOV = 75;
  const MIN_FOV = 30;
  const MAX_FOV = 100;
  const MAX_LAT = 85;
  const DRIFT = 2.2 / 1000; // degrees a millisecond
  const GLIDE_MS = 325; // how fast a flick, and the way back to the middle, die down
  const PHONE_MS = 25; // evens out readings that arrive at an uneven pace
  const FLICK_MS = 80; // the part of a drag that decides a flick
  const SLOWEST = 1 / 1000; // a flick slower than this has stopped, degrees a millisecond

  const RAD = Math.PI / 180;
  const clamp = (value, low, high) => Math.min(high, Math.max(low, value));
  const wrap = (degrees) => degrees - 360 * Math.round(degrees / 360);

  function createLook({ projection, still }) {
    let fov = FOV;
    let aspect = 1;
    let hand = { lon: 0, lat: 0 }; // where fingers, drift and glide have turned the view
    let phone = { lon: 0, lat: 0 }; // how far the phone has turned since motion came on, eased
    let turned = null; // the same, not eased; null while motion is off
    let reading = null; // the phone's last reading
    let speed = { lon: 0, lat: 0 }; // of a flick, degrees a millisecond
    let drift = still ? 0 : DRIFT;
    let homing = false;
    let held = false;
    let trail = []; // the last moves of the finger: [time, lon, lat]

    // How far the picture lets the view turn. A half sphere ends 90 degrees to each side.
    function limit({ lon, lat }) {
      if (projection !== 'equirect180') return { lon, lat: clamp(lat, -MAX_LAT, MAX_LAT) };
      const halfWidth = Math.atan(Math.tan((fov / 2) * RAD) * aspect) / RAD;
      const room = Math.max(0, 90 - halfWidth);
      return { lon: clamp(lon, -room, room), lat: clamp(lat, -MAX_LAT, MAX_LAT) };
    }

    const at = () => limit({ lon: hand.lon + phone.lon, lat: hand.lat + phone.lat });

    // A finger that pushes on past the edge must not have to come all the way back.
    function keepInside() {
      const inside = at();
      hand = { lon: inside.lon - phone.lon, lat: inside.lat - phone.lat };
    }

    // The view stays where it is; the phone's present position becomes its starting point.
    function fold() {
      hand = at();
      phone = { lon: 0, lat: 0 };
      if (turned) turned = { lon: 0, lat: 0 };
    }

    return {
      /** The view to draw: { lon, lat, fov }. */
      at: () => ({ ...at(), fov }),

      /** The shape of the screen, which decides how far a half sphere can turn. */
      fit(value) { aspect = value; },

      hold() {
        held = true;
        drift = 0;
        homing = false;
        speed = { lon: 0, lat: 0 };
        trail = [];
      },

      drag(dx, dy, height, now) {
        const perPixel = fov / Math.max(1, height);
        hand = { lon: hand.lon - dx * perPixel, lat: hand.lat + dy * perPixel };
        keepInside();
        trail.push([now, hand.lon, hand.lat]);
        while (now - trail[0][0] > FLICK_MS) trail.shift();
      },

      /** ratio > 1: the fingers move apart, the picture grows. */
      pinch(ratio) {
        fov = clamp(fov / ratio, MIN_FOV, MAX_FOV);
        keepInside();
      },

      release(now) {
        held = false;
        const [first] = trail;
        const last = trail[trail.length - 1];
        if (still || !first || last[0] === first[0] || now - last[0] > FLICK_MS / 2) return;
        const time = last[0] - first[0];
        speed = { lon: (last[1] - first[1]) / time, lat: (last[2] - first[2]) / time };
      },

      recentre() {
        fold();
        drift = 0;
        speed = { lon: 0, lat: 0 };
        hand.lon = wrap(hand.lon);
        if (still) hand = { lon: 0, lat: 0 };
        homing = !still;
      },

      /** The way the back of the phone points ({ yaw, pitch }), or null when motion goes off. */
      phone(next) {
        if (next && turned) {
          turned = { lon: turned.lon + wrap(next.yaw - reading.yaw), lat: turned.lat + next.pitch - reading.pitch };
        } else {
          fold();
          turned = next ? { lon: 0, lat: 0 } : null;
          drift = 0;
        }
        reading = next;
      },

      /** Moves the view on by *ms*. True when it moved. */
      step(ms) {
        const before = at();
        if (turned) {
          const k = 1 - Math.exp(-ms / PHONE_MS);
          phone = { lon: phone.lon + (turned.lon - phone.lon) * k, lat: phone.lat + (turned.lat - phone.lat) * k };
        }
        if (homing) {
          const k = Math.exp((-3 * ms) / GLIDE_MS);
          hand = { lon: hand.lon * k, lat: hand.lat * k };
          if (Math.hypot(hand.lon, hand.lat) < 0.01) {
            hand = { lon: 0, lat: 0 };
            homing = false;
          }
        } else if (drift && !held) {
          hand = { lon: hand.lon + drift * ms, lat: hand.lat };
          const wanted = hand.lon;
          keepInside();
          if (hand.lon !== wanted) drift = -drift; // the edge of a half sphere
        } else if (speed.lon || speed.lat) {
          hand = { lon: hand.lon + speed.lon * ms, lat: hand.lat + speed.lat * ms };
          keepInside();
          const k = Math.exp(-ms / GLIDE_MS);
          speed = { lon: speed.lon * k, lat: speed.lat * k };
          if (Math.hypot(speed.lon, speed.lat) < SLOWEST) speed = { lon: 0, lat: 0 };
        }
        const after = at();
        return Math.hypot(after.lon - before.lon, after.lat - before.lat) > 1e-4;
      },
    };
  }

  return { createLook };
})();

if (typeof module === 'object') module.exports = LookAngles;
