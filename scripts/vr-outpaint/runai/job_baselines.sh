# The baselines (docs/vr-outpaint-180-360-next-steps.md, rounds 19-21) in one ComfyUI: h2176s2 cold (frames 0..120,
# 3840², it also fills the text cache), the quality baseline h2176s2_w (frames 1..121, 3840²) and its 2176² output
# h2176s2_2k_w (it reuses its latents, so only the output node runs), then the speed baseline h1536s2_w / h1536s2_2k_w.
# Build the prompts first (build_runai.py; V=ig: build_runai.py igreel.mp4 _ig).
# Logs in logs/$JOB$V, videos in out/$JOB$V (JOB default "base"). CAP=N: an N GB VRAM cap (32 fits, 24 does not).
B=$(dirname "$(readlink -f "$0")")
PY=$B/venv/bin/python
M=$B/comfy/models
JOB=${JOB:-base}
V=${V:+_$V}
# the model files out of the page cache, so the cold start reads them from storage as a fresh node would
drop() {
  $PY -c 'import os, sys
for f in sys.argv[1:]:
    fd = os.open(f, os.O_RDONLY); os.posix_fadvise(fd, 0, 0, os.POSIX_FADV_DONTNEED); os.close(fd)' \
    $M/diffusion_models/*.safetensors $M/text_encoders/*.safetensors $M/loras/ltx-2/*.safetensors $M/vae/*.safetensors
}
hostname; nproc
# The container reports 256 CPUs; without a thread cap the CPU tile blend in the VAE decode stalled for 20+ min.
# --cache-ram 10 100000: ComfyUI's RAM-pressure cache with an inactive target it never reaches, so after each node it
# drops every cached output the running prompt does not use (the 60 GiB RAM peak was measured with it).
# VROP_NA3D_TILE=1: vrop_fast.py's tiled Triton na3d in the VAE decoder (needs --enable-triton-backend).
export OMP_NUM_THREADS=16 MKL_NUM_THREADS=16 VROP_NODE_TIMES=1 VROP_TIMEOUT_S=2400 VROP_NA3D_TILE=1 \
  VROP_COMFY_ARGS="--enable-triton-backend --cache-ram 10 100000" VROP_ATTN=--use-pytorch-cross-attention VROP_SDPA_CUDNN=1
# the text conditioning cache (CachedTextEncode): after the first run the text encoder is never loaded
export VROP_TE_CACHE=${VROP_TE_CACHE:-$B/te_cache}
[ -n "$CAP" ] && export VROP_VRAM_CAP_GB=$CAP
drop; $PY $B/runner_runai.py $JOB$V --warm h2176s2$V h2176s2_w$V h2176s2_2k_w$V h1536s2_w$V h1536s2_2k_w$V
echo JOB_BASELINES_DONE
