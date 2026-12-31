"""runs.cluster and runs.agent_id: who claimed each run (#559).

Deploy the Worker only after this has run: its claim insert and run reads name the columns.

Revision ID: 8d5a1f43
Revises: 7c4f0e32
"""
import sqlalchemy as sa
from alembic import op

revision = "8d5a1f43"
down_revision = "7c4f0e32"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("runs", sa.Column("cluster", sa.String(), nullable=True))
    op.add_column("runs", sa.Column("agent_id", sa.String(), nullable=True))


def downgrade() -> None:
    op.drop_column("runs", "agent_id")
    op.drop_column("runs", "cluster")
