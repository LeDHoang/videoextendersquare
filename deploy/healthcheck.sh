#!/bin/sh
# Docker HEALTHCHECK of the app image (Dockerfile), for app and app-read.
#
# Liveness only: /api/healthz answers on the event loop with no I/O. The probe
# starts a Python interpreter, which takes ~1 s when encodes hold the CPU cap,
# so each request gets 8 s.
#
# It also restarts a hung container. `restart: unless-stopped` acts only when
# the container exits, and an unhealthy one never does. So once the process
# has answered at least once, SX_HEALTH_RESTART_AFTER missed checks in a row
# (default 3, the same misses that mark it unhealthy: about 90 s) make this
# script SIGKILL every process but PID 1. PID 1 is tini (compose `init: true`),
# which then exits, and Docker restarts the container. 0 turns this off.
# Before the first answer (startup, migrations) a miss is only reported. A
# probe that Docker itself kills at its 10 s timeout is not counted (it never
# reaches the count), so the request timeout stays at 8 s.
# Why not an autoheal container: it would need the Docker socket, which is
# root on the host (docs/deploy-runbook.md, "Health checks").
#
# The entrypoint clears the state files, which survive a container restart.
state="${SX_HEALTH_STATE:-/tmp/sx-health}"

if python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8000/api/healthz', timeout=8)" \
    > /dev/null 2>&1; then
    : > "$state.ok"
    rm -f "$state.misses"
    exit 0
fi
[ -e "$state.ok" ] || exit 1

misses=$(( $(cat "$state.misses" 2>/dev/null || echo 0) + 1 ))
echo "$misses" > "$state.misses"
limit="${SX_HEALTH_RESTART_AFTER:-3}"
if [ "$limit" -gt 0 ] && [ "$misses" -ge "$limit" ]; then
    # PID 1's stdout is the container log.
    echo "sx-healthcheck: /api/healthz missed $misses checks in a row; killing the app so Docker restarts the container" \
        > /proc/1/fd/1 2>/dev/null || true
    kill -s KILL -- -1
fi
exit 1
