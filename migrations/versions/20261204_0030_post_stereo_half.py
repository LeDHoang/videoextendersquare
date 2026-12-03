"""Half-width 3D: the uploader's call on whether a flat SBS / TB post's eyes are squeezed.

NULL keeps the frame rule (16:9 and 9:16 frames are half-width), so no
backfill is needed.

Revision ID: 20261204_0030
Revises: 20261204_0029
Create Date: 2026-12-04
"""

import sqlalchemy as sa
from alembic import op


revision = "20261204_0030"
down_revision = "20261204_0029"
branch_labels = None
depends_on = None


def upgrade():
    with op.batch_alter_table("posts") as batch:
        batch.add_column(sa.Column("stereo_half", sa.Boolean(), nullable=True))


def downgrade():
    with op.batch_alter_table("posts") as batch:
        batch.drop_column("stereo_half")
