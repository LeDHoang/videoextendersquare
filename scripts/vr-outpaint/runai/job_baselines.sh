# The baselines (docs/vr-outpaint-180-360-next-steps.md, round 16) in one ComfyUI: gqf8ms2 cold (frames 0..120, 3840²),
# gqf8ms2_w warm (frames 1..121, 3840²), then gqf8ms2_2k_w (the 2176² output of gqf8ms2_w: it reuses its latents, so only
# the output node runs). Build the prompts first (build_runai.py; V=ig: build_runai.py igreel.mp4 _ig).
# Logs in logs/$JOB$V, videos in out/$JOB$V (JOB default "base"). CAP=N: an N GB VRAM cap (not validated for this graph).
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
[ -n "$CAP" ] && export VROP_VRAM_CAP_GB=$CAP
drop; $PY $B/runner_runai.py $JOB$V --warm gqf8ms2$V gqf8ms2_w$V gqf8ms2_2k_w$V
echo JOB_BASELINES_DONE
