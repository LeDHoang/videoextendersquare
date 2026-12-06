#!/bin/sh
# RunPod GPU benchmark: the fp8 merge on this GPU model, then the 15 s one-pass prompts (job_onepass.sh).
# Started by the pod's own start command; terminates its pod at the end (the results stay on the network volume).
cd /workspace/vrop/run
mkdir -p logs
{ date -u; nvidia-smi --query-gpu=name,memory.total,driver_version --format=csv; free -g | head -2; nproc; } > logs/gpu_info.txt 2>&1
t0=$(date +%s)
[ -f comfy/models/diffusion_models/ltx-2.5-22b-distilled-360vroutpaint-fp8.safetensors ] || sh job_merge.sh > logs/job_merge.txt 2>&1
echo "merge_s $(( $(date +%s) - t0 ))" >> logs/gpu_info.txt
t1=$(date +%s)
sh job_onepass.sh > logs/job_onepass.txt 2>&1
echo "onepass_s $(( $(date +%s) - t1 ))" >> logs/gpu_info.txt
{ date -u; echo GPU_JOB_DONE; } >> logs/gpu_info.txt
sync
curl -sf -X DELETE "https://api.runpod.io/v2/pods/$RUNPOD_POD_ID" -H "Authorization: Bearer $RUNPOD_API_KEY" >> logs/gpu_info.txt 2>&1 \
  || { runpodctl config --apiKey "$RUNPOD_API_KEY" >/dev/null; runpodctl remove pod "$RUNPOD_POD_ID" >> logs/gpu_info.txt 2>&1; }
