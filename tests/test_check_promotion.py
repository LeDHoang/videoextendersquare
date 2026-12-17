"""scripts/check_promotion.py: main deploys only a commit that passed CI on dev."""
from __future__ import annotations

import importlib.util
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "check_promotion.py"
spec = importlib.util.spec_from_file_location("check_promotion", SCRIPT)
check_promotion = importlib.util.module_from_spec(spec)
spec.loader.exec_module(check_promotion)

SHA = "a" * 40


def run(number, conclusion="success", status="completed", sha=SHA, branch="dev", event="push"):
    return {
        "id": number, "run_number": number, "head_sha": sha, "head_branch": branch,
        "event": event, "status": status, "conclusion": conclusion,
        "html_url": f"https://github.com/o/r/actions/runs/{number}",
    }


def test_promotes_a_commit_that_passed_on_dev():
    ok, reason = check_promotion.decide(SHA, [run(7)])
    assert ok
    assert "runs/7" in reason


def test_a_later_successful_rerun_counts():
    ok, _ = check_promotion.decide(SHA, [run(7, conclusion="failure"), run(8)])
    assert ok


@pytest.mark.parametrize("runs, word", [
    ([], "no CI run"),
    ([run(7, conclusion="failure")], "failure"),
    ([run(7, conclusion="cancelled")], "cancelled"),
    ([run(7, conclusion=None, status="in_progress")], "in_progress"),
    # The SIT deploy or probe failing fails the whole run.
    ([run(7, conclusion="failure"), run(6, conclusion="failure")], "failure"),
])
def test_refuses_untested_failed_or_unfinished(runs, word):
    ok, reason = check_promotion.decide(SHA, runs)
    assert not ok
    assert word in reason


@pytest.mark.parametrize("other", [
    run(7, sha="b" * 40),               # another commit
    run(7, branch="main"),              # the main run itself
    run(7, branch="feature"),           # a branch push
    run(7, event="pull_request"),       # a PR run does not deploy SIT
])
def test_ignores_runs_that_are_not_this_commit_on_dev(other):
    ok, reason = check_promotion.decide(SHA, [other])
    assert not ok
    assert "no CI run" in reason


def test_cli_rejects_a_short_sha():
    assert check_promotion.main(["check_promotion.py", "abc123"]) == 2
