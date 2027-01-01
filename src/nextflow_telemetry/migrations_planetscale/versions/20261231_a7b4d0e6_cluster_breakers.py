"""cluster_breakers and jobs.launch_failures: stop dispatching to a failing cluster (#560).

Deploy the Worker only after this has run: its claims and run closes use both.

Revision ID: a7b4d0e6
Revises: f6a3c9d5
"""
import sqlalchemy as sa
from alembic import op

revision = "a7b4d0e6"
down_revision = "f6a3c9d5"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("jobs", sa.Column("launch_failures", sa.Integer(), nullable=False, server_default="0"))
    op.create_check_constraint("ck_jobs_launch_failures", "jobs", "launch_failures >= 0")
    op.create_table(
        "cluster_breakers",
        sa.Column("cluster", sa.String(), primary_key=True),
        sa.Column("state", sa.String(), nullable=False, server_default="closed"),
        sa.Column("failed_launches", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("wait_seconds", sa.Integer(), nullable=True),
        sa.Column("opened_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("probe_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("probe_run", sa.String(), nullable=True),
        sa.Column("reason", sa.Text(), nullable=True),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.text("now()")),
        sa.CheckConstraint("state in ('closed','open','held')", name="ck_cluster_breakers_state"),
        sa.CheckConstraint(
            "(state = 'open') = (wait_seconds is not null and probe_at is not null)",
            name="ck_cluster_breakers_open",
        ),
    )


def downgrade() -> None:
    op.drop_table("cluster_breakers")
    op.drop_constraint("ck_jobs_launch_failures", "jobs", type_="check")
    op.drop_column("jobs", "launch_failures")
