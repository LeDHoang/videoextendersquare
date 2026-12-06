"""The worker's ffmpeg steps and file transfers (contract v1, spec §5.4): normalise the source, mux its audio back
into the renders (SourcePasteSave pipes raw frames into ffmpeg, so they have none), the 2048² preview, the poster,
and the PUTs to presigned URLs. Presigned URLs never reach a log or an error message (redact)."""
import hashlib, json, math, re, shutil, subprocess, time, urllib.request as u
from pathlib import Path

FPS = 24
MAX_FRAMES = 361  # the model's limit: 8k + 1 frames, 15.04 s
MAX_SIDE = 1280  # the source's long side going into the model (the 15 s tron clip was 1280 x 720)
RETRY_DELAY = 2.0  # seconds before the 2nd PUT try, twice that before the 3rd


class UploadFailed(Exception):
    pass


def redact(text: str) -> str:
    """Drops the query string (the signature) of any URL in text."""
    return re.sub(r"(\w+://[^\s?'\"]*)\?[^\s'\"]*", r"\1?<redacted>", str(text))


def frames_for(trim_duration: float) -> int:
    return min(MAX_FRAMES, 8 * ((math.floor(trim_duration * FPS) - 1) // 8) + 1)


def _ff(*args):
    p = subprocess.run(["ffmpeg", "-v", "error", "-nostdin", "-y", *map(str, args)], capture_output=True, text=True)
    if p.returncode:
        raise RuntimeError(f"ffmpeg exited with {p.returncode}: {redact(p.stderr.strip()[-500:])}")


def probe(path: Path) -> dict:
    """{width, height, frames, codec, audio, duration} of path's first video stream (frames: packets counted)."""
    out = subprocess.run(["ffprobe", "-v", "error", "-count_packets", "-show_streams", "-show_format", "-of", "json",
                          str(path)], capture_output=True, text=True)
    if out.returncode:
        raise RuntimeError(f"ffprobe exited with {out.returncode}: {out.stderr.strip()[-300:]}")
    info = json.loads(out.stdout)
    video = [s for s in info.get("streams", []) if s["codec_type"] == "video"]
    if not video:
        raise RuntimeError("no video stream")
    v = video[0]
    return {"width": v["width"], "height": v["height"], "frames": int(v.get("nb_read_packets") or 0),
            "codec": v["codec_name"], "audio": any(s["codec_type"] == "audio" for s in info["streams"]),
            "duration": float(info.get("format", {}).get("duration") or 0)}


def normalise(src: Path, dst: Path, trim_start: float, trim_duration: float) -> int:
    """The trim at 24 fps CFR, long side at most MAX_SIDE, no audio; returns its frame count."""
    scale = (f"scale='if(gte(iw,ih),trunc(min({MAX_SIDE},iw)/2)*2,-2)':'if(gte(iw,ih),-2,trunc(min({MAX_SIDE},ih)/2)*2)'"
             ":flags=lanczos")
    _ff("-ss", trim_start, "-i", src, "-t", trim_duration, "-vf", f"fps={FPS},{scale}", "-an",
        "-c:v", "libx264", "-preset", "veryfast", "-crf", 12, "-pix_fmt", "yuv420p", dst)
    return probe(dst)["frames"]


def mux_audio(video: Path, source: Path, trim_start: float, duration: float, dst: Path) -> bool:
    """video with source's audio from trim_start for duration (AAC), the video stream copied. A source with no audio:
    returns False and dst is a copy of video."""
    if not probe(source)["audio"]:
        shutil.copyfile(video, dst)
        return False
    tag = ["-tag:v", "hvc1"] if probe(video)["codec"] == "hevc" else []  # stream copy alone may drop the hvc1 tag
    _ff("-i", video, "-ss", trim_start, "-t", duration, "-i", source, "-map", "0:v:0", "-map", "1:a:0",
        "-c:v", "copy", *tag, "-c:a", "aac", "-b:a", "192k", "-t", duration, "-movflags", "+faststart", dst)
    return True


def encode_preview(src_2k: Path, dst: Path) -> None:
    """2048² H.264 (the headset copy's size; decodes everywhere) from the 2176² output, no audio."""
    _ff("-i", src_2k, "-vf", "scale=2048:2048:flags=lanczos", "-an", "-c:v", "libx264", "-preset", "fast", "-crf", 18,
        "-pix_fmt", "yuv420p", "-movflags", "+faststart", dst)


def encode_poster(src: Path, dst: Path) -> None:
    """A JPEG of src's middle frame."""
    _ff("-ss", probe(src)["duration"] / 2, "-i", src, "-frames:v", 1, "-q:v", 3, dst)


def sha256(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while b := f.read(8 << 20):
            h.update(b)
    return h.hexdigest()


def download(url: str, dst: Path) -> None:
    """GET url (http(s) or file://, the CLI test mode) to dst."""
    with u.urlopen(url, timeout=60) as r, open(dst, "wb") as f:
        shutil.copyfileobj(r, f, 8 << 20)


def put_file(url: str, path: Path, content_type: str) -> None:
    """PUT path to url (a file:// url copies it), 3 tries, then UploadFailed."""
    err = None
    for attempt in range(3):
        if attempt:
            time.sleep(RETRY_DELAY * attempt)
        try:
            if url.startswith("file://"):
                shutil.copyfile(path, u.url2pathname(url.removeprefix("file://").split("?")[0]))
                return
            with open(path, "rb") as f:
                req = u.Request(url, data=f, method="PUT", headers={
                    "Content-Type": content_type, "Content-Length": str(path.stat().st_size)})
                with u.urlopen(req, timeout=600) as r:
                    r.read()
            return
        except Exception as e:
            err = e
    raise UploadFailed(f"{path.name}: {redact(err)}")
