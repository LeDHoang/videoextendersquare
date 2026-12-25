"""When a person confirmed they are 13 or older, and email changes waiting for their link.

Additive: one nullable column and one table. No backfill: accounts created before
this revision never confirmed their age, so the app asks them (docs/account-security.md).

Revision ID: 20261225_0039
Revises: 20261224_0038
Create Date: 2026-12-25
"""

import sqlalchemy as sa
from alembic import op


revision = "20261225_0039"
down_revision = "20261224_0038"
branch_labels = None
depends_on = None


def upgrade():
    with op.batch_alter_table("users") as batch:
        batch.add_column(sa.Column("age_confirmed_at", sa.DateTime(timezone=True), nullable=True))
    op.create_table(
        "email_change_requests",
        sa.Column("id", sa.String(36), primary_key=True),
        sa.Column("user_id", sa.String(36), sa.ForeignKey("users.id", ondelete="CASCADE"), nullable=False),
        sa.Column("new_email", sa.String(320), nullable=False),
        sa.Column("token_hash", sa.String(64), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False),
    )
    op.create_index("ix_email_change_requests_user_id", "email_change_requests", ["user_id"])
    op.create_index("ix_email_change_requests_token_hash", "email_change_requests", ["token_hash"], unique=True)
    op.create_index("ix_email_change_requests_expires_at", "email_change_requests", ["expires_at"])


def downgrade():
    op.drop_index("ix_email_change_requests_expires_at", table_name="email_change_requests")
    op.drop_index("ix_email_change_requests_token_hash", table_name="email_change_requests")
    op.drop_index("ix_email_change_requests_user_id", table_name="email_change_requests")
    op.drop_table("email_change_requests")
    with op.batch_alter_table("users") as batch:
        batch.drop_column("age_confirmed_at")
