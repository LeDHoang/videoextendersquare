"""Give index space back to the disk after a mass delete (PostgreSQL only).

VACUUM empties the pages of a btree index and keeps them in the file for reuse, so an index
stays as big as it was at the table's busiest moment. Load probes once filled
recommendation_impressions to 2.2 million rows; the sweep deleted them, and 987 MB of indexes
stayed for 1,280 rows. Only a rebuild makes the file smaller.
"""

from __future__ import annotations

import logging

from sqlalchemy import text

logger = logging.getLogger(__name__)

# The tables that are swept in bulk.
TABLES = ("recommendation_impressions", "recommendation_sessions", "recommendation_requests", "rate_limit_events")
# An index is bloated above FLOOR_BYTES + BYTES_PER_ROW per live row. A healthy full index on these
# tables takes 10 to 120 bytes a row, so a busy table is never rebuilt, and a rebuilt index is
# far below the line.
FLOOR_BYTES = 8 * 1024 * 1024
BYTES_PER_ROW = 500
# REINDEX CONCURRENTLY waits for every older transaction (a pg_dump, for example). Past this it
# gives up, and the next cleanup run tries again.
LOCK_TIMEOUT = "30s"

# What a REINDEX CONCURRENTLY that failed leaves behind: it takes space, and every write may still
# update it. The index of a rebuild in progress looks the same, but DROP waits for that rebuild's
# table lock, and by then the name is gone.
_LEFTOVERS = text(r"""
    SELECT i.relname FROM pg_index x
    JOIN pg_class i ON i.oid = x.indexrelid
    JOIN pg_class t ON t.oid = x.indrelid
    WHERE t.relname = ANY(:tables) AND t.relnamespace = current_schema()::regnamespace
      AND NOT x.indisvalid AND i.relname ~ '_cc(new|old)\d*$'
""")
# The higher of the two row counts: either one can be stale or, after a crash, zero.
_BLOATED = text("""
    SELECT i.relname, pg_relation_size(i.oid) AS bytes FROM pg_index x
    JOIN pg_class i ON i.oid = x.indexrelid
    JOIN pg_class t ON t.oid = x.indrelid
    WHERE t.relname = ANY(:tables) AND t.relnamespace = current_schema()::regnamespace
      AND x.indisvalid
      AND pg_relation_size(i.oid)
          > :floor + :per_row * greatest(t.reltuples, pg_stat_get_live_tuples(t.oid), 0)
    ORDER BY bytes DESC
""")


def rebuild_bloated_indexes() -> int:
    """Rebuild the indexes that are far too big for their rows (the writer's cleanup loop).

    Reads and writes go on meanwhile. Returns the number of rebuilt indexes.
    """
    from server.social.database import SessionLocal

    with SessionLocal() as db:
        engine = db.get_bind()
    if engine.dialect.name != "postgresql":
        return 0
    quote = engine.dialect.identifier_preparer.quote
    tables = list(TABLES)
    # AUTOCOMMIT: neither statement may run inside a transaction.
    with engine.connect().execution_options(isolation_level="AUTOCOMMIT") as connection:
        connection.execute(text(f"SET lock_timeout = '{LOCK_TIMEOUT}'"))
        try:
            for name in connection.scalars(_LEFTOVERS, {"tables": tables}).all():
                connection.execute(text(f"DROP INDEX CONCURRENTLY IF EXISTS {quote(name)}"))
            bloated = connection.execute(
                _BLOATED, {"tables": tables, "floor": FLOOR_BYTES, "per_row": BYTES_PER_ROW}
            ).all()
            for name, size in bloated:
                connection.execute(text(f"REINDEX INDEX CONCURRENTLY {quote(name)}"))
                logger.info("Rebuilt index %s (was %.1f MB)", name, size / 2**20)
        finally:
            connection.execute(text("RESET lock_timeout"))
    return len(bloated)
