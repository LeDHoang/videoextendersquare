"""Migration 20261207_0034 (extend_plus_jobs + stage provider): upgrade, downgrade, upgrade."""
from __future__ import annotations

import pytest
import sqlalchemy as sa
from alembic import command

from tests.test_migration_post_projection import _alembic, _required_row, _reset_postgres, _urls

REVISION = "20261207_0034"
PREVIOUS = "20261206_0033"
JOB_COLUMNS = {
    "id", "user_id", "status", "phase", "progress", "backend", "remote_id", "attempts",
    "claimed_at", "heartbeat_at", "last_polled_at", "expires_at", "queued_deadline_at",
    "run_deadline_at", "cancel_requested", "params", "source_rel", "source_key",
    "result_prefix", "result", "gpu_seconds", "provider_cost_microusd", "error_code",
    "error_detail", "created_at", "updated_at", "started_at", "finished_at",
}


def _columns(engine, table: str) -> set[str]:
    return {column["name"] for column in sa.inspect(engine).get_columns(table)}


def _insert_stage(engine) -> None:
    table = sa.Table("cloud_generation_stages", sa.MetaData(), autoload_with=engine)
    with engine.begin() as connection:
        row = _required_row(connection, table, {"id": "stage-1"})
        connection.execute(table.insert().values(**row))


@pytest.mark.parametrize("index", [0, 1])
def test_upgrade_adds_extend_plus_jobs_and_stage_provider(tmp_path, monkeypatch, index):
    urls = _urls(tmp_path)
    if index >= len(urls):
        pytest.skip("SX_TEST_POSTGRES_URL is not set")
    url = urls[index]
    config = _alembic(url, monkeypatch)
    engine = sa.create_engine(url)
    _reset_postgres(engine)
    try:
        command.upgrade(config, PREVIOUS)
        assert "extend_plus_jobs" not in sa.inspect(engine).get_table_names()
        assert "provider" not in _columns(engine, "cloud_generation_stages")
        _insert_stage(engine)
        command.upgrade(config, REVISION)
        assert _columns(engine, "extend_plus_jobs") == JOB_COLUMNS
        with engine.connect() as connection:
            providers = connection.execute(sa.text("SELECT provider FROM cloud_generation_stages")).scalars().all()
        assert providers == ["fal"]
        command.downgrade(config, PREVIOUS)
        assert "extend_plus_jobs" not in sa.inspect(engine).get_table_names()
        assert "provider" not in _columns(engine, "cloud_generation_stages")
        command.upgrade(config, "head")
        assert _columns(engine, "extend_plus_jobs") == JOB_COLUMNS
    finally:
        engine.dispose()
