"""Notices to people about staff decisions, and staff replies to support requests.

Additive: two new tables, no change to existing ones.

Revision ID: 20261218_0036
Revises: 20261218_0035
Create Date: 2026-12-18
"""

import sqlalchemy as sa
from alembic import op


revision = "20261218_0036"
down_revision = "20261218_0035"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        "notices",
        sa.Column("id", sa.String(36), primary_key=True),
        sa.Column("user_id", sa.String(36), sa.ForeignKey("users.id", ondelete="CASCADE"), nullable=False),
        sa.Column("kind", sa.String(32), nullable=False),
        sa.Column("title", sa.String(200), nullable=False),
        sa.Column("body", sa.Text(), nullable=False),
        sa.Column("link", sa.String(500), nullable=False),
        sa.Column("email_status", sa.String(16), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("read_at", sa.DateTime(timezone=True), nullable=True),
    )
    op.create_index("ix_notices_user_created", "notices", ["user_id", "created_at"])
    op.create_table(
        "support_replies",
        sa.Column("id", sa.String(36), primary_key=True),
        sa.Column(
            "request_id", sa.String(36),
            sa.ForeignKey("support_requests.id", ondelete="CASCADE"), nullable=False,
        ),
        sa.Column("author_id", sa.String(36), sa.ForeignKey("users.id", ondelete="SET NULL"), nullable=True),
        sa.Column("body", sa.String(4000), nullable=False),
        sa.Column("email_status", sa.String(16), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
    )
    op.create_index("ix_support_replies_request_id", "support_replies", ["request_id"])


def downgrade():
    op.drop_index("ix_support_replies_request_id", table_name="support_replies")
    op.drop_table("support_replies")
    op.drop_index("ix_notices_user_created", table_name="notices")
    op.drop_table("notices")
