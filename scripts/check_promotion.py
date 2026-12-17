#!/usr/bin/env python3
"""Release gate: refuse to deploy a commit that has not passed CI on dev.

Production is promoted by fast-forwarding main to a dev commit. The deploy job
on main runs this first. It passes only if the CI workflow already ran for this
exact commit on a push to dev and concluded "success": make test, PostgreSQL
and migration tests, the image build and scans, the SIT deploy and the SIT
probe (docs/release-checklist.md).

    python3 scripts/check_promotion.py <sha>

Reads GITHUB_REPOSITORY and GITHUB_TOKEN (needs actions: read). Exit 0 means
promote; exit 1 prints why not. Standard library only.
"""
from __future__ import annotations

import json
import os
import re
import sys
import urllib.parse
import urllib.request

WORKFLOW = "ci.yml"
BRANCH = "dev"


def decide(sha: str, runs: list[dict]) -> tuple[bool, str]:
    """Return (promote, reason) for the CI runs GitHub lists for ``sha``."""
    mine = [
        run for run in runs
        if run.get("head_sha") == sha and run.get("head_branch") == BRANCH and run.get("event") == "push"
    ]
    if not mine:
        return False, (
            f"{sha} has no CI run from a push to {BRANCH}. Push it to {BRANCH} first, "
            "let CI and the SIT deploy pass, then promote that commit."
        )
    passed = [run for run in mine if run.get("status") == "completed" and run.get("conclusion") == "success"]
    if passed:
        run = max(passed, key=lambda r: r.get("run_number", 0))
        return True, f"{sha} passed CI on {BRANCH}: {run.get('html_url', 'run ' + str(run.get('id')))}"
    latest = max(mine, key=lambda r: r.get("run_number", 0))
    state = latest.get("conclusion") or latest.get("status") or "unknown"
    return False, (
        f"{sha} has not passed CI on {BRANCH} (latest run: {state}, "
        f"{latest.get('html_url', 'run ' + str(latest.get('id')))}). "
        "Wait for it or fix it, then re-run this job."
    )


def fetch_runs(repo: str, token: str, sha: str) -> list[dict]:
    query = urllib.parse.urlencode({"head_sha": sha, "branch": BRANCH, "event": "push", "per_page": 100})
    url = f"https://api.github.com/repos/{repo}/actions/workflows/{WORKFLOW}/runs?{query}"
    request = urllib.request.Request(url, headers={
        "Accept": "application/vnd.github+json",
        "Authorization": f"Bearer {token}",
        "X-GitHub-Api-Version": "2022-11-28",
    })
    with urllib.request.urlopen(request, timeout=30) as response:
        return json.load(response).get("workflow_runs", [])


def main(argv: list[str]) -> int:
    if len(argv) != 2 or not re.fullmatch(r"[0-9a-f]{40}", argv[1]):
        print("usage: check_promotion.py <40-hex commit sha>", file=sys.stderr)
        return 2
    sha = argv[1]
    repo = os.environ["GITHUB_REPOSITORY"]
    token = os.environ["GITHUB_TOKEN"]
    ok, reason = decide(sha, fetch_runs(repo, token, sha))
    print(("promote: " if ok else "refused: ") + reason, file=sys.stdout if ok else sys.stderr)
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv))
