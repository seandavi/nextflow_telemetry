"""daemons.blocked_reason: why a daemon is claiming nothing (#556).

Deploy the Worker only after this has run: its heartbeat upsert names the column.

Revision ID: e5f2b8c4
Revises: d4e1a7b3
"""
import sqlalchemy as sa
from alembic import op

revision = "e5f2b8c4"
down_revision = "d4e1a7b3"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("daemons", sa.Column("blocked_reason", sa.Text(), nullable=True))


def downgrade() -> None:
    op.drop_column("daemons", "blocked_reason")
