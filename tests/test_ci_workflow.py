"""CI workflow shape: checks on main and dev, deploy to the VPS on main only."""
from __future__ import annotations

import os
import time
from pathlib import Path

import pytest
import yaml

ROOT = Path(__file__).resolve().parent.parent
WORKFLOW = yaml.safe_load((ROOT / ".github/workflows/ci.yml").read_text())
# PyYAML reads the bare key `on` as the boolean True.
TRIGGERS = WORKFLOW.get("on", WORKFLOW.get(True))
CHECK_JOBS = {"test", "postgres", "docker", "scans"}


def test_checks_run_on_pushes_to_main_and_dev():
    assert {"main", "dev"} <= set(TRIGGERS["push"]["branches"])


def test_deploy_waits_for_every_check_and_runs_only_for_main_pushes():
    deploy = WORKFLOW["jobs"]["deploy"]
    assert set(deploy["needs"]) == CHECK_JOBS | {"promotion-gate"}
    assert deploy["if"] == "github.event_name == 'push' && github.ref == 'refs/heads/main'"


def test_prod_deploy_needs_the_commit_to_have_passed_ci_on_dev():
    gate = WORKFLOW["jobs"]["promotion-gate"]
    assert gate["if"] == "github.event_name == 'push' && github.ref == 'refs/heads/main'"
    assert gate["permissions"] == {"actions": "read", "contents": "read"}
    text = "\n".join(str(step.get("run", "")) for step in gate["steps"])
    assert 'scripts/check_promotion.py "$GITHUB_SHA"' in text


@pytest.mark.parametrize("path", ["tests/test_settlement_race.py", "tests/test_count_races.py"])
def test_races_run_on_postgres(path):
    step = next(s for s in WORKFLOW["jobs"]["postgres"]["steps"] if path in str(s.get("run")))
    assert step["env"]["SX_TEST_POSTGRES_URL"].startswith("postgresql")  # unset, the tests skip and prove nothing


def test_migration_tests_run_on_postgres_and_need_the_previous_release():
    steps = WORKFLOW["jobs"]["postgres"]["steps"]
    step = next(s for s in steps if s.get("name") == "Migration tests on PostgreSQL")
    assert "tests/test_migrations.py" in step["run"] and "tests/test_migration_*.py" in step["run"]
    assert step["env"]["SX_MIGRATION_BASE_REQUIRED"] == "1"
    for job in ("test", "postgres"):
        runs = "\n".join(str(s.get("run", "")) for s in WORKFLOW["jobs"][job]["steps"])
        assert "origin main:refs/remotes/origin/main" in runs, job


def test_deploys_queue_instead_of_cancelling_each_other():
    concurrency = WORKFLOW["jobs"]["deploy"]["concurrency"]
    assert concurrency["cancel-in-progress"] is False


def test_deploy_ships_the_tested_commit_and_keeps_secrets_out_of_the_log():
    steps = WORKFLOW["jobs"]["deploy"]["steps"]
    text = "\n".join(str(step.get("run", "")) for step in steps)
    assert "github.sha" in str(steps) or "GITHUB_SHA" in text
    assert "StrictHostKeyChecking=yes" in text
    assert "deploy/deploy.sh" in text
    assert "grep -q '^deployed ' deploy.log" in text


def test_deploy_script_refuses_to_run_off_main_or_without_a_fast_forward():
    script = (ROOT / "deploy/deploy.sh").read_text()
    assert "set -euo pipefail" in script
    assert "merge --ff-only" in script
    assert 'refs/heads/$branch' in script and 'DEPLOY_BRANCH:-main' in script


def test_a_newer_push_to_main_cannot_cancel_a_running_deploy():
    # The workflow-level group applies to the whole run, deploy job included.
    cancel = WORKFLOW["concurrency"]["cancel-in-progress"]
    assert cancel == "${{ github.ref != 'refs/heads/main' && github.ref != 'refs/heads/dev' }}"


def _sit_job_text() -> str:
    return yaml.safe_dump(WORKFLOW["jobs"]["deploy-sit"])


def test_sit_deploy_waits_for_checks_and_runs_only_for_dev_pushes():
    sit = WORKFLOW["jobs"]["deploy-sit"]
    assert set(sit["needs"]) == CHECK_JOBS
    assert sit["if"] == "github.event_name == 'push' && github.ref == 'refs/heads/dev'"


def test_sit_deploy_uses_its_own_environment_and_never_the_prod_key():
    sit = WORKFLOW["jobs"]["deploy-sit"]
    assert sit["environment"] == "sit"
    assert sit["concurrency"] == {"group": "deploy-sit", "cancel-in-progress": False}
    text = _sit_job_text()
    for prod_only in ("VPS_SSH_KEY", "secrets.VPS_USER", "production"):
        assert prod_only not in text, prod_only


def test_sit_deploy_streams_deploy_sh_as_echosit_on_dev_and_probes():
    text = "\n".join(str(step.get("run", "")) for step in WORKFLOW["jobs"]["deploy-sit"]["steps"])
    for needed in ("DEPLOY_BRANCH=dev", "docker.sock", "StrictHostKeyChecking=yes", "deploy/deploy.sh",
                   "grep -q '^deployed ' deploy.log", "scripts/verify_staging.cjs",
                   "https://sit.echomultiverse.com", "https://sit-media.echomultiverse.com",
                   "SIT_PROBE_PASSWORD", "--open-signup"):
        assert needed in text, needed


AGE_RECIPIENT = "age1qyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqs3290gq"


def _run_deploy(tmp_path, *, head="refs/heads/main", env=None, dotenv=None, image_tags=""):
    """Run deploy.sh as CI does (streamed on stdin) against stub docker/git/curl.

    Returns the finished process and the log of stubbed calls."""
    import os
    import subprocess

    bin_dir = tmp_path / "bin"
    bin_dir.mkdir(exist_ok=True)
    calls = tmp_path / "calls.log"
    calls.write_text("")
    (tmp_path / "tags.txt").write_text(image_tags)
    if dotenv is not None:
        (tmp_path / ".env").write_text(dotenv)
    # deploy.sh runs compose through the checkout's deploy/ecompose; with no
    # Doppler token under HOME it falls through to plain `docker compose`.
    (tmp_path / "deploy").mkdir(exist_ok=True)
    ecompose = tmp_path / "deploy/ecompose"
    ecompose.write_text((ROOT / "deploy/ecompose").read_text())
    ecompose.chmod(0o755)
    stubs = {
        "docker": (
            'cat > /dev/null\necho "docker $*" >> "$CALLS"\n'
            'case "$*" in\n'
            '  "image ls"*) cat "$TAGS" ;;\n'
            '  "compose exec"*) [ -n "$DUMP_FAIL" ] && exit 1; echo PGDUMPDATA ;;\n'
            'esac\n'
        ),
        "curl": 'cat > /dev/null\necho "curl $*" >> "$CALLS"\n',
        "git": (
            "cat > /dev/null\n"
            'echo "git $*" >> "$CALLS"\n'
            'case "$*" in\n'
            f'  "symbolic-ref -q HEAD") echo {head} ;;\n'
            '  "rev-parse --short=12 HEAD") echo 111111111111 ;;\n'
            '  "rev-parse --short=12 "*) echo 000000000000 ;;\n'  # the commit that ran before
            "  rev-parse*) echo 0123456789abcdef ;;\n"
            '  diff*) exit "${DIFF_RC:-1}" ;;\n'  # 1: migrations/ changed, so the dump runs
            '  show*) cat "$ECOMPOSE_SRC" ;;\n'  # deploy/ecompose of the new commit
            '  status*) printf "%s" "$DIRTY" ;;\n'
            "esac\n"
        ),
        # age: "encrypts" by prefixing AGE: to its input (a file or stdin).
        "age": (
            'echo "age $*" >> "$CALLS"\n'
            'out=""; src=""\n'
            'while [ $# -gt 0 ]; do case "$1" in -r) shift ;; -o) shift; out="$1" ;; *) src="$1" ;; esac; shift; done\n'
            '{ printf "AGE:"; if [ -n "$src" ]; then cat "$src"; else cat; fi; } > "${out:-/dev/stdout}"\n'
        ),
    }
    for name, body in stubs.items():
        path = bin_dir / name
        path.write_text("#!/bin/sh\n" + body)
        path.chmod(0o755)
    run_env = {**os.environ, "PATH": f"{bin_dir}:{os.environ['PATH']}", "HOME": str(tmp_path),
               "ECHO_DIR": str(tmp_path), "CALLS": str(calls), "TAGS": str(tmp_path / "tags.txt"),
               "BACKUP_AGE_RECIPIENT": AGE_RECIPIENT, "BACKUP_ENV_FILE": str(tmp_path / "no-such-file"),
               "ECOMPOSE_SRC": str(ROOT / "deploy/ecompose")}
    for name in ("DEPLOY_BRANCH", "DIFF_RC", "DUMP_FAIL", "DIRTY"):
        run_env.pop(name, None)
    run_env.update(env or {})
    with open(ROOT / "deploy/deploy.sh", "rb") as script:
        result = subprocess.run(["bash", "-s", "--", "0123456789abcdef"], stdin=script, env=run_env,
                                capture_output=True, text=True, timeout=60)
    return result, calls.read_text()


def test_deploy_script_runs_to_the_end_when_a_command_reads_stdin(tmp_path):
    # CI streams the script over SSH stdin (`bash -s`). `docker compose exec -T`
    # reads stdin too, and once swallowed the rest of the script: the deploy
    # stopped after the dump and still exited 0. Here every stub drains stdin.
    result, ran = _run_deploy(tmp_path)
    assert "migrations changed" in result.stdout
    assert "docker compose build" in ran
    assert "docker compose --profile tunnel up -d" in ran
    assert result.returncode == 0 and "deployed" in result.stdout


@pytest.mark.parametrize("dotenv, started", [
    (None, False),
    ("SX_EXTEND_PLUS_BACKEND=\n", False),
    ('SX_EXTEND_PLUS_BACKEND=""\n', False),
    ("SX_EXTEND_PLUS_BACKEND=modal\n", True),
    ("SX_EXTEND_PLUS_BACKEND=modal\nSX_EXTEND_PLUS_BACKEND=\n", False),  # last one wins
])
def test_deploy_starts_the_gpu_dispatcher_only_with_a_backend(tmp_path, dotenv, started):
    # Without a backend the dispatcher exits, and restart: unless-stopped loops it.
    result, ran = _run_deploy(tmp_path, dotenv=dotenv)
    assert result.returncode == 0
    want = "docker compose --profile tunnel --profile extend-plus up -d"
    assert (want in ran) is started
    assert started or "docker compose --profile tunnel up -d" in ran


def test_deploy_defaults_to_main_and_port_8000(tmp_path):
    result, ran = _run_deploy(tmp_path)
    assert result.returncode == 0
    assert "http://127.0.0.1:8000/api/readyz" in ran
    assert "git fetch --quiet origin main" in ran
    assert "docker image rm" not in ran


def test_deploy_branch_and_port_come_from_env_and_dotenv(tmp_path):
    result, ran = _run_deploy(tmp_path, head="refs/heads/dev", env={"DEPLOY_BRANCH": "dev"},
                              dotenv='SX_ENV=production\nSX_APP_PORT="8001"\n')
    assert result.returncode == 0, result.stderr
    assert "http://127.0.0.1:8001/api/readyz" in ran
    assert "git fetch --quiet origin dev" in ran


def test_deploy_refuses_branch_mismatch(tmp_path):
    result, ran = _run_deploy(tmp_path, head="refs/heads/main", env={"DEPLOY_BRANCH": "dev"})
    assert result.returncode != 0
    assert "checkout is not on dev" in result.stderr
    assert "docker compose build" not in ran


def test_deploy_refuses_local_changes_to_tracked_files(tmp_path):
    result, ran = _run_deploy(tmp_path, env={"DIRTY": " M server/app.py\n"})
    assert result.returncode != 0
    assert "local changes to tracked files" in result.stderr
    assert "git merge" not in ran and "docker compose build" not in ran


def _removed_tags(ran):
    removed = [line for line in ran.splitlines() if line.startswith("docker image rm")]
    assert len(removed) <= 1
    return set(removed[0].split()[3:]) if removed else set()


def test_sit_deploy_prunes_old_rollback_tags_keeping_three(tmp_path):
    # New (111…), the one that ran before (000…) and the newest other one.
    old = ["aaaaaaaaaaaa", "bbbbbbbbbbbb", "cccccccccccc", "dddddddddddd"]  # newest first
    tags = "\n".join(["latest", "111111111111", *old, "000000000000"]) + "\n"
    result, ran = _run_deploy(tmp_path, head="refs/heads/dev", env={"DEPLOY_BRANCH": "dev"},
                              image_tags=tags)
    assert result.returncode == 0, result.stderr
    assert _removed_tags(ran) == {"echo-app:bbbbbbbbbbbb", "echo-app:cccccccccccc",
                                  "echo-app:dddddddddddd"}
    assert "docker image prune -f" in ran
    assert "docker builder prune -f --filter until=72h" in ran


def test_prod_deploy_keeps_five_rollback_tags_and_a_month_of_build_cache(tmp_path):
    old = ["aaaaaaaaaaaa", "bbbbbbbbbbbb", "000000000000", "cccccccccccc", "dddddddddddd",
           "eeeeeeeeeeee"]  # newest first; 000… is the image that ran before
    tags = "\n".join(["latest", "111111111111", *old, "pre-hotfix"]) + "\n"
    result, ran = _run_deploy(tmp_path, image_tags=tags)
    assert result.returncode == 0, result.stderr
    # latest and hand-made tags are never touched.
    assert _removed_tags(ran) == {"echo-app:dddddddddddd", "echo-app:eeeeeeeeeeee"}
    assert "docker image prune -f" in ran
    assert "docker builder prune -f --filter until=720h" in ran


def test_old_images_are_pruned_only_after_the_new_one_is_ready(tmp_path):
    result, ran = _run_deploy(tmp_path, image_tags="aaaaaaaaaaaa\nbbbbbbbbbbbb\ncccccccccccc\ndddddddddddd\n")
    assert result.returncode == 0, result.stderr
    lines = ran.splitlines()
    ready = next(i for i, line in enumerate(lines) if "/api/readyz" in line)
    rm = next(i for i, line in enumerate(lines) if line.startswith("docker image rm"))
    assert ready < rm


def test_sit_prune_with_few_tags_is_a_no_op(tmp_path):
    result, ran = _run_deploy(tmp_path, head="refs/heads/dev", env={"DEPLOY_BRANCH": "dev"},
                              image_tags="latest\n0123456789abcdef\n")
    assert result.returncode == 0, result.stderr
    assert "docker image rm" not in ran


def test_sit_deploy_never_dumps_the_database(tmp_path):
    # SIT's data is throwaway, and a stopped SIT stack would fail the dump and
    # with it the deploy; the dumps would also pile up on the shared disk.
    result, ran = _run_deploy(tmp_path, head="refs/heads/dev", env={"DEPLOY_BRANCH": "dev"})
    assert result.returncode == 0, result.stderr
    assert "docker compose exec" not in ran
    assert "dumping the database" not in result.stdout


def test_prod_deploy_still_dumps_when_migrations_change(tmp_path):
    result, ran = _run_deploy(tmp_path)
    assert result.returncode == 0, result.stderr
    assert "docker compose exec -T postgres" in ran


def _dumps(home):
    return sorted(p.name for p in home.glob("pre-deploy-*"))


def test_prod_dump_is_encrypted_on_the_way_to_disk(tmp_path):
    result, ran = _run_deploy(tmp_path)
    assert result.returncode == 0, result.stderr
    names = _dumps(tmp_path)
    assert len(names) == 1 and names[0].endswith(".dump.age"), names
    dump = tmp_path / names[0]
    assert dump.read_text() == "AGE:PGDUMPDATA\n"
    assert dump.stat().st_mode & 0o077 == 0
    assert f"age -r {AGE_RECIPIENT}" in ran
    # The dump comes before the checkout moves, the build and the restart.
    assert ran.index("compose exec -T postgres") < ran.index("git merge") < ran.index("compose build")
    assert "git show 0123456789abcdef:deploy/ecompose" in ran


def test_prod_dump_takes_the_recipient_line_from_the_backup_env_file(tmp_path):
    env_file = tmp_path / "echo-backup.env"
    env_file.write_text(f'BACKUP_REMOTE=r2-backup:bucket\nBACKUP_AGE_RECIPIENT="{AGE_RECIPIENT}"\n')
    result, ran = _run_deploy(tmp_path, env={"BACKUP_AGE_RECIPIENT": "",
                                             "BACKUP_ENV_FILE": str(env_file)})
    assert result.returncode == 0, result.stderr
    assert f"age -r {AGE_RECIPIENT}" in ran


def test_prod_deploy_with_migrations_refuses_without_a_recipient(tmp_path):
    result, ran = _run_deploy(tmp_path, env={"BACKUP_AGE_RECIPIENT": ""})
    assert result.returncode != 0
    assert "no age recipient" in result.stderr
    assert "git merge" not in ran and "docker compose" not in ran
    assert _dumps(tmp_path) == []


def test_prod_deploy_without_migrations_needs_no_recipient(tmp_path):
    result, ran = _run_deploy(tmp_path, env={"BACKUP_AGE_RECIPIENT": "", "DIFF_RC": "0"})
    assert result.returncode == 0, result.stderr
    assert "compose exec" not in ran and _dumps(tmp_path) == []


def test_failed_dump_leaves_the_checkout_where_it_was(tmp_path):
    # The dump runs before the merge, so a rerun sees the migrations again.
    result, ran = _run_deploy(tmp_path, env={"DUMP_FAIL": "1"})
    assert result.returncode != 0
    assert "pre-deploy dump failed" in result.stderr
    assert "git merge" not in ran and "compose build" not in ran
    assert _dumps(tmp_path) == []  # no .partial left behind


def test_old_plaintext_dumps_are_encrypted_and_removed(tmp_path):
    plain = tmp_path / "pre-deploy-20261201T1200.dump"
    plain.write_text("OLDDUMP")
    week_ago = time.time() - 7 * 86400
    os.utime(plain, (week_ago, week_ago))
    result, _ = _run_deploy(tmp_path, env={"DIFF_RC": "0"})
    assert result.returncode == 0, result.stderr
    assert not plain.exists()
    enc = tmp_path / "pre-deploy-20261201T1200.dump.age"
    assert enc.read_text() == "AGE:OLDDUMP"
    assert abs(enc.stat().st_mtime - week_ago) < 2  # the age rule still sees its real age
    assert enc.stat().st_mode & 0o077 == 0


def test_prod_keeps_the_newest_three_dumps_and_none_past_30_days(tmp_path):
    now = time.time()
    for day, age_days in (("01", 2), ("02", 2), ("03", 2), ("04", 2)):
        f = tmp_path / f"pre-deploy-202612{day}T120000Z.dump.age"
        f.write_text("x")
        os.utime(f, (now - age_days * 86400,) * 2)
    result, _ = _run_deploy(tmp_path)  # adds a fifth, newest
    assert result.returncode == 0, result.stderr
    names = _dumps(tmp_path)
    assert len(names) == 3 and names[:2] == ["pre-deploy-20261203T120000Z.dump.age",
                                             "pre-deploy-20261204T120000Z.dump.age"], names
    # Past 30 days a dump goes even when it is among the newest three.
    for f in tmp_path.glob("pre-deploy-20261203*"):
        os.utime(f, (now - 31 * 86400,) * 2)
    result, _ = _run_deploy(tmp_path, env={"DIFF_RC": "0"})
    assert result.returncode == 0, result.stderr
    assert "pre-deploy-20261203T120000Z.dump.age" not in _dumps(tmp_path)
