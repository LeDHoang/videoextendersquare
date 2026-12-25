# Extend+ worker

The code that runs on the rented GPU for Extend+ (spec: `docs/superpowers/specs/2026-12-06-extend-plus-design.md`, sections 5.4, 5.5 and 5.12). It takes one contract v1 JSON job and returns one JSON report. Files move over presigned URLs. The worker never holds R2 keys for user data.

| file | what |
|---|---|
| `handler.py` | `run_job(job)`: download, normalise (trim, 24 fps CFR, long side at most 1280 px), render `h1536s2_15s_2k` then `h1536s2_15s` in one warm ComfyUI (the second reuses the first's latents), mux the source audio back, encode the 2048² H.264 preview and the JPEG poster, then PUT poster, preview and master (master last). It never raises. CLI: `handler.py job.json` |
| `media.py` | The ffmpeg steps, `frames_for`, PUT with 3 tries |
| `models.py` | `ensure_models()`: the model bundle from `local`, `copy:<path>` or `r2` |
| `publish_bundle.py` | Builds and uploads one bundle on a GPU pod of that class |
| `runpod_shim.py` | RunPod Serverless entry (the image's default command) |
| `http_shim.py` | Dedicated box: `POST /run` with `Authorization: Bearer $VROP_HTTP_TOKEN` |
| `Dockerfile` | The image: ComfyUI v0.44.0, node packs and venv as `runai/setup_env.sh`, no weights unless `--build-arg BUNDLE=<version>/<gpu_class>` |

## Frames and errors

- Frames: `min(361, 8 * ((floor(trim_duration * 24) - 1) // 8) + 1)`, and never more than the trimmed source holds (rounded down to 8k + 1). A 15 s trim gives 353 frames (14.71 s). The audio is cut to `frames / 24` s.
- Error codes: `SOURCE_UNREADABLE` and `SOURCE_TOO_LONG` (trim over 15 s) are not retryable. `MODEL_LOAD` (no bundle source worked, or ComfyUI did not start), `OOM` and `UPLOAD_FAILED` are retryable. `RENDER_FAILED`, `ENCODE_FAILED` and `DEADLINE` (`deadline_s` passed, checked between steps and while rendering) are not retryable.
- `timings`: `download`, `normalise`, `model_source` and `model_load` (the first job of a process; later jobs report `warm` and 0), `render`, `encode`, `upload`, `total`.
- A presigned URL never appears in a log line or in `detail` (query strings are redacted).

## Environment

| variable | what |
|---|---|
| `VROP_BUNDLE`, `VROP_GPU_CLASS` | The bundle version and GPU class (`h100`, `pro6000`, `l40s`). An image built with `--build-arg BUNDLE=...` sets both; any other needs them at run time |
| `VROP_MODEL_SOURCES` | Source order, see below. Image default `local,r2` |
| `VROP_MODELS_R2_ENDPOINT`, `VROP_MODELS_R2_ACCESS_KEY_ID`, `VROP_MODELS_R2_SECRET_ACCESS_KEY` | The read-only token for the `vrop-models` bucket only (a platform secret) |
| `VROP_MODELS_BUCKET` | Default `vrop-models` |
| `VROP_WORKER_VERSION` | The image digest, reported as `worker_version` |
| `VROP_RUN`, `VROP_MODELS_DIR` | The run folder (default `/opt/vrop/run`) and the models dir (default `<run>/comfy/models`) |

ComfyUI runs with `job_onepass.sh`'s settings (PyTorch attention, the Triton backend, `--cache-ram 10 100000`, `VROP_TE_CACHE=<models>/te_cache`). Any of them can be overridden by the environment.

## Model bundle

The bundle is `bundles/<version>/<gpu_class>/` in the private R2 bucket `vrop-models`. It holds the fp8-merged transformer, the video and audio VAEs, `te_cache/` (the cached text encode) and `manifest.json` (sizes, sha256). The 12B text encoder is not in it. The manifest's `stubs` entry recreates it as an empty sparse file with the original size and mtime, because `CachedTextEncode` keys its cache on them and ComfyUI checks that the file name exists.

`ensure_models` tries each source in turn:
- `local`: the manifest in the models dir must match.
- `copy:<path>`: copies `<path>/bundles/<version>/<gpu_class>/` to local disk and hashes it on the way.
- `r2`: parallel ranged GETs, then sha256.

`manifest.json` is written last. After an `r2` fallback, the bundle is written back to the first writable `copy:` path, so the first worker seeds the volume.

| platform | `VROP_MODEL_SOURCES` |
|---|---|
| RunPod Serverless (network volume at `/runpod-volume`) | `local,copy:/runpod-volume/vrop,r2` |
| Vast Serverless | `local,r2` |
| Dedicated box | `local,r2` |
| Modal / Cerebrium / others | `local,copy:<their mount>,r2` |

Publish a bundle on a GPU pod of the class. First run `runai/setup_env.sh` in the run folder, with the bf16 sources in `comfy/models` (`runpod/dl.sh`'s list). Then:

```sh
VROP_MODELS_R2_ENDPOINT=... VROP_MODELS_R2_ACCESS_KEY_ID=... VROP_MODELS_R2_SECRET_ACCESS_KEY=... \
  run/venv/bin/python scripts/vr-outpaint/worker/publish_bundle.py --gpu-class h100 --bundle 2026-12-06 --run "$PWD/run"
```

The token must be able to write; the workers' token is read-only. The script does four things in order:
1. It runs the fp8 merge if the merged file is missing.
2. It renders a 1 s test clip, which caches the text encode.
3. It writes the manifest.
4. It uploads the files, with the manifest last.

It refuses to overwrite a published bundle.

## Run the CLI on a pod

In the image (or a run folder set up as above):

```sh
export VROP_BUNDLE=2026-12-06 VROP_GPU_CLASS=h100 VROP_MODEL_SOURCES=local,copy:/runpod-volume/vrop,r2
export VROP_MODELS_R2_ENDPOINT=... VROP_MODELS_R2_ACCESS_KEY_ID=... VROP_MODELS_R2_SECRET_ACCESS_KEY=...
cat > job.json <<'EOF'
{"contract": 1, "job_id": "test0001", "preset": "speed_4k",
 "source": {"url": "file:///workspace/in/clip.mp4", "trim_start": 0.0, "trim_duration": 15.0},
 "outputs": {"master": {"put_url": "file:///workspace/out/master.mp4", "content_type": "video/mp4"},
             "preview": {"put_url": "file:///workspace/out/preview.mp4", "content_type": "video/mp4"},
             "poster": {"put_url": "file:///workspace/out/poster.jpg", "content_type": "image/jpeg"}},
 "deadline_s": 1800}
EOF
/opt/vrop/run/venv/bin/python handler.py job.json
```

Presigned R2 URLs work in the same fields. The model bundle loads on the first job (`timings.model_source`).
