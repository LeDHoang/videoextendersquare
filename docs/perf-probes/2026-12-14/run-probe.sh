#!/bin/sh
# Detached on the VPS: player concurrency through the proxy, then the 11-12 loopback set through the
# proxy and against the writer alone, sampling container CPU and load the whole time.
# 2026-12-14 additions to the 11-22 script: wait for the agreed start (21:45 UTC = 04:45 ICT), start
# only when load1 < 0.5 (give up at 22:45 UTC), and snapshot the database and containers before
# and after. The three phases are unchanged.
D=/tmp/probe-20261214
START_UTC="2026-12-14 21:45:00"
GIVE_UP_UTC="2026-12-14 22:45:00"
mkdir -p $D
rm -f $D/done $D/gate-failed

now=$(date -u +%s); start=$(date -u -d "$START_UTC" +%s)
[ "$now" -lt "$start" ] && sleep $((start - now))
while :; do
  l1=$(cut -d' ' -f1 /proc/loadavg)
  echo "$(date -u +%H:%M:%S) gate load1 $l1" >> $D/gate.log
  awk -v l="$l1" 'BEGIN{exit !(l < 0.5)}' && break
  if [ "$(date -u +%s)" -ge "$(date -u -d "$GIVE_UP_UTC" +%s)" ]; then touch $D/gate-failed $D/done; exit 1; fi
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
select 'posts_live', count(*) from posts;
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
echo "--- player start $(date -u +%H:%M:%S)" >> $D/cpu.log
PORT=8080 python3 -u $D/player_probe.py > $D/player-proxy.log 2>&1
echo "--- player done, proxy loopback start $(date -u +%H:%M:%S)" >> $D/cpu.log
sleep 20
PORT=8080 python3 -u $D/loopback.py > $D/loopback-proxy.log 2>&1
echo "--- proxy loopback done, writer start $(date -u +%H:%M:%S)" >> $D/cpu.log
sleep 20
PORT=8000 python3 -u $D/loopback.py > $D/loopback-writer.log 2>&1
echo "--- writer done $(date -u +%H:%M:%S)" >> $D/cpu.log
snap after
touch $D/done
