"""Draw the demo media for the phone app's simulation: videos with sound, photos, 360° and VR180.

Everything is made here with numpy, Pillow and ffmpeg; nothing is downloaded and nothing costs money. The one
picture not drawn here is the public-domain Earth texture the web app ships
(web/public/assets/earth-natural-4096x2048.LICENSE.md). scripts/dev/experiment_seed_mobile_demo.py uploads the
result; run this file alone to look at it:

  .venv/bin/python scripts/dev/experiment_mobile_demo_media.py mobile/sim-output/media [name ...]
"""
from __future__ import annotations

import math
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
from PIL import Image, ImageDraw, ImageFilter, ImageFont, ImageOps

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


_GRAIN = np.random.default_rng(7).random((2048, 4096, 1), np.float32)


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
