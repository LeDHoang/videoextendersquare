# syntax=docker/dockerfile:1.10
# The Extend+ worker image (spec §5.5): code only, the model bundle comes from ensure_models() at the first job.
# Build from scripts/vr-outpaint (the context), see worker/README.md:
#   docker build -f worker/Dockerfile -t vrop-worker scripts/vr-outpaint
# A fat image with one bundle baked in (R2 creds as BuildKit secrets, never as ARG or ENV):
#   docker build -f worker/Dockerfile --build-arg BUNDLE=<version>/<gpu_class> \
#     --secret id=VROP_MODELS_R2_ENDPOINT,env=VROP_MODELS_R2_ENDPOINT \
#     --secret id=VROP_MODELS_R2_ACCESS_KEY_ID,env=VROP_MODELS_R2_ACCESS_KEY_ID \
#     --secret id=VROP_MODELS_R2_SECRET_ACCESS_KEY,env=VROP_MODELS_R2_SECRET_ACCESS_KEY -t vrop-worker:<version> scripts/vr-outpaint
FROM nvidia/cuda:12.8.1-runtime-ubuntu24.04

ENV DEBIAN_FRONTEND=noninteractive PYTHONUNBUFFERED=1
# build-essential: triton (--enable-triton-backend) compiles its launcher at run time
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl git ffmpeg build-essential \
    && rm -rf /var/lib/apt/lists/*

# runai/setup_env.sh as on the pods (ComfyUI v0.44.0, the node packs, the venv), without its model download block
# (as runpod/gv_job.sh runs it): the run folder /opt/vrop/run sits next to scripts/, where build_runai.py looks
COPY runai /opt/vrop/scripts/vr-outpaint/runai
COPY ltx25 /opt/vrop/scripts/vr-outpaint/ltx25
RUN B=/opt/vrop/run && mkdir -p $B/input && cp /opt/vrop/scripts/vr-outpaint/runai/* $B/ && touch /opt/vrop/.env \
    && sed '/^\$PY - <<PYEOF/,/^PYEOF/d' $B/setup_env.sh > $B/setup_nodl.sh && sh $B/setup_nodl.sh \
    && $B/.uv/uv pip install -p $B/venv/bin/python boto3 runpod \
    && $B/venv/bin/python -c "from geocalib import GeoCalib; GeoCalib(weights='pinhole')" \
    && rm -rf $B/.uvcache /opt/vrop/.env

COPY worker /opt/vrop/scripts/vr-outpaint/worker
ENV VROP_RUN=/opt/vrop/run VROP_MODEL_SOURCES=local,r2
WORKDIR /opt/vrop/scripts/vr-outpaint/worker

# the text-encoder stubs are removed again: ensure_models remakes them at start (a layer keeps neither the sparse file
# nor, maybe, its nanosecond mtime)
ARG BUNDLE=
RUN --mount=type=secret,id=VROP_MODELS_R2_ENDPOINT,env=VROP_MODELS_R2_ENDPOINT \
    --mount=type=secret,id=VROP_MODELS_R2_ACCESS_KEY_ID,env=VROP_MODELS_R2_ACCESS_KEY_ID \
    --mount=type=secret,id=VROP_MODELS_R2_SECRET_ACCESS_KEY,env=VROP_MODELS_R2_SECRET_ACCESS_KEY \
    if [ -n "$BUNDLE" ]; then /opt/vrop/run/venv/bin/python -c \
      "import json, sys, models; from pathlib import Path; b, g = sys.argv[1].split('/'); d = Path('/opt/vrop/run/comfy/models'); \
print(models.ensure_models(b, g, d, 'r2')); \
[(d / s['path']).unlink() for s in json.loads((d / 'manifest.json').read_text()).get('stubs', [])]" \
      "$BUNDLE"; fi
# handler.py reads the bundle from these. A baked image needs no -e; without BUNDLE set both when the image runs.
ENV VROP_BUNDLE=${BUNDLE%%/*} VROP_GPU_CLASS=${BUNDLE##*/}

CMD ["/opt/vrop/run/venv/bin/python", "runpod_shim.py"]
