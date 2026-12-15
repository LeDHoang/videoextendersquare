#!/bin/zsh
S=/private/tmp/claude-501/s/662003284192/scratchpad
W="/Users/hoangleduc/Documents/[ez]/Coding/VR Tiktok/videoextendersquare/.claude/worktrees/upbeat-hypatia-f6e6c9"
M="/Users/hoangleduc/Documents/[ez]/Coding/VR Tiktok/videoextendersquare"
cd $S
for round in 1 2; do
  for tree in base branch; do
    if [[ $tree == base ]]; then T=$S/base; else T=$W; fi
    PYTHONPATH="$T" PYTHON_DOTENV_DISABLED=1 DB_URL="postgresql+psycopg://postgres@/echo?host=$S&port=5433" STATIC_DIR="$M/server/static" OPENS=8 WARM=2 "$M/.venv/bin/python" "$W/docs/perf-probes/2026-12-15/open_profile.py" "$tree-r$round" 2>&1 | grep -v " INFO \|Warning\|from starlette" > $S/ab-$tree-r$round.txt
  done
done
