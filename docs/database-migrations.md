# Database migrations

Python/SQLAlchemy owns the application database. Alembic records its schema
revision in `alembic_version` alongside the application tables. Startup no longer
calls `create_all`. PostgreSQL migrations are serialized with a transaction-level
advisory lock; a failure aborts startup instead of serving an incompatible schema.

## Upgrade

Back up the database first and test restoration separately. For a local stack:

```sh
docker compose build template-service
docker compose run --rm template-service /service/.venv/bin/python -m app.migrations upgrade
docker compose up -d template-service web
```

Standalone, from `backend/` with the intended `TEMPLATE_DATABASE_URL` configured:

```sh
uv run python -m app.migrations upgrade
uv run python -m app.migrations check
```

The first migration contains a frozen schema snapshot. It creates an empty
database or checks existing table columns/types/nullability, primary keys,
foreign keys and uniqueness before adopting an existing installation. Missing
application tables/indexes are added. Existing document bytes, images and
revision bindings are retained. A mismatch fails with an actionable error;
never stamp an incompatible database or delete a volume to bypass it.

Startup upgrades by default, including in the desktop app. In Compose, set
`TEMPLATE_MIGRATE_ON_START=false` to make startup only check the revision and
refuse stale schemas.

## Add a change

From `backend/`, configure an isolated development database at the current head:

```sh
uv run alembic revision --autogenerate -m "describe the schema change"
uv run alembic upgrade head
uv run alembic check
```

Review generated operations, test both fresh installation and upgrade of a copy
of existing records, then commit the migration with the model change. Never edit
a migration already shipped. Unknown database tables are excluded from automatic
DROP suggestions.

Prefer additive migrations. Installed desktop databases upgrade in place and the
app refuses backups from a newer version. The initial baseline deliberately refuses
a destructive downgrade. Test a backup restoration in a separate database first.
