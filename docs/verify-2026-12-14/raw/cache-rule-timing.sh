#!/bin/bash
# Warm-connection TTFB: one curl process per batch, so the TLS connection is reused.
B=https://echomultiverse.com; N=${1:-20}
W='%{time_starttransfer} %{http_code} %{size_download} %header{cf-cache-status} %header{cf-ray}\n'
echo "# $(date -u +%FT%TZ) cols: kind ttfb code bytes status ray"
run(){ kind=$1; shift; args=(); for u in "$@"; do args+=(-o /dev/null -w "$kind $W" "$u"); done; curl --noproxy '*' -s "${args[@]}"; }
echo "## /api/healthz"; urls=(); for i in $(seq 1 $N); do urls+=("$B/api/healthz"); done; run rtt "$B/api/healthz" "${urls[@]}" | tail -n $N
for U in '/api/reels?codec=hevc&search=&sort=for_you&refresh=false&limit=24&packs=true' '/api/reels/tags' '/api/reels/locations' '/api/config'; do
  case "$U" in *\?*) J='&';; *) J='?';; esac
  echo "## $U"
  urls=(); for i in $(seq 1 $N); do urls+=("$B$U${J}cb=$RANDOM$RANDOM"); done
  run origin "$B/api/healthz" "${urls[@]}" | tail -n $N
  urls=(); for i in $(seq 1 $N); do urls+=("$B$U"); done
  run edge "$B$U" "${urls[@]}" | tail -n $N
done
