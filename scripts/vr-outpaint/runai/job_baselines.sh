# The two baselines (docs/vr-outpaint-180-360-next-steps.md, round 3) on one node:
#   3840²: cfastp2s_gqs, the fast stack (triton backend, cuDNN-first SDPA, GPU glue, SourcePasteSave as a detail
#          transfer with seam_match). cfastp2s_gqs_w cold (frames 1..121), then cfastp2s_gqs warm.
#   2176²: cfastp2s (round 2, sage attention), cold.
# Logs in logs/${JOB}4k, logs/${JOB}2k (JOB default "base"); CAP=N runs both at an N GB VRAM cap.
B=$(dirname "$(readlink -f "$0")")
PY=$B/venv/bin/python
JOB=${JOB:-base}
hostname; nproc
# The container reports 256 CPUs; without a thread cap the CPU tile blend in the VAE decode stalled for 20+ min
export OMP_NUM_THREADS=16 MKL_NUM_THREADS=16 VROP_NODE_TIMES=1 VROP_TIMEOUT_S=2400
[ -n "$CAP" ] && export VROP_VRAM_CAP_GB=$CAP
VROP_COMFY_ARGS=--enable-triton-backend VROP_ATTN=--use-pytorch-cross-attention VROP_SDPA_CUDNN=1 \
  $PY $B/runner_runai.py ${JOB}4k --warm cfastp2s_gqs_w cfastp2s_gqs
$PY $B/runner_runai.py ${JOB}2k cfastp2s
echo JOB_BASELINES_DONE
