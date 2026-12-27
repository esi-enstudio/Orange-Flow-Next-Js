import json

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


@pytest.mark.asyncio
async def test_drop_sim_inventory_migration_is_idempotent():
    engine = _fresh_engine()
    try:
        async with engine.begin() as conn:
            await conn.execute(text("CREATE TABLE houses (id INTEGER PRIMARY KEY)"))
            await conn.execute(text(
                "CREATE TABLE sim_inventory (id INTEGER PRIMARY KEY, house_id INTEGER NOT NULL)"
            ))
            await conn.execute(text(
                "CREATE TABLE sim_replacement_requests ("
                "id INTEGER PRIMARY KEY, request_number TEXT, "
                "sim_inventory_id INTEGER REFERENCES sim_inventory(id))"
            ))
            await conn.execute(text(
                "CREATE TABLE sim_stock_movements ("
                "id INTEGER PRIMARY KEY, sim_inventory_id INTEGER REFERENCES sim_inventory(id), "
                "movement_type TEXT, quantity INTEGER)"
            ))
            await conn.execute(text(
                "CREATE TABLE subscription_packages (id INTEGER PRIMARY KEY, allowed_modules TEXT)"
            ))
            await conn.execute(text(
                "INSERT INTO subscription_packages (id, allowed_modules) VALUES "
                "(1, '[\"sim_management\", \"/sim-inventory\", \"/sim-replacement\"]'), "
                "(2, '[\"reports\"]')"
            ))
            await conn.execute(text(
                "CREATE TABLE permissions (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE)"
            ))
            await conn.execute(text(
                "CREATE TABLE roles_permissions (role_id INTEGER NOT NULL, permission_id INTEGER NOT NULL)"
            ))
            await conn.execute(text(
                "INSERT INTO permissions (name) VALUES ('sim_inventory.view'), ('sim_replacement.view')"
            ))
            await conn.execute(text(
                "INSERT INTO roles_permissions (role_id, permission_id) "
                "SELECT 1, id FROM permissions"
            ))

        await db_service._migrate_drop_sim_inventory_module(db_engine=engine)
        await db_service._migrate_drop_sim_inventory_module(db_engine=engine)

        async with engine.begin() as conn:
            table_names = await conn.run_sync(
                lambda sync_conn: set(inspect(sync_conn).get_table_names())
            )
            assert "sim_inventory" not in table_names
            request_columns = await conn.run_sync(
                lambda sync_conn: {
                    column["name"] for column in inspect(sync_conn).get_columns("sim_replacement_requests")
                }
            )
            movement_columns = await conn.run_sync(
                lambda sync_conn: {
                    column["name"] for column in inspect(sync_conn).get_columns("sim_stock_movements")
                }
            )
            assert "sim_inventory_id" not in request_columns
            assert "sim_inventory_id" not in movement_columns

            permission_names = (
                await conn.execute(text("SELECT name FROM permissions"))
            ).scalars().all()
            assert permission_names == ["sim_replacement.view"]
            role_links = (
                await conn.execute(text("SELECT COUNT(*) FROM roles_permissions"))
            ).scalar()
            assert role_links == 1

            plan_rows = (
                await conn.execute(
                    text("SELECT id, allowed_modules FROM subscription_packages ORDER BY id")
                )
            ).fetchall()
            assert json.loads(plan_rows[0][1]) == ["sim_management", "/sim-replacement"]
            assert json.loads(plan_rows[1][1]) == ["reports"]
    finally:
        await engine.dispose()
