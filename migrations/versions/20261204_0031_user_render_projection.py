"""Upscaled 180° / 360° uploads: the projection a user render keeps.

NULL is flat, so no backfill is needed.

Revision ID: 20261204_0031
Revises: 20261204_0030
Create Date: 2026-12-04
"""

import sqlalchemy as sa
from alembic import op


revision = "20261204_0031"
down_revision = "20261204_0030"
branch_labels = None
depends_on = None


def upgrade():
    with op.batch_alter_table("user_renders") as batch:
        batch.add_column(sa.Column("projection", sa.String(16), nullable=True))


def downgrade():
    with op.batch_alter_table("user_renders") as batch:
        batch.drop_column("projection")
