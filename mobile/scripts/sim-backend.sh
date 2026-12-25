#!/usr/bin/env bash
# A complete local ECHO for the phone app: the API and the media worker, with their own data folder.
# Runs on Linux and macOS (bash 3.2). No keys, no e-mail, no outbound calls.
#
#   mobile/scripts/sim-backend.sh start [--seed] [--fresh] [--port N] [--host ADDR] [--env NAME=VALUE]... [--data DIR]
#   mobile/scripts/sim-backend.sh seed | status | stop [--data DIR]
#
# start    migrates the database, starts both processes and waits until the server is ready.
#          Does nothing when they already run.
#   --seed   then fills the server with the demo accounts and posts (seed does the same on a running server).
#   --fresh  stops the server and deletes its data first.
#   --port   default: the first free port from 8787.
#   --host   default 127.0.0.1; 0.0.0.0 lets a phone on the same network in.
#   --env    one more server setting, or another value for one below.
#
# The data folder is mobile/sim-output/backend. It holds origin.txt (the server's address), demo.json (accounts
# and post ids, for the tests), api.log and worker.log.
# The first seeding draws and encodes for some minutes. Its media and a copy of the filled server stay in
# mobile/sim-output/demo, so every later `start --fresh --seed` takes seconds. SX_SIM_DEMO names another folder,
# which several checkouts can share.
# PYTHON names the interpreter; the default is the checkout's .venv.
set -euo pipefail

repo=$(cd "$(dirname "$0")/../.." && pwd)
python=${PYTHON:-$repo/.venv/bin/python}
data=$repo/mobile/sim-output/backend
demo=${SX_SIM_DEMO:-$repo/mobile/sim-output/demo}
port=""
host=127.0.0.1
seed=0
fresh=0
extra_env=()

fail() {
  echo "sim-backend: $*" >&2
  exit 1
}

command=${1:-}
[ $# -gt 0 ] && shift
while [ $# -gt 0 ]; do
  case "$1" in
    --seed) seed=1 ;;
    --fresh) fresh=1 ;;
    --port) port=${2:?--port needs a number}; shift ;;
    --host) host=${2:?--host needs an address}; shift ;;
    --env) extra_env+=("${2:?--env needs NAME=VALUE}"); shift ;;
    --data) data=${2:?--data needs a folder}; shift ;;
    *) fail "unknown option $1" ;;
  esac
  shift
done

# The process id in $1.pid while that process runs; $2 is part of its command line, so a reused id never matches.
# -ww: without a terminal, macOS cuts the line at 80 characters.
running() {
  local pid
  pid=$(cat "$data/$1.pid" 2>/dev/null) || return 1
  ps -ww -p "$pid" -o command= 2>/dev/null | grep -q "$2" && echo "$pid"
}

api_pid() { running api "server.app:app"; }
worker_pid() { running worker "server.media_worker"; }

stop_one() {
  local pid=$1 name=$2
  if [ -n "$pid" ]; then
    kill "$pid" 2>/dev/null || true
    for _ in $(seq 40); do
      kill -0 "$pid" 2>/dev/null || break
      sleep 0.25
    done
    kill -9 "$pid" 2>/dev/null || true
  fi
  rm -f "$data/$name.pid"
}

stop_all() {
  stop_one "$(worker_pid || true)" worker
  stop_one "$(api_pid || true)" api
}

port_free() {
  "$python" - "$1" <<'PY'
import socket
import sys

with socket.socket() as probe:
    probe.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    try:
        probe.bind(("127.0.0.1", int(sys.argv[1])))
    except OSError:
        sys.exit(1)
PY
}

# Runs a server process in the background, in the data folder, with only the settings listed here: nothing from
# this shell or from the checkout's .env (which may hold real keys) reaches it.
launch() {
  local name=$1
  shift
  (
    cd "$data"
    trap '' HUP
    # shellcheck disable=SC2046  # secrets.txt holds NAME=hex words, one setting each
    exec env -i \
      PATH="$PATH" HOME="$HOME" TMPDIR="$data/tmp" PYTHONPATH="$repo" PYTHONUTF8=1 PYTHON_DOTENV_DISABLED=1 \
      $(cat "$data/secrets.txt") \
      DATABASE_URL="sqlite:///$data/echo.db" \
      SX_PUBLIC_URL="$origin" \
      SX_DEV_ORIGINS="$web_origins" \
      SX_PASSWORD_RESET_EXPOSE_TOKEN=1 \
      SX_TRUST_PROXY_HEADERS=1 \
      SX_LOGIN_RATE_LIMIT=0 \
      SX_REGISTER_DEVICE_HOURLY=1000 SX_REGISTER_DEVICE_DAILY=1000 \
      SX_TRUST_NEW_HOURS=0 \
      SX_ADMIN_USERS=helpdesk@example.com \
      SX_UPLOAD_HOURLY_MAX=1000 SX_PUBLISH_HOURLY_MAX=1000 SX_PUBLISH_DAILY_MAX=1000 \
      SX_PACK_CREATE_HOURLY=1000 SX_EVENT_RPM=6000 \
      SX_FAL_PRICE_SYNC_S=0 SX_DISK_MIN_FREE_GB=1 SX_SHUTDOWN_DRAIN_S=1 \
      ${extra_env[@]+"${extra_env[@]}"} \
      "$python" "$@"
  ) >"$data/$name.log" 2>&1 </dev/null &
  echo $! >"$data/$name.pid"
}

# The copy of a filled server that belongs to these versions of the seeding scripts.
snapshot() {
  echo "$demo/filled-$(cat "$repo"/scripts/dev/experiment_{seed_mobile_demo,mobile_demo_media}.py | cksum | cut -d' ' -f1)"
}

start() {
  if api_pid >/dev/null && worker_pid >/dev/null && [ "$fresh" = 0 ]; then
    origin=$(cat "$data/origin.txt")
    echo "Already running at $origin"
    return
  fi
  [ -x "$python" ] || fail "no Python at $python: create .venv (RUNNING.md) or set PYTHON"
  command -v ffmpeg >/dev/null || fail "ffmpeg is not installed"
  stop_all
  if [ "$fresh" = 1 ] && [ -d "$data" ]; then
    # Only a folder this script made is deleted.
    [ -f "$data/secrets.txt" ] || fail "$data was not made by this script: delete it yourself"
    rm -rf "$data"
  fi
  if [ "$seed" = 1 ] && [ ! -e "$data/echo.db" ] && [ -d "$(snapshot)" ]; then
    mkdir -p "$data"
    cp -R "$(snapshot)/." "$data/"
  fi
  mkdir -p "$data/tmp" "$data/output"
  data=$(cd "$data" && pwd)

  if [ -n "$port" ]; then
    port_free "$port" || fail "port $port is in use"
  else
    for port in $(seq 8787 8806); do
      port_free "$port" && break
      [ "$port" != 8806 ] || fail "no free port from 8787 to 8806"
    done
  fi
  origin="http://localhost:$port"
  echo "$origin" >"$data/origin.txt"
  if [ -f "$data/demo.json" ]; then
    sed "s#\"origin\": \".*\"#\"origin\": \"$origin\"#" "$data/demo.json" >"$data/tmp/demo.json"
    mv "$data/tmp/demo.json" "$data/demo.json"
  fi

  # Kept with the data: messages are encrypted with one of them, and sessions are signed.
  if [ ! -f "$data/secrets.txt" ]; then
    "$python" -c 'import secrets
for name in ("SX_SECURITY_SECRET", "SX_MESSAGE_ENCRYPTION_KEY", "SX_FAL_KEY_ENCRYPTION_KEY"):
    print(f"{name}={secrets.token_hex(32)}")' >"$data/secrets.txt"
  fi

  # Pages that may call this server from a browser: the simulation (mobile/e2e) and `expo start --web`.
  web_origins="http://localhost:8081"
  for web_port in $(seq 4170 4199); do
    web_origins="$web_origins,http://localhost:$web_port"
  done

  (cd "$repo" && env DATABASE_URL="sqlite:///$data/echo.db" "$python" -m alembic upgrade head) \
    >"$data/migrate.log" 2>&1 || { tail -20 "$data/migrate.log" >&2; fail "the database migration failed"; }

  launch api -m uvicorn server.app:app --host "$host" --port "$port" --timeout-graceful-shutdown 2
  launch worker -m server.media_worker

  for _ in $(seq 120); do
    if curl -fsS --noproxy '*' -m 2 -o /dev/null "http://127.0.0.1:$port/api/readyz" 2>/dev/null; then
      worker_pid >/dev/null || { tail -20 "$data/worker.log" >&2; fail "the media worker stopped"; }
      echo "ECHO runs at $origin"
      echo "  data and logs   $data"
      [ "$host" = 127.0.0.1 ] || echo "  on the network  http://<this computer's address>:$port"
      return
    fi
    api_pid >/dev/null || break
    sleep 0.5
  done
  tail -40 "$data/api.log" >&2
  stop_all
  fail "the server did not become ready"
}

seed_demo() {
  api_pid >/dev/null || fail "the server is not running"
  if [ -f "$data/demo.json" ]; then
    echo "  demo accounts   $data/demo.json"
    return
  fi
  echo "Filling the server. The first time takes some minutes."
  "$python" "$repo/scripts/dev/experiment_seed_mobile_demo.py" \
    --origin "$(cat "$data/origin.txt")" --media "$demo/media" --server-data "$data" --out "$data/demo.json"
  local copy
  copy=$(mktemp -d "$demo/part-XXXXXX")
  "$python" -c 'import sqlite3, sys
with sqlite3.connect(sys.argv[1]) as live, sqlite3.connect(sys.argv[2]) as copy:
    live.backup(copy)' "$data/echo.db" "$copy/echo.db"
  cp -R "$data/output" "$data/data" "$data/secrets.txt" "$data/demo.json" "$copy/"
  rm -rf "$(snapshot)"
  mv "$copy" "$(snapshot)"
}

case "$command" in
  start)
    start
    [ "$seed" = 0 ] || seed_demo
    ;;
  seed) seed_demo ;;
  stop)
    stop_all
    echo "Stopped"
    ;;
  status)
    if api_pid >/dev/null && worker_pid >/dev/null; then
      echo "ECHO runs at $(cat "$data/origin.txt")"
    else
      echo "ECHO is not running"
      exit 1
    fi
    ;;
  *) fail "use start, seed, status or stop" ;;
esac
