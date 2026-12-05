"""Geometry labels on a post: eye order, pixel aspect, tilt and lens for the player.

NULL means no labels, so no backfill is needed.

Revision ID: 20261205_0032
Revises: 20261204_0031
Create Date: 2026-12-05
"""

import sqlalchemy as sa
from alembic import op


revision = "20261205_0032"
down_revision = "20261204_0031"
branch_labels = None
depends_on = None


def upgrade():
    with op.batch_alter_table("posts") as batch:
        batch.add_column(sa.Column("geometry", sa.JSON(), nullable=True))


def downgrade():
    with op.batch_alter_table("posts") as batch:
        batch.drop_column("geometry")
