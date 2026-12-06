"""Extend+ jobs table and the provider of each billing stage.

Existing stages were all paid to fal, so they read "fal".

Revision ID: 20261207_0034
Revises: 20261206_0033
Create Date: 2026-12-07
"""

import sqlalchemy as sa
from alembic import op


revision = "20261207_0034"
down_revision = "20261206_0033"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        "extend_plus_jobs",
        sa.Column("id", sa.String(32), primary_key=True),
        sa.Column("user_id", sa.String(36), sa.ForeignKey("users.id", ondelete="CASCADE"), nullable=False),
        sa.Column("status", sa.String(16), nullable=False),
        sa.Column("phase", sa.String(32), nullable=True),
        sa.Column("progress", sa.Float(), nullable=False, server_default="0"),
        sa.Column("backend", sa.String(24), nullable=True),
        sa.Column("remote_id", sa.String(160), nullable=True),
        sa.Column("attempts", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("claimed_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("heartbeat_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("last_polled_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("queued_deadline_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("run_deadline_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("cancel_requested", sa.Boolean(), nullable=False, server_default=sa.false()),
        sa.Column("params", sa.JSON(), nullable=True),
        sa.Column("source_rel", sa.String(255), nullable=True),
        sa.Column("source_key", sa.String(255), nullable=True),
        sa.Column("result_prefix", sa.String(255), nullable=True),
        sa.Column("result", sa.JSON(), nullable=True),
        sa.Column("gpu_seconds", sa.Float(), nullable=True),
        sa.Column("provider_cost_microusd", sa.Integer(), nullable=True),
        sa.Column("error_code", sa.String(40), nullable=True),
        sa.Column("error_detail", sa.String(500), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("started_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("finished_at", sa.DateTime(timezone=True), nullable=True),
    )
    op.create_index("ix_extend_plus_jobs_user_id", "extend_plus_jobs", ["user_id"])
    op.create_index("ix_extend_plus_jobs_status", "extend_plus_jobs", ["status"])
    op.create_index("ix_extend_plus_jobs_remote_id", "extend_plus_jobs", ["remote_id"])
    with op.batch_alter_table("cloud_generation_stages") as batch:
        batch.add_column(sa.Column("provider", sa.String(16), nullable=False, server_default="fal"))


def downgrade():
    with op.batch_alter_table("cloud_generation_stages") as batch:
        batch.drop_column("provider")
    op.drop_index("ix_extend_plus_jobs_remote_id", table_name="extend_plus_jobs")
    op.drop_index("ix_extend_plus_jobs_status", table_name="extend_plus_jobs")
    op.drop_index("ix_extend_plus_jobs_user_id", table_name="extend_plus_jobs")
    op.drop_table("extend_plus_jobs")
