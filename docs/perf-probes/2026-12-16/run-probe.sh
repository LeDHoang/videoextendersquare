#!/bin/sh
# Detached on the VPS, after the 2026-12-16 release: player concurrency through the proxy only.
# player_inline alone, the 12-14 player_open (20 requests, all at the origin, for a like-for-like
# comparison), then player_open_origin (what still reaches the origin past the edge). Steps stop at
# 50 players (the owner's cap). Starts when load1 < 0.5; gives up after 30 minutes.
D=/tmp/probe-20261216
mkdir -p $D
rm -f $D/done $D/gate-failed
give_up=$(( $(date -u +%s) + 1800 ))
while :; do
  l1=$(cut -d' ' -f1 /proc/loadavg)
  echo "$(date -u +%H:%M:%S) gate load1 $l1" >> $D/gate.log
  awk -v l="$l1" 'BEGIN{exit !(l < 0.5)}' && break
  if [ "$(date -u +%s)" -ge "$give_up" ]; then touch $D/gate-failed $D/done; exit 1; fi
  sleep 60
done

snap() {
  {
    echo "=== $1 $(date -u +%FT%TZ)"
    cd /opt/echo && git log -1 --format='release %h %ci'
    docker inspect -f '{{.Name}} started {{.State.StartedAt}} restarts {{.RestartCount}}' \
      echo-app-1 echo-app-read-1 echo-proxy-1 echo-postgres-1 echo-media-worker-1
    docker compose -p echo exec -T postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -At -F" "' <<'SQL'
select 'wal', wal_records, wal_fpi, pg_size_pretty(wal_bytes) from pg_stat_wal;
select 'rows', relname, n_live_tup, n_dead_tup, pg_size_pretty(pg_total_relation_size(relid)) from pg_stat_user_tables
 where relname in ('recommendation_impressions','recommendation_sessions','recommendation_requests','rate_limit_events','engagement_events','posts');
SQL
  } >> $D/snapshot.log 2>&1
}

snap before
( while [ ! -f $D/done ]; do
    t=$(date -u +%H:%M:%S)
    echo "$t load $(cut -d' ' -f1-3 /proc/loadavg)"
    docker stats --no-stream --format "{{.Name}} {{.CPUPerc}} {{.MemUsage}}" | sed "s/^/$t /"
    sleep 8
  done ) >> $D/cpu.log 2>&1 &
for target in player_inline player_open player_open_origin; do
  echo "--- $target start $(date -u +%H:%M:%S)" >> $D/cpu.log
  PORT=8080 python3 -u $D/player_probe.py $target >> $D/player-proxy.log 2>&1
  sleep 20
done
echo "--- done $(date -u +%H:%M:%S)" >> $D/cpu.log
snap after
touch $D/done
