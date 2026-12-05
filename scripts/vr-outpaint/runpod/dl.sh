#!/bin/sh
# Model downloads for the RunPod benchmark volume (setup_env.sh's list minus the unused refine-details LoRA),
# low-memory: plain HTTP instead of hf_xet high-performance (OOM-killed on a 16 GB CPU pod).
cd /workspace/vrop/run
while pgrep -f "[s]etup_env.sh" >/dev/null; do sleep 10; done
export HF_HOME=$PWD/.hf
export HF_TOKEN="$(grep -E '^HF_TOKEN=' ../.env | head -1 | cut -d= -f2- | tr -d "\"' \r")"
M=$PWD/comfy/models
mkdir -p $M/loras/ltx-2
venv/bin/python - <<PYEOF
from huggingface_hub import hf_hub_download
M = "$M"
for repo, d, f in [
    ("TheBurgstall/VR-360-Outpaint-LTX2.3-IC-LoRA", M + "/loras/ltx-2", "360vroutpaint_v2_step07000.safetensors"),
    ("Lightricks/LTX-2.5", M, "vae/ltx-2.5-video-vae-bf16.safetensors"),
    ("Lightricks/LTX-2.5", M, "vae/ltx-2.5-audio-vae-bf16.safetensors"),
    ("Lightricks/LTX-2.5", M, "text_encoders/gemma4-12b-with-proj-ltx-2.5-bf16.safetensors"),
    ("Lightricks/LTX-2.5", M, "diffusion_models/ltx-2.5-22b-distilled-transformer-bf16.safetensors"),
]:
    print("OK", hf_hub_download(repo, f, local_dir=d), flush=True)
PYEOF
ls -la $M/diffusion_models $M/text_encoders $M/vae $M/loras/ltx-2
cd /workspace/vrop/run && venv/bin/python build_runai.py && ls prompts
echo DL_DONE
