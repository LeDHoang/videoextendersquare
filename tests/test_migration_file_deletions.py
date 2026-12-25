"""Migration 20261224_0037 (file_deletions, posts.media_purged_at): upgrade, backfill, downgrade, upgrade.

Runs on SQLite always, and on PostgreSQL too when SX_TEST_POSTGRES_URL is set
(that database must be disposable).
"""
from __future__ import annotations

import pytest
import sqlalchemy as sa
from alembic import command

from server.social.models import utcnow
from test_migration_stereo_layout import _alembic, _reset_postgres, _urls

REVISION = "20261224_0037"
PREVIOUS = "20261218_0036"


def _insert(connection, table, **values):
    """A row with *values*, and something of the right type in every other required column."""
    for column in table.columns:
        if column.name in values or column.nullable or column.server_default is not None:
            continue
        kind = column.type
        values[column.name] = (
            utcnow() if isinstance(kind, sa.DateTime) else False if isinstance(kind, sa.Boolean)
            else {} if isinstance(kind, sa.JSON) else 0 if isinstance(kind, (sa.Integer, sa.Float, sa.Numeric)) else "x"
        )
    connection.execute(table.insert().values(**values))


@pytest.mark.parametrize("index", [0, 1])
def test_purged_posts_are_marked_and_the_migration_round_trips(tmp_path, monkeypatch, index):
    urls = _urls(tmp_path)
    if index >= len(urls):
        pytest.skip("SX_TEST_POSTGRES_URL is not set")
    config = _alembic(urls[index], monkeypatch)
    engine = sa.create_engine(urls[index])
    _reset_postgres(engine)
    try:
        command.upgrade(config, PREVIOUS)
        meta = sa.MetaData()
        meta.reflect(engine, only=["users", "posts", "staff_actions"])
        now = utcnow()
        with engine.begin() as connection:
            _insert(connection, meta.tables["users"], id="u1")
            for post_id in ("purged", "deleted"):
                _insert(connection, meta.tables["posts"], id=post_id, owner_id="u1", media_path=post_id, deleted_at=now)
            _insert(
                connection, meta.tables["staff_actions"], id="a1", action="content.purge", target_type="post",
                target_id="purged", created_at=now,
            )
        command.upgrade(config, REVISION)
        with engine.connect() as connection:
            purged = dict(connection.execute(sa.text("SELECT id, media_purged_at FROM posts")).all())
        assert purged["purged"] is not None and purged["deleted"] is None
        assert "file_deletions" in sa.inspect(engine).get_table_names()

        command.downgrade(config, PREVIOUS)
        assert "file_deletions" not in sa.inspect(engine).get_table_names()
        assert "media_purged_at" not in {column["name"] for column in sa.inspect(engine).get_columns("posts")}
    finally:
        command.upgrade(config, "head")
        engine.dispose()
