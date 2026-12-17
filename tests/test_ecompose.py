"""deploy/ecompose: docker compose with the box's secrets taken from Doppler."""
from __future__ import annotations

import json
import os
import stat
import subprocess
from pathlib import Path

import pytest
import yaml

ROOT = Path(__file__).resolve().parent.parent
ECOMPOSE = ROOT / "deploy/ecompose"
TOKEN = "dp.st.sit.TESTTOKENtesttokenTESTTOKENtesttoken12"


def _run(tmp_path, *, token=True, answer=None, raw_answer=None, curl_fails=False, args=("ps",)):
    """Run ecompose against stub curl and docker; return (process, docker record, curl record)."""
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    home = tmp_path / "home"
    (home / ".config/echo").mkdir(parents=True)
    if token:
        (home / ".config/echo/doppler-token").write_text(TOKEN + "\n")
    shm = tmp_path / "shm"
    shm.mkdir()
    (tmp_path / "answer.json").write_text(raw_answer if raw_answer is not None
                                          else json.dumps(answer if answer is not None else {}))
    # curl: record its argv and the config it got on stdin, then answer.
    (bin_dir / "curl").write_text(
        "#!/bin/sh\n"
        'printf "%s\\n" "$*" > "$REC/curl.argv"\n'
        'cat > "$REC/curl.stdin"\n'
        f'{"exit 22" if curl_fails else "cat \"$REC/answer.json\""}\n'
    )
    # docker: record argv, the env it saw and the secrets file it was given.
    (bin_dir / "docker").write_text(
        "#!/bin/sh\n"
        'printf "%s\\n" "$*" > "$REC/docker.argv"\n'
        'printf "%s" "${POSTGRES_PASSWORD-<unset>}" > "$REC/docker.pg"\n'
        'printf "%s" "${SX_SECRETS_FILE-}" > "$REC/docker.file"\n'
        'if [ -n "${SX_SECRETS_FILE-}" ]; then\n'
        '  cp "$SX_SECRETS_FILE" "$REC/docker.secrets"\n'
        '  stat -c %a "$SX_SECRETS_FILE" > "$REC/docker.mode" 2>/dev/null'
        ' || stat -f %Lp "$SX_SECRETS_FILE" > "$REC/docker.mode"\n'
        "fi\n"
    )
    for stub in ("curl", "docker"):
        (bin_dir / stub).chmod(0o755)
    env = {**os.environ, "PATH": f"{bin_dir}:{os.environ['PATH']}", "HOME": str(home),
           "ECHO_SECRETS_TMPDIR": str(shm), "REC": str(tmp_path)}
    env.pop("ECHO_DOPPLER_TOKEN_FILE", None)
    env.pop("SX_SECRETS_FILE", None)
    env.pop("POSTGRES_PASSWORD", None)
    result = subprocess.run(["bash", str(ECOMPOSE), *args], env=env, capture_output=True,
                            text=True, timeout=30)

    def read(name):
        path = tmp_path / name
        return path.read_text() if path.exists() else None

    docker = {k: read(f"docker.{k}") for k in ("argv", "pg", "file", "secrets", "mode")}
    curl = {k: read(f"curl.{k}") for k in ("argv", "stdin")}
    return result, docker, curl, shm


def test_without_a_token_it_is_plain_docker_compose(tmp_path):
    result, docker, curl, _ = _run(tmp_path, token=False, args=("up", "-d", "app"))
    assert result.returncode == 0, result.stderr
    assert docker["argv"] == "compose up -d app\n"
    assert docker["file"] == ""
    assert curl["argv"] is None
    assert "secrets come from .env" in result.stderr


def test_secrets_reach_compose_literally_and_the_file_is_removed(tmp_path):
    answer = {
        "POSTGRES_PASSWORD": "pa$s\"w#rd",
        "SX_SECURITY_SECRET": "abc==",
        "DOPPLER_PROJECT": "echo", "DOPPLER_CONFIG": "sit", "DOPPLER_ENVIRONMENT": "sit",
    }
    result, docker, curl, shm = _run(tmp_path, answer=answer, args=("up", "-d"))
    assert result.returncode == 0, result.stderr
    assert docker["argv"] == "compose up -d\n"
    # Exported exactly, for compose's ${POSTGRES_PASSWORD} interpolation.
    assert docker["pg"] == "pa$s\"w#rd"
    # Single-quoted for compose's env_file, Doppler metadata left out.
    assert docker["secrets"] == "POSTGRES_PASSWORD='pa$s\"w#rd'\nSX_SECURITY_SECRET='abc=='\n"
    assert docker["mode"].strip() == "600"
    assert not Path(docker["file"]).exists()
    assert list(shm.iterdir()) == []


def test_the_token_goes_to_curl_on_stdin_not_argv(tmp_path):
    result, _, curl, _ = _run(tmp_path, answer={"A": "1"})
    assert result.returncode == 0, result.stderr
    assert TOKEN not in curl["argv"]
    assert "-K -" in curl["argv"]
    assert "/v3/configs/config/secrets/download?format=json" in curl["argv"]
    assert curl["stdin"] == f'header = "Authorization: Bearer {TOKEN}"\n'
    assert TOKEN not in result.stdout + result.stderr


@pytest.mark.parametrize("case", ["curl_fails", "not_json", "empty", "single_quote",
                                  "newline", "bad_name"])
def test_a_bad_download_never_runs_compose(tmp_path, case):
    answers = {"empty": {"DOPPLER_CONFIG": "sit"}, "single_quote": {"A": "it's"},
               "newline": {"A": "x\ny"}, "bad_name": {"A-B": "1"}}
    result, docker, _, shm = _run(tmp_path, answer=answers.get(case),
                                  raw_answer="<html>" if case == "not_json" else None,
                                  curl_fails=case == "curl_fails")
    assert result.returncode != 0
    assert docker["argv"] is None
    assert list(shm.iterdir()) == []


def test_ecompose_is_executable_in_git():
    mode = subprocess.run(["git", "ls-files", "-s", "deploy/ecompose"], cwd=ROOT,
                          capture_output=True, text=True).stdout.split()[0]
    assert mode == "100755"


def test_scripts_on_the_box_call_compose_only_through_ecompose():
    for script in ("deploy/deploy.sh", "deploy/backup.sh"):
        for line in (ROOT / script).read_text().splitlines():
            if line.lstrip().startswith("#"):
                continue
            assert "docker compose" not in line, f"{script}: {line.strip()}"


def test_every_app_service_reads_the_secrets_file_after_dotenv():
    compose = yaml.safe_load((ROOT / "compose.yaml").read_text())
    for name in ("app", "app-read", "media-worker", "gpu-dispatcher"):
        assert compose["services"][name]["env_file"] == [
            "${SX_ENV_FILE:-.env}", "${SX_SECRETS_FILE:-/dev/null}"], name
