# The 15 s clip in one pass (docs/vr-outpaint-180-360-next-steps.md, round 24): frames 0..360 through both stages, so
# stage 1 makes one world for the whole clip (5 s chunks each invent their own: hard cuts at the joins). h1536s2_15s_2k
# (2176²), h1536s2_15s (3840², it reuses its latents, so only the output node runs), then the quality h2176s2_15s_2k.
# Needs an 80 GB-class GPU (54-57 GiB peak; a 20 GB cap runs out of memory in stage 2). Build the prompts first
# (build_runai.py). Logs in logs/$JOB, videos in out/$JOB (JOB default "onepass").
B=$(dirname "$(readlink -f "$0")")
PY=$B/venv/bin/python
JOB=${JOB:-onepass}
hostname; nproc
# the settings of job_baselines.sh; a 15 s prompt takes 6-8 min, so a longer prompt timeout
export OMP_NUM_THREADS=16 MKL_NUM_THREADS=16 VROP_NODE_TIMES=1 VROP_TIMEOUT_S=5400 VROP_NA3D_TILE=1 \
  VROP_COMFY_ARGS="--enable-triton-backend --cache-ram 10 100000" VROP_ATTN=--use-pytorch-cross-attention VROP_SDPA_CUDNN=1
export VROP_TE_CACHE=${VROP_TE_CACHE:-$B/te_cache}
[ -n "$CAP" ] && export VROP_VRAM_CAP_GB=$CAP
$PY $B/runner_runai.py $JOB --warm h1536s2_15s_2k h1536s2_15s h2176s2_15s_2k
echo JOB_ONEPASS_DONE
