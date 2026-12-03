"""Migration 20261204_0029 (user_renders.stereo_layout): upgrade, downgrade, upgrade.

Runs on SQLite always, and on PostgreSQL too when SX_TEST_POSTGRES_URL is set
(that database must be disposable: the test downgrades it to 0028 and back).
"""
from __future__ import annotations

import pytest
import sqlalchemy as sa
from alembic import command

from tests.test_migration_post_projection import _alembic, _reset_postgres, _urls

REVISION = "20261204_0029"
PREVIOUS = "20261124_0028"


def _render_columns(engine) -> set[str]:
    return {column["name"] for column in sa.inspect(engine).get_columns("user_renders")}


@pytest.mark.parametrize("index", [0, 1])
def test_upgrade_downgrade_upgrade(tmp_path, monkeypatch, index):
    urls = _urls(tmp_path)
    if index >= len(urls):
        pytest.skip("SX_TEST_POSTGRES_URL is not set")
    url = urls[index]
    config = _alembic(url, monkeypatch)
    engine = sa.create_engine(url)
    _reset_postgres(engine)
    try:
        command.upgrade(config, PREVIOUS)
        assert "stereo_layout" not in _render_columns(engine)
        command.upgrade(config, REVISION)
        assert "stereo_layout" in _render_columns(engine)
        command.downgrade(config, PREVIOUS)
        assert "stereo_layout" not in _render_columns(engine)
        command.upgrade(config, "head")
        assert "stereo_layout" in _render_columns(engine)
    finally:
        engine.dispose()
