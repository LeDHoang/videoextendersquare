"""Site visits (one row per browser per day) and the ad tag an account signed up from.

Revision ID: 20261226_0041
Revises: 20261225_0040
Create Date: 2026-12-26
"""

import sqlalchemy as sa
from alembic import op


revision = "20261226_0041"
down_revision = "20261225_0040"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        "site_visits",
        sa.Column("id", sa.String(36), primary_key=True),
        sa.Column("visitor", sa.String(64), nullable=False, unique=True),
        sa.Column("source", sa.String(130), nullable=False),
        sa.Column("signed_in", sa.Boolean(), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
    )
    op.create_index("ix_site_visits_created_at", "site_visits", ["created_at"])
    with op.batch_alter_table("users") as batch:
        batch.add_column(sa.Column("signup_source", sa.String(130), nullable=True))


def downgrade():
    with op.batch_alter_table("users") as batch:
        batch.drop_column("signup_source")
    op.drop_table("site_visits")
