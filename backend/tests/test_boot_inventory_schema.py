"""Boot migrations that repair the inventory schema on existing databases.

Alembic is not part of the container boot path. These tests cover the two
inventory steps that must keep an upgraded database queryable:

* dropping the obsolete per-receipt cost columns without poisoning the
  transaction when a table was already removed by the qty-only migration;
* applying the iTopUp daily-cycle revision, which adds columns ``create_all``
  cannot add to an existing table.
"""

import pytest
from sqlalchemy import inspect, text
from sqlalchemy.ext.asyncio import create_async_engine
from sqlalchemy.pool import StaticPool

from app.models.base import Base
import app.models.employee  # noqa: F401
import app.models.field_sales  # noqa: F401
import app.models.house  # noqa: F401
import app.models.itopup_balance  # noqa: F401
import app.models.product  # noqa: F401
import app.models.stock  # noqa: F401
import app.models.user  # noqa: F401
from app.services import db_service


class _AsyncContext:
    def __init__(self, value):
        self.value = value

    async def __aenter__(self):
        return self.value

    async def __aexit__(self, *args):
        return False


def _fresh_engine():
    return create_async_engine(
        "sqlite+aiosqlite://",
        poolclass=StaticPool,
        connect_args={"check_same_thread": False},
    )


async def _create_schema(engine) -> None:
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)


def _column_names(connection, table: str) -> set[str]:
    return {column["name"] for column in inspect(connection).get_columns(table)}


class _FakeInspector:
    def __init__(self, schema: dict[str, set[str]]):
        self._schema = schema

    def get_table_names(self) -> list[str]:
        return list(self._schema)

    def get_columns(self, table: str) -> list[dict]:
        return [{"name": name} for name in self._schema[table]]


class _AbortingConnection:
    """Emulates PostgreSQL: one failed statement aborts the transaction."""

    def __init__(self, existing_tables: set[str]):
        self.existing_tables = existing_tables
        self.statements: list[str] = []
        self.aborted = False
        self.sync_connection = type(
            "SyncConnection",
            (),
            {"dialect": type("Dialect", (), {"name": "postgresql"})()},
        )()

    async def run_sync(self, fn, *args, **kwargs):
        return fn(None, *args, **kwargs)

    async def execute(self, statement, params=None):
        sql = str(statement)
        self.statements.append(sql)
        if not sql.startswith("ALTER TABLE"):
            return
        if self.aborted:
            raise RuntimeError("current transaction is aborted")
        table = sql.split()[2]
        if table not in self.existing_tables:
            self.aborted = True
            raise RuntimeError(f'relation "{table}" does not exist')


class _FakeEngine:
    def __init__(self, connection):
        self.connection = connection

    def begin(self):
        return _AsyncContext(self.connection)


@pytest.mark.asyncio
async def test_drop_cost_migration_targets_only_existing_tables(monkeypatch):
    """A table dropped by the qty-only migration must not abort later drops."""
    schema = {
        "product_batches": {"id", "unit_cost", "face_value"},
        "stock_documents": {"id", "unit_cost", "face_value"},
    }
    monkeypatch.setattr(db_service, "inspect", lambda _conn: _FakeInspector(schema))
    connection = _AbortingConnection(set(schema))
    db_service.STARTUP_MIGRATION_WARNINGS.clear()

    await db_service._migrate_drop_inventory_cost_columns(
        db_engine=_FakeEngine(connection)
    )

    assert connection.aborted is False
    assert db_service.STARTUP_MIGRATION_WARNINGS == []
    assert len(connection.statements) == 4
    assert all(
        "serial_units" not in sql and "stock_document_lines" not in sql
        for sql in connection.statements
    )


@pytest.mark.asyncio
async def test_drop_cost_migration_drops_columns_on_existing_tables():
    engine = _fresh_engine()
    try:
        await _create_schema(engine)
        async with engine.begin() as conn:
            for table in ("product_batches", "stock_documents"):
                await conn.execute(
                    text(f"ALTER TABLE {table} ADD COLUMN unit_cost NUMERIC(14, 2)")
                )
                await conn.execute(
                    text(f"ALTER TABLE {table} ADD COLUMN face_value NUMERIC(14, 2)")
                )

        await db_service._migrate_drop_inventory_cost_columns(db_engine=engine)

        async with engine.begin() as conn:
            for table in ("product_batches", "stock_documents"):
                columns = await conn.run_sync(_column_names, table)
                assert "unit_cost" not in columns
                assert "face_value" not in columns
    finally:
        await engine.dispose()


@pytest.mark.asyncio
async def test_itopup_boot_migration_dispatches_daily_cycle_revision(monkeypatch):
    applied: list[tuple[str, str]] = []

    def fake_apply(filename, module_name, connection):
        applied.append((filename, module_name))

    monkeypatch.setattr(db_service, "_apply_alembic_revision", fake_apply)
    connection = _AbortingConnection(set())
    db_service.STARTUP_FATAL_ERRORS.clear()

    await db_service._migrate_itopup_daily_cycle(db_engine=_FakeEngine(connection))

    assert applied == [
        ("2026_12_08_itopup_daily_cycle.py", "itopup_daily_cycle_migration")
    ]
    assert db_service.STARTUP_FATAL_ERRORS == []


@pytest.mark.asyncio
async def test_itopup_boot_migration_repairs_missing_columns():
    engine = _fresh_engine()
    try:
        await _create_schema(engine)
        async with engine.begin() as conn:
            await conn.execute(
                text("ALTER TABLE stock_documents DROP COLUMN itopup_amount")
            )
            await conn.execute(text("ALTER TABLE sales DROP COLUMN itopup_sold"))
            await conn.execute(text("ALTER TABLE sales DROP COLUMN itopup_returned"))

        await db_service._migrate_itopup_daily_cycle(db_engine=engine)

        async with engine.begin() as conn:
            document_columns = await conn.run_sync(_column_names, "stock_documents")
            sale_columns = await conn.run_sync(_column_names, "sales")
        assert "itopup_amount" in document_columns
        assert {"itopup_sold", "itopup_returned"}.issubset(sale_columns)
    finally:
        await engine.dispose()
