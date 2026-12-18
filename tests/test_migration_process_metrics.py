"""Migration 20261218_0035 (process_metrics): upgrade, downgrade, upgrade."""
from __future__ import annotations

import pytest
import sqlalchemy as sa
from alembic import command

from tests.test_migration_post_projection import _alembic, _reset_postgres, _urls

REVISION = "20261218_0035"
PREVIOUS = "20261207_0034"


def _tables(engine) -> set[str]:
    return set(sa.inspect(engine).get_table_names())


@pytest.mark.parametrize("index", [0, 1])
def test_upgrade_adds_process_metrics(tmp_path, monkeypatch, index):
    urls = _urls(tmp_path)
    if index >= len(urls):
        pytest.skip("SX_TEST_POSTGRES_URL is not set")
    url = urls[index]
    config = _alembic(url, monkeypatch)
    engine = sa.create_engine(url)
    _reset_postgres(engine)
    try:
        command.upgrade(config, PREVIOUS)
        assert "process_metrics" not in _tables(engine)
        command.upgrade(config, REVISION)
        columns = {column["name"] for column in sa.inspect(engine).get_columns("process_metrics")}
        assert columns == {"process_key", "role", "updated_at", "payload"}
        command.downgrade(config, PREVIOUS)
        assert "process_metrics" not in _tables(engine)
        command.upgrade(config, "head")
        assert "process_metrics" in _tables(engine)
    finally:
        engine.dispose()
