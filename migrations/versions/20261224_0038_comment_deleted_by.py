"""Who deleted a comment: its author, or the creator of the post it is on.

Additive: one nullable column. Comments deleted before it have no name on
record; only the author could delete them then, or staff (see staff_actions).

Revision ID: 20261224_0038
Revises: 20261224_0037
Create Date: 2026-12-24
"""

import sqlalchemy as sa
from alembic import op


revision = "20261224_0038"
down_revision = "20261224_0037"
branch_labels = None
depends_on = None


def upgrade():
    with op.batch_alter_table("comments") as batch:
        batch.add_column(sa.Column("deleted_by_id", sa.String(36), nullable=True))
        batch.create_foreign_key(
            "fk_comments_deleted_by_id_users", "users", ["deleted_by_id"], ["id"], ondelete="SET NULL"
        )


def downgrade():
    with op.batch_alter_table("comments") as batch:
        batch.drop_constraint("fk_comments_deleted_by_id_users", type_="foreignkey")
        batch.drop_column("deleted_by_id")
