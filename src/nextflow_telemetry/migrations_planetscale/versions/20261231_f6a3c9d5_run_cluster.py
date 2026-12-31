"""runs.cluster and runs.agent_id: who claimed each run (#559).

Deploy the Worker only after this has run: its claim insert and run reads name the columns.

Revision ID: f6a3c9d5
Revises: e5f2b8c4
"""
import sqlalchemy as sa
from alembic import op

revision = "f6a3c9d5"
down_revision = "e5f2b8c4"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("runs", sa.Column("cluster", sa.String(), nullable=True))
    op.add_column("runs", sa.Column("agent_id", sa.String(), nullable=True))


def downgrade() -> None:
    op.drop_column("runs", "agent_id")
    op.drop_column("runs", "cluster")
