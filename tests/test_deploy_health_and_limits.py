"""compose.yaml memory limits and health checks, and deploy/healthcheck.sh."""
from __future__ import annotations

import os
import re
import subprocess
from pathlib import Path

import pytest
import yaml

ROOT = Path(__file__).resolve().parent.parent
HEALTHCHECK = ROOT / "deploy/healthcheck.sh"
GIB = 1024 ** 3


def _bytes(value: str) -> int:
    number, unit = re.fullmatch(r"(\d+)([mg])", value).groups()
    return int(number) * (1024 ** 2 if unit == "m" else GIB)


def _services(path="compose.yaml") -> dict:
    return yaml.safe_load((ROOT / path).read_text())["services"]


def test_every_prod_service_has_a_memory_limit_and_they_fit_the_box():
    services = _services()
    limits = {name: _bytes(svc["mem_limit"]) for name, svc in services.items()}
    assert set(limits) == set(services)
    # 7.7 GB usable; the limits alone stay under it (SIT's slice is on top).
    assert sum(limits.values()) <= 7.5 * GIB
    # Not below what was measured to work (docs/sit-runbook.md, "Media worker memory").
    assert limits["media-worker"] >= _bytes("1792m")


def test_postgres_is_the_kernels_last_choice_and_sit_dies_first():
    services = _services()
    assert services["postgres"]["oom_score_adj"] < 0
    # Every prod service stays below SIT's 500, so SIT is killed first.
    assert all(svc.get("oom_score_adj", 0) < 500 for svc in services.values())
    # Rootless Docker cannot set a negative score: SIT overrides Postgres.
    assert _services("deploy/compose.sit.yaml")["postgres"]["oom_score_adj"] >= 0


def test_proxy_health_port_is_answered_by_caddy_itself():
    test = _services()["proxy"]["healthcheck"]["test"]
    port = re.search(r"127\.0\.0\.1:(\d+)/", " ".join(test)).group(1)
    caddyfile = (ROOT / "deploy/Caddyfile").read_text()
    block = re.search(rf"^:{port} \{{(.*?)^\}}", caddyfile, re.S | re.M).group(1)
    assert "bind 127.0.0.1" in block and "respond" in block and "reverse_proxy" not in block


def test_cloudflared_health_reads_the_metrics_address_it_listens_on():
    svc = _services()["cloudflared"]
    listen = re.search(r"--metrics (\S+)", svc["command"]).group(1)
    assert listen.startswith("127.0.0.1:")
    # The image has no shell: exec form only.
    assert svc["healthcheck"]["test"] == ["CMD", "cloudflared", "tunnel", "--metrics", listen, "ready"]


def test_the_image_healthcheck_is_the_script_and_the_entrypoint_clears_its_state():
    dockerfile = (ROOT / "Dockerfile").read_text()
    assert 'CMD ["/usr/local/bin/sx-healthcheck"]' in dockerfile
    assert "COPY deploy/healthcheck.sh /usr/local/bin/sx-healthcheck" in dockerfile
    entrypoint = (ROOT / "deploy/entrypoint.sh").read_text()
    clear = entrypoint.index("rm -f /tmp/sx-health.ok /tmp/sx-health.misses")
    assert clear < entrypoint.index("exec ")
    # The app services rely on tini as PID 1 to exit when the script kills the app.
    for name in ("app", "app-read"):
        assert _services()[name]["init"] is True


def _check(tmp_path, *, healthy: bool, env=None):
    """Run healthcheck.sh once with a stub python and a recording kill."""
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir(exist_ok=True)
    (bin_dir / "python").write_text(f"#!/bin/sh\nexit {0 if healthy else 1}\n")
    (bin_dir / "python").chmod(0o755)
    kills = tmp_path / "kills.log"
    run_env = {**os.environ, "PATH": f"{bin_dir}:{os.environ['PATH']}",
               "SX_HEALTH_STATE": str(tmp_path / "sx-health"), "KILLS": str(kills)}
    run_env.pop("SX_HEALTH_RESTART_AFTER", None)
    run_env.update(env or {})
    # A function named kill takes precedence over the builtin.
    script = f'kill() {{ echo "kill $*" >> "$KILLS"; }}; . "{HEALTHCHECK}"'
    result = subprocess.run(["sh", "-c", script], env=run_env, capture_output=True, text=True,
                            timeout=30)
    return result.returncode, kills.read_text() if kills.exists() else ""


def test_misses_before_the_first_answer_never_kill(tmp_path):
    for _ in range(5):
        code, kills = _check(tmp_path, healthy=False)
        assert code == 1
    assert kills == ""


def test_three_misses_in_a_row_after_an_answer_kill_the_app(tmp_path):
    assert _check(tmp_path, healthy=True) == (0, "")
    assert _check(tmp_path, healthy=False) == (1, "")
    assert _check(tmp_path, healthy=False) == (1, "")
    code, kills = _check(tmp_path, healthy=False)
    assert code == 1 and kills == "kill -s KILL -- -1\n"


def test_an_answer_resets_the_count(tmp_path):
    _check(tmp_path, healthy=True)
    _check(tmp_path, healthy=False)
    _check(tmp_path, healthy=False)
    _check(tmp_path, healthy=True)
    _check(tmp_path, healthy=False)
    assert _check(tmp_path, healthy=False) == (1, "")


@pytest.mark.parametrize("limit, killed_after", [("0", None), ("1", 1), ("5", 5)])
def test_restart_after_setting(tmp_path, limit, killed_after):
    _check(tmp_path, healthy=True)
    for miss in range(1, 7):
        _, kills = _check(tmp_path, healthy=False, env={"SX_HEALTH_RESTART_AFTER": limit})
        if killed_after is None or miss < killed_after:
            assert kills == "", miss
        else:
            assert kills, miss
            break
