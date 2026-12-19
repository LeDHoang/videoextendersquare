"""Migration 20261218_0036 (notices + support_replies): upgrade, downgrade, upgrade, on SQLite and PostgreSQL."""
from __future__ import annotations

import pytest
import sqlalchemy as sa
from alembic import command

from tests.test_migration_post_projection import _alembic, _required_row, _reset_postgres, _urls

REVISION = "20261218_0036"
PREVIOUS = "20261218_0035"
NOTICE_COLUMNS = {"id", "user_id", "kind", "title", "body", "link", "email_status", "created_at", "read_at"}
REPLY_COLUMNS = {"id", "request_id", "author_id", "body", "email_status", "created_at"}


def _columns(engine, table: str) -> set[str]:
    return {column["name"] for column in sa.inspect(engine).get_columns(table)}


@pytest.mark.parametrize("index", [0, 1])
def test_upgrade_adds_notices_and_support_replies_and_downgrade_drops_them(tmp_path, monkeypatch, index):
    urls = _urls(tmp_path)
    if index >= len(urls):
        pytest.skip("SX_TEST_POSTGRES_URL is not set")
    url = urls[index]
    config = _alembic(url, monkeypatch)
    engine = sa.create_engine(url)
    _reset_postgres(engine)
    try:
        command.upgrade(config, PREVIOUS)
        tables = sa.inspect(engine).get_table_names()
        assert "notices" not in tables and "support_replies" not in tables
        support = sa.Table("support_requests", sa.MetaData(), autoload_with=engine)
        with engine.begin() as connection:
            connection.execute(support.insert().values(**_required_row(connection, support, {"id": "req-1"})))
        command.upgrade(config, REVISION)
        assert _columns(engine, "notices") == NOTICE_COLUMNS
        assert _columns(engine, "support_replies") == REPLY_COLUMNS
        with engine.connect() as connection:
            assert connection.execute(sa.text("SELECT count(*) FROM support_requests")).scalar() == 1
        command.downgrade(config, PREVIOUS)
        tables = sa.inspect(engine).get_table_names()
        assert "notices" not in tables and "support_replies" not in tables
        with engine.connect() as connection:
            assert connection.execute(sa.text("SELECT count(*) FROM support_requests")).scalar() == 1
        command.upgrade(config, "head")
        assert _columns(engine, "notices") == NOTICE_COLUMNS
    finally:
        engine.dispose()
