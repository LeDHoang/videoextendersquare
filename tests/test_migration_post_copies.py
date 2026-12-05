"""Migration 20261206_0033 (posts copy state + backfill): upgrade, downgrade, upgrade."""
from __future__ import annotations

from datetime import datetime, timezone

import pytest
import sqlalchemy as sa
from alembic import command

from tests.test_migration_post_projection import _alembic, _required_row, _reset_postgres, _urls

REVISION = "20261206_0033"
PREVIOUS = "20261205_0032"
COLUMNS = {"copies_state", "copies_attempts", "copies_claimed_at"}


def _post_columns(engine) -> set[str]:
    return {column["name"] for column in sa.inspect(engine).get_columns("posts")}


def _insert(engine, name, media_type, status, deleted=False) -> None:
    table = sa.Table("posts", sa.MetaData(), autoload_with=engine)
    with engine.begin() as connection:
        row = _required_row(connection, table, {
            "id": name, "media_path": f"uploads/{name}", "media_type": media_type, "status": status,
            "deleted_at": datetime.now(timezone.utc) if deleted else None,
        })
        connection.execute(table.insert().values(**row))


@pytest.mark.parametrize("index", [0, 1])
def test_upgrade_marks_live_videos_pending(tmp_path, monkeypatch, index):
    urls = _urls(tmp_path)
    if index >= len(urls):
        pytest.skip("SX_TEST_POSTGRES_URL is not set")
    url = urls[index]
    config = _alembic(url, monkeypatch)
    engine = sa.create_engine(url)
    _reset_postgres(engine)
    try:
        command.upgrade(config, PREVIOUS)
        _insert(engine, "v-pub", "video", "published")
        _insert(engine, "v-proc", "video", "processing")
        _insert(engine, "v-failed", "video", "failed")
        _insert(engine, "v-gone", "video", "published", deleted=True)
        _insert(engine, "img", "image", "published")
        command.upgrade(config, REVISION)
        assert COLUMNS <= _post_columns(engine)
        with engine.connect() as connection:
            rows = dict(connection.execute(sa.text("SELECT id, copies_state FROM posts")).all())
            attempts = set(connection.execute(sa.text("SELECT copies_attempts FROM posts")).scalars())
        assert rows == {"v-pub": "pending", "v-proc": "pending", "v-failed": None, "v-gone": None, "img": None}
        assert attempts == {0}
        command.downgrade(config, PREVIOUS)
        assert not (COLUMNS & _post_columns(engine))
        command.upgrade(config, "head")
        assert COLUMNS <= _post_columns(engine)
    finally:
        engine.dispose()
