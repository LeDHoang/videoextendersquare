"""Copy state of video posts for the media worker; marks live videos for the backfill.

Every live published or processing video gets copies_state "pending", so the
worker rebuilds its copies from the current original (spec §5). Their labels
stay neutral: the old geometry is already in their pixels.

Revision ID: 20261206_0033
Revises: 20261205_0032
Create Date: 2026-12-06
"""

import sqlalchemy as sa
from alembic import op


revision = "20261206_0033"
down_revision = "20261205_0032"
branch_labels = None
depends_on = None


def upgrade():
    with op.batch_alter_table("posts") as batch:
        batch.add_column(sa.Column("copies_state", sa.String(16), nullable=True))
        batch.add_column(sa.Column("copies_attempts", sa.Integer(), nullable=False, server_default="0"))
        batch.add_column(sa.Column("copies_claimed_at", sa.DateTime(timezone=True), nullable=True))
        batch.create_index("ix_posts_copies_state", ["copies_state"])
    op.execute(
        "UPDATE posts SET copies_state = 'pending' "
        "WHERE media_type = 'video' AND deleted_at IS NULL AND status IN ('published', 'processing')"
    )


def downgrade():
    with op.batch_alter_table("posts") as batch:
        batch.drop_index("ix_posts_copies_state")
        batch.drop_column("copies_claimed_at")
        batch.drop_column("copies_attempts")
        batch.drop_column("copies_state")
