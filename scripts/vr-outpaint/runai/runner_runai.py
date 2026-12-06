"""runner.py (scripts/vr-outpaint) for runai: per-job output/temp/user dirs on a shared ComfyUI.

Usage: runner_runai.py JOB [--warm] NAME...
  default  fresh ComfyUI per prompt (cold, as on the pod)
  --warm   one ComfyUI for all prompts, so later prompts reuse the loaded models
Logs per prompt: <NAME>.comfy.log (cold) or JOB.comfy.log (warm), .vram.csv, .ram.csv, .summary.json in logs/JOB/.
.ram.csv: seconds, VmRSS kB, cgroup memory.current, cgroup CPU and memory pressure (some avg10 %), 1-min load average.
VROP_COMFY_ARGS: extra ComfyUI flags (e.g. --enable-triton-backend).
VROP_ATTN: the attention flag (default --use-sage-attention; empty: ComfyUI's SDPA).
"""
import json, os, signal, subprocess, sys, time, urllib.request as u

B = os.path.dirname(os.path.abspath(__file__))
ROOT = f"{B}/comfy"
PY = f"{B}/venv/bin/python"
job, args = sys.argv[1], sys.argv[2:]
warm = "--warm" in args
names = [a for a in args if a != "--warm"]
RES = f"{B}/logs/{job}"
OUTDIR = f"{B}/out/{job}"
URL = "http://127.0.0.1:8189"
CAP = os.environ.get("VROP_VRAM_CAP_GB")  # read by custom_nodes/vrop_fast.py too
TIMEOUT = float(os.environ.get("VROP_TIMEOUT_S", 7200))
os.makedirs(RES, exist_ok=True)


def get(path):
    return json.load(u.urlopen(URL + path, timeout=10))


def cg(name):
    try:
        return int(open(f"/sys/fs/cgroup/{name}").read().split()[0])
    except Exception:
        return None


def psi(name):
    """The cgroup's "some avg10" pressure (% of the last 10 s that a task waited for CPU / memory)."""
    try:
        return float(open(f"/sys/fs/cgroup/{name}.pressure").read().split()[1].split("=")[1])
    except Exception:
        return None


def status_kb(pid, key):
    try:
        for line in open(f"/proc/{pid}/status"):
            if line.startswith(key):
                return int(line.split()[1])
    except Exception:
        return None


def start(logname):
    reserve = []
    if CAP:
        total_gb = int(subprocess.run(["nvidia-smi", "--query-gpu=memory.total", "--format=csv,noheader,nounits"],
                                      capture_output=True, text=True).stdout.split()[0]) / 1024
        reserve = ["--reserve-vram", f"{max(0.0, total_gb - float(CAP)):.1f}"]
    os.makedirs(f"/tmp/comfy-{job}-user", exist_ok=True)
    log = open(f"{RES}/{logname}.comfy.log", "w")
    proc = subprocess.Popen([PY, "main.py", "--listen", "127.0.0.1", "--port", "8189", *os.environ.get("VROP_ATTN", "--use-sage-attention").split(),
                             "--input-directory", f"{B}/input", "--output-directory", OUTDIR,
                             "--temp-directory", f"/tmp/comfy-{job}", "--user-directory", f"/tmp/comfy-{job}-user"] + reserve
                            + os.environ.get("VROP_COMFY_ARGS", "").split(),
                            cwd=ROOT, stdout=log, stderr=subprocess.STDOUT)
    t = time.time()
    for _ in range(600):
        if proc.poll() is not None:
            sys.exit(f"ComfyUI exited with {proc.returncode}, see {RES}/{logname}.comfy.log")
        try:
            get("/object_info/KSamplerSelect"); break
        except Exception:
            time.sleep(1)
    return proc, round(time.time() - t, 1)


def stop(proc):
    proc.send_signal(signal.SIGTERM)
    try:
        proc.wait(30)
    except Exception:
        proc.kill(); proc.wait()


proc = None
if warm:
    proc, boot = start(job)
for name in names:
    prompt = json.load(open(f"{B}/prompts/{name}.json"))
    summ = {"run": name, "job": job, "warm": warm, "vram_cap_gb": float(CAP) if CAP else None}
    if not warm:
        proc, boot = start(name)
    summ["boot_s"] = boot if (not warm or name == names[0]) else 0
    try:
        open("/sys/fs/cgroup/memory.peak", "w").write("0")
        summ["cgroup_peak_reset"] = True
    except Exception as e:
        summ["cgroup_peak_reset"] = repr(e)
    smi = subprocess.Popen(["nvidia-smi", "--query-gpu=timestamp,memory.used,utilization.gpu",
                            "--format=csv,noheader,nounits", "-lms", "1000"],
                           stdout=open(f"{RES}/{name}.vram.csv", "w"))
    rss_log = open(f"{RES}/{name}.ram.csv", "w")
    t0 = time.time()
    req = u.Request(URL + "/prompt", data=json.dumps({"prompt": prompt}).encode(),
                    headers={"Content-Type": "application/json"})
    try:
        pid = json.load(u.urlopen(req))["prompt_id"]
    except u.HTTPError as e:
        summ["submit_error"] = e.read().decode()[:4000]
        pid = None
    hist = None
    while pid and time.time() - t0 < TIMEOUT:
        rss_log.write(f"{time.time()-t0:.1f},{status_kb(proc.pid,'VmRSS:')},{cg('memory.current')},{psi('cpu')},"
                      f"{psi('memory')},{os.getloadavg()[0]:.0f}\n"); rss_log.flush()
        try:
            h = get(f"/history/{pid}")
            if pid in h and h[pid].get("status", {}).get("completed") is not None and \
                    h[pid]["status"].get("status_str") in ("success", "error"):
                hist = h[pid]; break
        except Exception:
            pass
        time.sleep(1)
    summ["wall_s"] = round(time.time() - t0, 1)
    summ["vmhwm_gb"] = round((status_kb(proc.pid, "VmHWM:") or 0) / 1048576, 2)
    summ["cgroup_peak_gb"] = round((cg("memory.peak") or 0) / 1073741824, 2)
    smi.terminate()
    vram = [int(l.split(",")[1]) for l in open(f"{RES}/{name}.vram.csv") if l.count(",") >= 2]
    summ["vram_peak_gb"] = round(max(vram) / 1024, 2) if vram else None
    if hist:
        summ["status"] = hist["status"].get("status_str")
        summ["messages"] = [m for m in hist["status"].get("messages", []) if m[0] == "execution_error"]
        summ["timing"] = [m for m in hist["status"].get("messages", []) if m[0] in ("execution_start", "execution_success")]
        files = []
        for out in hist.get("outputs", {}).values():
            for g in out.get("gifs", []):
                files.append(g.get("fullpath") or os.path.join(OUTDIR, g.get("subfolder", ""), g["filename"]))
        summ["files"] = files
    else:
        summ["status"] = summ.get("status", "timeout_or_submit_error")
        if pid:
            proc.send_signal(signal.SIGUSR1)  # vrop_fast.py: dump all Python stacks to the comfy log
            time.sleep(5)
    if not warm:
        stop(proc)
    json.dump(summ, open(f"{RES}/{name}.summary.json", "w"), indent=1)
    print(json.dumps(summ), flush=True)
if warm:
    stop(proc)
print("RUNNER_DONE", flush=True)
