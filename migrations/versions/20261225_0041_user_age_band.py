"""The age group a person gave at sign-up in the app: 13-15, 16-17 or 18+.

Additive: one nullable column. The birth date is not stored. Accounts made
before it, or on the website, which only asks whether a person is 13 or older,
have none.

Revision ID: 20261225_0041
Revises: 20261225_0040
Create Date: 2026-12-25
"""

import sqlalchemy as sa
from alembic import op


revision = "20261225_0041"
down_revision = "20261225_0040"
branch_labels = None
depends_on = None


def upgrade():
    with op.batch_alter_table("users") as batch:
        batch.add_column(sa.Column("age_band", sa.String(8), nullable=True))


def downgrade():
    with op.batch_alter_table("users") as batch:
        batch.drop_column("age_band")
