"""Remove the sign-in and access-grant tables. They never held templates or reports."""
from alembic import op
import sqlalchemy as sa

revision = "0002_remove_sign_in"
down_revision = "0001_template_schema"
branch_labels = None
depends_on = None


def private_schema():
    return op.get_bind().get_execution_options().get("schema_translate_map", {}).get(None)


# SQLite can keep DDL from an interrupted run without recording the new revision,
# so both directions must be safe to repeat.
def upgrade():
    for table in ("application_login_attempts", "application_sessions", "application_users"):
        op.drop_table(table, schema=private_schema(), if_exists=True)


def downgrade():
    schema = private_schema()
    op.create_table(
        "application_login_attempts",
        sa.Column("state_hash", sa.String(length=64), nullable=False),
        sa.Column("browser_hash", sa.String(length=64), nullable=False),
        sa.Column("nonce", sa.String(length=128), nullable=False),
        sa.Column("verifier", sa.String(length=128), nullable=False),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False),
        sa.PrimaryKeyConstraint("state_hash"),
        schema=schema,
        if_not_exists=True,
    )
    op.create_table(
        "application_sessions",
        sa.Column("token_hash", sa.String(length=64), nullable=False),
        sa.Column("subject", sa.String(length=255), nullable=False),
        sa.Column("email", sa.String(length=254), nullable=False),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False),
        sa.PrimaryKeyConstraint("token_hash"),
        schema=schema,
        if_not_exists=True,
    )
    op.create_table(
        "application_users",
        sa.Column("email", sa.String(length=254), nullable=False),
        sa.Column("role", sa.String(length=12), nullable=False),
        sa.Column("updated_by", sa.String(length=254), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
        sa.PrimaryKeyConstraint("email"),
        schema=schema,
        if_not_exists=True,
    )
    for table, column in (
        ("application_login_attempts", "expires_at"),
        ("application_sessions", "email"),
        ("application_sessions", "expires_at"),
    ):
        op.create_index(f"ix_{table}_{column}", table, [column], schema=schema, if_not_exists=True)
