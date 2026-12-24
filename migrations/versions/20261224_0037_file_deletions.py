"""A queue of stored files that must go, and when a post's media was deleted.

Additive: one new table and one nullable column. Posts whose media an admin
already purged get the purge's time, so nothing looks for their files again.

Revision ID: 20261224_0037
Revises: 20261218_0036
Create Date: 2026-12-24
"""

import sqlalchemy as sa
from alembic import op


revision = "20261224_0037"
down_revision = "20261218_0036"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        "file_deletions",
        sa.Column("id", sa.String(36), primary_key=True),
        sa.Column("kind", sa.String(12), nullable=False),
        sa.Column("target", sa.String(500), nullable=False),
        sa.Column("user_id", sa.String(36), nullable=True),
        sa.Column("reason", sa.String(12), nullable=False),
        sa.Column("status", sa.String(12), nullable=False),
        sa.Column("attempts", sa.Integer(), nullable=False),
        sa.Column("last_error", sa.String(300), nullable=True),
        sa.Column("not_before", sa.DateTime(timezone=True), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
        sa.UniqueConstraint("kind", "target", name="uq_file_deletion_target"),
    )
    op.create_index("ix_file_deletions_not_before", "file_deletions", ["not_before"])
    op.create_index("ix_file_deletions_user_id", "file_deletions", ["user_id"])
    op.add_column("posts", sa.Column("media_purged_at", sa.DateTime(timezone=True), nullable=True))
    op.execute(
        "UPDATE posts SET media_purged_at = ("
        "SELECT MAX(staff_actions.created_at) FROM staff_actions "
        "WHERE staff_actions.action = 'content.purge' AND staff_actions.target_type = 'post' "
        "AND staff_actions.target_id = posts.id) WHERE deleted_at IS NOT NULL"
    )


def downgrade():
    with op.batch_alter_table("posts") as batch:
        batch.drop_column("media_purged_at")
    op.drop_index("ix_file_deletions_user_id", table_name="file_deletions")
    op.drop_index("ix_file_deletions_not_before", table_name="file_deletions")
    op.drop_table("file_deletions")
