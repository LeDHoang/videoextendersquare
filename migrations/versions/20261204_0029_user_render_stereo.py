"""Upscaled 3D uploads: the stereo layout a user render keeps (sbs | tb).

Revision ID: 20261204_0029
Revises: 20261124_0028
Create Date: 2026-12-04
"""

import sqlalchemy as sa
from alembic import op


revision = "20261204_0029"
down_revision = "20261124_0028"
branch_labels = None
depends_on = None


def upgrade():
    with op.batch_alter_table("user_renders") as batch:
        batch.add_column(sa.Column("stereo_layout", sa.String(8), nullable=True))


def downgrade():
    with op.batch_alter_table("user_renders") as batch:
        batch.drop_column("stereo_layout")
