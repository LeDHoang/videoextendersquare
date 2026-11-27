"""Quality comparison of the runai runs against the reference c comp (b25_s2comp_00001.mp4, repo root).

Same methods as the doc, on the composite outputs (5 s, 121 frames):
  1. ltx25/compare_quality.py: every output scaled to 3840² (lanczos); detail = mean |Laplacian| and
     flicker = mean |f61 - f60|, split into source / outpaint. The source mask is the geometric footage
     rect (as in metrics_geo*.py) instead of the b25L0 control, which was not rerun.
  2. abc/qa/metrics_geo15.py: five 90° headset views at 960², generated-region sharpness (Laplacian var),
     flow-warped temporal error, seam ΔE across the footage border.
  3. New: PSNR / SSIM against the reference, at 2176², every 4th frame, whole frame and outpaint only.
Writes compare/metrics.json, crops_f060.jpg, full_f060.jpg, views_f060.jpg.
Usage: venv/bin/python compare_runai.py [LABEL...]  (labels: only those runs, merged into metrics.json, jpgs as *_sel.jpg)
"""
import json, os, subprocess, sys
import cv2, numpy as np

B = os.path.dirname(os.path.abspath(__file__))
CMP = f"{B}/compare"
os.makedirs(f"{CMP}/views", exist_ok=True)
REF = f"{B}/../b25_s2comp_00001.mp4"
RUNS = [
    ("c ref (RTX PRO 6000)", REF),
    ("c rerun H100", f"{B}/out/A/b25_s2comp_00001.mp4"),
    ("c fast", f"{B}/out/B1/cfast_s2comp_00001.mp4"),
    ("c fast+ fp8", f"{B}/out/B2/cfastp_s2comp_00001.mp4"),
    ("refine-details fast", f"{B}/out/B3/rdfast_s2comp_00001.mp4"),
    ("d fast 3840", f"{B}/out/A2/dfast_comp_00001.mp4"),
    # round 2 (the VRAM-capped runs repeat these graphs, checked for identity separately)
    ("c fast2 (GPU up)", f"{B}/out/C1/cfast2_s2comp_00001.mp4"),
    ("c fast2+ fp8", f"{B}/out/C2/cfastp2_s2comp_00001.mp4"),
    ("c fast2+ fp8 512 tiles", f"{B}/out/C24s/cfastp2s_s2comp_00001.mp4"),
    ("rd untiled guide", f"{B}/out/D1/rdnt_s2comp_00001.mp4"),
    ("rd 512-256 guide", f"{B}/out/D2b/rdt512o256_s2comp_00001.mp4"),
    ("rdlite", f"{B}/out/D3/rdlite_s2comp_00001.mp4"),
    ("dlite 3840", f"{B}/out/D4/dlite_comp_00001.mp4"),
    # round 3 (cold runs only; the _w runs start at frame 1 and are for timing)
    ("cfastp2s rerun", f"{B}/out/T1a/cfastp2s_s2comp_00001.mp4"),
    ("cfastp2s GPU glue", f"{B}/out/T1a/cfastp2s_g_s2comp_00001.mp4"),
    ("cfastp2s anchored", f"{B}/out/T1a/cfastp2s_ga_s2comp_00001.mp4"),
    ("cfastp2s 3840 paste", f"{B}/out/T1a4k/c4k_comp_00001.mp4"),
    ("cfastp2s triton", f"{B}/out/T1b/cfastp2s_s2comp_00001.mp4"),
    ("g encode fix", f"{B}/out/T1c/cfastp2s_g_s2comp_00001.mp4"),
    ("g triton+enc fix", f"{B}/out/T1d/cfastp2s_g_s2comp_00001.mp4"),
    ("g VAE triton", f"{B}/out/T1e/cfastp2s_g_s2comp_00001.mp4"),
    ("fast stack 3840 paste", f"{B}/out/T1f/cfastp2s_gp_comp_00001.mp4"),
    ("fast stack 3-step 3840", f"{B}/out/T1f/cfastp2s_g3p_comp_00001.mp4"),
    # SourcePasteSave run offline on "g VAE triton" (paste_feather_px 12, and 21 = 12 x 3840/2176)
    ("g VAE triton paste f12", f"{B}/out/P1/pf12_comp_00001.mp4"),
    ("g VAE triton paste f21", f"{B}/out/P1/pf21_comp_00001.mp4"),
    ("g VAE triton detail paste", f"{B}/out/P2/pf12_comp_00001.mp4"),  # SourcePasteSave as a detail transfer
    ("g VAE triton detail paste seam fix", f"{B}/out/P3/p2seam_comp_00001.mp4"),  # + border colour harmonization
    ("g VAE triton detail paste seam fix t9", f"{B}/out/P3/p2seamt_comp_00001.mp4"),  # offsets averaged over 9 frames
    ("g VAE triton detail paste seam gain", f"{B}/out/P3/p2seamg_comp_00001.mp4"),  # log gain instead of an offset (it tints dark content)
    ("g VAE triton detail paste re-encode", f"{B}/out/P3/p2reenc_comp_00001.mp4"),  # control: seamfix.py with no correction
    ("fast stack detail paste", f"{B}/out/T1g/cfastp2s_gq_comp_00001.mp4"),
    ("fast stack detail paste seam fix t9", f"{B}/out/P3/gqseamt_comp_00001.mp4"),
    ("fast stack detail paste seam gain", f"{B}/out/P3/gqseamg_comp_00001.mp4"),  # multiplicative, no tint on dark content
    ("fast stack seam gain 0.7 f320", f"{B}/out/P3/gqg07f320_comp_00001.mp4"),
    ("fast stack seam gain2", f"{B}/out/P3/gqg2_comp_00001.mp4"),  # + per-frame shared gain, 1200 px falloff
    ("fast stack seam gain2 s9", f"{B}/out/P3/gqg2s9_comp_00001.mp4"),  # shared part smoothed over 9 frames
    ("fast stack seam gain2 s25", f"{B}/out/P3/gqg2s25_comp_00001.mp4"),  # ... over 25 frames
    ("fast stack 3-step detail paste", f"{B}/out/T1h/cfastp2s_g3q_comp_00001.mp4"),
    # SourcePasteSave with seam_match (the two-scale gain in the node, one encode), offline on "g VAE triton"
    ("g VAE triton detail paste node off", f"{B}/out/P3/nodeoff_comp_00001.mp4"),  # seam_match off (= P2, rerun)
    ("g VAE triton detail paste gain2 s25", f"{B}/out/P3/p2g2s25_comp_00001.mp4"),  # seamfix.py, second encode
    ("g VAE triton detail paste seam node", f"{B}/out/P3/nodeseam_comp_00001.mp4"),
    ("2K baseline (cfastp2s, same host as the 4K baseline)", f"{B}/out/T1j2k/cfastp2s_s2comp_00001.mp4"),
    ("4K baseline (fast stack detail paste seam_match)", f"{B}/out/T1j4k/cfastp2s_gqs_comp_00001.mp4"),  # cfastp2s_gqs, runai
]
RUNS = [(l, p) for l, p in RUNS if os.path.exists(p) and (len(sys.argv) < 2 or l in sys.argv[1:])]
SFX = "_sel" if len(sys.argv) > 1 else ""
TW, TH = 432 / 960, 243 / 960  # footage half-tan extents (GeoCalib fit, as in metrics_geo*.py / mkref.py)
FRAMES = [0, 30, 60, 90, 120]
REGIONS = [("outpaint: stadium", 0.03, 0.27, 0.16), ("source: figures", 0.42, 0.44, 0.12), ("outpaint: floor", 0.30, 0.66, 0.16)]
VIEWS = {"front": (0, 0), "left": (-50, 0), "right": (50, 0), "up": (0, 50), "down": (0, -50)}


def foot(W):
    lon = np.radians((np.arange(W) + 0.5) / W * 180 - 90)[None, :]
    lat = np.radians(90 - (np.arange(W) + 0.5) / W * 180)[:, None]
    dx, dy, dz = np.cos(lat) * np.sin(lon), np.sin(lat) + 0 * lon, np.cos(lat) * np.cos(lon)
    with np.errstate(divide="ignore", invalid="ignore"):
        return (dz > 0) & (np.abs(dx / dz) <= TW) & (np.abs(dy / dz) <= TH)


def masks(W, er, di):
    f = foot(W).astype(np.uint8)
    return cv2.erode(f, np.ones((er, er), np.uint8)) > 0, ~(cv2.dilate(f, np.ones((di, di), np.uint8)) > 0)


def read(path, idx=None, size=None):
    cap = cv2.VideoCapture(path); out = {}; i = 0
    while True:
        ok, f = cap.read()
        if not ok: break
        if idx is None or i in idx:
            if size and f.shape[0] != size:
                f = cv2.resize(f, (size, size), interpolation=cv2.INTER_LANCZOS4 if size > f.shape[0] else cv2.INTER_AREA)
            out[i] = f
        i += 1
    cap.release()
    return out


def ssim(a, b):
    a, b = a.astype(np.float64), b.astype(np.float64)
    g = lambda x: cv2.GaussianBlur(x, (11, 11), 1.5)
    ma, mb = g(a), g(b)
    va, vb, cov = g(a * a) - ma * ma, g(b * b) - mb * mb, g(a * b) - ma * mb
    c1, c2 = (0.01 * 255) ** 2, (0.03 * 255) ** 2
    return ((2 * ma * mb + c1) * (2 * cov + c2)) / ((ma * ma + mb * mb + c1) * (va + vb + c2))


def psnr(a, b, m=None):
    d = (a.astype(np.float32) - b.astype(np.float32)) ** 2
    mse = d[m].mean() if m is not None else d.mean()
    return float(10 * np.log10(255 ** 2 / max(mse, 1e-10)))


def view_mask(W, img, yaw, pitch):
    raw = subprocess.run(["ffmpeg", "-nostdin", "-v", "error", "-f", "rawvideo", "-pix_fmt", "gray", "-s", f"{W}x{W}",
        "-i", "-", "-frames:v", "1", "-vf",
        f"v360=input=hequirect:output=flat:h_fov=90:v_fov=90:yaw={yaw}:pitch={pitch}:w=960:h=960:interp=near",
        "-f", "rawvideo", "-pix_fmt", "gray", "-"], input=img.tobytes(), capture_output=True, check=True).stdout
    return np.frombuffer(raw, np.uint8).reshape(960, 960) > 128


W4 = 3840
src4, out4 = masks(W4, 25, 61)
src2, out2 = masks(2176, 15, 33)
ref = read(REF, set(range(0, 121, 4)))
vm = {vn: view_mask(1088, np.full((1088, 1088), 255, np.uint8), *yp) for vn, yp in VIEWS.items()}
fm = {vn: view_mask(1088, foot(1088).astype(np.uint8) * 255, *yp) for vn, yp in VIEWS.items()}
res = json.load(open(f"{CMP}/metrics.json")) if SFX else {}
crops, fulls, vtiles = [], [], []
for lbl, path in RUNS:
    m = {"file": os.path.relpath(path, B), "native_px": int(cv2.VideoCapture(path).get(cv2.CAP_PROP_FRAME_WIDTH)),
         "mb": round(os.path.getsize(path) / 1e6, 2)}
    # 1. compare_quality at 3840²
    fr = read(path, set(FRAMES + [61]), W4)
    lap = {k: np.abs(cv2.Laplacian(cv2.cvtColor(v, cv2.COLOR_BGR2GRAY), cv2.CV_32F)) for k, v in fr.items()}
    diff = np.abs(fr[61].astype(np.float32) - fr[60].astype(np.float32)).mean(axis=2)
    m.update({"detail_source": float(np.mean([lap[i][src4].mean() for i in FRAMES])),
              "detail_outpaint": float(np.mean([lap[i][out4].mean() for i in FRAMES])),
              "flicker_source_f60_61": float(diff[src4].mean()), "flicker_outpaint_f60_61": float(diff[out4].mean())})
    crops.append((lbl, [cv2.resize(fr[60][int(y * W4):int(y * W4) + int(s * W4), int(x * W4):int(x * W4) + int(s * W4)],
                                   (640, 640), interpolation=cv2.INTER_NEAREST) for _, x, y, s in REGIONS]))
    fulls.append((lbl, cv2.resize(fr[60], (960, 960), interpolation=cv2.INTER_AREA)))
    del fr, lap
    # 3. fidelity vs reference at 2176²
    cur = read(path, set(ref), 2176)
    g = lambda f: cv2.cvtColor(f, cv2.COLOR_BGR2GRAY)
    m["psnr_vs_ref"] = float(np.mean([psnr(cur[i], ref[i]) for i in ref]))
    m["psnr_vs_ref_outpaint"] = float(np.mean([psnr(cur[i], ref[i], out2) for i in ref]))
    m["psnr_vs_ref_source"] = float(np.mean([psnr(cur[i], ref[i], src2) for i in ref]))
    m["ssim_vs_ref"] = float(np.mean([ssim(g(cur[i]), g(ref[i])).mean() for i in list(ref)[::3]]))
    del cur
    # 2. headset views
    tag = lbl.split(" (")[0].replace(" ", "_").replace("+", "p")
    sv = {}
    for vn, (yaw, pitch) in VIEWS.items():
        vp = f"{CMP}/views/{tag}_{vn}.mp4"
        if not os.path.exists(vp):
            subprocess.run(["ffmpeg", "-nostdin", "-v", "error", "-y", "-i", path, "-vf",
                f"v360=input=hequirect:output=flat:h_fov=90:v_fov=90:yaw={yaw}:pitch={pitch}:w=960:h=960:interp=lanczos",
                "-c:v", "libx264", "-crf", "12", "-pix_fmt", "yuv420p", vp], check=True)
        comp = list(read(vp).values())
        cg = np.array([g(f) for f in comp]).astype(np.float32)
        valid = cv2.erode(vm[vn].astype(np.uint8), np.ones((9, 9), np.uint8)) > 0
        ft = fm[vn] & valid
        k = np.ones((13, 13), np.uint8)
        gen = valid & ~(cv2.dilate(ft.astype(np.uint8), k) > 0)
        ring_in = ft & ~(cv2.erode(ft.astype(np.uint8), k) > 0)
        ring_out = (cv2.dilate(ft.astype(np.uint8), k) > 0) & ~ft & valid
        v = {"sharp_gen": float(np.mean([cv2.Laplacian(f, cv2.CV_32F, ksize=3)[gen].var() for f in cg[::4]]))}
        small = [cv2.resize(f, (480, 480), interpolation=cv2.INTER_AREA) for f in cg]
        gs = cv2.resize(gen.astype(np.uint8), (480, 480), interpolation=cv2.INTER_NEAREST) > 0
        yy, xx = np.mgrid[0:480, 0:480].astype(np.float32)
        errs = []
        for a, b in zip(small[:-1], small[1:]):
            fl = cv2.calcOpticalFlowFarneback(a, b, None, 0.5, 4, 21, 3, 5, 1.1, 0)
            errs.append(np.abs(cv2.remap(b, xx + fl[..., 0], yy + fl[..., 1], cv2.INTER_LINEAR) - a)[gs].mean())
        v["warp_err_gen"] = float(np.mean(errs))
        if ring_in.sum() > 200 and ring_out.sum() > 200:
            lab = [cv2.cvtColor(f, cv2.COLOR_BGR2LAB).astype(np.float32) for f in comp[::4]]
            v["seam_dE"] = float(np.mean([np.linalg.norm(l[ring_in].mean(0) - l[ring_out].mean(0)) for l in lab]))
        sv[vn] = v
        t = cv2.resize(comp[60], (360, 360), interpolation=cv2.INTER_AREA)
        cv2.putText(t, f"{lbl} {vn}", (8, 26), cv2.FONT_HERSHEY_SIMPLEX, 0.55, (255, 255, 255), 1, cv2.LINE_AA)
        vtiles.append((lbl, t))
    m["views"] = sv
    for key in ("sharp_gen", "warp_err_gen", "seam_dE"):
        vals = [x[key] for x in sv.values() if key in x]
        m[f"{key}_mean5"] = float(np.mean(vals))
    res[lbl] = m
    print(lbl, json.dumps({k: (round(v, 3) if isinstance(v, float) else v) for k, v in m.items() if k != "views"}), flush=True)


def label(img, text):
    img = img.copy()
    cv2.rectangle(img, (0, 0), (img.shape[1], 44), (0, 0, 0), -1)
    cv2.putText(img, text, (12, 31), cv2.FONT_HERSHEY_SIMPLEX, 0.8, (255, 255, 255), 2, cv2.LINE_AA)
    return img


cv2.imwrite(f"{CMP}/crops_f060{SFX}.jpg", np.vstack([np.hstack([label(c[r], f"{l} | {REGIONS[r][0]}") for l, c in crops])
                                                 for r in range(len(REGIONS))]), [cv2.IMWRITE_JPEG_QUALITY, 92])
cv2.imwrite(f"{CMP}/full_f060{SFX}.jpg", np.hstack([label(f, l) for l, f in fulls]), [cv2.IMWRITE_JPEG_QUALITY, 90])
rows = [np.hstack([t for l2, t in vtiles if l2 == l]) for l, _ in RUNS]
cv2.imwrite(f"{CMP}/views_f060{SFX}.jpg", np.vstack(rows), [cv2.IMWRITE_JPEG_QUALITY, 92])
json.dump(res, open(f"{CMP}/metrics.json", "w"), indent=1)
