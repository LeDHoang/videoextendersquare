"""Comments on or off per post (posts.comments_enabled), on for every post there is.

Revision ID: 20261225_0040
Revises: 20261225_0039
Create Date: 2026-12-25
"""

import sqlalchemy as sa
from alembic import op


revision = "20261225_0040"
down_revision = "20261225_0039"
branch_labels = None
depends_on = None


def upgrade():
    with op.batch_alter_table("posts") as batch:
        batch.add_column(sa.Column("comments_enabled", sa.Boolean(), nullable=False, server_default=sa.true()))


def downgrade():
    with op.batch_alter_table("posts") as batch:
        batch.drop_column("comments_enabled")
