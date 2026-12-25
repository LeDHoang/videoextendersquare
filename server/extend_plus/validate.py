"""Checks an Extend+ attempt's outputs in the private GPU bucket before anything is delivered or charged,
and how much video a source really holds before anything is priced."""
from __future__ import annotations

import json
import subprocess

from server import media_store

FPS = 24
DURATION_TOLERANCE_S = 0.2
# The worker renders min(frames, the trimmed source's frames rounded to 8k + 1): one step under at most.
FRAME_STEP = 8
MAX_BYTES = 300 * 1024 * 1024
# name -> (side in pixels, codec, codec tag or None)
VIDEOS = {"master.mp4": (3840, "hevc", "hvc1"), "preview.mp4": (2048, "h264", None)}
POSTER = "poster.jpg"


def _probe(url: str) -> dict:
    """ffprobe's JSON for *url*. Errors carry no URL: the presigned query is a credential."""
    cmd = ["ffprobe", "-v", "error", "-show_entries",
           "stream=codec_type,codec_name,codec_tag_string,width,height,duration:format=duration",
           "-of", "json", url]
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=60)
    except (OSError, subprocess.SubprocessError):
        raise RuntimeError("ffprobe did not run") from None
    if proc.returncode != 0:
        raise RuntimeError(f"ffprobe exited with {proc.returncode}") from None
    try:
        return json.loads(proc.stdout)
    except ValueError:
        raise RuntimeError("ffprobe printed no JSON") from None


def playable_seconds(path: str) -> float | None:
    """The length of the video frames the file at *path* holds, or None when it cannot be read. A file cut
    short still names its full length in its header; reading the packets (no decode) finds the real end."""
    cmd = ["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "packet=pts_time,duration_time",
           "-of", "csv=p=0", path]
    try:
        # The exit code says nothing here: ffprobe prints the packets it could read.
        lines = subprocess.run(cmd, capture_output=True, text=True, timeout=60).stdout.splitlines()
    except (OSError, subprocess.SubprocessError):
        return None
    starts, ends = [], []
    for line in lines:
        fields = line.split(",")
        try:
            start = float(fields[0])
        except ValueError:  # no timestamp on this packet
            continue
        starts.append(start)
        try:
            ends.append(start + float(fields[1]))
        except (IndexError, ValueError):
            ends.append(start)
    return max(ends) - min(starts) if starts else None


def _streams(bucket: str, key: str, ttl_s: int) -> tuple[dict | None, bool, float | None]:
    """(first video stream, has an audio stream, duration) of one object."""
    info = _probe(media_store.presign_get(bucket, key, ttl_s))
    streams = info.get("streams") or []
    video = next((s for s in streams if s.get("codec_type") == "video"), None)
    audio = any(s.get("codec_type") == "audio" for s in streams)
    raw = (video or {}).get("duration") or (info.get("format") or {}).get("duration")
    try:
        duration = float(raw)
    except (TypeError, ValueError):
        duration = None
    return video, audio, duration


def check_outputs(bucket: str, prefix: str, *, frames: int, source_has_audio: bool,
                  ttl_s: int = 600) -> tuple[bool, str | None]:
    """(True, None) when master, preview and poster under *prefix* are what the contract promises. Raises
    RuntimeError when ffprobe could not read a file: that says nothing about the render."""
    for name in (*VIDEOS, POSTER):
        size = media_store.head(bucket, prefix + name)
        if not size:
            return False, f"{name} missing or empty"
        if size > MAX_BYTES:
            return False, f"{name} is {size} bytes, over the limit"
    expected = frames / FPS
    shortest = max(1, frames - FRAME_STEP) / FPS
    for name, (side, codec, tag) in VIDEOS.items():
        video, audio, duration = _streams(bucket, prefix + name, ttl_s)
        if video is None:
            return False, f"{name} has no video stream"
        if video.get("codec_name") != codec or (tag and video.get("codec_tag_string") != tag):
            return False, f"{name} codec {video.get('codec_name')}/{video.get('codec_tag_string')}, expected {codec}"
        if (video.get("width"), video.get("height")) != (side, side):
            return False, f"{name} is {video.get('width')}x{video.get('height')}, expected {side}x{side}"
        if duration is None or not shortest - DURATION_TOLERANCE_S <= duration <= expected + DURATION_TOLERANCE_S:
            return False, f"{name} duration {duration} s, expected {expected:.3f} s"
        if audio != source_has_audio:
            return False, f"{name} audio {'present' if audio else 'missing'}, source audio {source_has_audio}"
    video, _, _ = _streams(bucket, prefix + POSTER, ttl_s)
    if video is None or video.get("codec_name") != "mjpeg":
        return False, f"{POSTER} is not a JPEG"
    return True, None
