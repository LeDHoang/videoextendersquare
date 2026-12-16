#!/bin/sh
# Detached on the VPS: signed-in capacity after phase 2, the open without the inbox pages and the fal key (signed_probe.py). Needs probe_accounts.py and signed_probe.py in $D.
# Enables 100 probe accounts for the run and disables them on any exit; the session tokens stay in a 0600
# file in $D and are deleted at the end. Starts when load1 < 0.5; gives up after 30 minutes.
D=/tmp/probe-20261217-phase2
ACCOUNTS=100
cd $D || exit 1
rm -f $D/done $D/gate-failed
umask 077
give_up=$(( $(date -u +%s) + 1800 ))
while :; do
  l1=$(cut -d' ' -f1 /proc/loadavg)
  echo "$(date -u +%H:%M:%S) gate load1 $l1" >> $D/gate.log
  awk -v l="$l1" 'BEGIN{exit !(l < 0.5)}' && break
  if [ "$(date -u +%s)" -ge "$give_up" ]; then touch $D/gate-failed $D/done; exit 1; fi
  sleep 60
done

app() { docker exec -i echo-app-1 python - "$@" < $D/probe_accounts.py; }
cleanup() {
  app disable >> $D/accounts.log 2>&1
  rm -f $D/tokens.jsonl
}
trap cleanup EXIT INT TERM

snap() {
  {
    echo "=== $1 $(date -u +%FT%TZ)"
    cd /opt/echo && git log -1 --format='release %h %ci'
    docker inspect -f '{{.Name}} started {{.State.StartedAt}} restarts {{.RestartCount}}' \
      echo-app-1 echo-app-read-1 echo-proxy-1 echo-postgres-1
    docker compose -p echo exec -T postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -At -F" "' <<'SQL'
select 'wal', wal_records, wal_fpi, pg_size_pretty(wal_bytes) from pg_stat_wal;
select 'rows', relname, n_live_tup, n_dead_tup, pg_size_pretty(pg_total_relation_size(relid)) from pg_stat_user_tables
 where relname in ('recommendation_impressions','recommendation_sessions','recommendation_requests','rate_limit_events','auth_sessions');
select 'probe accounts', status, count(*) from users where account_type = 'probe' group by status;
select 'connections', state, count(*) from pg_stat_activity where datname = current_database() group by state;
SQL
    cd $D
  } >> $D/snapshot.log 2>&1
}

snap before
app enable $ACCOUNTS > $D/tokens.jsonl 2>> $D/accounts.log
echo "enabled $(wc -l < $D/tokens.jsonl) probe accounts" >> $D/accounts.log
( while [ ! -f $D/done ]; do
    t=$(date -u +%H:%M:%S)
    echo "$t load $(cut -d' ' -f1-3 /proc/loadavg)"
    docker stats --no-stream --format "{{.Name}} {{.CPUPerc}} {{.MemUsage}}" | sed "s/^/$t /"
    sleep 8
  done ) >> $D/cpu.log 2>&1 &
for target in signed_inline signed_open mixed; do
  echo "--- $target start $(date -u +%H:%M:%S)" >> $D/cpu.log
  TOKENS=$D/tokens.jsonl PORT=8080 python3 -u $D/signed_probe.py $target >> $D/signed.log 2>&1
  sleep 20
done
echo "--- done $(date -u +%H:%M:%S)" >> $D/cpu.log
cleanup
snap after
touch $D/done
