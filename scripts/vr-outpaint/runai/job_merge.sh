# The baseline's transformer, once: LTX-2.5 with the 360vroutpaint IC-LoRA merged in, in the dtypes UNETLoader's
# fp8_e4m3fn_fast holds it in (fp8merge.py, 21 GB). A 1-GPU job on the GPU model that runs the baseline: the stochastic
# rounding's random bits depend on it. Never publish the file (the LoRA's licence is non-commercial).
B=$(dirname "$(readlink -f "$0")")
M=$B/comfy/models
F=$M/diffusion_models/ltx-2.5-22b-distilled-360vroutpaint-fp8
nproc; free -g | head -n 2
# a full volume or quota leaves zero-filled holes instead of an error (fp8merge.py then fails its last check)
[ "$(df --output=avail -B1G $M | tail -n 1)" -ge 30 ] || { echo "under 30 GB free for the merge"; exit 1; }
cd $B/comfy && $B/venv/bin/python $B/fp8merge.py $M/diffusion_models/ltx-2.5-22b-distilled-transformer-bf16.safetensors \
  $M/loras/ltx-2/360vroutpaint_v2_step07000.safetensors $F.part && mv $F.part $F.safetensors
ls -l $M/diffusion_models
echo JOB_MERGE_DONE
