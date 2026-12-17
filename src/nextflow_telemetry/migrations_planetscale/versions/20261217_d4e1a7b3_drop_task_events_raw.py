"""Drop task_events.raw (#381, decided 2026-12-17).

The M7 rehearsal measured raw at 62% of the database. Every route reads the typed
columns; raw history up to cutover stays in the frozen R2 event log. Downgrade restores
an empty, nullable column.

Revision ID: d4e1a7b3
Revises: c2d9e4f1
"""
import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision = "d4e1a7b3"
down_revision = "c2d9e4f1"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.drop_column("task_events", "raw")


def downgrade() -> None:
    op.add_column("task_events", sa.Column("raw", postgresql.JSONB(), nullable=True))
