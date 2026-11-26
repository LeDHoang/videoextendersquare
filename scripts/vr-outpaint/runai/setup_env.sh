#!/bin/sh
# One-time setup on NFS for the runai H100 runs: uv + Python 3.12 venv, ComfyUI v0.44.0,
# custom nodes, LTX-2.5 stack + the two IC-LoRAs. HF token read from the repo .env (HF_TOKEN=...).

B=$(dirname "$(readlink -f "$0")")
C=$B/comfy
M=$C/models
export UV_CACHE_DIR=$B/.uvcache UV_PYTHON_INSTALL_DIR=$B/.uvpython HF_HOME=$B/.hf
export HF_TOKEN="$(grep -E "^HF_TOKEN=" $B/../.env | head -1 | cut -d= -f2- | tr -d "\"' \r")" HF_XET_HIGH_PERFORMANCE=1
mkdir -p $B/logs
[ -x $B/.uv/uv ] || curl -LsSf https://astral.sh/uv/install.sh | env UV_INSTALL_DIR=$B/.uv INSTALLER_NO_MODIFY_PATH=1 sh
UV=$B/.uv/uv
[ -d $C ] || git clone -q --branch v0.44.0 --depth 1 https://github.com/comfyanonymous/ComfyUI.git $C
[ -x $B/venv/bin/python ] || $UV venv -p 3.12 $B/venv
PY=$B/venv/bin/python
$UV pip install -p $PY torch==2.8.0 torchvision==0.23.0 torchaudio==2.8.0 --index-url https://download.pytorch.org/whl/cu128
$UV pip install -p $PY -r $C/requirements.txt "huggingface_hub[hf_xet]" sageattention==1.0.6 opencv-python-headless
cd $C/custom_nodes
for r in Burgstall-labs/ComfyUI-VR-Outpaint-Tools Burgstall-labs/ComfyUI-Seamless-Equirectangular Lightricks/ComfyUI-LTXVideo \
         Kosinkadink/ComfyUI-VideoHelperSuite kijai/ComfyUI-KJNodes; do
  d=$(basename $r); [ -d $d ] || git clone -q --depth 1 https://github.com/$r.git
  echo "NODE $d $(git -C $d log -1 --format=%h)"
  [ -f $d/requirements.txt ] && $UV pip install -p $PY -r $d/requirements.txt
done
cp $B/vrop_fast.py $C/custom_nodes/  # GPU composite / upscale nodes, VRAM cap
cp $B/h264veryfast-mp4.json $C/custom_nodes/ComfyUI-VideoHelperSuite/video_formats/  # "fast" encode (no NVENC on H100)
$UV pip install -p $PY 'geocalib @ git+https://github.com/cvg/GeoCalib'
# pin torch back in case a node requirement moved it
$UV pip install -p $PY torch==2.8.0 torchvision==0.23.0 torchaudio==2.8.0 --index-url https://download.pytorch.org/whl/cu128
mkdir -p $M/loras/ltx-2
$PY - <<PYEOF
from huggingface_hub import hf_hub_download
M = "$M"
for repo, d, f in [
    ("Lightricks/LTX-2.5", M, "diffusion_models/ltx-2.5-22b-distilled-transformer-bf16.safetensors"),
    ("Lightricks/LTX-2.5", M, "text_encoders/gemma4-12b-with-proj-ltx-2.5-bf16.safetensors"),
    ("Lightricks/LTX-2.5", M, "vae/ltx-2.5-video-vae-bf16.safetensors"),
    ("Lightricks/LTX-2.5", M, "vae/ltx-2.5-audio-vae-bf16.safetensors"),
    ("Lightricks/LTX-2.5-22b-IC-LoRA-Refine-Details", M + "/loras/ltx-2", "ltx-2.5-22b-ic-lora-refine-details-1.0.safetensors"),
    ("TheBurgstall/VR-360-Outpaint-LTX2.3-IC-LoRA", M + "/loras/ltx-2", "360vroutpaint_v2_step07000.safetensors"),
]:
    print("OK", hf_hub_download(repo, f, local_dir=d), flush=True)
PYEOF
$PY -c "import torch, sageattention; print('torch', torch.__version__, torch.cuda.get_device_name(0))"
ffmpeg -hide_banner -encoders 2>/dev/null | grep -i nvenc || echo "NO NVENC in system ffmpeg"
ls -la $M/diffusion_models $M/text_encoders $M/vae $M/loras/ltx-2
echo SETUP_DONE
