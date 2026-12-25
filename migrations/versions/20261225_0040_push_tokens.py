"""Phones that get push notifications, each tied to the sign-in it was registered with.

Additive: one new table.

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
    op.create_table(
        "push_tokens",
        sa.Column("token", sa.String(200), primary_key=True),
        sa.Column("session_id", sa.String(36), sa.ForeignKey("auth_sessions.id", ondelete="CASCADE"), nullable=False),
        sa.Column("user_id", sa.String(36), sa.ForeignKey("users.id", ondelete="CASCADE"), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
    )
    op.create_index("ix_push_tokens_session_id", "push_tokens", ["session_id"], unique=True)
    op.create_index("ix_push_tokens_user_id", "push_tokens", ["user_id"])


def downgrade():
    op.drop_table("push_tokens")
