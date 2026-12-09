import pytest
from sqlalchemy import inspect, text
from sqlalchemy.ext.asyncio import create_async_engine
from sqlalchemy.pool import StaticPool

from app.services import db_service


def _fresh_engine():
    return create_async_engine(
        "sqlite+aiosqlite://",
        poolclass=StaticPool,
        connect_args={"check_same_thread": False},
    )


def _column_names(connection, table: str) -> set[str]:
    return {column["name"] for column in inspect(connection).get_columns(table)}


@pytest.mark.asyncio
async def test_drop_document_automation_migration_is_idempotent():
    engine = _fresh_engine()
    try:
        async with engine.begin() as conn:
            await conn.execute(text("CREATE TABLE houses (id INTEGER PRIMARY KEY, letterhead_image_path TEXT, letterhead_layout TEXT, letterhead_updated_by INTEGER, letterhead_updated_at TEXT)"))
            await conn.execute(text("CREATE TABLE employees (id INTEGER PRIMARY KEY)"))
            await conn.execute(text("CREATE TABLE users (id INTEGER PRIMARY KEY)"))
            await conn.execute(text("CREATE TABLE generated_documents (id INTEGER PRIMARY KEY)"))
            await conn.execute(text(
                "CREATE TABLE employee_documents ("
                "id INTEGER PRIMARY KEY, employee_id INTEGER NOT NULL, house_id INTEGER NOT NULL, "
                "generated_document_id INTEGER, input_key TEXT, doc_type TEXT NOT NULL, "
                "file_name TEXT NOT NULL, storage_path TEXT NOT NULL, file_size INTEGER NOT NULL, "
                "CONSTRAINT ck_employee_document_owner CHECK (employee_id IS NOT NULL OR generated_document_id IS NOT NULL), "
                "FOREIGN KEY(employee_id) REFERENCES employees(id), "
                "FOREIGN KEY(house_id) REFERENCES houses(id), "
                "FOREIGN KEY(generated_document_id) REFERENCES generated_documents(id))"
            ))
            await conn.execute(text("CREATE TABLE permissions (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE)"))
            await conn.execute(text("CREATE TABLE roles_permissions (role_id INTEGER NOT NULL, permission_id INTEGER NOT NULL)"))
            await conn.execute(text("INSERT INTO permissions (id, name) VALUES (1, 'documents.view'), (2, 'employees.document_view')"))
            await conn.execute(text("INSERT INTO roles_permissions (role_id, permission_id) VALUES (1, 1), (1, 2)"))

            removed_tables = (
                "document_versions", "generated_document_pages", "generated_documents",
                "document_number_sequences", "document_template_assets",
                "document_template_versions", "template_pages", "document_fields",
                "document_letterheads", "document_signatories", "document_templates",
                "document_types",
            )
            for table in removed_tables:
                if table == "generated_documents":
                    continue
                await conn.execute(text(f"CREATE TABLE {table} (id INTEGER PRIMARY KEY)"))

        await db_service._migrate_drop_document_automation(db_engine=engine)
        await db_service._migrate_drop_document_automation(db_engine=engine)

        async with engine.begin() as conn:
            table_names = await conn.run_sync(lambda sync_conn: set(inspect(sync_conn).get_table_names()))
            for table in (
                "document_versions", "generated_document_pages", "generated_documents",
                "document_number_sequences", "document_template_assets",
                "document_template_versions", "template_pages", "document_fields",
                "document_letterheads", "document_signatories", "document_templates",
                "document_types",
            ):
                assert table not in table_names

            employee_columns = await conn.run_sync(_column_names, "employee_documents")
            house_columns = await conn.run_sync(_column_names, "houses")
            assert "generated_document_id" not in employee_columns
            assert "input_key" not in employee_columns
            assert not await conn.run_sync(
                lambda sync_conn: any(
                    constraint["name"] == "ck_employee_document_owner"
                    for constraint in inspect(sync_conn).get_check_constraints("employee_documents")
                )
            )
            assert {"letterhead_image_path", "letterhead_layout", "letterhead_updated_by", "letterhead_updated_at"}.isdisjoint(house_columns)

            permission_names = (await conn.execute(text("SELECT name FROM permissions"))).scalars().all()
            role_permission_ids = (await conn.execute(text("SELECT permission_id FROM roles_permissions"))).scalars().all()
            assert "documents.view" not in permission_names
            assert role_permission_ids == [2]
    finally:
        await engine.dispose()
