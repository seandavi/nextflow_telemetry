"""daemons.blocked_reason: why a daemon is claiming nothing (#556).

Deploy the Worker only after this has run: its heartbeat upsert names the column.

Revision ID: 7c4f0e32
Revises: 6b3e9d21
"""
import sqlalchemy as sa
from alembic import op

revision = "7c4f0e32"
down_revision = "6b3e9d21"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("daemons", sa.Column("blocked_reason", sa.Text(), nullable=True))


def downgrade() -> None:
    op.drop_column("daemons", "blocked_reason")
