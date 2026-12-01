"""task_events time index for the historical routes (ADR-0014 §5, #446).

Every historical query filters a time window without a process, so without this index
each request is a full scan. A plain (not CONCURRENTLY) index: Alembic runs it in a
transaction, and task_events is empty or small when it runs, before the backfill.

Revision ID: c2d9e4f1
Revises: 7f3c2a10
"""
from alembic import op

revision = "c2d9e4f1"
down_revision = "7f3c2a10"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_index("ix_task_events_utc_time", "task_events", ["utc_time"])


def downgrade() -> None:
    op.drop_index("ix_task_events_utc_time", table_name="task_events")
