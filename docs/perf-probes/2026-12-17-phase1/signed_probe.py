#!/usr/bin/env python3
"""Signed-in capacity, loopback on the VPS (no Cloudflare). GETs only, 20 s per step.

TOKENS is a JSON-lines file of probe-account sessions from scripts/probe_accounts.py.
Before any step, every token must sign in as its probe account (/api/auth/me), or the run stops:
a bad cookie would still answer 200, as an anonymous visitor.

Targets:
  signed_inline  player-inline alone, signed in
  signed_open    what a signed-in open of /reels sends; none of it is cached at the edge
                 (web/src: AuthContext, useConfig, HealthContext, WalletContext, MessagingContext,
                 ReelsPage, ReelsPlayer)
  mixed          signed_open and a signed-out open (the shell and player-inline, what reaches the
                 origin for a visitor with no cookie) at the same time, N people each
  online         people online: hold N message streams (/api/messages/events, one per signed-in tab,
                 each a database poll a second on the writer) while 2 players open back to back
Each open uses the next account in turn, so no account passes the 60-a-minute feed limit.
Stops a target when p95 passes 3 s or any non-200 shows up.
"""
import http.client, itertools, json, os, socket, sys, threading, time

ORIGIN, HOST = ("127.0.0.1", int(os.environ.get("PORT", 8080))), "echomultiverse.com"
STEP_S = 20
STEPS = [1, 2, 5, 10, 15, 25, 50]
OPEN_STEPS = [1, 2, 5, 8, 10, 12, 15, 25, 50]
STREAM_STEPS = [0, 50, 100, 200, 400, 800]
STREAMS_PER_ACCOUNT = 8  # SX_SSE_MAX_CONN
STOP_P95_MS = 3000
BASE_H = {"Host": HOST, "X-Forwarded-Proto": "https", "Accept-Encoding": "gzip", "User-Agent": "echo-loadprobe/signed"}
PLAYER = "/api/reels/player-inline?folder=ALL+FOLDERS&codec=hevc&search=&sort=for_you&start=0"
SIGNED_OPEN = [
    "/reels", "/api/config", "/api/health", "/api/auth/me", "/api/billing/catalog",
    "/api/billing/wallet", "/api/account/fal-key", "/api/messages/capabilities",
    "/api/messages/bootstrap?box=inbox&limit=50", "/api/messages/bootstrap?box=requests&limit=50",
    "/api/reels?folder=ALL+FOLDERS&codec=hevc&search=&sort=for_you&limit=60&refresh=false", PLAYER,
]
ANON_OPEN = ["/reels", PLAYER]
TARGETS = {"signed_inline": [PLAYER], "signed_open": SIGNED_OPEN}

with open(os.environ["TOKENS"]) as f:
    ACCOUNTS = [json.loads(line) for line in f if line.strip()]
_turn, _turn_lock = itertools.count(), threading.Lock()


def next_account():
    with _turn_lock:
        return ACCOUNTS[next(_turn) % len(ACCOUNTS)]


def headers_for(account):
    if account is None:  # a signed-out visitor, from its own address so no per-IP limit applies
        return {**BASE_H, "CF-Connecting-IP": f"10.77.{next(_turn) % 250 + 1}.{next(_turn) % 250 + 1}"}
    return {**BASE_H, "Cookie": f"echo_session={account['token']}"}


def preflight():
    for account in ACCOUNTS:
        c = http.client.HTTPConnection(*ORIGIN, timeout=30)
        c.request("GET", "/api/auth/me", headers=headers_for(account))
        r = c.getresponse()
        user = (json.loads(r.read() or b"{}") or {}).get("user") or {}
        c.close()
        if r.status != 200 or user.get("username") != account["username"]:
            sys.exit(f"preflight: {account['username']} is not signed in (status {r.status})")
    print("preflight", len(ACCOUNTS), "accounts signed in", flush=True)


def pct(xs, p):
    xs = sorted(xs)
    return round(xs[min(len(xs) - 1, int(len(xs) * p))]) if xs else None


def step(paths, conc, signed=True):
    rows, opens, lock = [], [], threading.Lock()
    stop_at = time.perf_counter() + STEP_S

    def worker():
        c = http.client.HTTPConnection(*ORIGIN, timeout=60)
        while time.perf_counter() < stop_at:
            headers = headers_for(next_account() if signed else None)
            s0, ok = time.perf_counter(), True
            for path in paths:
                t0 = time.perf_counter()
                try:
                    c.request("GET", path, headers=headers)
                    r = c.getresponse()
                    r.read()
                    status = r.status
                except Exception:  # noqa: BLE001 - count it and reconnect
                    status = 0
                    c.close()
                    c = http.client.HTTPConnection(*ORIGIN, timeout=60)
                ok = ok and status == 200
                with lock:
                    rows.append((status, (time.perf_counter() - t0) * 1e3, path))
            with lock:
                opens.append(((time.perf_counter() - s0) * 1e3, ok))
        c.close()

    t0 = time.perf_counter()
    threads = [threading.Thread(target=worker) for _ in range(conc)]
    [t.start() for t in threads]
    [t.join() for t in threads]
    wall = time.perf_counter() - t0
    good = [ms for status, ms, _ in rows if status == 200]
    statuses = {}
    for status, _, _ in rows:
        statuses[str(status)] = statuses.get(str(status), 0) + 1
    od = [d for d, ok in opens if ok]
    per_path = {}
    if len(paths) > 1:
        for path in dict.fromkeys(paths):
            ms = [m for status, m, p in rows if p == path and status == 200]
            per_path[path.split("?")[0] + ("?" + path.split("?")[1][:9] if "bootstrap" in path else "")] = dict(
                n=len(ms), p50=pct(ms, .5), p95=pct(ms, .95))
    return dict(per_path=per_path, conc=conc, n=len(rows), statuses=statuses, good_rps=round(len(good) / wall, 2),
                p50=pct(good, .5), p95=pct(good, .95), p99=pct(good, .99), max=pct(good, 1),
                open=dict(per_min=round(len(od) / wall * 60, 1), n=len(opens), p50=pct(od, .5), p95=pct(od, .95),
                          p99=pct(od, .99), max=pct(od, 1)))


def run_mixed():
    for conc in OPEN_STEPS:
        out = {}

        def run(name, paths, signed):
            out[name] = step(paths, conc, signed)

        threads = [threading.Thread(target=run, args=a) for a in (("signed", SIGNED_OPEN, True), ("anon", ANON_OPEN, False))]
        [t.start() for t in threads]
        [t.join() for t in threads]
        for name in ("signed", "anon"):
            out[name].pop("per_path", None)
        print("mixed", json.dumps({"conc": conc, **out}), flush=True)
        if any(not s["p95"] or s["p95"] > STOP_P95_MS or list(s["statuses"]) != ["200"] for s in out.values()):
            break
        time.sleep(3)


def hold_streams(count, stop):
    """Open `count` message streams, spread over the accounts, and read them until `stop` is set."""
    statuses, lock, ready = {}, threading.Lock(), threading.Semaphore(0)

    def stream(account):
        status = 0
        try:
            c = http.client.HTTPConnection(*ORIGIN, timeout=30)
            c.request("GET", "/api/messages/events?after=0", headers={**headers_for(account), "Accept": "text/event-stream"})
            r = c.getresponse()
            status = r.status
        except Exception:  # noqa: BLE001
            r = None
        with lock:
            statuses[str(status)] = statuses.get(str(status), 0) + 1
        ready.release()
        if r is None or status != 200:
            return
        c.sock.settimeout(1)
        while not stop.is_set():
            try:
                if not r.fp.readline():
                    break
            except (socket.timeout, TimeoutError):
                continue
            except Exception:  # noqa: BLE001
                break
        c.close()

    accounts = [ACCOUNTS[i % len(ACCOUNTS)] for i in range(count)]
    threads = []
    for i, account in enumerate(accounts):
        threads.append(threading.Thread(target=stream, args=(account,), daemon=True))
        threads[-1].start()
        if i % 50 == 49:
            time.sleep(0.5)  # ramp: 100 streams a second
    for _ in accounts:
        ready.acquire()
    return statuses, threads


def run_online():
    if max(STREAM_STEPS) > len(ACCOUNTS) * STREAMS_PER_ACCOUNT:
        sys.exit("online: not enough accounts for the largest step")
    for count in STREAM_STEPS:
        stop = threading.Event()
        streams, threads = hold_streams(count, stop)
        time.sleep(5)
        s = step(SIGNED_OPEN, 2)
        stop.set()
        [t.join(timeout=5) for t in threads]
        s["streams"], s["stream_statuses"] = count, streams
        print("online", json.dumps(s), flush=True)
        if not s["p95"] or s["p95"] > STOP_P95_MS or list(s["statuses"]) != ["200"] or list(streams) not in ([], ["200"]):
            break
        time.sleep(5)


preflight()
for name in sys.argv[1:] or [*TARGETS, "mixed", "online"]:
    if name == "online":
        run_online()
        continue
    if name == "mixed":
        run_mixed()
        continue
    for conc in OPEN_STEPS if name == "signed_open" else STEPS:
        s = step(TARGETS[name], conc)
        print(name, json.dumps(s), flush=True)
        if not s["p95"] or s["p95"] > STOP_P95_MS or list(s["statuses"]) != ["200"]:
            break
        time.sleep(3)
