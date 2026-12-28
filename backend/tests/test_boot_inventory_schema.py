"""Boot migrations that repair the inventory schema on existing databases.

Alembic is not part of the container boot path. These tests cover the steps
that must keep an upgraded database queryable:

* dropping the obsolete per-receipt cost columns without poisoning the
  transaction when a table was already removed by the qty-only migration;
* applying the iTopUp daily-cycle revision, which adds columns ``create_all``
  cannot add to an existing table;
* applying the per-line payment-status revision, without which a sale submit
  fails with ``UndefinedColumnError`` on ``sale_lines.payment_status``;
* widening ``sale_lines.unit_price`` so four-decimal lifting prices are not
  rounded before the sale total is computed;
* applying the return-rejection revision, without which the ORM query behind
  ``GET /api/v1/inventory/returns`` fails with ``UndefinedColumnError`` on
  ``stock_documents.rejected_by``.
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


@pytest.mark.asyncio
async def test_sale_line_payment_status_boot_migration_dispatches_revision(monkeypatch):
    """Boot must reuse the checked-in revision, not duplicate its DDL."""
    applied: list[tuple[str, str]] = []

    def fake_apply(filename, module_name, connection):
        applied.append((filename, module_name))

    monkeypatch.setattr(db_service, "_apply_alembic_revision", fake_apply)
    connection = _AbortingConnection(set())
    db_service.STARTUP_FATAL_ERRORS.clear()

    await db_service._migrate_sale_line_payment_status(db_engine=_FakeEngine(connection))

    assert applied == [
        ("2026_12_16_sale_line_payment_status.py", "sale_line_payment_status_migration")
    ]
    assert db_service.STARTUP_FATAL_ERRORS == []


@pytest.mark.asyncio
async def test_sale_line_payment_status_boot_migration_repairs_existing_database():
    """An old sale_lines table gets the column with existing rows backfilled."""
    engine = _fresh_engine()
    try:
        await _create_schema(engine)
        async with engine.begin() as conn:
            await conn.execute(
                text(
                    "INSERT INTO sales (id, house_id, status, employee_id, business_date, "
                    "payment_status, total_quantity, total_amount, paid_amount, "
                    "itopup_sold, itopup_returned, is_deleted) "
                    "VALUES (1, 1, 'draft', 1, '2026-12-16', 'cash', 1, 10.00, 10.00, 0, 0, 0)"
                )
            )
            await conn.execute(
                text(
                    "INSERT INTO sale_lines (id, sale_id, product_id, quantity, "
                    "unit_price, total_amount, payment_status) "
                    "VALUES (1, 1, 1, 1, 10.00, 10.00, 'due')"
                )
            )
            await conn.execute(
                text("ALTER TABLE sale_lines DROP COLUMN payment_status")
            )

        await db_service._migrate_sale_line_payment_status(db_engine=engine)
        # Replaying on every boot must be safe.
        await db_service._migrate_sale_line_payment_status(db_engine=engine)

        async with engine.begin() as conn:
            columns = await conn.run_sync(_column_names, "sale_lines")
            status = (
                await conn.execute(
                    text("SELECT payment_status FROM sale_lines WHERE id = 1")
                )
            ).scalar_one()
        assert "payment_status" in columns
        assert status == "cash"
    finally:
        await engine.dispose()


@pytest.mark.asyncio
async def test_sale_line_unit_price_precision_boot_migration_dispatches_revision(
    monkeypatch,
):
    """Boot must reuse the checked-in revision, not duplicate its DDL."""
    applied: list[tuple[str, str]] = []

    def fake_apply(filename, module_name, connection):
        applied.append((filename, module_name))

    monkeypatch.setattr(db_service, "_apply_alembic_revision", fake_apply)
    connection = _AbortingConnection(set())
    db_service.STARTUP_FATAL_ERRORS.clear()

    await db_service._migrate_sale_line_unit_price_precision(
        db_engine=_FakeEngine(connection)
    )

    assert applied == [
        (
            "2026_12_16_sale_line_unit_price_precision.py",
            "sale_line_unit_price_precision_migration",
        )
    ]
    assert db_service.STARTUP_FATAL_ERRORS == []


@pytest.mark.asyncio
async def test_counter_sales_boot_migration_dispatches_revision(monkeypatch):
    """Boot must reuse the checked-in revision for nullable sales.employee_id."""
    applied: list[tuple[str, str]] = []

    def fake_apply(filename, module_name, connection):
        applied.append((filename, module_name))

    monkeypatch.setattr(db_service, "_apply_alembic_revision", fake_apply)
    connection = _AbortingConnection(set())
    db_service.STARTUP_FATAL_ERRORS.clear()

    await db_service._migrate_counter_sales_employee_id(
        db_engine=_FakeEngine(connection)
    )

    assert applied == [
        (
            "2026_12_28_counter_sales.py",
            "counter_sales_employee_id_migration",
        )
    ]
    assert db_service.STARTUP_FATAL_ERRORS == []


@pytest.mark.asyncio
async def test_init_db_registers_sale_line_payment_status_boot_step(monkeypatch):
    """A deploy without the init_db call keeps serving the incompatible schema."""
    import app.services.database_backup_service as backup_service
    import app.services.employee_documents as employee_documents
    import app.services.house_documents as house_documents
    import app.services.permission_sync as permission_sync

    called: list[str] = []

    async def noop(*args, **kwargs):
        return None

    def noop_sync(*args, **kwargs):
        return None

    for name in dir(db_service):
        if name.startswith(("_migrate_", "_drop_", "_sync_")):
            monkeypatch.setattr(db_service, name, noop)

    async def record_step():
        called.append("sale_line_payment_status")

    monkeypatch.setattr(db_service, "_migrate_sale_line_payment_status", record_step)
    monkeypatch.setattr(employee_documents, "ensure_storage_dirs", noop_sync)
    monkeypatch.setattr(employee_documents, "cleanup_stale_staging_files", noop_sync)
    monkeypatch.setattr(house_documents, "ensure_storage_dir", noop_sync)
    monkeypatch.setattr(permission_sync, "sync_permissions_from_config", noop)
    monkeypatch.setattr(backup_service, "reconcile_running_backups", lambda *a, **k: 0)

    class _SessionContext:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return False

        async def commit(self):
            return None

    monkeypatch.setattr(db_service, "async_session", _SessionContext)

    class _Connection:
        async def run_sync(self, fn, *args, **kwargs):
            return None

    monkeypatch.setattr(db_service, "engine", _FakeEngine(_Connection()))
    db_service.STARTUP_FATAL_ERRORS.clear()

    await db_service.init_db()

    assert called == ["sale_line_payment_status"]
    assert db_service.STARTUP_FATAL_ERRORS == []


@pytest.mark.asyncio
async def test_return_reject_boot_migration_adds_columns_on_existing_database():
    """Pre-revision deployments must gain the rejection columns on boot."""
    from sqlalchemy import Column, MetaData, Table
    from sqlalchemy.schema import CreateTable

    from app.models.stock import StockDocument

    engine = _fresh_engine()
    try:
        # SQLite cannot DROP COLUMN when a foreign key references it, so model
        # the pre-revision table directly (as an older PostgreSQL deployment
        # looks before 2026_12_28_return_reject). Foreign keys are omitted here
        # because the revision only inspects column names and adds plain columns.
        legacy = Table(
            "stock_documents",
            MetaData(),
            *(
                Column(
                    column.name,
                    column.type,
                    nullable=column.nullable,
                    primary_key=column.primary_key,
                )
                for column in StockDocument.__table__.columns
                if column.name not in {"rejected_by", "rejected_at", "reject_reason"}
            ),
        )
        async with engine.begin() as conn:
            await conn.run_sync(lambda sync_conn: sync_conn.execute(CreateTable(legacy)))
            assert not {"rejected_by", "rejected_at", "reject_reason"} & await conn.run_sync(
                _column_names, "stock_documents"
            )

        db_service.STARTUP_FATAL_ERRORS.clear()
        await db_service._migrate_return_reject_columns(db_engine=engine)
        # Replaying on every boot must be safe.
        await db_service._migrate_return_reject_columns(db_engine=engine)

        async with engine.begin() as conn:
            columns = await conn.run_sync(_column_names, "stock_documents")
        assert {"rejected_by", "rejected_at", "reject_reason"} <= columns
        assert db_service.STARTUP_FATAL_ERRORS == []
    finally:
        await engine.dispose()


@pytest.mark.asyncio
async def test_init_db_registers_return_reject_boot_step(monkeypatch):
    """A deploy without the init_db call keeps serving the incompatible schema."""
    import app.services.database_backup_service as backup_service
    import app.services.employee_documents as employee_documents
    import app.services.house_documents as house_documents
    import app.services.permission_sync as permission_sync

    called: list[str] = []

    async def noop(*args, **kwargs):
        return None

    def noop_sync(*args, **kwargs):
        return None

    for name in dir(db_service):
        if name.startswith(("_migrate_", "_drop_", "_sync_")):
            monkeypatch.setattr(db_service, name, noop)

    async def record_step():
        called.append("return_reject")

    monkeypatch.setattr(db_service, "_migrate_return_reject_columns", record_step)
    monkeypatch.setattr(employee_documents, "ensure_storage_dirs", noop_sync)
    monkeypatch.setattr(employee_documents, "cleanup_stale_staging_files", noop_sync)
    monkeypatch.setattr(house_documents, "ensure_storage_dir", noop_sync)
    monkeypatch.setattr(permission_sync, "sync_permissions_from_config", noop)
    monkeypatch.setattr(backup_service, "reconcile_running_backups", lambda *a, **k: 0)

    class _SessionContext:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return False

        async def commit(self):
            return None

    monkeypatch.setattr(db_service, "async_session", _SessionContext)

    class _Connection:
        async def run_sync(self, fn, *args, **kwargs):
            return None

    monkeypatch.setattr(db_service, "engine", _FakeEngine(_Connection()))
    db_service.STARTUP_FATAL_ERRORS.clear()

    await db_service.init_db()

    assert called == ["return_reject"]
    assert db_service.STARTUP_FATAL_ERRORS == []
