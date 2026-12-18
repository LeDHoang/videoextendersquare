"""Reader processes publish their request window for the writer's watchdog.

One row per process, replaced every FLUSH_S (15 s, server/metrics.py).

Revision ID: 20261218_0035
Revises: 20261207_0034
Create Date: 2026-12-18
"""

import sqlalchemy as sa
from alembic import op


revision = "20261218_0035"
down_revision = "20261207_0034"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        "process_metrics",
        sa.Column("process_key", sa.String(120), primary_key=True),
        sa.Column("role", sa.String(16), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("payload", sa.JSON(), nullable=False),
    )


def downgrade():
    op.drop_table("process_metrics")
