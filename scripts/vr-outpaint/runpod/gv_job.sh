#!/bin/sh
# Benchmark run on a pod (any data center) with the global volume vrop-models at /gv: setup on the container disk,
# weights copied from /gv (no HF download, no token), fp8 merge + job_onepass.sh, results copied to
# /gv/vrop/results/<gpu>_<time>, then the pod deletes itself. DRY=1 stops after the setup (CPU-pod check).
G=/gv/vrop; W=${W:-/workspace}  # W: work dir (gpu_job.sh needs /workspace; the dry run uses another)
TAG=$(nvidia-smi --query-gpu=name --format=csv,noheader 2>/dev/null | head -1 | tr ' ' '_')_$(date -u +%m%d%H%M)
R=$G/results/$TAG; mkdir -p $R
exec > $R/gv_job.txt 2>&1
date -u
git clone -q --branch 180videooutpaint --depth 1 https://github.com/LeDHoang/videoextendersquare.git $W/vrop
B=$W/vrop/run; M=$B/comfy/models
mkdir -p $B/input $B/logs
cp $W/vrop/scripts/vr-outpaint/runai/* $G/scripts/gpu_job.sh $B/ && cp $G/input/tron15s.mp4 $B/input/
touch $W/vrop/.env  # setup_env.sh reads HF_TOKEN from it; its download block is cut below
sed '/^\$PY - <<PYEOF/,/^PYEOF/d' $B/setup_env.sh > $B/setup_nodl.sh && sh $B/setup_nodl.sh
mkdir -p $M/diffusion_models $M/text_encoders $M/vae $M/loras/ltx-2
for f in diffusion_models/ltx-2.5-22b-distilled-transformer-bf16.safetensors \
         text_encoders/gemma4-12b-with-proj-ltx-2.5-bf16.safetensors vae/ltx-2.5-video-vae-bf16.safetensors \
         vae/ltx-2.5-audio-vae-bf16.safetensors loras/ltx-2/360vroutpaint_v2_step07000.safetensors; do
  cp $G/models/$f $M/$f &  # copy, not link: mmap reads straight off the global volume stall (~0 MB/s)
done
wait
ls -laL $M/diffusion_models $M/text_encoders $M/vae $M/loras/ltx-2
cd $B && venv/bin/python build_runai.py && ls prompts
date -u; echo SETUP_DONE
[ -n "$DRY" ] && exit 0
sed '/api.runpod.io/,$d' gpu_job.sh > gpu_job_nodel.sh && sh gpu_job_nodel.sh
cp -r logs out $R/; date -u; echo GV_JOB_DONE; sync
curl -sf -X DELETE "https://api.runpod.io/v2/pods/$RUNPOD_POD_ID" -H "Authorization: Bearer $RUNPOD_API_KEY" \
  || { runpodctl config --apiKey "$RUNPOD_API_KEY" >/dev/null; runpodctl remove pod "$RUNPOD_POD_ID"; }
