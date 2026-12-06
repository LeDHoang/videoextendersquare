"""ensure_models(): the model bundle onto local disk before the first job (spec §5.12).

A bundle is bundles/<version>/<gpu_class>/ in the R2 bucket vrop-models: the files under ComfyUI's models dir
(the fp8-merged transformer, the VAEs, te_cache/ with the cached text encode) plus manifest.json:
  {"bundle", "gpu_class", "files": [{"path", "bytes", "sha256"}], "stubs": [{"path", "bytes", "mtime_ns"}]}
stubs: the text encoder as an empty sparse file of the same size and mtime. CachedTextEncode keys its cache on them
(vrop_fast.py) and ComfyUI checks the file name exists, but on a cache hit it never reads the file. They are made in
dest after every load (an mtime may not survive a copy or an image layer), and never in a copy: cache.

Sources, in the order of VROP_MODEL_SOURCES (e.g. "local,copy:/runpod-volume/vrop,r2"):
  local        dest's manifest.json is this bundle and every file has its size: nothing to copy
  copy:<path>  a platform cache holding the same layout as R2 (<path>/bundles/<version>/<gpu_class>/): copied to dest
               and hashed in one pass (never loaded straight off the mount: mmap reads there stalled)
  r2           parallel ranged GETs, then sha256; after it, the bundle is written back to the first writable copy: cache
dest's manifest.json is removed first and written last, so a cut-off copy or download is never taken as complete.
R2 credentials (read-only, this bucket only): VROP_MODELS_R2_ENDPOINT, VROP_MODELS_R2_ACCESS_KEY_ID,
VROP_MODELS_R2_SECRET_ACCESS_KEY; bucket VROP_MODELS_BUCKET (default vrop-models)."""
import hashlib, json, os, shutil, time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

PART_BYTES = 64 << 20  # one ranged GET
THREADS = 16


class ModelLoadError(Exception):
    pass


def prefix(bundle: str, gpu_class: str) -> str:
    return f"bundles/{bundle}/{gpu_class}/"


def bucket() -> str:
    return os.environ.get("VROP_MODELS_BUCKET", "vrop-models")


def _r2_client():
    import boto3
    from botocore.config import Config
    return boto3.client("s3", endpoint_url=os.environ["VROP_MODELS_R2_ENDPOINT"], region_name="auto",
                        aws_access_key_id=os.environ["VROP_MODELS_R2_ACCESS_KEY_ID"],
                        aws_secret_access_key=os.environ["VROP_MODELS_R2_SECRET_ACCESS_KEY"],
                        config=Config(max_pool_connections=THREADS * 2, retries={"max_attempts": 5}))


def _log(msg):
    print(f"[models] {msg}", flush=True)


def _matches(root: Path, bundle: str, gpu_class: str) -> dict | None:
    """root's manifest if it is this bundle and every file and stub is there at its size."""
    try:
        m = json.loads((root / "manifest.json").read_text())
    except (OSError, ValueError):
        return None
    if (m.get("bundle"), m.get("gpu_class")) != (bundle, gpu_class):
        return None
    for f in m["files"]:
        p = root / f["path"]
        if not p.is_file() or p.stat().st_size != f["bytes"]:
            return None
    return m


def _stubs(m: dict, dest: Path) -> None:
    for s in m.get("stubs", []):
        p = dest / s["path"]
        p.parent.mkdir(parents=True, exist_ok=True)
        with open(p, "wb") as f:
            f.truncate(s["bytes"])
        os.utime(p, ns=(s["mtime_ns"], s["mtime_ns"]))
        st = p.stat()
        if (st.st_size, st.st_mtime_ns) != (s["bytes"], s["mtime_ns"]):  # a miss would load a file of zeros
            raise ModelLoadError(f"stub {s['path']}: size/mtime {st.st_size}/{st.st_mtime_ns} kept")


def _copy_hashed(src: Path, dst: Path, sha: str) -> None:
    dst.parent.mkdir(parents=True, exist_ok=True)
    h = hashlib.sha256()
    with open(src, "rb") as i, open(dst, "wb") as o:
        while b := i.read(16 << 20):
            h.update(b)
            o.write(b)
    if h.hexdigest() != sha:
        raise ModelLoadError(f"sha256 mismatch: {src}")


def _copy_tree(m: dict, src: Path, dest: Path) -> None:
    """m's files src -> dest, each hashed as it is copied, manifest.json last."""
    (dest / "manifest.json").unlink(missing_ok=True)
    with ThreadPoolExecutor(THREADS) as ex:
        list(ex.map(lambda f: _copy_hashed(src / f["path"], dest / f["path"], f["sha256"]), m["files"]))
    (dest / "manifest.json").write_text(json.dumps(m, indent=1))


def _from_copy(cache: Path, bundle: str, gpu_class: str, dest: Path) -> dict:
    src = cache / prefix(bundle, gpu_class)
    m = _matches(src, bundle, gpu_class)
    if not m:
        raise ModelLoadError(f"no complete bundle in {src}")
    _copy_tree(m, src, dest)
    return m


def _from_r2(bundle: str, gpu_class: str, dest: Path) -> dict:
    s3, b, pre = _r2_client(), bucket(), prefix(bundle, gpu_class)
    m = json.loads(s3.get_object(Bucket=b, Key=pre + "manifest.json")["Body"].read())
    if (m.get("bundle"), m.get("gpu_class")) != (bundle, gpu_class):
        raise ModelLoadError(f"r2 manifest is {m.get('bundle')}/{m.get('gpu_class')}")
    (dest / "manifest.json").unlink(missing_ok=True)
    parts = []
    for f in m["files"]:
        p = dest / f["path"]
        p.parent.mkdir(parents=True, exist_ok=True)
        with open(p, "wb") as o:
            o.truncate(f["bytes"])
        parts += [(f, a, min(a + PART_BYTES, f["bytes"])) for a in range(0, f["bytes"], PART_BYTES)]

    def get(part):
        f, a, z = part
        body = s3.get_object(Bucket=b, Key=pre + f["path"], Range=f"bytes={a}-{z - 1}")["Body"]
        with open(dest / f["path"], "r+b") as o:
            o.seek(a)
            n = 0
            while c := body.read(8 << 20):
                o.write(c)
                n += len(c)
        if n != z - a:
            raise ModelLoadError(f"short read {f['path']} @{a}: {n} of {z - a} bytes")

    def check(f):
        h = hashlib.sha256()
        with open(dest / f["path"], "rb") as i:
            while c := i.read(16 << 20):
                h.update(c)
        if h.hexdigest() != f["sha256"]:
            raise ModelLoadError(f"sha256 mismatch: r2 {f['path']}")

    with ThreadPoolExecutor(THREADS) as ex:
        list(ex.map(get, parts))
        list(ex.map(check, m["files"]))
    (dest / "manifest.json").write_text(json.dumps(m, indent=1))
    return m


def _write_back(m: dict, dest: Path, caches: list[Path]) -> None:
    for cache in caches:
        target = cache / prefix(m["bundle"], m["gpu_class"])
        if not cache.parent.is_dir():  # the volume is not mounted: never fill the container disk instead
            continue
        try:
            target.mkdir(parents=True, exist_ok=True)
            if not os.access(target, os.W_OK):
                continue
            t = time.time()
            _copy_tree(m, dest, target)
            _log(f"wrote back to {cache} in {time.time() - t:.1f} s")
            return
        except Exception as e:  # a read-only or full cache: the job still runs from dest
            _log(f"write back to {cache} failed: {e!r}")


def ensure_models(bundle: str, gpu_class: str, dest: Path, sources: str) -> dict:
    """The bundle in dest from the first source that has it: {"source", "seconds"}. ModelLoadError when none does."""
    dest = Path(dest)
    dest.mkdir(parents=True, exist_ok=True)
    names = [s.strip() for s in sources.split(",") if s.strip()]
    caches = [Path(s[5:]) for s in names if s.startswith("copy:")]
    errors = []
    for name in names:
        t = time.time()
        try:
            if name == "local":
                m = _matches(dest, bundle, gpu_class)
                if not m:
                    raise ModelLoadError(f"no matching manifest in {dest}")
            elif name.startswith("copy:"):
                m = _from_copy(Path(name[5:]), bundle, gpu_class, dest)
            elif name == "r2":
                m = _from_r2(bundle, gpu_class, dest)
                _write_back(m, dest, caches)
            else:
                raise ModelLoadError(f"unknown source {name}")
            _stubs(m, dest)
        except Exception as e:
            _log(f"{name}: {e!r} after {time.time() - t:.1f} s")
            errors.append(f"{name}: {e}")
            continue
        seconds = round(time.time() - t, 1)
        _log(f"{bundle}/{gpu_class} from {name} in {seconds} s")
        return {"source": name, "seconds": seconds}
    raise ModelLoadError("; ".join(errors) or "no sources")
