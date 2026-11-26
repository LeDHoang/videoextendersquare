# The three picks of the round-2 verdict (docs/vr-outpaint-180-360-next-steps.md): cfastp2s on a 24 GB cap,
# rdt512o256, and rdlite cold + warm. Same job names as the round-2 runs, so compare_runai.py finds the outputs.
B=$(dirname "$(readlink -f "$0")")
PY=$B/venv/bin/python
# The container reports 256 CPUs; without a thread cap the CPU tile blend in the VAE decode stalled for 20+ min
export OMP_NUM_THREADS=16 MKL_NUM_THREADS=16
VROP_VRAM_CAP_GB=24 $PY $B/runner_runai.py C24s cfastp2s
VROP_TIMEOUT_S=1800 $PY $B/runner_runai.py D2b rdt512o256
VROP_TIMEOUT_S=1500 $PY $B/runner_runai.py D3 --warm rdlite rdlite_w
echo JOB_DONE
