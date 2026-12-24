"""Draw the demo media for the phone app's simulation: videos with sound, photos, 360° and VR180.

Everything is made here with numpy, Pillow and ffmpeg; nothing is downloaded and nothing costs money. The one
picture not drawn here is the public-domain Earth texture the web app ships
(web/public/assets/earth-natural-4096x2048.LICENSE.md). scripts/dev/experiment_seed_mobile_demo.py uploads the
result; run this file alone to look at it:

  .venv/bin/python scripts/dev/experiment_mobile_demo_media.py mobile/sim-output/media [name ...]
"""
from __future__ import annotations

import math
import multiprocessing
import os
import shutil
import subprocess
import sys
import tempfile
import time
import wave
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path

import numpy as np
from PIL import Image, ImageChops, ImageDraw, ImageFont, ImageOps

REPO = Path(__file__).resolve().parents[2]
EARTH = REPO / "web/public/assets/earth-natural-4096x2048.jpg"
FPS = 30
RATE = 48_000

PAPER, INK, VERMILION, YELLOW, NIGHT = "#f2ede3", "#17140f", "#ff3b1f", "#f3d34a", "#0c0b09"


# ---- Drawing helpers. Pictures are float32 RGB in 0..1 until they are written. ----

def rgb(value: str) -> np.ndarray:
    return np.array([int(value[i:i + 2], 16) for i in (1, 3, 5)], np.float32) / 255


def smooth(low, high, x):
    t = np.clip((x - low) / (high - low), 0, 1)
    return t * t * (3 - 2 * t)


def ramp(stops: list[tuple[float, str]], x) -> np.ndarray:
    """The colour at *x* of a gradient given as (position, colour) stops."""
    at = [stop[0] for stop in stops]
    colours = np.array([rgb(stop[1]) for stop in stops])
    return np.stack([np.interp(x, at, colours[:, c]) for c in range(3)], axis=-1).astype(np.float32)


def mix(a, b, t):
    return a + (b - a) * t


def cloud(h: int, w: int, seed: int, beta: float = 1.8, stretch: float = 1.0, low: float = 1.0) -> np.ndarray:
    """Fractal noise around 0.5 that tiles in both directions; *stretch* > 1 pulls it out sideways."""
    rng = np.random.default_rng(seed)
    fy = np.fft.fftfreq(h)[:, None] * w / stretch
    fx = np.fft.rfftfreq(w)[None] * w
    k = np.hypot(fx, fy)
    k[0, 0] = np.inf
    spectrum = np.where(k < low, 0, k ** -beta) * np.exp(2j * np.pi * rng.random(k.shape))
    field = np.fft.irfft2(spectrum, (h, w))
    return np.clip(0.5 + field / field.std() / 6, 0, 1).astype(np.float32)


def ridge(n: int, seed: int, first: int, last: int, falloff: float = 1.0) -> np.ndarray:
    """A line of *n* heights in 0..1 that joins up with itself: a skyline of hills, or a drifting curtain."""
    rng = np.random.default_rng(seed)
    x = np.arange(n) * 2 * np.pi / n
    line = sum(rng.uniform(0.4, 1) * f ** -falloff * np.sin(f * x + rng.uniform(0, 7)) for f in range(first, last))
    return ((line - line.min()) / (line.max() - line.min())).astype(np.float32)


def blur(picture: np.ndarray, radius: float) -> np.ndarray:
    """Gaussian blur; works on a quarter-size copy when the radius allows it."""
    h, w = picture.shape[:2]
    step = max(1, int(radius / 3))
    small = (max(1, w // step), max(1, h // step))
    channels = picture if picture.ndim == 3 else picture[..., None]
    out = []
    for c in range(channels.shape[2]):
        band = Image.fromarray(channels[..., c].astype(np.float32)).resize(small, Image.Resampling.BOX)
        out.append(np.asarray(_blur_f(band, radius / step).resize((w, h), Image.Resampling.BICUBIC)))
    result = np.stack(out, axis=-1)
    return result if picture.ndim == 3 else result[..., 0]


def _blur_f(band: Image.Image, sigma: float) -> Image.Image:
    """Pillow's blur is 8-bit only, so a float band goes through two 1-D convolutions."""
    reach = max(1, int(sigma * 3))
    kernel = np.exp(-0.5 * (np.arange(-reach, reach + 1) / max(sigma, 0.1)) ** 2)
    kernel = (kernel / kernel.sum()).astype(np.float32)
    data = np.asarray(band)
    for axis in (0, 1):
        padded = np.pad(data, [(reach, reach) if a == axis else (0, 0) for a in (0, 1)], mode="edge")
        windows = np.lib.stride_tricks.sliding_window_view(padded, len(kernel), axis=axis)
        data = windows @ kernel
    return Image.fromarray(data.astype(np.float32))


_GRAIN = np.random.default_rng(7).random((2700, 4096, 1), np.float32)


def to8(picture: np.ndarray) -> np.ndarray:
    """8-bit pixels with a fixed dither, so dark gradients do not band."""
    h, w = picture.shape[:2]
    return (np.clip(picture, 0, 1) * 254.99 + _GRAIN[:h, :w]).astype(np.uint8)


def save(picture: np.ndarray, path: Path, quality: int = 90) -> None:
    Image.fromarray(to8(picture)).save(path, quality=quality, subsampling=0 if quality >= 92 else 2)


def draw_mask(w: int, h: int, paint, scale: int = 3) -> np.ndarray:
    """*paint(draw, scale)* on a larger 1-channel canvas, scaled down: smooth edges."""
    canvas = Image.new("L", (w * scale, h * scale))
    paint(ImageDraw.Draw(canvas), scale)
    return np.asarray(canvas.resize((w, h), Image.Resampling.BOX), np.float32) / 255


def under(line: np.ndarray, h: int) -> np.ndarray:
    """Coverage of the area below *line* (one height in px per column), smooth at the edge."""
    return np.clip(np.arange(h, dtype=np.float32)[:, None] - line[None] + 0.5, 0, 1)


def layer(colour: np.ndarray, alpha: np.ndarray) -> Image.Image:
    return Image.fromarray(np.dstack([to8(np.broadcast_to(colour, alpha.shape + (3,))), (alpha * 255).astype(np.uint8)]))


# ---- Sound: 48 kHz stereo in -1..1. ----

def hiss(seconds: float, seed: int, colour: float = 1.0, low: float = 40, high: float = 12_000) -> np.ndarray:
    """Noise that loops: 0 white, 1 pink, 2 brown."""
    n = int(seconds * RATE)
    rng = np.random.default_rng(seed)
    f = np.fft.rfftfreq(n, 1 / RATE)
    shape = np.where((f >= low) & (f <= high), np.maximum(f, 1) ** (-colour / 2), 0)
    out = np.fft.irfft(shape * np.exp(2j * np.pi * rng.random((2, len(f)))), n)
    return out / np.abs(out).max()


def pad(seconds: float, notes: list[float], seed: int = 1) -> np.ndarray:
    """A held chord that breathes."""
    t = np.arange(int(seconds * RATE)) / RATE
    rng = np.random.default_rng(seed)
    out = np.zeros((2, len(t)))
    for note in notes:
        for partial, level in ((1, 1), (2, 0.32), (3, 0.12), (4, 0.05)):
            for side in (0, 1):
                detune = 1 + rng.uniform(-0.0018, 0.0018)
                swell = 0.7 + 0.3 * np.sin(2 * np.pi * rng.uniform(0.08, 0.2) * t + rng.uniform(0, 6))
                out[side] += level / len(notes) * swell * np.sin(2 * np.pi * note * partial * detune * t + rng.uniform(0, 6))
    return out / np.abs(out).max()


def plucks(seconds: float, notes: list[tuple[float, float]], decay: float = 3.5) -> np.ndarray:
    """Struck bars: (time, frequency) pairs."""
    out = np.zeros((2, int(seconds * RATE)))
    for i, (at, note) in enumerate(notes):
        start = int(at * RATE)
        t = np.arange(out.shape[1] - start) / RATE
        tone = np.exp(-decay * t) * np.sin(2 * np.pi * note * t) + 0.35 * np.exp(-decay * 2.6 * t) * np.sin(2 * np.pi * note * 3.93 * t)
        tone *= np.minimum(1, t / 0.004)
        pan = 0.5 + 0.35 * math.sin(i * 2.1)
        out[0, start:] += tone * math.sqrt(1 - pan)
        out[1, start:] += tone * math.sqrt(pan)
    return out / np.abs(out).max()


def mixdown(*tracks: tuple[float, np.ndarray]) -> np.ndarray:
    n = min(track.shape[1] for _, track in tracks)
    out = sum(gain * track[:, :n] for gain, track in tracks)
    fade = np.minimum(1, np.minimum(np.arange(n), np.arange(n)[::-1]) / (0.12 * RATE))
    return out / np.abs(out).max() * 0.5 * fade


# ---- Files. ----

def write_video(path: Path, frames, sound: np.ndarray, *, loops: int = 1, crf: int = 21, maxrate: str = "4M",
                size: tuple[int, int] | None = None, sideways: bool = False) -> None:
    """Encode the uint8 RGB *frames*, played *loops* times, with *sound* as H.264 + AAC.

    *size* scales the picture. *sideways* stores it turned by 90° with the rotation in the metadata, as phones do.
    """
    with tempfile.TemporaryDirectory() as tmp:
        wav, plain = Path(tmp) / "sound.wav", Path(tmp) / "plain.mp4"
        with wave.open(str(wav), "wb") as out:
            out.setnchannels(2)
            out.setsampwidth(2)
            out.setframerate(RATE)
            out.writeframes((sound.T * 32767).astype("<i2").tobytes())
        filters = [f"scale={size[0]}:{size[1]}:flags=area"] if size else []
        filters += ["transpose=clock"] if sideways else []
        filters += ["scale=out_color_matrix=bt709:out_range=tv", "format=yuv420p"]
        encoder = None
        for frame in frames:
            if encoder is None:
                h, w = frame.shape[:2]
                encoder = subprocess.Popen([
                    "ffmpeg", "-y", "-hide_banner", "-v", "error",
                    "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{w}x{h}", "-r", str(FPS), "-i", "-",
                    "-vf", ",".join(filters), "-c:v", "libx264", "-preset", "veryfast", "-profile:v", "high",
                    "-crf", str(crf), "-maxrate", maxrate, "-bufsize", "8M", "-x264-params", "aq-mode=3", "-threads", "2",
                    "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", str(plain),
                ], stdin=subprocess.PIPE)
            encoder.stdin.write(frame.tobytes())
        encoder.stdin.close()
        if encoder.wait() != 0:
            raise RuntimeError(f"ffmpeg could not encode {path.name}")
        turned = ["-display_rotation:v:0", "90"] if sideways else []
        subprocess.run([
            "ffmpeg", "-y", "-hide_banner", "-v", "error", *turned, "-stream_loop", str(loops - 1), "-i", str(plain),
            "-i", str(wav), "-map", "0:v", "-map", "1:a", "-c:v", "copy", "-c:a", "aac", "-b:a", "128k", "-shortest",
            "-movflags", "+faststart", str(path),
        ], check=True)


# ---- Water, seen from just above it. ----

def open_sea(w: int, h: int, horizon: int, sky_stops, sun, seconds: float = 8, seed: int = 3, water: str = "#0b2233",
             eye: float = 2.2, focal: float = 1500):
    """Frames of a sea under a low sun or moon; they loop after *seconds*.

    *sun*: x, y and radius in px, disc colour, glow colour, glow strength. Every wave runs at the speed its length
    gives it in deep water, and the surface mirrors the sky by the slope of the waves.
    """
    rng = np.random.default_rng(seed)
    sun_x, sun_y, sun_r, disc_colour, glow_colour, strength = sun
    up = np.arange(horizon, 0, -1, dtype=np.float32)
    reach = horizon / focal
    sky = np.repeat(ramp(sky_stops, up / horizon)[:, None], w, axis=1)
    bands = cloud(horizon, w, seed + 1, beta=1.5, stretch=7, low=2)
    far = np.hypot(np.arange(w)[None] - sun_x, (horizon - up)[:, None] - sun_y)
    lit = mix(rgb(sky_stops[-2][1]), rgb(glow_colour), np.exp(-far / 420)[..., None])
    sky = mix(sky, lit, (smooth(0.5, 0.74, bands) * smooth(1.0, 0.3, up / horizon)[:, None] * 0.55)[..., None])
    sky += (np.exp(-far / 80) * 0.45 + np.exp(-far / 330) * 0.3)[..., None] * rgb(glow_colour) * strength
    sky = mix(sky, rgb(disc_colour), smooth(sun_r + 1, sun_r - 1, far)[..., None])

    rows = np.arange(h - horizon, dtype=np.float32) + 0.7
    z = eye * focal / rows
    x = (np.arange(w, dtype=np.float32) - w / 2) / focal * z[:, None]
    per_row = z * z / (eye * focal)
    turns = np.array([3, 4, 4, 5, 5, 6, 6, 7, 8, 8, 9, 10, 11, 12, 13, 14, 16, 18])
    speed = 2 * np.pi * turns / seconds
    k = speed ** 2 / 9.81
    heading = rng.normal(0.25, 0.6, len(turns))
    steep = rng.uniform(0.03, 0.055, len(turns))
    basis = np.empty((2 * len(turns), x.size), np.float32)
    lost = np.zeros(len(rows), np.float32)
    for i in range(len(turns)):
        fade = np.exp(-(k[i] * per_row / 2.2) ** 2)
        lost += steep[i] ** 2 / 2 * (1 - fade ** 2)
        phase = k[i] * (np.sin(heading[i]) * x + np.cos(heading[i]) * z[:, None]) + rng.uniform(0, 7)
        basis[2 * i] = (fade[:, None] * np.cos(phase)).ravel()
        basis[2 * i + 1] = (fade[:, None] * np.sin(phase)).ravel()

    down = (rows / focal)[:, None]
    azimuth = (np.arange(w, dtype=np.float32) - sun_x)[None] / focal
    sun_up = (horizon - sun_y) / focal
    mirror = (ramp(sky_stops, np.linspace(0, 1, 1024)) * 255).astype(np.float32)
    deep = ramp([(0, water), (1, NIGHT)], np.linspace(0, 1, len(rows)))[:, None] * 255
    spread = 0.0011 + 4 * lost[:, None]
    glare = rgb(glow_colour) * 255 * strength
    top = to8(sky)
    grain = _GRAIN[:len(rows), :w]
    for n in range(int(seconds * FPS)):
        t = n / FPS
        weights = np.empty((2, 2 * len(turns)), np.float32)
        for axis, part in enumerate((np.sin(heading), np.cos(heading))):
            weights[axis, 0::2] = steep * part * np.cos(speed * t)
            weights[axis, 1::2] = steep * part * np.sin(speed * t)
        slope_x, slope_z = (weights @ basis).reshape(2, *x.shape)
        elevation = np.abs(down + 2 * slope_z)
        fresnel = 0.03 + 0.97 * np.clip(1 - np.clip(down * 1.25 + slope_z, 0, 1), 0, 1) ** 5
        sea = mirror[np.minimum(elevation / reach * 1023, 1023).astype(np.int32)]
        sea = deep + (sea - deep) * fresnel[..., None]
        shine = np.exp(-((azimuth + 2 * slope_x) ** 2 * 1.5 + (elevation - sun_up) ** 2) / (2 * spread)) * (0.0011 / spread) ** 0.5
        sea += (shine * 1.5)[..., None] * glare
        yield np.concatenate([top, (np.clip(sea, 0, 254.99) + grain).astype(np.uint8)])


DUSK = [(0, "#ffc58a"), (0.05, "#ff9d72"), (0.17, "#de738b"), (0.36, "#865e96"), (0.62, "#40467a"), (1, "#141c3f")]
MOONRISE = [(0, "#7f93b8"), (0.08, "#566a96"), (0.3, "#2c3a66"), (0.65, "#151d3d"), (1, "#080c1e")]


def slack_tide(path: Path) -> None:
    sound = mixdown((1.0, hiss(8, 1, 1.3, 60, 6000) * (0.55 + 0.45 * np.sin(2 * np.pi * np.arange(8 * RATE) / RATE / 8 - 1))),
                    (0.5, pad(8, [110, 164.8, 220, 277.2])))
    write_video(path, open_sea(1080, 1920, 1010, DUSK, (660, 902, 58, "#fff0c4", "#ffa75e", 1.0)), sound, crf=23)


def moonrise(path: Path) -> None:
    """One frame, 4:5."""
    frames = open_sea(1080, 1350, 620, MOONRISE, (380, 330, 46, "#fdf6e3", "#c9d6f2", 0.8), seed=8, water="#0a1a2c")
    Image.fromarray(next(frames)).save(path, quality=88)


# ---- A harbour at night. ----

WINDOWS = ["#ffd9a0", "#ffc27a", "#ffe9c9", "#ffb25c", "#cfe3ff"]


def towers(w: int, h: int, seed: int, low: int, high: int, body: str, lit: float) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """A row of buildings on the bottom edge: walls, lit windows and coverage."""
    rng = np.random.default_rng(seed)
    walls, lights, shape = (Image.new(mode, (w * 2, h * 2)) for mode in ("RGB", "RGB", "L"))
    draw_walls, draw_lights, draw_shape = (ImageDraw.Draw(canvas) for canvas in (walls, lights, shape))
    heights = low + (high - low) * ridge(w + 300, seed, 1, 7, 0.6)
    x = -20
    while x < w:
        width = int(rng.integers(46, 124))
        top = h - heights[max(0, x) + 60] * rng.uniform(0.5, 1)
        tone = tuple(int(v * 255 * rng.uniform(0.8, 1.15)) for v in rgb(body))
        blocks = [(x, top, x + width, h)]
        kind = rng.integers(5)
        if kind == 0:
            blocks.append((x + width / 2 - 1, top - 64, x + width / 2 + 1, top))
            draw_lights.ellipse([(x + width / 2 - 3) * 2, (top - 68) * 2, (x + width / 2 + 3) * 2, (top - 62) * 2], fill=(255, 60, 40))
        elif kind in (1, 2):
            blocks.append((x + width * 0.2, top - rng.integers(16, 50), x + width * 0.8, top))
        for block in blocks:
            box = [v * 2 for v in block]
            draw_walls.rectangle(box, fill=tone)
            draw_shape.rectangle(box, fill=255)
        busy = lit * rng.uniform(0.3, 1.7)
        step = (int(rng.integers(10, 14)), int(rng.integers(15, 20)))
        for wy in range(int(top) + 12, h - 12, step[1]):
            whole_floor = rng.random() < 0.05
            for wx in range(x + 7, x + width - 9, step[0]):
                if whole_floor or rng.random() < busy:
                    colour = rgb(WINDOWS[rng.integers(len(WINDOWS))]) * 255 * rng.uniform(0.35, 1)
                    draw_lights.rectangle([wx * 2, wy * 2, (wx + 5) * 2, (wy + 8) * 2], fill=tuple(colour.astype(int).tolist()))
        x += width + int(rng.integers(-4, 12))
    half = [np.asarray(c.resize((w, h), Image.Resampling.BOX), np.float32) / 255 for c in (walls, lights, shape)]
    return half[0], half[1], half[2]


def harbour_frames(w: int, h: int, line: int, sky_stops, count: int, seed: int, tall: int, back: str, front: str):
    """A skyline over water, passing slowly from right to left."""
    height = min(line, tall + 90)
    sky = to8(np.repeat(ramp(sky_stops, np.arange(line) / line)[:, None], w, axis=1)
              + (cloud(line, w, seed, 1.7, 5, 2) - 0.5)[..., None] * 0.06 * rgb(sky_stops[-1][1]))
    sky = Image.fromarray(sky).convert("RGBA")
    rows = []
    for travel, low, high, body, lit, s in ((count // 2, 0.25, 0.62, back, 0.22, seed + 1), (count, 0.12, 1.0, front, 0.3, seed + 5)):
        walls, lights, shape = towers(w + travel, height, s, int(tall * low), int(tall * high), body, lit)
        haze = (np.linspace(0, 1, height) ** 3 * 0.35)[:, None, None]
        face = mix(walls, rgb(sky_stops[-1][1]) * 0.5, haze) + lights
        glow = blur(lights, 6) * 0.9 + blur(lights, 26) * 1.1
        rows.append((layer(face, shape), Image.fromarray(to8(glow))))
    depth = h - line
    drop = np.arange(depth, dtype=np.float32)
    dim = (0.8 * np.exp(-drop / (depth * 0.75)))[:, None, None]
    tint = rgb(sky_stops[1][1]) * 255
    swell = [cloud(1024, 1080, seed + i, 1.1, 9, 4)[:, :w] if w <= 1080 else cloud(1024, w, seed + i, 1.1, 9, 4) for i in (7, 8)]
    columns = np.arange(w)
    for n in range(count):
        city = sky.copy()
        for speed, (face, glow) in zip((0.5, 1.0), rows, strict=True):
            left = int(n * speed)
            city.alpha_composite(face, (0, line - height), (left, 0, left + w, height))
            strip = city.crop((0, line - height, w, line)).convert("RGB")
            city.paste(ImageChops.add(strip, glow.crop((left, 0, left + w, height))), (0, line - height))
        upper = city.convert("RGB")
        source = min(depth, line)
        streaks = ImageOps.flip(upper.crop((0, line - source, w, line))).resize((w, max(2, source // 34)), Image.Resampling.BOX)
        streaks = np.asarray(streaks.resize((w, depth), Image.Resampling.BICUBIC))
        ripple = swell[0][(np.arange(depth) + n) % 1024] * swell[1][(np.arange(depth) - n // 2) % 1024]
        shift = ((ripple[:, w // 3] - 0.25) * (6 + drop * 0.12)).astype(np.int32)
        water = streaks[np.arange(depth)[:, None], np.clip(columns[None] + shift[:, None], 0, w - 1)]
        water = water * (dim * (0.35 + 2.4 * ripple[..., None])) + tint * 0.10
        yield np.concatenate([np.asarray(upper), (np.clip(water, 0, 254) + _GRAIN[:depth, :w]).astype(np.uint8)])


NIGHT_SKY = [(0, "#070b1c"), (0.45, "#141b3e"), (0.74, "#3b2f5c"), (0.92, "#a5555f"), (1, "#ee9a70")]
BLUE_HOUR = [(0, "#0b2a45"), (0.5, "#1c5a7a"), (0.8, "#6fa3ad"), (1, "#f3cfa4")]


def last_ferry(path: Path) -> None:
    sound = mixdown((0.8, pad(8, [55, 110, 130.8, 164.8, 246.9])), (0.5, hiss(8, 4, 1.8, 30, 1500)))
    write_video(path, harbour_frames(1080, 1920, 1120, NIGHT_SKY, 8 * FPS, 11, 640, "#2b2648", "#0c0f20"), sound)


def blue_hour(path: Path) -> None:
    frame = next(harbour_frames(1080, 1350, 830, BLUE_HOUR, 1, 23, 520, "#2f5a70", "#0d2433"))
    Image.fromarray(frame).save(path, quality=88)


def harbour_wall(path: Path) -> None:
    """A 3:1 panorama."""
    frame = next(harbour_frames(2700, 900, 600, NIGHT_SKY, 1, 41, 430, "#2b2648", "#0c0f20"))
    Image.fromarray(frame).save(path, quality=86)


# ---- Night skies. ----

def turning_sky(path: Path) -> None:
    """Stars drawing their trails round the pole above a camp."""
    w, h, count = 1080, 1920, 8 * FPS
    rng = np.random.default_rng(5)
    base = np.repeat(ramp([(0, "#050817"), (0.5, "#0d1a3a"), (0.8, "#23406b"), (1, "#6d7f9a")], np.arange(h) / 1500)[:, None], w, axis=1)
    base += (cloud(h, w, 6, 1.9, 1.4) - 0.5)[..., None] * 0.10 * rgb("#7d8fd0")
    many = 2300
    radius = np.sqrt(rng.random(many)) * 1750
    angle = rng.random(many) * 2 * np.pi
    light = 0.16 + 0.84 * rng.random(many) ** 7
    tint = mix(rgb("#ffd9b0"), rgb("#c4d8ff"), rng.random((many, 1), np.float32)) * light[:, None]
    oy, ox = (o.ravel() for o in np.mgrid[-1:2, -1:2])
    trails = np.zeros((h, w, 3), np.float32)

    def pines(draw, s):
        for line, size, seed in ((far_line, 34, 1), (near_line, 110, 2)):
            r = np.random.default_rng(seed)
            draw.polygon([(0, h * s), *((x * s, line[x] * s) for x in range(0, w, 4)), (w * s, h * s)], fill=255)
            for x in np.arange(0, w, size * 0.34):
                x = int(np.clip(x + r.uniform(-8, 8), 0, w - 1))
                if seed == 2 and 330 < x < 660:
                    continue  # the clearing with the tent
                tall, foot = size * r.uniform(0.6, 1.5), line[x] + 6
                for tier in range(4):
                    y, half = foot - tall * (0.24 * tier), tall * 0.2 * (1 - tier * 0.2)
                    draw.polygon([((x - half) * s, y * s), (x * s, (y - tall * 0.42) * s), ((x + half) * s, y * s)], fill=255)

    far_line = 1500 - 150 * ridge(w, 31, 1, 9)
    near_line = 1690 - 90 * ridge(w, 32, 1, 5)
    ground = draw_mask(w, h, pines, 2)[..., None]
    soil = np.repeat(ramp([(0, "#0f1b33"), (0.4, "#070b16"), (1, "#030408")], np.clip((np.arange(h) - 1330) / 420, 0, 1))[:, None], w, axis=1)
    tent_y = near_line[500] + 26
    tent = draw_mask(w, h, lambda d, s: d.polygon([(405 * s, tent_y * s), (492 * s, (tent_y - 108) * s), (600 * s, tent_y * s)], fill=255))
    flap = draw_mask(w, h, lambda d, s: d.polygon([(470 * s, tent_y * s), (492 * s, (tent_y - 100) * s), (520 * s, tent_y * s)], fill=255))
    shade = np.clip((np.arange(h) - tent_y + 108) / 108, 0, 1)[:, None, None]
    warm = mix(rgb("#ff8a3a"), rgb("#ffe0a0"), shade) * (0.65 + 0.35 * flap[..., None])
    halo = np.exp(-np.hypot(np.arange(w)[None] - 500, np.arange(h)[:, None] - tent_y + 40) / 120)[..., None] * rgb("#ff9a4a") * 0.55

    def frames():
        nonlocal trails
        for n in range(count):
            a = angle + n * 0.0021
            x, y = 640 + radius * np.cos(a), 700 + radius * np.sin(a)
            ix, iy = np.rint(x).astype(int), np.rint(y).astype(int)
            px, py = ix[:, None] + ox, iy[:, None] + oy
            weight = np.exp(-((px - x[:, None]) ** 2 + (py - y[:, None]) ** 2) / 0.9)
            inside = (px >= 0) & (px < w) & (py >= 0) & (py < h)
            trails *= 0.9865
            spots = (weight[..., None] * tint[:, None])[inside]
            at = (py[inside], px[inside])
            for c in range(3):
                np.maximum.at(trails[..., c], at, spots[:, c])
            sky = base + trails
            flicker = 0.92 + 0.08 * math.sin(n * 0.31) * math.sin(n * 0.17)
            scene = mix(sky, soil, ground) + halo * flicker
            yield to8(mix(scene, warm * flicker, tent[..., None]))

    sound = mixdown((1.0, pad(8, [82.4, 123.5, 164.8, 207.7, 311.1])), (0.25, hiss(8, 9, 0.6, 2500, 7000)))
    write_video(path, frames(), sound, crf=22)


def curtain(x_count: int, h: int, t: float, seed: int, base: float, sway: float, tall: float) -> np.ndarray:
    """One aurora band on a small canvas that joins up sideways. *t* runs 0..1 and loops."""
    turn = 2 * np.pi * t
    x = np.arange(x_count) * 2 * np.pi / x_count
    rng = np.random.default_rng(seed)

    def drift(first, last, falloff):
        return sum(rng.uniform(0.5, 1) * f ** -falloff * np.sin(f * x + rng.uniform(0, 7) + rng.integers(1, 3) * rng.choice((-1, 1)) * turn)
                   for f in range(first, last))

    line = base + sway * drift(1, 7, 1.1)
    veil = np.clip(0.55 + 0.4 * drift(1, 6, 0.7), 0, 1.4)
    rays = np.clip(0.62 + 0.30 * drift(24, 90, 0.35) / 1.6, 0.1, 1.5)
    above = line[None] - np.arange(h, dtype=np.float32)[:, None]
    fall = np.where(above > 0, np.exp(-above / (tall * (0.5 + 0.5 * veil))[None]), np.exp(np.minimum(above, 0) / 3.5))
    light = fall * (veil * rays)[None]
    tone = np.clip(above / (tall * 1.7), 0, 1)
    return light[..., None].astype(np.float32) * ramp([(0, "#d9ff9a"), (0.07, "#3dffa0"), (0.45, "#19c9a0"), (0.8, "#6a5cff"), (1, "#8a3df0")], tone)


def aurora_sky(w: int, h: int, frames: int, seed: int, small: tuple[int, int], bands) -> "object":
    """uint8 skies with stars and moving curtains; they join up sideways and loop."""
    rng = np.random.default_rng(seed)
    stars = np.zeros((h, w), np.float32)
    count = int(w * h / 1500)
    stars[rng.integers(0, h, count), rng.integers(0, w, count)] = 0.25 + 2.2 * rng.random(count) ** 6
    stars = (blur(stars, 0.75) * 3.2)[..., None]
    ground = np.repeat(ramp([(0, "#040714"), (0.6, "#0a1730"), (1, "#1c3a4c")], np.arange(h) / h)[:, None], w, axis=1) + stars
    ground8 = to8(ground)
    still = Image.fromarray(ground8)
    for n in range(frames):
        light = sum(curtain(small[0], small[1], n / frames, seed + i, *band) for i, band in enumerate(bands))
        light = Image.fromarray(to8(1 - np.exp(-1.15 * light))).resize((w, h), Image.Resampling.BICUBIC)
        yield np.asarray(ImageChops.add(still, light))


def lake_below(sky: np.ndarray, line: np.ndarray, soil: np.ndarray, ripples: np.ndarray, n: int) -> np.ndarray:
    """*sky* with a dark shore along its bottom edge, and its mirror image below."""
    h, w = sky.shape[:2]
    upper = (sky * (1 - line) + soil * line).astype(np.uint8)
    rows = np.arange(h)
    wobble = ((ripples[(rows + n) % len(ripples)] - 0.5) * (2 + rows * 0.03)).astype(np.int32)
    lower = np.take(upper[::-1], np.arange(w), axis=1)[np.clip(rows + wobble, 0, h - 1)]
    fade = (0.62 - 0.34 * rows / h)[:, None, None]
    return np.concatenate([upper, (lower * fade + soil * 0.25).astype(np.uint8)])


def shore(w: int, h: int, seed: int, tall: float) -> np.ndarray:
    """Coverage of a mountain ridge with a line of trees, joining up sideways."""
    line = h - tall * (0.25 + 0.75 * ridge(w, seed, 2, 40, 1.0)) - 10
    trees = h - 16 - 14 * ridge(w, seed + 1, 40, 400, 0.2)
    return under(np.minimum(line, trees), h)[..., None]


def green_hour(path: Path) -> None:
    w, h, count = 1920, 1080, 6 * FPS
    half = 640
    land = shore(w, half, 4, 150)
    ripples = cloud(1024, 64, 3, 0.8)[:, 0]
    soil = np.array([4, 8, 14], np.float32)
    bands = [(150, 26, 62), (118, 20, 48), (176, 14, 34)]
    skies = aurora_sky(w, half, count, 21, (960, 210), bands)
    frames = (lake_below(sky, land, soil, ripples, n)[:h] for n, sky in enumerate(skies))
    sound = mixdown((1.0, pad(6, [98, 146.8, 196, 293.7, 440])), (0.3, hiss(6, 12, 1.6, 60, 3000)))
    write_video(path, frames, sound, crf=23)


def midnight_lake_360(path: Path) -> None:
    """All around: an equirectangular 360° video. The mirror line is the horizon."""
    w, half, count = 2880, 720, 6 * FPS
    land = shore(w, half, 9, 62)
    ripples = cloud(1024, 64, 5, 0.8)[:, 0]
    soil = np.array([4, 8, 14], np.float32)
    bands = [(172, 24, 52), (128, 30, 44), (196, 12, 24)]
    skies = aurora_sky(w, half, count, 33, (1440, 240), bands)
    frames = (lake_below(sky, land, soil, ripples, n) for n, sky in enumerate(skies))
    sound = mixdown((1.0, pad(6, [65.4, 98, 130.8, 196, 311.1])), (0.35, hiss(6, 14, 1.6, 60, 3000)))
    write_video(path, frames, sound, crf=24, maxrate="8M")


# ---- Lanterns over water, flat and in stereo. ----

def lantern(size: int) -> np.ndarray:
    """A paper lantern *size* px wide with its glow, as light to add (int16, 0..255)."""
    side = int(size * 5) | 1
    y, x = np.mgrid[-side // 2 + 1:side // 2 + 1, -side // 2 + 1:side // 2 + 1].astype(np.float32) / size
    y = -y
    half = 0.5 - 0.10 * smooth(-0.7, 0.7, -y) + 0.04 * np.cos(y * 2.2)
    edge = 1.5 / size
    body = smooth(half + edge, half - edge, np.abs(x)) * smooth(0.72 + edge, 0.72 - edge, np.abs(y))
    flame = np.exp(-((x / 0.42) ** 2 + ((y + 0.45) / 0.62) ** 2))
    ribs = 1 - 0.16 * smooth(0.06, 0.0, np.abs(((x / np.maximum(half, 0.05)) * 2.5 + 0.5) % 1 - 0.5))
    paper = ramp([(0, "#8a2a0c"), (0.45, "#f0762a"), (0.8, "#ffc465"), (1, "#fff3cf")], np.clip(0.28 + 0.8 * flame, 0, 1)) * ribs[..., None]
    halo = np.exp(-np.hypot(x, y * 0.85) / 0.55)[..., None] * rgb("#ff8a3c") * 0.42 * np.clip((2.45 - np.hypot(x, y)) / 0.8, 0, 1)[..., None]
    return (np.clip(paper * body[..., None] + halo * (1 - body[..., None]), 0, 1) * 255).astype(np.int16)


def add_light(frame: np.ndarray, sprite: np.ndarray, x: float, y: float, gain: float = 1.0) -> None:
    """Add *sprite* centred on (x, y); whatever falls outside is cut off."""
    h, w = sprite.shape[:2]
    left, top = int(round(x)) - w // 2, int(round(y)) - h // 2
    x0, y0, x1, y1 = max(0, left), max(0, top), min(frame.shape[1], left + w), min(frame.shape[0], top + h)
    if x0 >= x1 or y0 >= y1:
        return
    part = sprite[y0 - top:y1 - top, x0 - left:x1 - left]
    if gain != 1.0:
        part = (part * gain).astype(np.int16)
    region = frame[y0:y1, x0:x1]
    np.minimum(region + part, 255, out=region, casting="unsafe")


def lantern_night(path: Path) -> None:
    w, h, line, count = 1080, 1920, 1380, 8 * FPS
    rng = np.random.default_rng(14)
    sky = np.repeat(ramp([(0, "#070d24"), (0.55, "#16244d"), (0.85, "#3a4a78"), (1, "#7b6f8d")], np.arange(line) / line)[:, None], w, axis=1)
    sky += (cloud(line, w, 5, 1.8, 3, 2) - 0.5)[..., None] * 0.09
    for seed, tall, colour in ((3, 170, "#22305c"), (4, 90, "#121a38")):
        sky = mix(sky, rgb(colour), under(line - 20 - tall * ridge(w, seed, 1, 14, 1.2), line)[..., None])
    base = to8(sky)
    sizes = np.sort(np.concatenate([rng.uniform(9, 26, 34), rng.uniform(30, 66, 14), [104, 128, 150]]))
    lights = [{
        "sprite": lantern(int(s)), "x": rng.uniform(0, w), "y": rng.uniform(-0.1, 1.15) * line, "rise": 0.35 + s / 62,
        "sway": rng.uniform(4, 10) * s / 40, "phase": rng.uniform(0, 6), "beat": rng.uniform(0.1, 0.25),
    } for s in sizes]
    for light, (x, y) in zip(lights[-3:], ((250, 1240), (820, 900), (470, 640)), strict=True):
        light.update(x=x, y=y)
    ripples = cloud(1024, w, 15, 1.1, 9, 4)
    depth = h - line
    rows = np.arange(depth)
    columns = np.arange(w)

    def frames():
        for n in range(count):
            upper = base.copy()
            for light in lights:
                wave = math.sin(n * 0.035 + light["phase"])
                add_light(upper, light["sprite"], light["x"] + light["sway"] * wave, light["y"] - light["rise"] * n,
                          round(0.93 + 0.07 * math.sin(n * light["beat"] + light["phase"]), 2))
            swell = ripples[(rows + n) % 1024]
            mirrored = np.clip(rows * 2.1, 0, line - 1).astype(np.int32)
            shift = ((swell[:, w // 2] - 0.5) * (8 + rows * 0.2)).astype(np.int32)
            water = upper[::-1][mirrored[:, None], np.clip(columns[None] + shift[:, None], 0, w - 1)]
            water = water * ((0.62 - 0.3 * rows / depth)[:, None] * (0.5 + swell))[..., None]
            yield np.concatenate([upper, water.astype(np.uint8)])

    notes = [(0.2, 523.3), (1.1, 659.3), (1.9, 784), (3.0, 587.3), (4.2, 880), (5.1, 659.3), (6.0, 523.3), (6.9, 784)]
    sound = mixdown((0.9, pad(8, [130.8, 196, 261.6, 329.6])), (0.5, plucks(8, notes, 2.2)))
    write_video(path, frames(), sound, crf=22)


def lanterns_vr180(path: Path) -> None:
    """The same night in VR180: two 180° eyes side by side, lanterns from one to fifteen metres away."""
    eye, count, per_degree = 1440, 6 * FPS, 8
    rng = np.random.default_rng(21)
    lat = (90 - (np.arange(eye) + 0.5) / per_degree)
    sky = np.repeat(ramp([(-90, "#04060f"), (-1, "#141c3a"), (0, "#8a7a94"), (4, "#5a6490"), (25, "#24346a"), (60, "#0f1a40"), (90, "#070c22")], lat)[:, None], eye, axis=1)
    stars = np.zeros((eye, eye), np.float32)
    stars[rng.integers(0, 640, 900), rng.integers(0, eye, 900)] = 0.2 + 2 * rng.random(900) ** 5
    sky += (blur(stars, 0.8) * 3)[..., None]
    hills = np.stack([under(720 - 8 - tall * ridge(eye, seed, 1, 18, 1.1), eye)[..., None] * (lat > 0)[:, None, None] for seed, tall in ((6, 74), (7, 40))])
    for cover, colour in zip(hills, ("#2a3560", "#141b38"), strict=True):
        sky = mix(sky, rgb(colour), cover)
    base = to8(np.concatenate([sky, sky], axis=1))
    lights = []
    near = [(-0.75, -0.3, 1.5), (0.62, 0.15, 1.2), (0.05, 0.75, 2.2), (-1.7, 0.7, 2.6), (1.9, 0.9, 3.0), (-0.3, -0.1, 3.6)]
    far = [(rng.uniform(-9, 9), rng.uniform(-0.8, 7), rng.uniform(4, 15)) for _ in range(34)]
    for x, y, z in sorted(near + far, key=lambda at: -at[2]):
        distance = math.sqrt(x * x + y * y + z * z)
        size = math.degrees(0.34 / distance) * per_degree
        lights.append((x, y, z, lantern(max(4, int(size))), rng.uniform(0.05, 0.12), rng.uniform(0, 6)))

    def place(x, y, z, side):
        x -= side * 0.032
        return (math.degrees(math.atan2(x, z)) + 90) * per_degree, (90 - math.degrees(math.atan2(y, math.hypot(x, z)))) * per_degree

    def frames():
        for n in range(count):
            frame = base.copy()
            t = n / FPS
            for x, y, z, sprite, rise, phase in lights:
                gain = round(0.93 + 0.07 * math.sin(n * 0.2 + phase), 2)
                at_x, at_y = x + 0.05 * math.sin(t * 0.9 + phase), y + rise * t
                for side, half in ((-1, frame[:, :eye]), (1, frame[:, eye:])):
                    add_light(half, sprite, *place(at_x, at_y, z, side), gain)
                    # The lake is 1.4 m below the eyes.
                    add_light(half, sprite, *place(at_x, -2.8 - at_y, z, side), gain * 0.32)
            yield frame

    notes = [(0.3, 392), (1.4, 523.3), (2.3, 659.3), (3.4, 587.3), (4.5, 784)]
    sound = mixdown((0.9, pad(6, [98, 146.8, 196, 246.9])), (0.5, plucks(6, notes, 2.2)))
    write_video(path, frames(), sound, crf=23, maxrate="8M")


# ---- Cut paper and other graphic loops. ----

def paper(colour: str, line: np.ndarray, h: int, seed: int) -> Image.Image:
    """A sheet of *colour* below *line*, with a lit edge and the shadow it throws on the sheet behind."""
    cover = under(line, h)
    above = line[None] - np.arange(h, dtype=np.float32)[:, None]
    shadow = np.where(above > 0, 0.42 * np.exp(-above / 16), 0)
    fibre = (np.random.default_rng(seed).random((h, len(line)), np.float32) - 0.5) * 0.035
    sheet = rgb(colour) * (1 + fibre)[..., None] + (0.16 * np.exp(-np.abs(above + 1.5) / 1.6))[..., None]
    alpha = cover + (1 - cover) * shadow
    return layer(sheet * (cover / np.maximum(alpha, 1e-3))[..., None], alpha)


def slide(back: Image.Image, sheets, count: int, extra=None):
    """Frames of paper sheets passing in front of *back*: (sheet, top row, px per frame, bob in px)."""
    w, h = back.size
    for n in range(count):
        scene = back.copy()
        if extra:
            extra(scene, n, -1)
        for i, (sheet, top, speed, bob) in enumerate(sheets):
            left = (n * speed) % max(1, sheet.width - w) if speed >= 0 else (sheet.width - w) - (n * -speed) % max(1, sheet.width - w)
            y = top + int(round(bob * math.sin(2 * math.pi * n / count + i)))
            scene.alpha_composite(sheet, (0, y), (left, 0, left + w, min(sheet.height, h - y)))
            if extra:
                extra(scene, n, i)
        yield np.asarray(scene.convert("RGB"))


def paper_mountains(path: Path) -> None:
    """Stored sideways with a rotation tag, the way a phone held upright records."""
    w, h, count = 1080, 1920, 8 * FPS
    sky = np.repeat(ramp([(0, "#f7e3c4"), (0.6, "#f6c99b"), (1, "#f0a878")], np.arange(h) / h)[:, None], w, axis=1)
    sky *= 1 + (np.random.default_rng(1).random((h, w, 1), np.float32) - 0.5) * 0.03
    back = Image.fromarray(to8(sky)).convert("RGBA")
    disc = np.hypot(np.arange(560)[None] - 280, np.arange(560)[:, None] - 280)
    sun_cover = smooth(201, 199, disc)
    sun = layer(rgb("#f4442a") * (sun_cover / np.maximum(sun_cover + (1 - sun_cover) * 0.4 * np.exp(-(disc - 200) / 16), 1e-3))[..., None],
                sun_cover + (1 - sun_cover) * 0.4 * np.exp(-np.maximum(disc - 200, 0) / 16))

    def rise(scene, n, i):
        if i == -1:
            scene.alpha_composite(sun, (330, 520 - n))

    plan = [("#eab183", 780, 210, 1, 5), ("#dd8a5f", 950, 260, 2, 6), ("#c25a40", 1130, 240, 3, 7), ("#8a3a38", 1300, 230, 4, 7), ("#4b2734", 1480, 220, 6, 8), ("#231726", 1690, 150, 8, 9)]
    sheets = []
    for i, (colour, top, tall, speed, last) in enumerate(plan):
        line = 40 + tall * (1 - ridge(w + count * speed, 50 + i, 2, last * (3 + speed), 1.15))
        sheets.append((paper(colour, line, h - top + 40, i), top - 40, speed, 0))
    scale = [293.7, 370, 440, 493.9, 587.3, 440, 370, 493.9, 293.7, 440, 587.3, 740]
    sound = mixdown((1.0, plucks(8, [(0.1 + i * 0.62, note) for i, note in enumerate(scale)], 3)), (0.35, pad(8, [146.8, 220, 293.7])))
    write_video(path, slide(back, sheets, count, rise), sound, crf=22, sideways=True)


def paper_tide(path: Path) -> None:
    """A square loop: sheets of paper sea with a folded boat."""
    side, count, period = 1080, 6 * FPS, 360
    back = np.repeat(ramp([(0, "#f7ead2"), (1, "#f3d9b0")], np.arange(side) / side)[:, None], side, axis=1)
    disc = np.hypot(np.arange(side)[None] - 790, np.arange(side)[:, None] - 250)
    back = mix(back * (1 - 0.25 * np.exp(-np.maximum(disc - 120, 0) / 14))[..., None], rgb(YELLOW), smooth(121, 119, disc)[..., None])
    back = Image.fromarray(to8(back)).convert("RGBA")
    x = np.arange(side + period)
    plan = [("#b9d8d3", 470, 26, 2, 5, 0), ("#7fb9bb", 560, 32, -2, 7, 1), ("#3f8c9c", 660, 36, 2, 8, 2), ("#22607c", 770, 38, -4, 9, 3), ("#16385a", 890, 36, 2, 10, 4)]
    sheets = []
    for i, (colour, top, tall, speed, bob, shift) in enumerate(plan):
        line = 60 + tall * (np.cos(2 * np.pi * x / period + shift) + 0.28 * np.cos(4 * np.pi * x / period + shift * 2))
        sheets.append((paper(colour, line, side - top + 80, 20 + i), top - 60, speed, bob))
    boat = Image.new("RGBA", (1040, 760))
    draw = ImageDraw.Draw(boat)
    for shape, colour in (([(420, 80), (420, 430), (190, 430)], "#ffffff"), ([(420, 80), (660, 430), (420, 430)], "#e6ddcf"),
                          ([(90, 430), (420, 430), (300, 640), (230, 640)], "#ff5a3c"), ([(420, 430), (760, 430), (640, 640), (300, 640)], "#e33a1f")):
        draw.polygon(shape, fill=colour)
    boat = boat.resize((347, 253), Image.Resampling.LANCZOS)

    def sail(scene, n, i):
        if i == 1:
            turn = 2 * math.pi * n / count
            tilted = boat.rotate(5 * math.sin(turn * 2 + 0.6), Image.Resampling.BICUBIC)
            scene.alpha_composite(tilted, (330, 415 + int(round(14 * math.sin(turn * 2)))))

    tune = [(0.0, 392), (0.75, 493.9), (1.5, 587.3), (2.25, 493.9), (3.0, 440), (3.75, 587.3), (4.5, 659.3), (5.25, 493.9)]
    sound = mixdown((1.0, plucks(6, tune, 3.2)), (0.5, hiss(6, 6, 1.4, 80, 4000)))
    write_video(path, slide(back, sheets, count, sail), sound, crf=22)


def four_turns(path: Path) -> None:
    """A square loop: rings of arcs, every ring turning at its own speed."""
    side, count, steps = 1620, 5 * FPS, 4096
    y, x = np.mgrid[0:side, 0:side].astype(np.float32) - side / 2 + 0.5
    radius, angle = np.hypot(x, y), ((np.arctan2(y, x) / (2 * np.pi)) % 1 * steps).astype(np.int32) % steps
    plan = [(2, 0.5, VERMILION, 1), (1, 0.62, INK, -1), (3, 0.4, YELLOW, 1), (2, 0.72, "#1f5f7a", -1), (4, 0.5, VERMILION, 1), (1, 0.5, INK, 1), (6, 0.45, "#1f5f7a", -1), (2, 0.8, YELLOW, 1)]
    width = side / 2 * 0.92 / (len(plan) + 0.6)
    ring = np.clip(((radius - width * 0.6) / width).astype(np.int32), -1, len(plan)) + 1
    gap = (radius - width * 0.6) % width
    table = np.empty((len(plan) + 2, steps, 3), np.float32)
    table[:] = rgb(PAPER)
    table[0] = rgb(INK)
    at = np.arange(steps) / steps
    for i, (fold, part, colour, _) in enumerate(plan):
        soft = fold / (2 * np.pi * width * (i + 1.1))
        phase = np.abs((at * fold) % 1 - 0.5)
        table[i + 1] = mix(rgb(PAPER), rgb(colour), smooth(part / 2 + soft, part / 2 - soft, phase)[:, None])
    # The thin gap between two rings, and the paper outside the last one.
    paper_line = np.maximum(smooth(4, 2, gap), smooth(width - 4, width - 2, gap))
    paper_line = np.where((ring == 0) | (ring == len(plan) + 1), 0, paper_line)
    table8 = (table * 255).astype(np.uint8)
    speeds = np.array([0, *(turn * steps / fold for fold, _, _, turn in plan), 0])
    edge = paper_line > 0.5
    paper8 = (rgb(PAPER) * 255).astype(np.uint8)

    def frames():
        for n in range(count):
            t = n / count
            turned = (speeds * (t - math.sin(2 * math.pi * t) / (2 * math.pi) * 0.85)).astype(np.int32)
            frame = table8[ring, (angle + turned[ring]) % steps]
            frame[edge] = paper8
            yield frame

    beat = [(i * 0.625, note) for i, note in enumerate((196, 293.7, 392, 293.7, 220, 329.6, 440, 329.6))]
    sound = mixdown((1.0, plucks(10, beat + [(at + 5, note) for at, note in beat], 6)), (0.3, pad(10, [98, 146.8, 196])))
    write_video(path, frames(), sound, loops=2, crf=20, size=(1080, 1080))


def lift_shaft(path: Path) -> None:
    """A vertical loop: rounded frames running into the distance."""
    w, h, count, steps = 1080, 1920, 3 * FPS, 2048
    y, x = np.mgrid[0:h, 0:w].astype(np.float32)
    x, y = (x - w / 2) / 0.62, y - 900
    rough = np.log2(np.maximum(np.hypot(x, y), 1))
    turn = (rough - 9) * 0.16
    x, y = x * np.cos(turn) - y * np.sin(turn), x * np.sin(turn) + y * np.cos(turn)
    distance = (np.abs(x) ** 5 + np.abs(y) ** 5) ** 0.2
    depth = np.log2(np.maximum(distance, 1)) * 1.05
    bands = [(0.00, "#15121a"), (0.17, "#15121a"), (0.185, "#ff4a2a"), (0.235, "#ff4a2a"), (0.25, "#2a1a22"), (0.47, "#4a2430"), (0.485, "#f3e8d4"),
             (0.515, "#f3e8d4"), (0.53, "#1b2f45"), (0.76, "#21506a"), (0.775, "#f3c94a"), (0.80, "#f3c94a"), (0.815, "#15121a"), (1, "#15121a")]
    at = np.arange(steps) / steps
    table = ramp(bands, at)
    blurred = blur(np.concatenate([table] * 3)[None].repeat(4, axis=0), 60)[0, steps:2 * steps]
    fog = np.exp(-distance / 210)[..., None]
    light = smooth(1900, 700, distance)[..., None] * 0.35 + 0.65
    place = (depth % 1 * steps).astype(np.int32)
    centre = rgb("#ffe9c8")

    def frames():
        for n in range(count):
            index = (place - int(n / count * steps)) % steps
            yield to8(mix(np.where(fog > 0.55, blurred[index], table[index]) * light, centre, fog))

    pulse = [(i * 0.375, 110 if i % 4 else 82.4) for i in range(24)]
    sound = mixdown((1.0, plucks(9, pulse, 7)), (0.5, pad(9, [82.4, 123.5, 185, 246.9])))
    write_video(path, frames(), sound, loops=3, crf=21)


# ---- Land, drawn from a height map. ----

def lit(height: np.ndarray, sun_up: float, side: float = 0.35) -> np.ndarray:
    """Light on each cell of a tiling height map under a sun *sun_up* radians high at -x: shading times cast shadow."""
    slope_z, slope_x = np.gradient(np.pad(height, 1, mode="wrap"))
    slope_x, slope_z = slope_x[1:-1, 1:-1], slope_z[1:-1, 1:-1]
    normal = 1 / np.sqrt(slope_x ** 2 + slope_z ** 2 + 1)
    toward = np.array([-math.cos(side) * math.cos(sun_up), math.sin(sun_up), -math.sin(side) * math.cos(sun_up)])
    light = np.clip((-slope_x * toward[0] - slope_z * toward[2] + toward[1]) * normal, 0, 1)
    fall = math.tan(sun_up)
    twice = np.concatenate([height, height], axis=1) + np.arange(height.shape[1] * 2) * fall
    over = np.maximum.accumulate(twice, axis=1)[:, height.shape[1]:] - twice[:, height.shape[1]:]
    return (light * smooth(1.2, 0.0, over)).astype(np.float32)


def land_view(height: np.ndarray, colour: np.ndarray, w: int, h: int, horizon: float, focal: float, eye: tuple[float, float, float],
              sky: np.ndarray, haze: np.ndarray, clear: float, near: float, far: float, steps: int = 420, ripple: float = 0) -> np.ndarray:
    """The view over a tiling height map from *eye* (x, up, z), one map cell per unit."""
    n = height.shape[0]
    z = np.geomspace(near, far, steps, dtype=np.float32)[:, None]
    x = eye[0] + (np.arange(w, dtype=np.float32) + 0.5 - w / 2)[None] / focal * z
    row = np.broadcast_to(eye[2] + z, x.shape)
    x0, z0 = np.floor(x).astype(np.int32), np.floor(row).astype(np.int32)
    fx, fz = x - x0, row - z0
    corners = [((z0 + dz) % n * n + (x0 + dx) % n, (fx if dx else 1 - fx) * (fz if dz else 1 - fz)) for dz in (0, 1) for dx in (0, 1)]
    up = sum(height.ravel()[at] * weight for at, weight in corners)
    tone = sum(colour.reshape(-1, 3)[at] * weight[..., None] for at, weight in corners)
    if ripple:
        tone = tone * (1 + ripple * np.exp(-z / 60) * np.sin(4.2 * x + 2.2 * np.sin(0.21 * row) + 1.7 * np.sin(0.13 * x + 0.3 * row)))[..., None]
    veil = np.exp(-z / clear)[..., None]
    tone = haze + (tone - haze) * veil
    front = np.minimum.accumulate(horizon - focal * (up - eye[1]) / z, axis=0)
    rows = np.arange(h, dtype=np.float32) + 0.5
    index = np.stack([np.searchsorted(-front[:, i], -rows) for i in range(w)], axis=1)
    columns = np.arange(w)[None]
    here, before = np.minimum(index, steps - 1), np.clip(index - 1, 0, steps - 1)
    gap = front[before, columns] - front[here, columns]
    share = np.clip((front[before, columns] - rows[:, None]) / np.maximum(gap, 1e-3), 0, 1)[..., None]
    ground = tone[before, columns] * (1 - share) + tone[here, columns] * share
    return np.where((index >= steps)[..., None], sky, ground)


def dune_map(n: int = 1024) -> np.ndarray:
    """Dunes with a long windward side and a steep lee side."""
    field = cloud(n, n, 77, 2.6, 0.55, 2)
    crest = 1 - np.abs(2 * cloud(n, n, 78, 2.5, 0.45, 3) - 1)
    height = (0.35 * field + 0.65 * smooth(0.2, 1.0, crest) ** 1.2) * 46
    at = np.arange(n)
    return np.stack([np.interp(at - line * 0.55, at, line, period=n) for line in height]).astype(np.float32)


def wind_writes(path: Path) -> None:
    """A slow flight over dunes at sunrise."""
    w, h, count = 1280, 720, 6 * FPS
    height = dune_map()
    light = lit(height, 0.24)
    colour = ramp([(0, "#3a2136"), (0.18, "#7a3f3d"), (0.45, "#d9824a"), (0.8, "#ffc27c"), (1, "#ffe2b0")], light)
    up = np.arange(h) / 250
    sky = np.repeat(ramp([(0, "#5c6f9e"), (0.45, "#c79aa0"), (0.85, "#ffcf9a"), (1, "#ffe3b8")], up)[:, None], w, axis=1)
    glow = np.exp(-np.hypot(np.arange(w)[None] - 170, np.arange(h)[:, None] - 190) / 210)[..., None]
    sky = sky + glow * rgb("#ffb870") * 0.55
    haze = rgb("#f0b98c")

    def frames():
        for n in range(count):
            eye = (120 + n * 0.10, 62 + 1.5 * math.sin(n / count * math.pi), n * 0.42)
            yield to8(land_view(height, colour, w, h, 232, 760, eye, sky, haze, 420, 24, 900, ripple=0.10))

    sound = mixdown((1.0, hiss(6, 31, 1.7, 60, 2600) * (0.6 + 0.4 * np.sin(2 * np.pi * np.arange(6 * RATE) / RATE / 6))), (0.35, pad(6, [73.4, 110, 146.8, 220])))
    write_video(path, frames(), sound, crf=23)


def three_mornings(folder: Path) -> list[Path]:
    """One ridge in three lights and three shapes."""
    n = 1024
    rough = 1 - np.abs(2 * cloud(n, n, 91, 2.0, 1, 2) - 1)
    height = (0.55 * smooth(0.1, 1, rough) ** 1.6 + 0.45 * cloud(n, n, 92, 2.5, 1, 1)) * 190
    out = []
    looks = [
        ("dawn", 1350, 900, 0.20, [(0, "#141d3c"), (0.35, "#5a4a74"), (0.75, "#f08a78"), (1, "#ffd9c0")], [(0, "#35406f"), (0.6, "#d98d92"), (1, "#ffd3ad")], "#c98f95", (300, 215, 40)),
        ("noon", 1080, 1350, 0.75, [(0, "#23384a"), (0.35, "#56727a"), (0.7, "#c8d4d2"), (1, "#ffffff")], [(0, "#2f78b0"), (0.7, "#9cc8dd"), (1, "#e6f1ee")], "#bfd6dd", (520, 225, 310)),
        ("dusk", 1080, 1080, 0.14, [(0, "#0c1024"), (0.4, "#33285a"), (0.8, "#b2557c"), (1, "#ff9d70")], [(0, "#141a40"), (0.6, "#6f4a86"), (1, "#ff9f78")], "#7c5583", (760, 205, 640)),
    ]
    for name, w, h, sun_up, ground, air, haze, eye in looks:
        light = lit(height, sun_up)
        snow = smooth(95, 130, height)[..., None]
        colour = mix(ramp(ground, light * 0.72), ramp(ground, 0.25 + light * 0.75), snow)
        horizon = h * 0.40
        sky = np.repeat(ramp(air, np.arange(h * 2) / 2 / horizon)[:, None], w * 2, axis=1)
        sky += (smooth(0.5, 0.8, cloud(h * 2, w * 2, len(name) + w, 1.6, 6, 2)) * 0.12)[..., None]
        view = land_view(height, colour, w * 2, h * 2, horizon * 2, w * 1.9, eye, sky, rgb(haze), 520, 30, 1500, 1100)
        out.append(folder / f"{name}.jpg")
        Image.fromarray(to8(view)).resize((w, h), Image.Resampling.BOX).save(out[-1], quality=88)
    return out


# ---- Stills. ----

def five_nights(folder: Path) -> list[Path]:
    """The same moon on five nights."""
    size, r = (1080, 1350), 400
    span = np.arange(-r - 2, r + 3, dtype=np.float32) / r
    x, y = np.meshgrid(span, span)
    inside = np.clip((1 - np.hypot(x, y)) * r + 0.5, 0, 1)
    z = np.sqrt(np.clip(1 - x * x - y * y, 0.0001, 1))
    stretch = np.arccos(np.clip(z, 0, 1)) / np.maximum(np.hypot(x, y), 1e-3)
    u, v = x * stretch, y * stretch
    n = 1024
    at = ((v * 230 + n / 2).astype(int) % n, (u * 230 + n / 2).astype(int) % n)
    height = cloud(n, n, 61, 1.7, 1, 3)[at] * 0.02
    rng = np.random.default_rng(62)
    rays = np.zeros_like(x)
    for size_r in np.concatenate([rng.uniform(0.012, 0.03, 420), rng.uniform(0.03, 0.075, 90), rng.uniform(0.08, 0.15, 12)]):
        cu, cv = rng.uniform(-1.5, 1.5, 2)
        d = np.hypot(u - cu, v - cv) / size_r
        height += size_r * 0.11 * (np.where(d < 1, d ** 2 - 1, 0) + 0.42 * np.exp(-((d - 1) / 0.28) ** 2))
        if size_r > 0.055 and rng.random() < 0.3:
            rays += np.exp(-d / 4) * 0.22
    seas = smooth(0.50, 0.66, cloud(n, n, 63, 2.3, 1, 1)[at])
    tone = (0.86 - 0.42 * seas + rays) * (0.9 + 0.35 * (cloud(n, n, 64, 1.2)[at] - 0.5))
    gy, gx = np.gradient(height * (1 - 0.6 * seas), 1 / r)
    normal = np.stack([x - gx * 0.85, y - gy * 0.85, z], axis=-1)
    normal /= np.linalg.norm(normal, axis=-1, keepdims=True)
    out = []
    for i, turn in enumerate((-118, -72, -20, 62, 122)):
        a = math.radians(turn)
        light = np.clip(normal @ np.array([math.sin(a), -0.12, math.cos(a)]), 0, 1) ** 0.8
        moon = (tone * light * 0.98)[..., None] * rgb("#fff4e0") + 0.012 * tone[..., None] * rgb("#8fa8e0")
        page = np.repeat(ramp([(0, "#060913"), (1, "#101830")], np.arange(size[1]) / size[1])[:, None], size[0], axis=1)
        many = np.random.default_rng(70 + i)
        dots = np.zeros((size[1], size[0]), np.float32)
        dots[many.integers(0, size[1], 260), many.integers(0, size[0], 260)] = many.random(260) ** 4
        page += (blur(dots, 0.8) * 3)[..., None]
        top, left = size[1] // 2 - r - 2, size[0] // 2 - r - 2
        part = page[top:top + len(span), left:left + len(span)]
        page[top:top + len(span), left:left + len(span)] = mix(part, moon, inside[..., None])
        page += (blur(page.mean(axis=2) * (page.mean(axis=2) > 0.3), 45) * 0.35)[..., None] * rgb("#c9d6ff")
        out.append(folder / f"{i + 1}.jpg")
        save(page, out[-1], 88)
    return out


def contour_study(path: Path) -> None:
    """A made-up island as a printed map."""
    w, h = 2160, 2700
    height = cloud(h, h, 45, 2.7, 1, 1)[:, :w]
    y, x = np.mgrid[0:h, 0:w].astype(np.float32)
    height = height * 1.1 - 0.55 * np.hypot((x - w * 0.52) / w, (y - h * 0.5) / h) ** 1.6
    sea = 0.33
    level = (height - sea) * 34
    gy, gx = np.gradient(level)
    steep = np.hypot(gx, gy) + 1e-5
    line = np.abs((level + 0.5) % 1 - 0.5) / steep
    heavy = np.abs((level / 5 + 0.5) % 1 - 0.5) * 5 / steep
    ink = np.maximum(smooth(2.6, 1.0, line) * 0.55, smooth(4.6, 2.6, heavy) * 0.9)
    land = ramp([(0, "#efe4c9"), (0.35, "#e6cf9f"), (0.7, "#d99c6c"), (1, "#c2603f")], np.clip(level / 12, 0, 1))
    water = ramp([(0, "#2f6f86"), (0.5, "#7fb0b8"), (1, "#c5dcd6")], np.clip(1 + level / 7, 0, 1))
    page = np.where((level > 0)[..., None], land, water)
    page = mix(page, np.where((level > 0)[..., None], rgb(INK), rgb("#2b5f74")), (ink * np.where(level > 0, 1, 0.45))[..., None])
    page *= (1 + (cloud(h, h, 46, 0.4)[:, :w, None] - 0.5) * 0.05)
    small = Image.fromarray(to8(page)).resize((w // 2, h // 2), Image.Resampling.BOX)
    ImageOps.expand(small.crop((50, 50, w // 2 - 50, h // 2 - 50)), 50, tuple(int(v * 255) for v in rgb(PAPER))).save(path, quality=88)


def two_inks(path: Path) -> None:
    """A sun printed in two inks, dot by dot."""
    side = 2160
    y, x = np.mgrid[0:side, 0:side].astype(np.float32)

    def screen(tone, angle, pitch):
        a = math.radians(angle)
        u, v = (x * math.cos(a) + y * math.sin(a)) / pitch, (-x * math.sin(a) + y * math.cos(a)) / pitch
        from_dot = np.hypot(u % 1 - 0.5, v % 1 - 0.5)
        return smooth(1.5 / pitch, -1.5 / pitch, from_dot - np.sqrt(np.clip(tone, 0, 1)) * 0.68)

    page = np.broadcast_to(rgb(PAPER), (side, side, 3)) * (1 + (cloud(side, side, 3, 0.5)[..., None] - 0.5) * 0.06)
    from_sun = np.hypot(x - 1120, y - 900)
    sun = smooth(645, 640, from_sun) * (0.18 + 0.82 * smooth(300, 1500, y))
    hills = under(1560 - 230 * ridge(side, 15, 1, 6, 1.1), side)
    front = under(1800 - 180 * ridge(side, 18, 1, 5, 1.1), side)
    yellow = smooth(645, 640, np.hypot(x - 1104, y - 888))
    page = page * (1 - yellow[..., None] * (1 - rgb("#ffd84a")))
    page = page * (1 - screen(sun, 22, 25)[..., None] * (1 - rgb("#ff4326")))
    blue = np.maximum(hills * (0.30 + 0.35 * smooth(1300, 2000, y)), front * 0.92)
    page = page * (1 - np.where(front > 0.5, front, screen(blue, 52, 25))[..., None] * (1 - rgb("#1d3f72")))
    Image.fromarray(to8(page)).resize((side // 2, side // 2), Image.Resampling.BOX).save(path, quality=88)


def compass_room(path: Path) -> None:
    """A 360° photo that shows at a glance whether the viewer is turned, mirrored or upside down."""
    n, w, h = 1024, 4096, 2048
    walls = [("FRONT", "#c2391f"), ("RIGHT", "#d9a92b"), ("BACK", "#1f4a63"), ("LEFT", "#2f7f79"), ("UP", "#ece4d6"), ("DOWN", "#2a2522")]
    faces = []
    for name, colour in walls:
        dark = name == "UP"
        face = Image.new("RGB", (n, n), colour)
        draw = ImageDraw.Draw(face)
        thin = tuple(int(v) for v in mix(rgb(colour), rgb(INK if dark else PAPER), 0.22) * 255)
        for i in range(0, n + 1, 128):
            draw.line([(i, 0), (i, n)], fill=thin, width=3)
            draw.line([(0, i), (n, i)], fill=thin, width=3)
        ink = INK if dark else PAPER
        draw.text((n / 2, n / 2), name, fill=ink, font=ImageFont.load_default(size=190), anchor="mm")
        draw.polygon([(n / 2, 236), (n / 2 - 62, 330), (n / 2 + 62, 330)], fill=ink)
        y, x = np.mgrid[0:n, 0:n].astype(np.float32) / n * 2 - 1
        corner = 1 - 0.34 * (np.abs(x) ** 7 + np.abs(y) ** 7)
        faces.append(np.asarray(face, np.float32) / 255 * corner[..., None])
    faces = np.stack(faces)
    lon = ((np.arange(w * 1) + 0.5) / w * 2 - 1) * np.pi
    lat = (0.5 - (np.arange(h) + 0.5) / h) * np.pi
    x, y, z = np.sin(lon)[None] * np.cos(lat)[:, None], np.repeat(np.sin(lat)[:, None], w, axis=1), np.cos(lon)[None] * np.cos(lat)[:, None]
    largest = np.maximum(np.maximum(np.abs(x), np.abs(y)), np.abs(z))
    page = np.empty((h, w, 3), np.float32)
    # Each wall: which direction it is, and its right and down as seen from inside.
    for i, (toward, right, down) in enumerate(((z, x, -y), (x, -z, -y), (-z, -x, -y), (-x, z, -y), (y, x, z), (-y, x, -z))):
        here = toward >= largest - 1e-7
        u, v = ((side[here] / toward[here] + 1) / 2 * (n - 1) for side in (right, down))
        page[here] = faces[i][np.rint(v).astype(int), np.rint(u).astype(int)]
    Image.fromarray(to8(page)).save(path, quality=85)


def inside_the_globe(path: Path) -> None:
    shutil.copy(EARTH, path)


# ---- Profile pictures. ----

def avatars(folder: Path) -> list[Path]:
    side = 1200
    y, x = np.mgrid[0:side, 0:side].astype(np.float32) / side * 2 - 1
    r = np.hypot(x, y)

    def ball(cx, cy, size):
        return smooth(size + 0.004, size - 0.004, np.hypot(x - cx, y - cy))[..., None]

    def flat(colour):
        return np.broadcast_to(rgb(colour), (side, side, 3)).copy()

    waves = [under(side * (0.5 + top / 2 + 0.035 * np.cos(np.arange(side) / side * 2 * np.pi * 2.5 + shift)), side)[..., None] for top, shift in ((0.12, 0), (0.36, 2), (0.62, 4))]
    ferry = ramp([(0, "#0d1733"), (1, "#e88a68")], (y + 1) / 1.35)
    ferry = mix(ferry, rgb("#ffe7b0"), ball(0.34, -0.36, 0.2))
    hull = draw_mask(side, side, lambda d, s: [d.polygon([(p[0] * s, p[1] * s) for p in shape], fill=255) for shape in (
        [(250, 690), (960, 690), (860, 850), (340, 850)], [(380, 560), (800, 560), (840, 690), (340, 690)], [(520, 440), (600, 440), (600, 560), (520, 560)])], 1)[..., None]
    windows = draw_mask(side, side, lambda d, s: [d.rectangle([(420 + i * 72) * s, 600 * s, (460 + i * 72) * s, 650 * s], fill=255) for i in range(5)], 1)[..., None]
    ferry = mix(mix(mix(ferry, rgb("#12131f"), hull), rgb("#ffd483"), windows), rgb("#0b2438"), under(np.full(side, 830.0) + 10 * np.cos(np.arange(side) / 45), side)[..., None])

    planet = flat("#f0d9b0")
    a = math.radians(-24)
    u, v = x * math.cos(a) + y * math.sin(a), -x * math.sin(a) + y * math.cos(a)
    band = np.hypot(u / 0.86, v / 0.24)
    hoop = (smooth(1.01, 0.99, band) * smooth(0.70, 0.72, band))[..., None]
    planet = mix(planet, rgb("#1f3f63"), hoop)
    globe = ball(0, 0, 0.5) * np.where((v > 0) & (hoop[..., 0] > 0.5), 0, 1)[..., None]
    planet = mix(planet, rgb("#ff5333") * (1 - 0.22 * smooth(-0.1, 0.5, v)[..., None]), globe)

    tide = mix(flat("#f6c39a"), rgb("#e8583c"), ball(0, -0.12, 0.42))
    for cover, colour in zip(waves, ("#5fa6b0", "#2a6f8a", "#153a5c"), strict=True):
        tide = mix(tide, rgb(colour), cover)

    room = flat("#17141f")
    for size, colour in ((0.82, "#ff4a2a"), (0.60, "#f3d34a"), (0.38, "#58b0b4")):
        room = mix(room, rgb(colour), smooth(0.028, 0.022, np.abs(np.hypot(x / size, y / (size * 0.42)) - 1) * size * 0.55)[..., None])
        turn = size * 5
        room = mix(room, rgb(colour), ball(size * math.cos(turn), size * 0.42 * math.sin(turn), 0.07))
    room = mix(room, rgb(PAPER), ball(0, 0, 0.13))

    moon = mix(flat("#0f1730"), rgb("#f4ead6"), ball(0, 0, 0.62))
    moon = mix(moon, rgb("#0f1730"), ball(0.26, -0.10, 0.56))
    for cx, cy in ((0.55, -0.55), (0.7, 0.2), (-0.72, -0.5), (0.35, 0.72), (0.2, -0.2)):
        moon = mix(moon, rgb("#f4ead6"), ball(cx, cy, 0.018))

    out = []
    for name, picture in (("nightferry", ferry), ("paperplanet", planet), ("tidewatch", tide), ("orbitroom", room), ("farside", moon)):
        out.append(folder / f"{name}.jpg")
        Image.fromarray(to8(picture)).resize((400, 400), Image.Resampling.LANCZOS).save(out[-1], quality=90)
    return out


# ---- All of it. ----

# The slowest first, so the last one to finish does not run alone.
DRAWINGS = {
    "turning_sky.mp4": turning_sky, "wind_writes.mp4": wind_writes, "midnight_lake_360.mp4": midnight_lake_360,
    "green_hour.mp4": green_hour, "last_ferry.mp4": last_ferry, "slack_tide.mp4": slack_tide,
    "lantern_night.mp4": lantern_night, "paper_mountains.mp4": paper_mountains, "lift_shaft.mp4": lift_shaft,
    "lanterns_vr180.mp4": lanterns_vr180, "four_turns.mp4": four_turns, "paper_tide.mp4": paper_tide,
    "five_nights": five_nights, "three_mornings": three_mornings, "avatars": avatars,
    "contour_study.jpg": contour_study, "two_inks.jpg": two_inks, "compass_room.jpg": compass_room,
    "blue_hour.jpg": blue_hour, "harbour_wall.jpg": harbour_wall, "moonrise.jpg": moonrise,
    "inside_the_globe.jpg": inside_the_globe,
}


def draw(name: str, folder: Path) -> float:
    """Draw one file, or one set of files in a folder of its own; the seconds it took."""
    started = time.monotonic()
    done, part = folder / name, folder / f".part-{name}"
    if done.exists():
        return 0.0
    if part.is_dir():
        shutil.rmtree(part)
    if not done.suffix:
        part.mkdir()
    DRAWINGS[name](part)
    part.replace(done)
    return time.monotonic() - started


def draw_all(folder: Path, names=DRAWINGS) -> dict:
    """Start drawing what *folder* does not hold yet; a future for each name."""
    folder.mkdir(parents=True, exist_ok=True)
    # One process per core, each on one thread.
    os.environ.update(OPENBLAS_NUM_THREADS="1", VECLIB_MAXIMUM_THREADS="1")
    pool = ProcessPoolExecutor(os.cpu_count(), mp_context=multiprocessing.get_context("spawn"))
    futures = {name: pool.submit(draw, name, folder) for name in names}
    pool.shutdown(wait=False)
    return futures


def main() -> None:
    folder = Path(sys.argv[1])
    started = time.monotonic()
    for name, future in draw_all(folder, sys.argv[2:] or DRAWINGS).items():
        print(f"{name:24} {future.result():5.1f} s")
    size = sum(path.stat().st_size for path in folder.rglob("*") if path.is_file())
    print(f"{size / 1e6:.1f} MB in {time.monotonic() - started:.0f} s: {folder}")


if __name__ == "__main__":
    main()
