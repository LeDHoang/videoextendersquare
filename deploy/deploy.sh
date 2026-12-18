#!/usr/bin/env bash
# Deploys one commit on the VPS. The CI deploy job streams this file over SSH:
#
#   ssh deploy@vps 'bash -s -- <sha>' < deploy/deploy.sh
#
# On production the CI key's forced command (deploy/ci-ssh-gate.sh) ignores the
# streamed copy and runs this file from the commit itself.
#
# It runs the routine deploy from docs/deploy-runbook.md section 3: fast-forward
# the checkout to the tested commit, take a pre-deploy dump when migrations
# changed, build, tag the image for rollback, restart, wait for /api/readyz,
# then prune old rollback tags.
# Rollback and the dump: docs/incident-response.md
#
#   ECHO_DIR       checkout holding compose.yaml (default: /opt/echo)
#   DEPLOY_BRANCH  branch the checkout must be on and fetches (default: main).
#                  Only main takes pre-deploy dumps; SIT deploys dev.
#   DOCKER_HOST    passed through to docker; SIT points it at its rootless daemon.
#   BACKUP_AGE_RECIPIENT  age public key the pre-deploy dump is encrypted to.
#                  Default: the BACKUP_AGE_RECIPIENT line of BACKUP_ENV_FILE
#                  (/etc/echo-backup.env), the nightly backups' key.
#
# The readiness check polls SX_APP_PORT from $ECHO_DIR/.env (default 8000).
# Every compose call goes through deploy/ecompose, which takes the secrets
# from Doppler when the box has a token (docs/deploy-runbook.md, "Secrets").
# SIT setup: docs/sit-runbook.md
set -euo pipefail

# bash reads a braced group to its end before running any of it. Without the
# braces, a command that reads stdin takes the rest of this script as its input
# when the script is streamed, and bash stops there with exit status 0.
{
SHA="${1:?usage: deploy.sh <commit sha>}"
cd "${ECHO_DIR:-/opt/echo}"
branch="${DEPLOY_BRANCH:-main}"

# A checkout on another branch, or one with diverged history, must stop the
# deploy rather than ship something CI never tested.
[[ "$(git symbolic-ref -q HEAD || true)" == "refs/heads/$branch" ]] \
    || { echo "checkout is not on $branch; not deploying" >&2; exit 1; }
# The image is built from the working tree, so a local edit to a tracked file
# would ship code CI never tested. Untracked files (.env) are fine.
if [[ -n "$(git status --porcelain --untracked-files=no)" ]]; then
    echo "checkout has local changes to tracked files; not deploying:" >&2
    git status --short --untracked-files=no >&2
    exit 1
fi
old="$(git rev-parse HEAD)"
git fetch --quiet origin "$branch"

# Production only: SIT's data is throwaway, and a stopped SIT stack would fail
# the dump and with it the deploy. The dump is streamed through age to the
# nightly backups' public key, so no plaintext copy of the database (emails,
# password hashes, erased users' rows) ever reaches the disk. The private key
# is not on the box. Restore: docs/incident-response.md, "Restore a
# pre-deploy dump".
dumps_kept=3        # newest encrypted pre-deploy dumps kept in $HOME ...
dump_max_days=30    # ... and none older than the nightly backups' R2 rule
recipient=""
need_dump=0
if [[ "$branch" == main ]]; then
    recipient="${BACKUP_AGE_RECIPIENT:-}"
    env_file="${BACKUP_ENV_FILE:-/etc/echo-backup.env}"
    if [[ -z "$recipient" && -r "$env_file" ]]; then
        # Only this one line: the file also holds the backup bucket's settings.
        recipient="$(sed -n 's/^BACKUP_AGE_RECIPIENT=//p' "$env_file" | tail -n 1 | tr -d "\"'[:space:]")"
    fi
    shopt -s nullglob
    git diff --quiet HEAD "$SHA" -- migrations/ || need_dump=1
    plain=("$HOME"/pre-deploy-*.dump)
    # Checked before the checkout moves, so a box without the key stops here.
    if (( need_dump || ${#plain[@]} )); then
        [[ "$recipient" == age1* ]] \
            || { echo "no age recipient (BACKUP_AGE_RECIPIENT in $env_file); not deploying" >&2; exit 1; }
        command -v age > /dev/null || { echo "age is not installed; not deploying" >&2; exit 1; }
    fi
    # Dumps from before this script encrypted them: encrypt each, keep its
    # time for the age rule below, then delete the plaintext.
    for f in ${plain[@]+"${plain[@]}"}; do
        (umask 077 && age -r "$recipient" -o "$f.age.partial" "$f" < /dev/null)
        touch -r "$f" "$f.age.partial"
        mv "$f.age.partial" "$f.age"
        rm -f "$f"
        echo "encrypted the old pre-deploy dump to $f.age"
    done
    # Taken before the checkout moves, so a failed or interrupted dump leaves
    # the box as it was and a rerun dumps again. ecompose comes from the new
    # commit: an older checkout may not have it. Written as .partial and
    # renamed only when both ends of the pipe succeeded.
    if (( need_dump )); then
        dump="$HOME/pre-deploy-$(date -u +%Y%m%dT%H%M%SZ).dump.age"
        echo "migrations changed: dumping the database to $dump"
        if ! (umask 077 && bash -c "$(git show "$SHA:deploy/ecompose")" ecompose \
                exec -T postgres sh -c 'pg_dump -Fc -U "$POSTGRES_USER" "$POSTGRES_DB"' < /dev/null \
                | age -r "$recipient" > "$dump.partial" && mv "$dump.partial" "$dump"); then
            rm -f "$dump.partial"
            echo "pre-deploy dump failed; not deploying" >&2
            exit 1
        fi
    fi
    # Names sort by time. Keep the newest $dumps_kept, then drop any older
    # than $dump_max_days; backup.sh applies the age rule nightly as well.
    dumps=("$HOME"/pre-deploy-*.dump.age)
    if (( ${#dumps[@]} > dumps_kept )); then
        rm -f "${dumps[@]:0:${#dumps[@]}-dumps_kept}"
    fi
    find "$HOME" -maxdepth 1 -name 'pre-deploy-*.dump.age' -mtime +"$dump_max_days" -exec rm -f {} +
    shopt -u nullglob
fi
git merge --ff-only "$SHA"

short="$(git rev-parse --short=12 HEAD)"
old_short="$(git rev-parse --short=12 "$old")"
deploy/ecompose build --build-arg GIT_SHA="$(git rev-parse HEAD)"
docker tag echo-app:latest "echo-app:$short"   # kept for rollback

# Rollback tags: echo-app:<12 hex> from the line above. Keep the new tag, the
# one that ran before this deploy, and the newest 3 others on production (up
# to 5 rollback points) or 1 on SIT (3 tags, as before). Runs only after
# /api/readyz passed, so failed deploys never push out the last good image.
# Each side sees only its own images: SIT runs on echosit's rootless daemon
# (DOCKER_HOST), which cannot reach prod's; and other tags (latest, hand-made)
# never match. Both share the disk, which is why both prune.
prune_images() {
    local others=3
    [[ "$branch" == main ]] || others=1
    local stale
    stale="$(docker image ls echo-app --format '{{.Tag}}' \
        | { grep -E '^[0-9a-f]{12}$' || true; } \
        | { grep -vx -e "$short" -e "$old_short" || true; } \
        | tail -n +$((others + 1)))"
    if [[ -n "$stale" ]]; then
        # shellcheck disable=SC2046,SC2086  # tags are hex, safe to split
        docker image rm $(printf 'echo-app:%s ' $stale) \
            || echo "warning: could not remove old images: $stale" >&2
    fi
    docker image prune -f
    # Production keeps a month of build cache, so its builds stay fast.
    local cache_hours=720
    [[ "$branch" == main ]] || cache_hours=72
    docker builder prune -f --filter until="${cache_hours}h"
}

# gpu-dispatcher (profile extend-plus) only once .env names an Extend+ backend:
# without one it exits, and its restart policy would loop it forever.
profiles=(--profile tunnel)
if [[ -f .env ]] && [[ -n "$(sed -n 's/^SX_EXTEND_PLUS_BACKEND=//p' .env | tail -n 1 | tr -d "\"'[:space:]")" ]]; then
    profiles+=(--profile extend-plus)
fi
deploy/ecompose "${profiles[@]}" up -d

# The app listens on 127.0.0.1:${SX_APP_PORT:-8000} only (compose.yaml).
port=""
if [[ -f .env ]]; then
    port="$(sed -n 's/^SX_APP_PORT=//p' .env | tail -n 1 | tr -d "\"'[:space:]")"
fi
port="${port:-8000}"
for _ in $(seq 1 30); do
    if curl -fsS -m 5 -o /dev/null "http://127.0.0.1:$port/api/readyz"; then
        echo "deployed $short"
        prune_images || echo "warning: pruning old images failed" >&2
        exit 0
    fi
    sleep 4
done
echo "app not ready after 120s; last logs:" >&2
deploy/ecompose logs --tail 50 app >&2
exit 1
}
