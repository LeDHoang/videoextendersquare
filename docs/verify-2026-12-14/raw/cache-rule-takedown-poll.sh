#!/bin/bash
# Takedown lag: poll one post anonymously every 2 s, cached URL vs origin (junk param).
# usage: cache-rule-takedown-poll.sh <post_id> <seconds>
ID=$1; SEC=${2:-1800}; B=https://echomultiverse.com; U="$B/api/reels?post=$ID&limit=1"
f(){ curl --noproxy '*' -s -o /tmp/tdp.$$ -D /tmp/tdh.$$ -w '%{http_code}' "$1"; s=$(grep -i '^cf-cache-status' /tmp/tdh.$$ | tr -d '\r' | awk '{print $2}'); a=$(grep -i '^age' /tmp/tdh.$$ | tr -d '\r' | awk '{print $2}'); grep -q "$ID" /tmp/tdp.$$ && p=present || p=absent; echo -n " $s age=${a:--} $p"; }
echo "# $(date -u +%FT%TZ) post $ID; cols: utc | edge: code status age present | origin: code status age present"
end=$(( $(date +%s) + SEC ))
while [ $(date +%s) -lt $end ]; do
  printf "%s |" "$(date -u +%T)"; f "$U"; printf " |"; f "$U&cb=$RANDOM$RANDOM"; echo; sleep 2
done
rm -f /tmp/tdp.$$ /tmp/tdh.$$
