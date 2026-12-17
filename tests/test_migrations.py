"""Release gate: the whole migration chain, on SQLite and on PostgreSQL.

- An empty database upgrades to head, and head matches the models
  (no autogenerate diff).
- head -> base -> head: every downgrade runs, and the schema comes back the same.
- The previous release's schema, built by that release's own migrations and
  holding rows, upgrades to head, keeps its rows and matches the models.

PostgreSQL runs when SX_TEST_POSTGRES_URL is set; that database must be
disposable (its public schema is dropped). The previous release is the git ref
in SX_MIGRATION_BASE_REF (default origin/main, which is what production runs).
Without that ref the test skips, unless SX_MIGRATION_BASE_REQUIRED=1 (CI).
"""
from __future__ import annotations

import io
import os
import subprocess
import sys
import tarfile
from datetime import date
from pathlib import Path

import pytest
import sqlalchemy as sa
from alembic import command
from alembic.autogenerate import compare_metadata
from alembic.migration import MigrationContext

from server.social import models  # noqa: F401  (registers every table on Base)
from server.social.database import EXPECTED_SCHEMA_REVISION, Base
from tests.test_migration_post_projection import _alembic, _required_row, _reset_postgres, _urls

REPO = Path(__file__).resolve().parents[1]
DIALECTS = [0, 1]  # index into _urls(): SQLite, then PostgreSQL when configured


def _url(tmp_path, index) -> str:
    urls = _urls(tmp_path)
    if index >= len(urls):
        pytest.skip("SX_TEST_POSTGRES_URL is not set")
    return urls[index]


def _fresh_engine(url):
    engine = sa.create_engine(url)
    _reset_postgres(engine)
    return engine


def _current(engine) -> str:
    with engine.connect() as connection:
        return MigrationContext.configure(connection).get_current_revision()


def _model_diff(engine) -> list:
    with engine.connect() as connection:
        context = MigrationContext.configure(connection, opts={"compare_type": True})
        return compare_metadata(context, Base.metadata)


def _tables(engine) -> set[str]:
    return set(sa.inspect(engine).get_table_names()) - {"alembic_version"}


@pytest.mark.parametrize("index", DIALECTS)
def test_empty_database_upgrades_to_head_matching_models(tmp_path, monkeypatch, index):
    url = _url(tmp_path, index)
    config = _alembic(url, monkeypatch)
    engine = _fresh_engine(url)
    try:
        command.upgrade(config, "head")
        assert _current(engine) == EXPECTED_SCHEMA_REVISION
        assert _model_diff(engine) == []
    finally:
        engine.dispose()


@pytest.mark.parametrize("index", DIALECTS)
def test_downgrade_to_base_and_back(tmp_path, monkeypatch, index):
    url = _url(tmp_path, index)
    config = _alembic(url, monkeypatch)
    engine = _fresh_engine(url)
    try:
        command.upgrade(config, "head")
        command.downgrade(config, "base")
        assert _current(engine) is None
        assert _tables(engine) == set()
        command.upgrade(config, "head")
        assert _current(engine) == EXPECTED_SCHEMA_REVISION
        assert _model_diff(engine) == []
    finally:
        engine.dispose()


def _previous_release(tmp_path) -> Path:
    """Extract the previous release's migrations and models into a directory."""
    ref = os.environ.get("SX_MIGRATION_BASE_REF", "origin/main")
    required = os.environ.get("SX_MIGRATION_BASE_REQUIRED") == "1"
    archive = subprocess.run(
        ["git", "archive", ref, "alembic.ini", "migrations", "server", "core", "pipeline"],
        cwd=REPO, capture_output=True,
    )
    if archive.returncode != 0:
        message = f"git ref {ref!r} is not available: {archive.stderr.decode().strip()}"
        if required:
            pytest.fail(message)
        pytest.skip(message)
    tree = tmp_path / "previous-release"
    tree.mkdir()
    with tarfile.open(fileobj=io.BytesIO(archive.stdout)) as tar:
        tar.extractall(tree, filter="data")
    return tree


def _upgrade_with_tree(tree: Path, url: str) -> None:
    """Run that tree's own `alembic upgrade head` in a separate interpreter."""
    env = {
        **os.environ,
        "DATABASE_URL": url,
        "PYTHONPATH": str(tree),
        "PYTHON_DOTENV_DISABLED": "1",
    }
    result = subprocess.run(
        [sys.executable, "-m", "alembic", "upgrade", "head"],
        cwd=tree, env=env, capture_output=True, text=True,
    )
    assert result.returncode == 0, result.stderr[-4000:]


def _seed_every_table(engine) -> dict[str, int]:
    """Insert one minimal row into every table that accepts one.

    Tables whose constraints the generic filler cannot meet (check
    constraints, self-references) are skipped; the core tables must take a row.
    """
    metadata = sa.MetaData()
    metadata.reflect(engine)
    tables = [table for table in metadata.sorted_tables if table.name != "alembic_version"]
    with engine.connect() as connection:
        for table in tables:
            try:
                with connection.begin():
                    dates = {
                        column.name: date.today() for column in table.columns
                        if not column.nullable and column.server_default is None
                        and getattr(column.type, "python_type", None) is date
                    }
                    connection.execute(table.insert().values(**_required_row(connection, table, dates)))
            except sa.exc.StatementError:
                continue
        seeded = {
            table.name: connection.execute(sa.select(sa.func.count()).select_from(table)).scalar_one()
            for table in tables
        }
    assert seeded.get("users") and seeded.get("posts"), seeded
    return seeded


@pytest.mark.parametrize("index", DIALECTS)
def test_previous_release_schema_upgrades_to_head(tmp_path, monkeypatch, index):
    url = _url(tmp_path, index)
    tree = _previous_release(tmp_path)
    config = _alembic(url, monkeypatch)
    engine = _fresh_engine(url)
    try:
        _upgrade_with_tree(tree, url)
        previous = _current(engine)
        assert previous, "the previous release left no alembic revision"
        before = _seed_every_table(engine)

        command.upgrade(config, "head")
        assert _current(engine) == EXPECTED_SCHEMA_REVISION
        assert _model_diff(engine) == []
        with engine.connect() as connection:
            for name, count in before.items():
                after = connection.execute(sa.text(f'SELECT count(*) FROM "{name}"')).scalar_one()
                assert after == count, f"{name}: {count} rows before the upgrade from {previous}, {after} after"
    finally:
        engine.dispose()
