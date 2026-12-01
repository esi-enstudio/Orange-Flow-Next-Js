import importlib.util
import json
import logging
import re
from pathlib import Path
from sqlalchemy.ext.asyncio import create_async_engine, async_sessionmaker
from sqlalchemy import func, inspect, or_, select, text
from config.settings import DATABASE_URL
from app.models.base import Base
from app.utils.timezone import now_naive
import app.models.user
import app.models.house
import app.models.role
import app.models.live_activation
import app.models.retailer
import app.models.retailer_marking
import app.models.route
import app.models.rule_config
import app.models.employee
from app.models.employee import DEMO_EMPLOYEE_ID_PREFIX
import app.models.employee_document
import app.models.house_document
import app.models.supervisor_assignment
import app.models.bts
import app.models.ga_filter
import app.models.mela
import app.models.activation
import app.models.subscription
import app.models.itopup_detail
import app.models.scratch_card_issue
import app.models.sim_issue
import app.models.sync_history
import app.models.house_target
import app.models.supervisor_target
import app.models.rso_target
import app.models.active_lso_config
import app.models.active_sso_config
import app.models.bp_target
import app.models.activity_log
import app.models.app_setting
import app.models.scratch_card_serial
import app.models.lifting
import app.models.zoom_in
import app.models.commission
import app.models.product
import app.models.todo
import app.models.cv
import app.models.itopup_balance
import app.models.whatsapp_schedule
import app.models.whatsapp_contact
import app.models.ga_report_event
import app.models.ga_report_template
import app.models.ga_report_target
import app.models.database_backup
import app.models.notification
import app.models.documents

logger = logging.getLogger(__name__)

# Fatal startup problems found by migrations. `main.py` checks this after
# `init_db()` and refuses to serve traffic when it is non-empty — a
# half-migrated database must not take requests (e.g. the fail-closed billing
# rollout failing would otherwise lock every plan-less tenant out).
STARTUP_FATAL_ERRORS: list[str] = []

# Non-fatal startup migration problems ("<step>: <error>" per failed step). A
# legacy column/index conflict is routine on old databases, so the boot
# continues - but it is logged with a traceback and listed in one summary line
# instead of vanishing into a single buried warning.
STARTUP_MIGRATION_WARNINGS: list[str] = []


def _startup_fatal(message: str, error: Exception | None = None) -> None:
    """Record a boot-blocking failure; ``main.py`` exits when the list is non-empty."""
    STARTUP_FATAL_ERRORS.append(message)
    logger.critical("FATAL: %s", message, exc_info=error)


def _migration_warning(name: str, error: Exception) -> None:
    """Record a non-fatal migration problem with its full traceback."""
    STARTUP_MIGRATION_WARNINGS.append(f"{name}: {error}")
    logger.exception("Migration warning (%s): %s", name, error)

# Stable PostgreSQL advisory-lock key for the billing rollout migration, so
# concurrent workers serialize instead of each inserting a subscription.
_BILLING_MIGRATION_LOCK_KEY = 7_312_604_118

engine = create_async_engine(
    DATABASE_URL,
    echo=False,
    pool_size=50,
    max_overflow=30,
    pool_pre_ping=True,
    pool_recycle=3600,
)
async_session = async_sessionmaker(engine, expire_on_commit=False)

async def _migrate_retailer_filter_tag_id():
    try:
        async with engine.begin() as conn:
            result = await conn.execute(text(
                "SELECT column_name FROM information_schema.columns WHERE table_name='retailer_filters' AND column_name='tag_id'"
            ))
            if result.scalar():
                return
            logger.info("Migrating retailer_filters: adding tag_id column...")
            await conn.execute(text("ALTER TABLE retailer_filters ADD COLUMN tag_id INTEGER"))
            await conn.execute(text(
                "UPDATE retailer_filters rf SET tag_id = ft.id FROM filter_tags ft "
                "WHERE rf.tag = ft.name AND rf.house_id = ft.house_id"
            ))
            await conn.execute(text("ALTER TABLE retailer_filters ALTER COLUMN tag_id SET NOT NULL"))
            await conn.execute(text("ALTER TABLE retailer_filters DROP COLUMN IF EXISTS tag"))
            await conn.execute(text(
                "ALTER TABLE retailer_filters DROP CONSTRAINT IF EXISTS uix_house_retailer_filter"
            ))
            await conn.execute(text(
                "ALTER TABLE retailer_filters ADD CONSTRAINT uix_house_retailer_tag "
                "UNIQUE (house_id, retailer_id, tag_id)"
            ))
            await conn.execute(text(
                "ALTER TABLE retailer_filters ADD CONSTRAINT fk_retailer_filters_tag_id "
                "FOREIGN KEY (tag_id) REFERENCES filter_tags(id) ON DELETE CASCADE"
            ))
            logger.info("Migration complete: retailer_filters.tag_id")
    except Exception as e:
        _migration_warning("retailer_filters.tag_id", e)

async def _migrate_retailer_markings():
    """One-time migration of legacy filter_tags/retailer_filters into the global
    retailer_markings/retailer_marking_assignments tables.

    - Each distinct tag name becomes one global marking (code = UPPER(name)).
    - Each retailer_filters row becomes an active assignment.
      Cross-house tags with the same name collapse into the single global marking.
    - `retailer_markings` is unique on both name and code, and two tag names that
      differ only by case map to the same UPPER(name) code. The markings INSERT
      therefore dedupes on the code and uses a bare ON CONFLICT DO NOTHING so a
      collision with either constraint is skipped instead of aborting the run.
    Idempotent: guarded by the presence of migrated markings; both INSERTs use
    ON CONFLICT DO NOTHING so a partial re-run is safe.
    """
    try:
        async with engine.begin() as conn:
            migrated_count = (await conn.execute(text(
                "SELECT COUNT(*) FROM retailer_markings WHERE description = 'Migrated from filter_tags'"
            ))).scalar() or 0
            if migrated_count > 0:
                return
            logger.info("Migrating filter_tags -> retailer_markings ...")
            await conn.execute(text(
                "INSERT INTO retailer_markings (name, code, status, description, created_at, is_deleted) "
                "SELECT DISTINCT ON (UPPER(ft.name)) ft.name, UPPER(ft.name), 'active', 'Migrated from filter_tags', NOW(), false "
                "FROM (SELECT DISTINCT name FROM filter_tags) ft ORDER BY UPPER(ft.name) "
                "ON CONFLICT DO NOTHING"
            ))
            await conn.execute(text(
                "INSERT INTO retailer_marking_assignments "
                "(retailer_id, marking_id, status, effective_from, assigned_at, created_at, remarks) "
                "SELECT DISTINCT rf.retailer_id, rm.id, 'active', COALESCE(rf.created_at, NOW()), NOW(), NOW(), "
                "'Migrated from retailer_filters' "
                "FROM retailer_filters rf "
                "JOIN filter_tags ft ON ft.id = rf.tag_id "
                "JOIN retailer_markings rm ON rm.code = UPPER(ft.name) "
                "WHERE rm.is_deleted = false "
                # Bare ON CONFLICT DO NOTHING: the active-row guard is a partial
                # unique index (status = 'active'), so a column-list conflict
                # target would no longer find a matching index.
                "ON CONFLICT DO NOTHING"
            ))
            logger.info("Migration complete: retailer_markings")
    except Exception as e:
        _migration_warning("retailer_markings", e)

async def _migrate_retailer_markings_hard_delete():
    """retailer_markings uses hard delete only (no soft delete).

    - Sets a server default so raw INSERTs can never leave is_deleted NULL.
    - Backfills legacy rows that carry NULL (from older raw INSERTs).
    - Physically removes rows that were previously soft-deleted.
    Idempotent and safe to run on every startup.
    """
    try:
        async with engine.begin() as conn:
            await conn.execute(text(
                "ALTER TABLE retailer_markings ALTER COLUMN is_deleted SET DEFAULT false"
            ))
            await conn.execute(text(
                "UPDATE retailer_markings SET is_deleted = false WHERE is_deleted IS NULL"
            ))
            await conn.execute(text(
                "DELETE FROM retailer_markings WHERE is_deleted = true"
            ))
            logger.info("Migration complete: retailer_markings hard delete normalization")
    except Exception as e:
        _migration_warning("retailer_markings hard delete", e)

async def _migrate_retailer_marking_auto_source():
    """Auto-managed markings: add `retailer_markings.auto_source`.

    The column binds a marking to the employees' assisted codes (values:
    `bp_assisted` / `rso_assisted`). Existing BP and RSO markings — the ones that
    have always been maintained from assisted codes by hand — are adopted once,
    when the column is first created. A later manual clear is never re-applied.
    Idempotent: the backfill only runs on the run that adds the column.
    """
    try:
        async with engine.begin() as conn:
            result = await conn.execute(text(
                "SELECT column_name FROM information_schema.columns "
                "WHERE table_name='retailer_markings' AND column_name='auto_source'"
            ))
            if result.scalar():
                return
            logger.info("Migrating retailer_markings: adding auto_source column...")
            await conn.execute(text(
                "ALTER TABLE retailer_markings ADD COLUMN auto_source VARCHAR(30)"
            ))
            await conn.execute(text(
                "CREATE INDEX IF NOT EXISTS ix_retailer_markings_auto_source "
                "ON retailer_markings (auto_source)"
            ))
            adopted = (await conn.execute(text(
                "UPDATE retailer_markings SET auto_source = CASE "
                "WHEN UPPER(code) = 'BP' THEN 'bp_assisted' "
                "WHEN UPPER(code) = 'RSO' THEN 'rso_assisted' END "
                "WHERE auto_source IS NULL AND UPPER(code) IN ('BP', 'RSO')"
            ))).rowcount
            logger.info(
                "Migration complete: retailer_markings.auto_source (%s marking(s) adopted)",
                adopted,
            )
    except Exception as e:
        _migration_warning("retailer_markings.auto_source", e)


async def _migrate_retailer_marking_assignment_unique():
    """Only one *active* assignment per (retailer, marking) — history stays append-only.

    The original unique constraint covered (retailer_id, marking_id, status), which
    allowed at most one active AND one inactive row per pair. Removing a marking a
    second time then collided with the tombstone row and raised a 500. It is
    replaced by a partial unique index that only guards the active row, so
    assign -> remove -> assign -> remove keeps a full audit trail.
    Idempotent and safe to run on every startup.
    """
    try:
        async with engine.begin() as conn:
            await conn.execute(text(
                "ALTER TABLE retailer_marking_assignments "
                "DROP CONSTRAINT IF EXISTS uq_retailer_marking_active"
            ))
            await conn.execute(text(
                "CREATE UNIQUE INDEX IF NOT EXISTS uq_retailer_marking_active "
                "ON retailer_marking_assignments (retailer_id, marking_id) "
                "WHERE status = 'active'"
            ))
            logger.info("Migration complete: retailer_marking_assignments active-row unique index")
    except Exception as e:
        _migration_warning("retailer_marking_assignments unique", e)


async def _sync_retailer_markings_on_startup():
    """Rebuild auto-managed markings once per boot.

    Skipped while the employees table is still empty (fresh install before the
    first employee import) so nothing is wiped on an incomplete dataset.
    """
    try:
        from app.services.retailer_marking_auto_service import run_auto_marking_sync

        async with async_session() as session:
            employee_count = (await session.execute(
                text("SELECT COUNT(*) FROM employees")
            )).scalar() or 0
            if not employee_count:
                return
            summary = await run_auto_marking_sync(session)
            if summary and (summary["added"] or summary["removed"]):
                logger.info(
                    "Auto marking sync (startup): %s added, %s removed",
                    summary["added"], summary["removed"],
                )
    except Exception as e:
        logger.warning(f"Startup auto marking sync skipped: {e}")


async def _migrate_app_settings_daily_sync():
    try:
        async with engine.begin() as conn:
            result = await conn.execute(text(
                "SELECT column_name FROM information_schema.columns WHERE table_name='app_settings' AND column_name='is_daily_sync_enabled'"
            ))
            if result.scalar():
                return
            logger.info("Migrating app_settings: adding is_daily_sync_enabled column...")
            await conn.execute(text(
                "ALTER TABLE app_settings ADD COLUMN is_daily_sync_enabled INTEGER NOT NULL DEFAULT 1"
            ))
            logger.info("Migration complete: app_settings.is_daily_sync_enabled")
    except Exception as e:
        _migration_warning("app_settings.is_daily_sync_enabled", e)

async def _migrate_app_settings_favicon():
    try:
        async with engine.begin() as conn:
            result = await conn.execute(text(
                "SELECT column_name FROM information_schema.columns WHERE table_name='app_settings' AND column_name='favicon'"
            ))
            if result.scalar():
                return
            logger.info("Migrating app_settings: adding favicon column...")
            await conn.execute(text(
                "ALTER TABLE app_settings ADD COLUMN favicon VARCHAR(255)"
            ))
            logger.info("Migration complete: app_settings.favicon")
    except Exception as e:
        _migration_warning("app_settings.favicon", e)

async def _migrate_app_settings_sim_serial_length():
    try:
        async with engine.begin() as conn:
            result = await conn.execute(text(
                "SELECT column_name FROM information_schema.columns WHERE table_name='app_settings' AND column_name='sim_serial_length'"
            ))
            if result.scalar():
                return
            logger.info("Migrating app_settings: adding sim_serial_length column...")
            await conn.execute(text(
                "ALTER TABLE app_settings ADD COLUMN sim_serial_length INTEGER NOT NULL DEFAULT 18"
            ))
            logger.info("Migration complete: app_settings.sim_serial_length")
    except Exception as e:
        _migration_warning("app_settings.sim_serial_length", e)

async def _migrate_app_settings_maintenance():
    """Adds maintenance mode columns (flag + grace start + message + audit)."""
    columns = [
        ("maintenance_enabled", "ALTER TABLE app_settings ADD COLUMN maintenance_enabled INTEGER NOT NULL DEFAULT 0"),
        ("maintenance_enabled_at", "ALTER TABLE app_settings ADD COLUMN maintenance_enabled_at TIMESTAMP"),
        ("maintenance_message", "ALTER TABLE app_settings ADD COLUMN maintenance_message TEXT"),
        ("maintenance_updated_at", "ALTER TABLE app_settings ADD COLUMN maintenance_updated_at TIMESTAMP"),
        ("maintenance_updated_by", "ALTER TABLE app_settings ADD COLUMN maintenance_updated_by INTEGER"),
    ]
    try:
        async with engine.begin() as conn:
            for name, ddl in columns:
                result = await conn.execute(text(
                    f"SELECT column_name FROM information_schema.columns WHERE table_name='app_settings' AND column_name='{name}'"
                ))
                if result.scalar():
                    continue
                logger.info(f"Migrating app_settings: adding {name} column...")
                await conn.execute(text(ddl))
            logger.info("Migration complete: app_settings maintenance columns")
    except Exception as e:
        _migration_warning("app_settings maintenance", e)


async def _migrate_app_settings_google_oauth():
    columns = [
        (
            "google_oauth_client_id",
            "ALTER TABLE app_settings ADD COLUMN google_oauth_client_id VARCHAR(512)",
        ),
        (
            "google_oauth_client_secret_encrypted",
            "ALTER TABLE app_settings ADD COLUMN google_oauth_client_secret_encrypted TEXT",
        ),
        (
            "google_oauth_redirect_uri",
            "ALTER TABLE app_settings ADD COLUMN google_oauth_redirect_uri VARCHAR(2048)",
        ),
    ]
    try:
        async with engine.begin() as conn:
            for name, ddl in columns:
                result = await conn.execute(
                    text(
                        "SELECT column_name FROM information_schema.columns "
                        f"WHERE table_name='app_settings' AND column_name='{name}'"
                    )
                )
                if result.scalar():
                    continue
                logger.info("Migrating app_settings: adding %s column...", name)
                await conn.execute(text(ddl))
            logger.info("Migration complete: app_settings Google OAuth columns")
    except Exception as e:
        _migration_warning("app_settings Google OAuth", e)


INDEX_MIGRATIONS = [
    # activations table
    ("ix_activations_house_id", "CREATE INDEX IF NOT EXISTS ix_activations_house_id ON activations (house_id)"),
    ("ix_activations_product_code", "CREATE INDEX IF NOT EXISTS ix_activations_product_code ON activations (product_code)"),
    ("ix_activations_house_date", "CREATE INDEX IF NOT EXISTS ix_activations_house_date ON activations (house_id, activation_date)"),
    ("ix_activations_retailer_id", "CREATE INDEX IF NOT EXISTS ix_activations_retailer_id ON activations (retailer_id)"),
    # itopup_details table
    ("ix_itopup_details_house_id", "CREATE INDEX IF NOT EXISTS ix_itopup_details_house_id ON itopup_details (house_id)"),
    ("ix_itopup_details_house_date", "CREATE INDEX IF NOT EXISTS ix_itopup_details_house_date ON itopup_details (house_id, report_date)"),
    # scratch_card_issues table
    ("ix_scratch_card_issues_house_id", "CREATE INDEX IF NOT EXISTS ix_scratch_card_issues_house_id ON scratch_card_issues (house_id)"),
    ("ix_scratch_card_issues_house_date", "CREATE INDEX IF NOT EXISTS ix_scratch_card_issues_house_date ON scratch_card_issues (house_id, issue_date)"),
    # sim_issues table
    ("ix_sim_issues_house_id", "CREATE INDEX IF NOT EXISTS ix_sim_issues_house_id ON sim_issues (house_id)"),
    ("ix_sim_issues_house_date", "CREATE INDEX IF NOT EXISTS ix_sim_issues_house_date ON sim_issues (house_id, issue_date)"),
    # live_activations table
    ("ix_live_activations_house_id", "CREATE INDEX IF NOT EXISTS ix_live_activations_house_id ON live_activations (house_id)"),
    ("ix_live_activations_product_code", "CREATE INDEX IF NOT EXISTS ix_live_activations_product_code ON live_activations (product_code)"),
    ("ix_live_activations_activation_date", "CREATE INDEX IF NOT EXISTS ix_live_activations_activation_date ON live_activations (activation_date)"),
    # sync_history table
    ("ix_sync_history_house_id", "CREATE INDEX IF NOT EXISTS ix_sync_history_house_id ON sync_history (house_id)"),
    ("ix_sync_history_module_name", "CREATE INDEX IF NOT EXISTS ix_sync_history_module_name ON sync_history (module_name)"),
    ("ix_sync_history_sync_date", "CREATE INDEX IF NOT EXISTS ix_sync_history_sync_date ON sync_history (sync_date)"),
    # retailer_filters table
    ("ix_retailer_filters_retailer_id", "CREATE INDEX IF NOT EXISTS ix_retailer_filters_retailer_id ON retailer_filters (retailer_id)"),
    ("ix_retailer_filters_tag_id", "CREATE INDEX IF NOT EXISTS ix_retailer_filters_tag_id ON retailer_filters (tag_id)"),
    # retailers table
    ("ix_retailers_house_id", "CREATE INDEX IF NOT EXISTS ix_retailers_house_id ON retailers (house_id)"),
    ("ix_retailers_house_employee", "CREATE INDEX IF NOT EXISTS ix_retailers_house_employee ON retailers (house_id, employee_id)"),
    # filter_tags table
    ("ix_filter_tags_name", "CREATE INDEX IF NOT EXISTS ix_filter_tags_name ON filter_tags (name)"),
]

async def _migrate_indexes():
    for name, sql in INDEX_MIGRATIONS:
        try:
            async with engine.begin() as conn:
                await conn.execute(text(sql))
        except Exception as e:
            logger.warning(f"Index migration warning ({name}): {e}")
    logger.info("Index migrations complete")

async def _migrate_live_activation_date_type():
    try:
        async with engine.begin() as conn:
            result = await conn.execute(text(
                "SELECT data_type FROM information_schema.columns WHERE table_name='live_activations' AND column_name='activation_date'"
            ))
            current_type = result.scalar()
            if current_type and current_type.lower() == 'date':
                return
            logger.info("Migrating live_activations: changing activation_date from VARCHAR to DATE...")
            await conn.execute(text("ALTER TABLE live_activations ALTER COLUMN activation_date TYPE DATE USING activation_date::date"))
            logger.info("Migration complete: live_activations.activation_date  DATE")
    except Exception as e:
        _migration_warning("live_activations.activation_date", e)

async def _migrate_bp_target_remove_soft_delete():
    try:
        async with engine.begin() as conn:
            result = await conn.execute(text(
                "SELECT column_name FROM information_schema.columns WHERE table_name='bp_targets' AND column_name='is_deleted'"
            ))
            if not result.scalar():
                return
            logger.info("Migrating bp_targets: removing soft delete columns...")
            await conn.execute(text("DROP INDEX IF EXISTS ix_bp_targets_is_deleted"))
            await conn.execute(text("ALTER TABLE bp_targets DROP COLUMN IF EXISTS deleted_by"))
            await conn.execute(text("ALTER TABLE bp_targets DROP COLUMN IF EXISTS deleted_at"))
            await conn.execute(text("ALTER TABLE bp_targets DROP COLUMN IF EXISTS is_deleted"))
            logger.info("Migration complete: bp_targets soft delete removed")
    except Exception as e:
        _migration_warning("bp_targets remove soft delete", e)


async def _migrate_live_c2c_drop_soft_delete():
    """Live C2C is a replace-all snapshot table, so row-level soft delete has no
    meaning (see docs/agents/database.md -> Soft Delete Exemptions)."""
    try:
        async with engine.begin() as conn:
            result = await conn.execute(text(
                "SELECT column_name FROM information_schema.columns WHERE table_name='live_c2c' AND column_name='is_deleted'"
            ))
            if not result.scalar():
                return
            logger.info("Migrating live_c2c: removing soft delete columns...")
            await conn.execute(text("DROP INDEX IF EXISTS ix_live_c2c_is_deleted"))
            await conn.execute(text("ALTER TABLE live_c2c DROP COLUMN IF EXISTS deleted_by"))
            await conn.execute(text("ALTER TABLE live_c2c DROP COLUMN IF EXISTS deleted_at"))
            await conn.execute(text("ALTER TABLE live_c2c DROP COLUMN IF EXISTS is_deleted"))
            logger.info("Migration complete: live_c2c soft delete removed")
    except Exception as e:
        _migration_warning("live_c2c remove soft delete", e)


def _apply_live_c2c_entity_ids_migration(connection):
    from alembic.operations import Operations
    from alembic.runtime.migration import MigrationContext

    migration_path = (
        Path(__file__).resolve().parents[2]
        / "alembic"
        / "versions"
        / "c2c1d2e3f4a5_store_live_c2c_entity_ids.py"
    )
    spec = importlib.util.spec_from_file_location(
        "live_c2c_entity_ids_migration",
        migration_path,
    )
    if spec is None or spec.loader is None:
        raise RuntimeError(f"Could not load migration at {migration_path}")

    migration = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(migration)
    context = MigrationContext.configure(connection)
    with Operations.context(context):
        migration.upgrade()


async def _migrate_live_c2c_entity_ids():
    """Apply the existing Alembic conversion when startup finds the legacy schema."""
    try:
        async with engine.begin() as conn:
            result = await conn.execute(text(
                """
                SELECT column_name, data_type
                FROM information_schema.columns
                WHERE table_schema = current_schema()
                  AND table_name = 'live_c2c'
                """
            ))
            columns = {row.column_name: row.data_type for row in result}
            if not columns:
                return

            if (
                columns.get("from_msisdn") == "integer"
                and columns.get("to_msisdn") == "integer"
                and "on_route" in columns
            ):
                return

            is_legacy_schema = (
                columns.get("from_msisdn") == "character varying"
                and columns.get("to_msisdn") == "character varying"
                and "on_route" not in columns
                and "from_employee_id" not in columns
                and "to_retailer_id" not in columns
            )
            if not is_legacy_schema:
                raise RuntimeError(
                    "live_c2c has a partially migrated or unsupported schema"
                )

            logger.info("Migrating live_c2c MSISDN values to entity IDs...")
            await conn.run_sync(_apply_live_c2c_entity_ids_migration)
            logger.info("Migration complete: live_c2c entity IDs and route status")
    except Exception as error:
        _startup_fatal("live_c2c entity ID migration failed", error)


# Serializes concurrent boots of the additive-column steps. Distinct from the
# billing lock so the two independent migration groups never block each other.
_BOOT_COLUMN_LOCK_KEY = 7_312_604_119


def _apply_alembic_revision(migration_filename: str, module_name: str, connection):
    """Run one existing Alembic revision against a boot connection.

    Alembic is not in the container boot path. Calling the revision directly
    keeps one definition of each schema change; the `has_column` guards in
    those revisions also make a later `alembic upgrade head` a no-op.
    """
    from alembic.operations import Operations
    from alembic.runtime.migration import MigrationContext

    migration_path = (
        Path(__file__).resolve().parents[2] / "alembic" / "versions" / migration_filename
    )
    spec = importlib.util.spec_from_file_location(module_name, migration_path)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"Could not load migration at {migration_path}")

    migration = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(migration)
    context = MigrationContext.configure(connection)
    with Operations.context(context):
        migration.upgrade()


async def _ensure_boot_column(
    *, db_engine, table: str, column: str, migration_filename: str, module_name: str
):
    """Add an ORM-selected column on databases created before its revision.

    The revision always runs; its own guards skip DDL that is already present
    but still perform repairs such as backfills and missing indexes/FKs. The
    advisory lock serializes concurrent boots, and the whole change shares one
    transaction. Failure is boot-blocking: serving traffic with a missing
    column makes every affected query fail.
    """
    active_engine = db_engine or engine
    try:
        async with active_engine.begin() as connection:
            if connection.sync_connection.dialect.name == "postgresql":
                await connection.execute(
                    text("SELECT pg_advisory_xact_lock(:key)"),
                    {"key": _BOOT_COLUMN_LOCK_KEY},
                )
            logger.info("Checking %s.%s on boot...", table, column)
            await connection.run_sync(
                lambda sync_conn: _apply_alembic_revision(
                    migration_filename, module_name, sync_conn
                )
            )
            logger.info("Migration complete: %s.%s", table, column)
    except Exception as error:
        _startup_fatal(f"boot column {table}.{column} migration failed", error)


async def _migrate_document_page_builder(db_engine=None):
    """New page tables plus generated-document soft-delete columns.

    ``create_all`` above creates the two new tables on an existing database;
    this revision is still always invoked so the added soft-delete columns and
    their indexes are repaired on a partially migrated deployment.
    """
    await _ensure_boot_column(
        db_engine=db_engine,
        table="generated_documents",
        column="is_deleted",
        migration_filename="e9f1a2b3c4d5_add_document_page_builder.py",
        module_name="document_page_builder_migration",
    )


async def _migrate_live_c2c_inbound_files_destination(db_engine=None):
    await _ensure_boot_column(
        db_engine=db_engine,
        table="live_c2c_inbound_files",
        column="destination_group_jid",
        migration_filename="e1f2a3b4c5d6_snapshot_live_c2c_delivery_destination.py",
        module_name="live_c2c_destination_migration",
    )


async def _migrate_live_c2c_oauth_return_path(db_engine=None):
    await _ensure_boot_column(
        db_engine=db_engine,
        table="live_c2c_automation_configs",
        column="oauth_return_path",
        migration_filename="e2f3a4b5c6d7_add_live_c2c_oauth_return_path.py",
        module_name="live_c2c_oauth_return_path_migration",
    )


async def _migrate_users_selected_house_id(db_engine=None):
    """The active-house switcher selects this column on every user query."""
    await _ensure_boot_column(
        db_engine=db_engine,
        table="users",
        column="selected_house_id",
        migration_filename="b6c7d8e9f0a1_add_selected_house_id_to_users.py",
        module_name="users_selected_house_id_migration",
    )


async def _migrate_employee_sr_no():
    try:
        async with engine.begin() as conn:
            result = await conn.execute(text(
                "SELECT column_name FROM information_schema.columns WHERE table_name='employees' AND column_name='sr_no'"
            ))
            if result.scalar():
                return
            logger.info("Migrating employees: adding sr_no column...")
            await conn.execute(text("ALTER TABLE employees ADD COLUMN sr_no VARCHAR"))
            logger.info("Migration complete: employees.sr_no")
    except Exception as e:
        _migration_warning("employees.sr_no", e)

async def _migrate_employee_name():
    """Add employees.employee_name (Excel Name column) and backfill it from the
    linked users table so existing employees get a real name immediately."""
    try:
        async with engine.begin() as conn:
            result = await conn.execute(text(
                "SELECT column_name FROM information_schema.columns WHERE table_name='employees' AND column_name='employee_name'"
            ))
            if not result.scalar():
                logger.info("Migrating employees: adding employee_name column...")
                await conn.execute(text("ALTER TABLE employees ADD COLUMN employee_name VARCHAR"))
                logger.info("Migration complete: employees.employee_name")
            backfilled = await conn.execute(text(
                """
                UPDATE employees e
                SET employee_name = u.name
                FROM users u
                WHERE e.user_id = u.id
                  AND u.name IS NOT NULL AND u.name <> ''
                  AND (e.employee_name IS NULL OR e.employee_name = '')
                """
            ))
            if backfilled.rowcount:
                logger.info(f"Migration: backfilled employee_name for {backfilled.rowcount} employee(s) from linked users")
    except Exception as e:
        _migration_warning("employees.employee_name", e)

async def _migrate_employee_photo_url():
    """Add employees.photo_url for the profile photo uploaded from the
    Register/Edit Employee modal."""
    try:
        async with engine.begin() as conn:
            result = await conn.execute(text(
                "SELECT column_name FROM information_schema.columns WHERE table_name='employees' AND column_name='photo_url'"
            ))
            if result.scalar():
                return
            logger.info("Migrating employees: adding photo_url column...")
            await conn.execute(text("ALTER TABLE employees ADD COLUMN photo_url VARCHAR(500)"))
            logger.info("Migration complete: employees.photo_url")
    except Exception as e:
        _migration_warning("employees.photo_url", e)


async def _migrate_employee_bn_fields():
    """Add the Bangla employee columns used by the Bangla letterhead."""
    columns = (
        "employee_name_bn",
        "fathers_name_bn",
        "mothers_name_bn",
        "nid_bn",
        "present_address_bn",
        "permanent_address_bn",
    )
    try:
        async with engine.begin() as conn:
            for column in columns:
                result = await conn.execute(text(
                    "SELECT column_name FROM information_schema.columns "
                    f"WHERE table_name='employees' AND column_name='{column}'"
                ))
                if result.scalar():
                    continue
                logger.info(f"Migrating employees: adding {column} column...")
                await conn.execute(text(f"ALTER TABLE employees ADD COLUMN {column} VARCHAR"))
                logger.info(f"Migration complete: employees.{column}")
    except Exception as e:
        _migration_warning("employees bangla columns", e)


async def _migrate_house_bn_fields():
    """Add the Bangla house columns used by the Bangla letterhead."""
    columns = (
        "name_bn",
        "address_bn",
        "proprietor_name_bn",
        "proprietor_contact_bn",
        "poc_name_bn",
        "poc_mobile_bn",
    )
    try:
        async with engine.begin() as conn:
            for column in columns:
                result = await conn.execute(text(
                    "SELECT column_name FROM information_schema.columns "
                    f"WHERE table_name='houses' AND column_name='{column}'"
                ))
                if result.scalar():
                    continue
                logger.info(f"Migrating houses: adding {column} column...")
                await conn.execute(text(f"ALTER TABLE houses ADD COLUMN {column} VARCHAR"))
                logger.info(f"Migration complete: houses.{column}")
    except Exception as e:
        _migration_warning("houses bangla columns", e)


async def _migrate_supervisor_member_rename():
    """Rename supervisor_rso_assignments.rso_employee_id -> member_employee_id.

    The pivot stores RSO AND BP team members under a supervisor, so the old
    column name was misleading. Renames the column, its unique constraint and
    its auto index. Runs BEFORE create_all so the new model metadata
    (member_employee_id) does not try to create a duplicate index on a column
    that does not exist yet.
    """
    try:
        async with engine.begin() as conn:
            result = await conn.execute(text(
                "SELECT column_name FROM information_schema.columns "
                "WHERE table_name='supervisor_rso_assignments' AND column_name='rso_employee_id'"
            ))
            if not result.scalar():
                return
            logger.info("Migrating supervisor_rso_assignments: renaming rso_employee_id -> member_employee_id ...")
            await conn.execute(text(
                "ALTER TABLE supervisor_rso_assignments RENAME COLUMN rso_employee_id TO member_employee_id"
            ))
            constraint_exists = await conn.execute(text(
                "SELECT 1 FROM pg_constraint WHERE conname = 'uq_supervisor_rso_rso_employee'"
            ))
            if constraint_exists.scalar():
                await conn.execute(text(
                    "ALTER TABLE supervisor_rso_assignments RENAME CONSTRAINT "
                    "uq_supervisor_rso_rso_employee TO uq_supervisor_rso_member_employee"
                ))
            fk_exists = await conn.execute(text(
                "SELECT 1 FROM pg_constraint WHERE conname = 'supervisor_rso_assignments_rso_employee_id_fkey'"
            ))
            if fk_exists.scalar():
                await conn.execute(text(
                    "ALTER TABLE supervisor_rso_assignments RENAME CONSTRAINT "
                    "supervisor_rso_assignments_rso_employee_id_fkey TO "
                    "supervisor_rso_assignments_member_employee_id_fkey"
                ))
            index_exists = await conn.execute(text(
                "SELECT 1 FROM pg_indexes "
                "WHERE tablename = 'supervisor_rso_assignments' AND indexname = 'ix_supervisor_rso_assignments_rso_employee_id'"
            ))
            if index_exists.scalar():
                await conn.execute(text(
                    "ALTER INDEX ix_supervisor_rso_assignments_rso_employee_id "
                    "RENAME TO ix_supervisor_rso_assignments_member_employee_id"
                ))
            logger.info("Migration complete: supervisor_rso_assignments.member_employee_id")
    except Exception as e:
        _migration_warning("supervisor member rename", e)

async def _migrate_supervisor_rso_pivot():
    """Seed supervisor_rso_assignments from existing User.parent_id reporting lines.
    Idempotent — existing pivot rows are never overwritten."""
    try:
        async with engine.begin() as conn:
            seed = await conn.execute(text(
                """
                INSERT INTO supervisor_rso_assignments
                    (supervisor_employee_id, member_employee_id, house_id, assigned_by, created_at)
                SELECT sup_e.id, sub_e.id, sub_e.house_id, NULL, NOW()
                FROM users sub
                JOIN users sup ON sup.id = sub.parent_id
                JOIN employees sub_e ON sub_e.user_id = sub.id
                JOIN employees sup_e ON sup_e.user_id = sup.id
                JOIN users_roles ur ON ur.user_id = sub.id
                JOIN roles r ON r.id = ur.role_id
                WHERE sub.parent_id IS NOT NULL
                  AND LOWER(r.name) = 'rso'
                ON CONFLICT (member_employee_id) DO NOTHING
                """
            ))
            if seed.rowcount:
                logger.info(f"Migration: seeded {seed.rowcount} supervisor_rso_assignments row(s) from parent_id")
            else:
                logger.info("Migration: supervisor_rso_assignments already synced")
    except Exception as e:
        _migration_warning("supervisor_rso_pivot", e)

async def _migrate_lifting_soft_delete():
    try:
        async with engine.begin() as conn:
            result = await conn.execute(text(
                "SELECT column_name FROM information_schema.columns "
                "WHERE table_name='lifting_records' AND column_name='is_deleted'"
            ))
            if result.scalar():
                return
            logger.info("Migrating lifting_records: adding soft delete columns...")
            await conn.execute(text(
                "ALTER TABLE lifting_records "
                "ADD COLUMN is_deleted BOOLEAN DEFAULT FALSE, "
                "ADD COLUMN deleted_at TIMESTAMP WITHOUT TIME ZONE, "
                "ADD COLUMN deleted_by INTEGER"
            ))
            await conn.execute(text("CREATE INDEX IF NOT EXISTS ix_lifting_records_is_deleted ON lifting_records (is_deleted)"))
            logger.info("Migration complete: lifting_records soft delete")
    except Exception as e:
        _migration_warning("lifting_records soft delete", e)

async def _migrate_lifting_deposit_slip():
    try:
        async with engine.begin() as conn:
            result = await conn.execute(text(
                "SELECT column_name FROM information_schema.columns "
                "WHERE table_name='lifting_records' AND column_name='deposit_slip'"
            ))
            if result.scalar():
                return
            logger.info("Migrating lifting_records: adding deposit_slip column...")
            await conn.execute(text(
                "ALTER TABLE lifting_records ADD COLUMN deposit_slip TEXT"
            ))
            logger.info("Migration complete: lifting_records.deposit_slip")
    except Exception as e:
        _migration_warning("lifting_records deposit_slip", e)


async def _migrate_lifting_pull_fields():
    """Add DMS PreRF bank + pull lifecycle columns to lifting_records."""
    try:
        async with engine.begin() as conn:
            result = await conn.execute(text(
                "SELECT column_name FROM information_schema.columns "
                "WHERE table_name='lifting_records'"
            ))
            existing = {row[0] for row in result.fetchall()}
            wanted = {
                "bank_id": "INTEGER",
                "bank_name": "VARCHAR(120)",
                "pull_status": "VARCHAR(20)",
                "pull_rf_code": "VARCHAR(100)",
                "pull_message": "TEXT",
                "pull_requested_at": "TIMESTAMP WITHOUT TIME ZONE",
                "pull_completed_at": "TIMESTAMP WITHOUT TIME ZONE",
                "pull_requested_by": "INTEGER",
            }
            missing = {name: ddl for name, ddl in wanted.items() if name not in existing}
            if not missing:
                return
            logger.info("Migrating lifting_records: adding DMS PreRF pull columns...")
            clauses = ", ".join(
                f"ADD COLUMN {name} {ddl}" for name, ddl in missing.items()
            )
            await conn.execute(text(f"ALTER TABLE lifting_records {clauses}"))
            await conn.execute(text(
                "CREATE INDEX IF NOT EXISTS ix_lifting_records_pull_status "
                "ON lifting_records (pull_status)"
            ))
            logger.info("Migration complete: lifting_records DMS PreRF pull columns")
    except Exception as e:
        _migration_warning("lifting_records pull fields", e)

async def _migrate_house_live_sync_enabled():
    """Add is_live_sync_enabled column to houses table (GA live sync toggle)."""
    try:
        async with engine.begin() as conn:
            result = await conn.execute(text(
                "SELECT column_name FROM information_schema.columns "
                "WHERE table_name='houses' AND column_name='is_live_sync_enabled'"
            ))
            if result.scalar():
                return
            logger.info("Migrating houses: adding is_live_sync_enabled column...")
            await conn.execute(text(
                "ALTER TABLE houses ADD COLUMN is_live_sync_enabled BOOLEAN NOT NULL DEFAULT FALSE"
            ))
            logger.info("Migration complete: houses.is_live_sync_enabled")
    except Exception as e:
        _migration_warning("houses.is_live_sync_enabled", e)

async def _migrate_house_show_pull_button():
    """Add show_pull_button column to houses table (per-house PULL badge toggle)."""
    try:
        async with engine.begin() as conn:
            result = await conn.execute(text(
                "SELECT column_name FROM information_schema.columns "
                "WHERE table_name='houses' AND column_name='show_pull_button'"
            ))
            if result.scalar():
                return
            logger.info("Migrating houses: adding show_pull_button column...")
            await conn.execute(text(
                "ALTER TABLE houses ADD COLUMN show_pull_button BOOLEAN NOT NULL DEFAULT FALSE"
            ))
            logger.info("Migration complete: houses.show_pull_button")
    except Exception as e:
        _migration_warning("houses.show_pull_button", e)

async def _migrate_house_letterhead():
    """Add the resignation-letterhead columns to houses (image + field layout)."""
    columns = {
        "letterhead_image_path": "VARCHAR(500)",
        "proprietor_signature_path": "VARCHAR(500)",
        "letterhead_layout": "JSONB",
        "letterhead_updated_by": "INTEGER",
        "letterhead_updated_at": "TIMESTAMP",
    }
    for name, ddl in columns.items():
        try:
            async with engine.begin() as conn:
                result = await conn.execute(text(
                    "SELECT column_name FROM information_schema.columns "
                    f"WHERE table_name='houses' AND column_name='{name}'"
                ))
                if result.scalar():
                    continue
                logger.info("Migrating houses: adding %s column...", name)
                await conn.execute(text(f"ALTER TABLE houses ADD COLUMN {name} {ddl}"))
                logger.info("Migration complete: houses.%s", name)
        except Exception as e:
            _migration_warning(f"houses.{name}", e)


# Exact definitions from the universal document template engine design. The
# global/house split lets a house override reuse its global type's code while
# still keeping codes and names unique inside each scope.
DOCUMENT_TYPE_SCOPE_INDEXES = (
    "CREATE UNIQUE INDEX IF NOT EXISTS uq_document_types_global_code "
    "ON document_types (code) WHERE house_id IS NULL AND is_deleted = false",
    "CREATE UNIQUE INDEX IF NOT EXISTS uq_document_types_house_code "
    "ON document_types (house_id, code) "
    "WHERE house_id IS NOT NULL AND is_deleted = false",
    "CREATE UNIQUE INDEX IF NOT EXISTS uq_document_types_house_override "
    "ON document_types (house_id, base_type_id) "
    "WHERE house_id IS NOT NULL AND base_type_id IS NOT NULL AND is_deleted = false",
    "CREATE UNIQUE INDEX IF NOT EXISTS uq_document_types_global_name "
    "ON document_types (lower(name)) WHERE house_id IS NULL AND is_deleted = false",
    "CREATE UNIQUE INDEX IF NOT EXISTS uq_document_types_house_name "
    "ON document_types (house_id, lower(name)) "
    "WHERE house_id IS NOT NULL AND is_deleted = false",
)


async def _migrate_document_type_scope():
    """Replace the legacy global code UNIQUE with scoped document types.

    Existing databases have `document_types.code UNIQUE` and no scope columns,
    so `create_all` alone cannot support house overrides. This step adds the
    columns, backfills them to global NULL, drops the legacy single-column
    constraint (PostgreSQL only - SQLite autoindexes cannot be dropped) and
    creates the partial uniqueness indexes. Runs on every boot and is safe to
    replay: the destructive drop only targets the discovered legacy constraint,
    and backfill happens only when a scope column was actually added.
    """
    try:
        async with engine.begin() as conn:
            dialect = conn.sync_connection.dialect.name

            if dialect == "postgresql":
                legacy_constraints = await conn.execute(text(
                    """
                    SELECT conname FROM pg_constraint
                    WHERE conrelid = 'document_types'::regclass
                      AND contype = 'u'
                      AND array_length(conkey, 1) = 1
                      AND conkey[1] = (
                          SELECT attnum FROM pg_attribute
                          WHERE attrelid = 'document_types'::regclass
                            AND attname = 'code'
                      )
                    """
                ))
                for row in legacy_constraints:
                    # The name comes from pg_constraint, not from a client.
                    await conn.execute(text(
                        f'ALTER TABLE document_types DROP CONSTRAINT "{row[0]}"'
                    ))
            else:
                # Fresh SQLite databases are created from the model without the
                # legacy UNIQUE. A legacy *named* index can still be removed;
                # SQLite's implicit autoindex needs a table rebuild and is left
                # alone here (no production SQLite deployment uses it).
                await conn.execute(text("DROP INDEX IF EXISTS ix_document_types_code"))

            if dialect == "postgresql":
                columns_result = await conn.execute(text(
                    "SELECT column_name FROM information_schema.columns "
                    "WHERE table_schema = current_schema() "
                    "AND table_name = 'document_types'"
                ))
                columns = {row[0] for row in columns_result}
            else:
                columns_result = await conn.execute(text("PRAGMA table_info(document_types)"))
                columns = {row[1] for row in columns_result}

            added_columns = []
            if "house_id" not in columns:
                reference = " REFERENCES houses(id)" if dialect == "postgresql" else ""
                await conn.execute(text(
                    f"ALTER TABLE document_types ADD COLUMN house_id INTEGER{reference}"
                ))
                added_columns.append("house_id")
            if "base_type_id" not in columns:
                reference = " REFERENCES document_types(id)" if dialect == "postgresql" else ""
                await conn.execute(text(
                    f"ALTER TABLE document_types ADD COLUMN base_type_id INTEGER{reference}"
                ))
                added_columns.append("base_type_id")

            # Backfill each column only when that column was actually added.
            # A partially migrated DB that already has house data must keep it.
            if "house_id" in added_columns:
                await conn.execute(text("UPDATE document_types SET house_id = NULL"))
            if "base_type_id" in added_columns:
                await conn.execute(text("UPDATE document_types SET base_type_id = NULL"))

            for statement in DOCUMENT_TYPE_SCOPE_INDEXES:
                await conn.execute(text(statement))
            logger.info("Migration complete: document_types house scope and partial indexes")
    except Exception as e:
        message = f"document_types scope migration failed: {e}"
        STARTUP_FATAL_ERRORS.append(message)
        logger.critical("FATAL: %s", message, exc_info=True)


# The scope index is also declared on the model so fresh databases get it from
# create_all; creating it here too repairs databases where the table predates
# the model. Partial uniques cannot be expressed portably in table metadata.
DOCUMENT_FIELD_INDEXES = (
    "CREATE INDEX IF NOT EXISTS ix_document_fields_scope "
    "ON document_fields (house_id, is_active)",
    "CREATE UNIQUE INDEX IF NOT EXISTS uq_document_fields_global_key "
    "ON document_fields (key) "
    "WHERE house_id IS NULL AND is_deleted = false",
    "CREATE UNIQUE INDEX IF NOT EXISTS uq_document_fields_house_key "
    "ON document_fields (house_id, key) "
    "WHERE house_id IS NOT NULL AND is_deleted = false",
)

DOCUMENT_FIELD_COLUMN_SPECS = {
    # column: (type family, nullable)
    "id": ("integer", False),
    "house_id": ("integer", True),
    "key": ("string", False),
    "label": ("string", False),
    "label_bn": ("string", True),
    "source": ("string", True),
    "field_type": ("string", False),
    "data_type": ("string", False),
    "options_json": ("json", False),
    "default_value": ("string", True),
    "is_readonly": ("boolean", False),
    "is_required": ("boolean", False),
    "is_active": ("boolean", False),
    "is_built_in": ("boolean", False),
    "created_by": ("integer", True),
    "updated_by": ("integer", True),
    "created_at": ("datetime", True),
    "updated_at": ("datetime", True),
    "is_deleted": ("boolean", False),
    "deleted_at": ("datetime", True),
    "deleted_by": ("integer", True),
}

# Expected (unique, columns, predicate) for every guarded index. `IF NOT
# EXISTS` alone accepts a same-named stale index, so the real catalog shape is
# compared against this table after creation.
DOCUMENT_FIELD_INDEX_SPECS = {
    "ix_document_fields_scope": (False, ("house_id", "is_active"), ""),
    "uq_document_fields_global_key": (
        True,
        ("key",),
        "house_id IS NULL AND is_deleted = false",
    ),
    "uq_document_fields_house_key": (
        True,
        ("house_id", "key"),
        "house_id IS NOT NULL AND is_deleted = false",
    ),
}


def _canonical_sql_fragment(value: str) -> str:
    """Normalize catalog SQL so dialects' extra parentheses do not cause drift."""
    return re.sub(r"[\s()\"\[\]`]+", "", value).lower()


def _column_type_family(raw_type: str) -> str:
    """Map PostgreSQL and SQLite type names to one coarse comparable family."""
    value = raw_type.lower()
    if "int" in value or "serial" in value:
        return "integer"
    if "char" in value or "text" in value:
        return "string"
    if "bool" in value:
        return "boolean"
    if "timestamp" in value or "datetime" in value or "date" in value:
        return "datetime"
    if "json" in value:
        return "json"
    return value


def _document_field_index_shape(definition: str) -> tuple[bool, tuple[str, ...], str]:
    """Parse (unique, columns, predicate) from a catalog CREATE INDEX text."""
    unique = bool(re.match(r"\s*CREATE\s+UNIQUE\s+INDEX", definition, re.IGNORECASE))
    columns_match = re.search(
        r"\sON\s+[^\s(]+(?:\s+USING\s+\w+)?\s*\(([^)]*)\)", definition, re.IGNORECASE
    )
    columns = ()
    if columns_match:
        columns = tuple(
            _canonical_sql_fragment(part)
            for part in columns_match.group(1).split(",")
            if _canonical_sql_fragment(part)
        )
    where_match = re.search(
        r"\bWHERE\b\s+(.+?)\s*;?\s*$", definition, re.IGNORECASE | re.DOTALL
    )
    predicate = _canonical_sql_fragment(where_match.group(1)) if where_match else ""
    return unique, columns, predicate


async def _migrate_document_fields():
    """Ensure the registry table and its exact column/index shapes exist.

    `create_all` creates the table on both dialects; this step also repairs a
    database where the table predates the model. After the guarded DDL runs,
    column type/nullability and every index's columns/predicate are verified:
    `IF NOT EXISTS` by itself accepts a same-named stale index. Drift is
    boot-blocking, while a clean second run is a no-op.
    """
    try:
        async with engine.begin() as conn:
            dialect = conn.sync_connection.dialect.name

            table_exists = await conn.run_sync(
                lambda sync_conn: "document_fields"
                in inspect(sync_conn).get_table_names()
            )
            if not table_exists:
                await conn.run_sync(
                    lambda sync_conn: Base.metadata.tables["document_fields"].create(
                        sync_conn, checkfirst=True
                    )
                )

            if dialect == "postgresql":
                columns_result = await conn.execute(text(
                    "SELECT column_name, data_type, is_nullable "
                    "FROM information_schema.columns "
                    "WHERE table_schema = current_schema() "
                    "AND table_name = 'document_fields'"
                ))
                actual_columns = {
                    row[0]: (_column_type_family(row[1]), row[2] == "YES")
                    for row in columns_result
                }
            else:
                columns_result = await conn.execute(text("PRAGMA table_info(document_fields)"))
                actual_columns = {
                    row[1]: (
                        _column_type_family(row[2]),
                        not (bool(row[3]) or bool(row[5])),
                    )
                    for row in columns_result
                }

            missing = sorted(set(DOCUMENT_FIELD_COLUMN_SPECS) - set(actual_columns))
            if missing:
                raise RuntimeError(
                    "document_fields is missing columns: " + ", ".join(missing)
                )
            column_drift = [
                f"{name}: expected {expected}, found {actual_columns[name]}"
                for name, expected in DOCUMENT_FIELD_COLUMN_SPECS.items()
                if actual_columns[name] != expected
            ]
            if column_drift:
                raise RuntimeError("column definition mismatch: " + "; ".join(column_drift))

            for statement in DOCUMENT_FIELD_INDEXES:
                await conn.execute(text(statement))

            if dialect == "postgresql":
                indexes_result = await conn.execute(text(
                    "SELECT indexname, indexdef FROM pg_indexes "
                    "WHERE schemaname = current_schema() "
                    "AND tablename = 'document_fields'"
                ))
            else:
                indexes_result = await conn.execute(text(
                    "SELECT name, sql FROM sqlite_master "
                    "WHERE type = 'index' AND tbl_name = 'document_fields'"
                ))

            actual_indexes = {
                row[0]: _document_field_index_shape(row[1] or "")
                for row in indexes_result
            }
            index_drift = []
            for name, (unique, columns, predicate) in DOCUMENT_FIELD_INDEX_SPECS.items():
                expected_shape = (
                    unique,
                    tuple(_canonical_sql_fragment(col) for col in columns),
                    _canonical_sql_fragment(predicate),
                )
                if actual_indexes.get(name) != expected_shape:
                    index_drift.append(
                        f"{name}: expected {expected_shape}, "
                        f"found {actual_indexes.get(name)}"
                    )
            if index_drift:
                raise RuntimeError("index definition mismatch: " + "; ".join(index_drift))

            logger.info("Migration complete: document_fields columns and indexes verified")
    except Exception as e:
        _startup_fatal(f"document_fields migration failed: {e}", e)


async def _migrate_template_letterhead_mode(db_engine=None):
    """Add and backfill the template letterhead mode on both supported dialects.

    PostgreSQL adds a nullable column, backfills, then enforces NOT NULL; SQLite
    adds it with a NOT NULL default, which backfills existing rows in one step.
    The shape check is deliberately strict: `IF NOT EXISTS` alone would accept
    a same-named column with the wrong type or nullability. Replay is safe.
    """
    active_engine = db_engine or engine
    try:
        async with active_engine.begin() as conn:
            dialect = conn.sync_connection.dialect.name
            if dialect == "postgresql":
                await conn.execute(
                    text("SELECT pg_advisory_xact_lock(:key)"),
                    {"key": _BOOT_COLUMN_LOCK_KEY},
                )

            table_exists = await conn.run_sync(
                lambda sync_conn: "document_templates"
                in inspect(sync_conn).get_table_names()
            )
            if not table_exists:
                await conn.run_sync(
                    lambda sync_conn: Base.metadata.tables["document_templates"].create(
                        sync_conn, checkfirst=True
                    )
                )

            columns = await conn.run_sync(
                lambda sync_conn: inspect(sync_conn).get_columns("document_templates")
            )
            if not any(column["name"] == "letterhead_mode" for column in columns):
                if dialect == "postgresql":
                    await conn.execute(text(
                        "ALTER TABLE document_templates "
                        "ADD COLUMN letterhead_mode VARCHAR(16)"
                    ))
                else:
                    await conn.execute(text(
                        "ALTER TABLE document_templates "
                        "ADD COLUMN letterhead_mode VARCHAR(16) NOT NULL DEFAULT 'house'"
                    ))

            # Independent backfill repairs a partially migrated database where
            # the column already exists but some rows are still NULL.
            await conn.execute(text(
                "UPDATE document_templates SET letterhead_mode = 'house' "
                "WHERE letterhead_mode IS NULL"
            ))
            if dialect == "postgresql":
                await conn.execute(text(
                    "ALTER TABLE document_templates "
                    "ALTER COLUMN letterhead_mode SET NOT NULL"
                ))

            if dialect == "postgresql":
                row = (await conn.execute(text(
                    "SELECT data_type, is_nullable FROM information_schema.columns "
                    "WHERE table_schema = current_schema() "
                    "AND table_name = 'document_templates' "
                    "AND column_name = 'letterhead_mode'"
                ))).one()
                actual = (_column_type_family(row[0]), row[1] == "YES")
            else:
                actual = None
                info = (await conn.execute(text("PRAGMA table_info(document_templates)"))).all()
                for column in info:
                    if column[1] == "letterhead_mode":
                        actual = (_column_type_family(column[2]), not bool(column[3]))
                        break
            expected = ("string", False)
            if actual != expected:
                raise RuntimeError(
                    f"letterhead_mode column definition mismatch: "
                    f"expected {expected}, found {actual}"
                )

            allowed = ", ".join(
                f"'{mode}'" for mode in app.models.documents.LETTERHEAD_MODES
            )
            invalid = (await conn.execute(text(
                "SELECT DISTINCT letterhead_mode FROM document_templates "
                f"WHERE letterhead_mode NOT IN ({allowed})"
            ))).scalars().all()
            if invalid:
                raise RuntimeError(
                    "letterhead_mode values mismatch: " + ", ".join(map(str, invalid))
                )
            logger.info("Migration complete: document_templates.letterhead_mode verified")
    except Exception as e:
        _startup_fatal(f"template letterhead mode migration failed: {e}", e)


# Generation inputs share the private employee-document table. The two added
# columns and their composite lookup index must exist on deployed databases,
# not just on freshly created ones (`create_all` never alters a table).
_GENERATION_INPUT_LOCK_KEY = 6_514_220_317
_GENERATION_INPUT_INDEX = "ix_employee_documents_generated_input"
_GENERATION_INPUT_CHECK = "ck_employee_document_owner"
_GENERATION_INPUT_FK = "fk_employee_documents_generated_document"
_GENERATION_INPUT_COLUMN_SPECS = {
    "employee_id": ("integer", True),
    "generated_document_id": ("integer", True),
    "input_key": ("string", True),
}


async def _sqlite_rebuild_employee_documents(conn) -> None:
    """Replace the SQLite table so employee_id can become nullable.

    SQLite cannot alter column nullability in place: create the current shape
    under a temporary name, copy the legacy columns, restore the old indexes
    and rename. The whole operation runs inside the caller's transaction.
    """
    from sqlalchemy.dialects.sqlite import dialect as sqlite_dialect
    from sqlalchemy.schema import CreateTable

    columns = await conn.run_sync(
        lambda sync_conn: inspect(sync_conn).get_columns("employee_documents")
    )
    legacy_columns = [column["name"] for column in columns]
    indexes = (
        await conn.execute(text(
            "SELECT sql FROM sqlite_master "
            "WHERE type = 'index' AND tbl_name = 'employee_documents' AND sql IS NOT NULL"
        ))
    ).scalars().all()

    temporary = "_employee_documents_generation_inputs"
    ddl = str(
        CreateTable(Base.metadata.tables["employee_documents"]).compile(
            dialect=sqlite_dialect()
        )
    )
    ddl = ddl.replace(
        "CREATE TABLE employee_documents", f"CREATE TABLE {temporary}", 1
    )
    await conn.exec_driver_sql(ddl)

    selections = ", ".join(legacy_columns)
    await conn.exec_driver_sql(
        f"INSERT INTO {temporary} ({selections}) "
        f"SELECT {selections} FROM employee_documents"
    )
    await conn.exec_driver_sql("DROP TABLE employee_documents")
    await conn.exec_driver_sql(
        f"ALTER TABLE {temporary} RENAME TO employee_documents"
    )
    for definition in indexes:
        await conn.exec_driver_sql(definition)


async def _migrate_employee_document_generation_inputs(db_engine=None):
    """Add generation-input columns/index to every dialect at boot.

    PostgreSQL adds the columns, drops NOT NULL from the legacy owner, adds the
    FK/CHECK it cannot get from `create_all`, and verifies each object. SQLite
    rebuilds a legacy table because it cannot alter nullability. Every object
    is guarded independently, so replaying a partially migrated database is
    safe and leaves no drift.
    """
    active_engine = db_engine or engine
    try:
        async with active_engine.begin() as conn:
            dialect = conn.sync_connection.dialect.name
            if dialect == "postgresql":
                await conn.execute(
                    text("SELECT pg_advisory_xact_lock(:key)"),
                    {"key": _GENERATION_INPUT_LOCK_KEY},
                )

            table_exists = await conn.run_sync(
                lambda sync_conn: "employee_documents"
                in inspect(sync_conn).get_table_names()
            )
            if not table_exists:
                await conn.run_sync(
                    lambda sync_conn: Base.metadata.tables["employee_documents"].create(
                        sync_conn, checkfirst=True
                    )
                )

            columns = await conn.run_sync(
                lambda sync_conn: inspect(sync_conn).get_columns("employee_documents")
            )
            names = {column["name"] for column in columns}
            employee_nullable = next(
                (column["nullable"] for column in columns if column["name"] == "employee_id"),
                True,
            )

            if dialect == "postgresql":
                if "generated_document_id" not in names:
                    await conn.execute(text(
                        "ALTER TABLE employee_documents "
                        "ADD COLUMN generated_document_id INTEGER"
                    ))
                if "input_key" not in names:
                    await conn.execute(text(
                        "ALTER TABLE employee_documents ADD COLUMN input_key VARCHAR(100)"
                    ))
                if not employee_nullable:
                    await conn.execute(text(
                        "ALTER TABLE employee_documents ALTER COLUMN employee_id DROP NOT NULL"
                    ))
                foreign_keys = await conn.run_sync(
                    lambda sync_conn: inspect(sync_conn).get_foreign_keys(
                        "employee_documents"
                    )
                )
                if not any(
                    fk["constrained_columns"] == ["generated_document_id"]
                    for fk in foreign_keys
                ):
                    await conn.execute(text(
                        f"ALTER TABLE employee_documents "
                        f"ADD CONSTRAINT {_GENERATION_INPUT_FK} "
                        "FOREIGN KEY (generated_document_id) "
                        "REFERENCES generated_documents (id)"
                    ))
                has_check = (await conn.execute(text(
                    "SELECT 1 FROM pg_constraint "
                    "WHERE conname = :name AND conrelid = 'employee_documents'::regclass"
                ), {"name": _GENERATION_INPUT_CHECK})).first()
                if not has_check:
                    await conn.execute(text(
                        f"ALTER TABLE employee_documents "
                        f"ADD CONSTRAINT {_GENERATION_INPUT_CHECK} "
                        "CHECK (employee_id IS NOT NULL OR generated_document_id IS NOT NULL)"
                    ))
            elif (
                "generated_document_id" not in names
                or "input_key" not in names
                or not employee_nullable
            ):
                await _sqlite_rebuild_employee_documents(conn)

            await conn.execute(text(
                f"CREATE INDEX IF NOT EXISTS {_GENERATION_INPUT_INDEX} "
                "ON employee_documents (generated_document_id, input_key)"
            ))

            if dialect == "postgresql":
                rows = (await conn.execute(text(
                    "SELECT column_name, data_type, is_nullable "
                    "FROM information_schema.columns "
                    "WHERE table_schema = current_schema() "
                    "AND table_name = 'employee_documents'"
                ))).all()
            else:
                rows = (await conn.execute(
                    text("PRAGMA table_info(employee_documents)")
                )).all()
            if dialect == "postgresql":
                actual_columns = {
                    row[0]: (_column_type_family(row[1]), row[2] == "YES")
                    for row in rows
                }
            else:
                actual_columns = {
                    row[1]: (_column_type_family(row[2]), not bool(row[3]))
                    for row in rows
                }
            drift = [
                f"{name}: expected {expected}, found {actual_columns.get(name)}"
                for name, expected in _GENERATION_INPUT_COLUMN_SPECS.items()
                if actual_columns.get(name) != expected
            ]
            if drift:
                raise RuntimeError(
                    "employee_documents generation input drift: " + "; ".join(drift)
                )

            logger.info(
                "Migration complete: employee_documents generation inputs verified"
            )
    except Exception as e:
        _startup_fatal(f"employee document generation input migration failed: {e}", e)


async def _migrate_documents_module():
    """Seed the Document Automation module and add its scope indexes.

    `create_all` already created the tables (the models are imported above);
    this pass adds the partial unique indexes that keep template names unique
    per scope and inserts the document types + the global NOC template.
    Idempotent: safe to run on every start.
    """
    index_statements = (
        "CREATE UNIQUE INDEX IF NOT EXISTS uq_document_templates_global_name "
        "ON document_templates (document_type_id, lower(name)) "
        "WHERE house_id IS NULL AND is_deleted = false",
        "CREATE UNIQUE INDEX IF NOT EXISTS uq_document_templates_house_name "
        "ON document_templates (house_id, document_type_id, lower(name)) "
        "WHERE house_id IS NOT NULL AND is_deleted = false",
    )
    for statement in index_statements:
        try:
            async with engine.begin() as conn:
                await conn.execute(text(statement))
        except Exception as e:
            message = f"documents scope index migration failed: {e}"
            STARTUP_FATAL_ERRORS.append(message)
            logger.critical("FATAL: %s", message, exc_info=True)
            return

    try:
        from app.services.document_seed import seed_documents_module

        async with async_session() as session:
            await seed_documents_module(session)
    except Exception as e:
        message = f"documents module seed failed: {e}"
        STARTUP_FATAL_ERRORS.append(message)
        logger.critical("FATAL: %s", message, exc_info=True)


async def _migrate_resignation_upload_page(session=None):
    """Publish one new global RESIGNATION version with a user-uploaded first page.

    Existing installs already have a published v1 whose first image is the
    resignation-letter scan. The Create Document flow now supplies that page at
    generation time, so a single new version is published. Replaying the
    migration is a no-op once the latest version has the new source.
    """
    from app.models.documents import DocumentTemplate, DocumentTemplateVersion, DocumentType
    from app.services import document_ast, document_seed

    async def apply(active_session):
        template = (
            await active_session.execute(
                select(DocumentTemplate)
                .join(DocumentType, DocumentType.id == DocumentTemplate.document_type_id)
                .where(
                    DocumentType.code == "RESIGNATION",
                    DocumentTemplate.house_id.is_(None),
                    DocumentTemplate.is_deleted.is_(False),
                )
            )
        ).scalar_one_or_none()
        if template is None:
            return
        latest = (
            await active_session.execute(
                select(DocumentTemplateVersion)
                .where(DocumentTemplateVersion.template_id == template.id)
                .order_by(DocumentTemplateVersion.version_number.desc())
            )
        ).scalars().first()
        if latest is None:
            return
        blocks = (latest.content_json or {}).get("blocks") or []
        first_image = next(
            (
                block for block in blocks
                if isinstance(block, dict) and block.get("type") == "image"
            ),
            None,
        )
        if first_image is None or first_image.get("source") != "resignation_letter":
            return

        try:
            ast, schema = document_seed.resignation_template_payload()
            document_ast.validate_variables_schema(schema, ast)
        except Exception as exc:
            _migration_warning("resignation_upload_page", exc)
            return

        version = DocumentTemplateVersion(
            template_id=template.id,
            version_number=(latest.version_number or 0) + 1,
            content_json=ast,
            variables_schema=schema,
            version_notes="Page 1 is supplied by the user on Create Document",
            is_published=True,
            published_at=now_naive(),
            created_by=latest.created_by,
        )
        active_session.add(version)
        await active_session.flush()
        logger.info(
            "Published RESIGNATION upload-page template version %s",
            version.version_number,
        )

    if session is not None:
        await apply(session)
        return
    try:
        async with async_session() as active_session:
            await apply(active_session)
            await active_session.commit()
    except Exception as e:
        _migration_warning("resignation_upload_page", e)


async def _migrate_house_billing_deactivation():
    """Add deactivated_for_billing column to houses table.

    Marks houses that the billing lifecycle locked because their plan expired,
    so renewal only reactivates those and never overrides a manual deactivation.
    """
    try:
        async with engine.begin() as conn:
            result = await conn.execute(text(
                "SELECT column_name FROM information_schema.columns "
                "WHERE table_name='houses' AND column_name='deactivated_for_billing'"
            ))
            if result.scalar():
                return
            logger.info("Migrating houses: adding deactivated_for_billing column...")
            await conn.execute(text(
                "ALTER TABLE houses ADD COLUMN deactivated_for_billing BOOLEAN NOT NULL DEFAULT FALSE"
            ))
            logger.info("Migration complete: houses.deactivated_for_billing")
    except Exception as e:
        _migration_warning("houses.deactivated_for_billing", e)

async def _migrate_retailer_scratch_card_seller():
    """Add retailers.scratch_card_seller (SCRATCH_CARD_SELLER in the DMS file)."""
    try:
        async with engine.begin() as conn:
            await conn.execute(text(
                "ALTER TABLE retailers ADD COLUMN IF NOT EXISTS scratch_card_seller VARCHAR(20)"
            ))
    except Exception as e:
        _migration_warning("retailers.scratch_card_seller", e)


async def _migrate_retailer_employee_link():
    """Fix retailers whose employee_id was auto-linked via itop_number but whose
    retailer_code is actually an employee's assisted_retailer_code.

    BP assisted codes carry the RSO's iTopUp SR number, so the legacy import
    logic wrongly assigned them to the RSO. The correct owner is the employee
    whose assisted_retailer_code equals the retailer code.

    Also re-links retailers that were assigned to a resigned/inactive RSO when an
    Active RSO owns the same iTopUp SR number (successor RSO since the iTop number
    was reassigned). The successor takes over the resigned RSO's retailers too,
    including the ones linked via the resigned RSO's assisted_retailer_code.
    """
    try:
        async with engine.begin() as conn:
            fixed = await conn.execute(text(
                """
                UPDATE retailers r
                SET employee_id = e.id
                FROM employees e
                WHERE e.assisted_retailer_code = r.retailer_code
                  AND r.employee_id IS DISTINCT FROM e.id
                  AND NOT EXISTS (
                      SELECT 1
                      FROM employees demo
                      WHERE demo.id = r.employee_id
                        AND demo.employee_id LIKE :demo_employee_id_prefix
                  )
                """
            ), {"demo_employee_id_prefix": f"{DEMO_EMPLOYEE_ID_PREFIX}%"})
            if fixed.rowcount:
                logger.info(f"Migration complete: re-linked {fixed.rowcount} retailer(s) to their assisted-code owner")
    except Exception as e:
        _migration_warning("retailer employee link", e)

    try:
        async with engine.begin() as conn:
            fixed = await conn.execute(text(
                """
                UPDATE retailers r
                SET employee_id = a.id
                FROM employees e
                JOIN employees a
                  ON a.itop_number = e.itop_number
                 AND a.status = 'Active'
                 AND e.status <> 'Active'
                WHERE r.employee_id = e.id
                  AND a.id <> e.id
                  AND r.employee_id IS DISTINCT FROM a.id
                  AND (r.itop_sr_number = e.itop_number
                       OR r.retailer_code = e.assisted_retailer_code)
                """
            ))
            if fixed.rowcount:
                logger.info(f"Migration complete: re-linked {fixed.rowcount} retailer(s) to their active iTop owner")
    except Exception as e:
        _migration_warning("retailer itop re-link", e)

    try:
        async with engine.begin() as conn:
            fixed = await conn.execute(text(
                """
                UPDATE retailers r
                SET employee_id = a.id
                FROM employees a, employees e
                WHERE r.employee_id = e.id
                  AND r.itop_sr_number = a.itop_number
                  AND a.status = 'Active'
                  AND e.status <> 'Active'
                  AND a.id <> e.id
                  AND r.employee_id IS DISTINCT FROM a.id
                """
            ))
            if fixed.rowcount:
                logger.info(f"Migration complete: re-linked {fixed.rowcount} retailer(s) from resigned owners to active iTop owner")
    except Exception as e:
        _migration_warning("retailer resigned-owner re-link", e)

async def _migrate_activation_employee_id():
    """Add employee_id to activations/live_activations (an immutable snapshot of
    which employee owned the retailer at import time) and backfill existing rows.

    Attribute is based on activate.employee_id (permanent) rather than
    retailers.employee_id (current), so a resigned RSO/BP keeps their
    historical performance even after their retailers are reassigned.
    """
    try:
        async with engine.begin() as conn:
            await conn.execute(text(
                "ALTER TABLE activations ADD COLUMN IF NOT EXISTS employee_id INTEGER REFERENCES employees(id)"
            ))
            await conn.execute(text(
                "CREATE INDEX IF NOT EXISTS ix_activations_employee_id ON activations (employee_id)"
            ))
            backfilled = await conn.execute(text(
                """
                UPDATE activations a
                SET employee_id = r.employee_id
                FROM retailers r
                WHERE a.retailer_id = r.id
                  AND a.employee_id IS NULL
                  AND r.employee_id IS NOT NULL
                """
            ))
            if backfilled.rowcount:
                logger.info(f"Migration complete: backfilled employee_id on {backfilled.rowcount} activation(s)")
    except Exception as e:
        _migration_warning("activations.employee_id", e)

    try:
        async with engine.begin() as conn:
            await conn.execute(text(
                "ALTER TABLE live_activations ADD COLUMN IF NOT EXISTS employee_id INTEGER REFERENCES employees(id)"
            ))
            await conn.execute(text(
                "CREATE INDEX IF NOT EXISTS ix_live_activations_employee_id ON live_activations (employee_id)"
            ))
            backfilled = await conn.execute(text(
                """
                UPDATE live_activations la
                SET employee_id = r.employee_id
                FROM retailers r
                WHERE la.retailer_id = r.id
                  AND la.employee_id IS NULL
                  AND r.employee_id IS NOT NULL
                """
            ))
            if backfilled.rowcount:
                logger.info(f"Migration complete: backfilled employee_id on {backfilled.rowcount} live activation(s)")
    except Exception as e:
        _migration_warning("live_activations.employee_id", e)

# Transaction-scoped advisory lock so simultaneous workers do not double-seed
# the route master. Key is arbitrary but stable ("ROUT").
_ROUTE_MIGRATION_LOCK_KEY = 0x524F5554


async def _migrate_retailer_routes(db_engine=None) -> dict:
    """Seed the route master from the ROUTE snapshot already on retailers.

    Retailers carried their route cell as a raw string long before routes were
    a real entity. This one-off, idempotent pass registers every code found in
    those snapshots (the existing data IS the initial master) and links each
    retailer to its codes; the first code becomes the primary route.

    Starting the migration only for retailers with **no** active link makes it
    safe on every boot: manually curated assignments are never reverted, and a
    re-run is a no-op. Runs under a PostgreSQL advisory lock so N workers booting
    together serialize instead of each seeding a duplicate.
    """
    from collections import defaultdict

    from sqlalchemy import select as sa_select

    from app.models.house import House
    from app.models.retailer import Retailer
    from app.models.route import RetailerRoute
    from app.services.route_service import (
        parse_route_codes,
        register_routes,
        route_ids_for_codes,
        sync_retailer_routes,
    )

    report: dict = {
        "routes_created": 0,
        "retailers_linked": 0,
        "skipped": 0,
    }
    target_engine = db_engine or engine
    session_factory = (
        async_sessionmaker(target_engine, expire_on_commit=False)
        if db_engine is not None
        else async_session
    )

    try:
        async with session_factory() as session:
            async with session.begin():
                if session.bind is not None and session.bind.dialect.name == "postgresql":
                    await session.execute(
                        text("SELECT pg_advisory_xact_lock(:key)"),
                        {"key": _ROUTE_MIGRATION_LOCK_KEY},
                    )

                house_codes = {
                    hid: (code or "").strip().upper()
                    for hid, code in (
                        await session.execute(sa_select(House.id, House.code))
                    ).all()
                }
                snapshots = (
                    await session.execute(
                        sa_select(
                            Retailer.id,
                            Retailer.retailer_code,
                            Retailer.house_id,
                            Retailer.route,
                        ).where(Retailer.route.isnot(None))
                    )
                ).all()
                already_linked = set(
                    (
                        await session.execute(
                            sa_select(RetailerRoute.retailer_id)
                            .where(RetailerRoute.status == "active")
                            .distinct()
                        )
                    ).scalars()
                )

                assignments: dict[str, tuple[int, list[str]]] = {}
                codes_by_house: dict[int, set[str]] = defaultdict(set)
                for retailer_id, retailer_code, house_id, raw in snapshots:
                    if retailer_id in already_linked or not retailer_code:
                        report["skipped"] += 1
                        continue
                    codes = parse_route_codes(raw, house_codes.get(house_id))
                    if not codes:
                        report["skipped"] += 1
                        continue
                    assignments[retailer_code] = (house_id, codes)
                    codes_by_house[house_id].update(codes)

                if not assignments:
                    return report

                for house_id, codes in codes_by_house.items():
                    known = await route_ids_for_codes(session, house_id, list(codes))
                    await register_routes(session, house_id, list(codes))
                    report["routes_created"] += len(set(codes) - set(known))

                counts = await sync_retailer_routes(session, assignments)
                report["retailers_linked"] = counts["unchanged"] + counts["added"]

                logger.info(
                    "Migration complete: route master seeded with %s route(s); "
                    "%s retailer route link(s) added, %s closed, %s rejected",
                    report["routes_created"],
                    counts["added"],
                    counts["removed"],
                    counts["rejected"],
                )
    except Exception as e:
        _migration_warning("retailer routes", e)
    return report


async def _migrate_activation_route_code() -> None:
    """Add the route snapshot to activations and backfill existing rows.

    New imports store the retailer's primary route at import time. Historical
    rows have no snapshot, so they are backfilled (best effort) from the current
    primary route link — documented as approximate: a retailer that moved routes
    is counted under today's route for its past activations. Route ownership is
    still effective-dated, so the RSO shown for each date remains correct.
    """
    try:
        async with engine.begin() as conn:
            if conn.sync_connection.dialect.name == "postgresql":
                await conn.execute(
                    text("SELECT pg_advisory_xact_lock(:key)"),
                    {"key": _ROUTE_MIGRATION_LOCK_KEY},
                )
            await conn.execute(text(
                "ALTER TABLE activations ADD COLUMN IF NOT EXISTS route_code VARCHAR(50)"
            ))
            await conn.execute(text(
                "CREATE INDEX IF NOT EXISTS ix_activations_route_code "
                "ON activations (route_code)"
            ))
            await conn.execute(text(
                "CREATE INDEX IF NOT EXISTS ix_activations_house_route_date "
                "ON activations (house_id, route_code, activation_date)"
            ))
            backfilled = await conn.execute(text(
                """
                UPDATE activations a
                SET route_code = r.code
                FROM retailer_routes rr
                JOIN routes r ON r.id = rr.route_id
                WHERE a.retailer_id = rr.retailer_id
                  AND rr.status = 'active'
                  AND rr.is_primary = TRUE
                  AND r.is_deleted = FALSE
                  AND a.route_code IS NULL
                """
            ))
            if backfilled.rowcount:
                logger.info(
                    "Migration complete: backfilled route_code on %s activation(s) "
                    "from current primary route links (approximate for moved retailers)",
                    backfilled.rowcount,
                )
    except Exception as e:
        _migration_warning("activations.route_code", e)


async def _migrate_supervisor_team_link():
    """Re-tag a supervisor's team (RSO/BP pivot rows) to an active successor
    supervisor when the current supervisor is Resigned/Inactive.

    Successor = active supervisor in the same house sharing the resigned
    supervisor's itop_number or pool_number (mirrors the retailer auto
    handoff). Also keeps users.parent_id in sync with the pivot table.
    """
    try:
        async with engine.begin() as conn:
            fixed = await conn.execute(text(
                """
                UPDATE supervisor_rso_assignments a
                SET supervisor_employee_id = s2.id
                FROM employees s1
                JOIN employees s2
                  ON s1.house_id = s2.house_id
                 AND s2.employee_type = 'supervisor'
                 AND s2.status = 'Active'
                 AND s2.id <> s1.id
                 AND ((s2.itop_number IS NOT NULL AND s2.itop_number = s1.itop_number)
                      OR (s2.pool_number IS NOT NULL AND s2.pool_number = s1.pool_number))
                WHERE a.supervisor_employee_id = s1.id
                  AND s1.employee_type = 'supervisor'
                  AND s1.status <> 'Active'
                """
            ))
            if fixed.rowcount:
                logger.info(f"Migration complete: re-tagged {fixed.rowcount} team member(s) to an active successor supervisor")

        async with engine.begin() as conn:
            synced = await conn.execute(text(
                """
                UPDATE users u
                SET parent_id = ns.id
                FROM supervisor_rso_assignments a
                JOIN employees m ON m.id = a.member_employee_id
                JOIN employees s2 ON s2.id = a.supervisor_employee_id
                JOIN users ns ON ns.id = s2.user_id
                WHERE m.user_id = u.id
                  AND u.parent_id IS DISTINCT FROM ns.id
                """
            ))
            if synced.rowcount:
                logger.info(f"Migration complete: synced parent_id for {synced.rowcount} user(s)")
    except Exception as e:
        _migration_warning("supervisor team link", e)

async def _migrate_route_master_columns():
    """Add the DMS route-list attributes to the route master.

    ``description``, ``route_length`` and ``visit_days`` come from the DMS
    RouteList export; existing rows stay NULL until the next import fills them.
    """
    columns = {
        "description": "TEXT",
        "route_length": "DOUBLE PRECISION",
        "visit_days": "JSON",
    }
    try:
        async with engine.begin() as conn:
            for column, column_type in columns.items():
                exists = await conn.execute(
                    text(
                        "SELECT 1 FROM information_schema.columns "
                        "WHERE table_name='routes' AND column_name=:column"
                    ),
                    {"column": column},
                )
                if exists.scalar():
                    continue
                logger.info("Migrating routes: adding %s column...", column)
                await conn.execute(
                    text(f"ALTER TABLE routes ADD COLUMN {column} {column_type}")
                )
                logger.info("Migration complete: routes.%s", column)
    except Exception as e:
        _migration_warning("routes master columns", e)


async def _migrate_route_owner_link(db_engine=None) -> dict:
    """Hand a non-Active RSO's routes to an Active successor RSO.

    Mirrors the supervisor-team and target handoff: a Resigned/Inactive owner
    must not keep route ownership, so each route is closed on the outgoing RSO
    and re-opened on the Active successor in the same house that now holds their
    itop_number / pool_number. Without a successor the route stays **Unassigned**
    (reports show it as such) instead of silently disappearing.

    History is preserved: past activations keep attributing to the old owner
    because ownership is effective-dated. Idempotent — only links whose owner is
    still non-Active are touched, so a second boot is a no-op.
    """
    from app.models.employee import Employee
    from app.models.route import EmployeeRoute

    report = {"reassigned": 0, "unassigned": 0}
    target_engine = db_engine or engine
    session_factory = (
        async_sessionmaker(target_engine, expire_on_commit=False)
        if db_engine is not None
        else async_session
    )

    try:
        async with session_factory() as session:
            async with session.begin():
                stale = (
                    await session.execute(
                        select(EmployeeRoute, Employee)
                        .join(Employee, Employee.id == EmployeeRoute.employee_id)
                        .where(
                            EmployeeRoute.status == "active",
                            Employee.status != "Active",
                        )
                    )
                ).all()
                if not stale:
                    return report

                timestamp = now_naive()
                pending: list[tuple[int, int, int]] = []  # (house, old emp, route)
                for link, employee in stale:
                    link.status = "inactive"
                    link.effective_to = timestamp
                    link.removed_at = timestamp
                    link.reason = "resign"
                    pending.append((employee.house_id, employee.id, link.route_id))
                # Close first: one active owner per route (partial unique index).
                await session.flush()

                for house_id, outgoing_id, route_id in pending:
                    outgoing = await session.get(Employee, outgoing_id)
                    matches: list[Employee] = []
                    if outgoing is not None:
                        filters = []
                        if outgoing.itop_number:
                            filters.append(Employee.itop_number == outgoing.itop_number)
                        if outgoing.pool_number:
                            filters.append(Employee.pool_number == outgoing.pool_number)
                        if filters:
                            matches = (
                                await session.execute(
                                    select(Employee).where(
                                        Employee.house_id == house_id,
                                        Employee.id != outgoing.id,
                                        Employee.status == "Active",
                                        func.lower(Employee.employee_type) == "rso",
                                        or_(*filters),
                                    )
                                )
                            ).scalars().all()
                    successor = None
                    if matches:
                        # Prefer the successor that inherited the iTop number.
                        itop_hit = [
                            emp for emp in matches
                            if outgoing is not None
                            and outgoing.itop_number
                            and emp.itop_number == outgoing.itop_number
                        ]
                        successor = (itop_hit or matches)[0]

                    if successor is None:
                        report["unassigned"] += 1
                        continue
                    session.add(
                        EmployeeRoute(
                            house_id=house_id,
                            employee_id=successor.id,
                            route_id=route_id,
                            status="active",
                            effective_from=timestamp,
                            assigned_at=timestamp,
                            reason="resign",
                        )
                    )
                    report["reassigned"] += 1

                logger.info(
                    "Migration complete: %s route(s) handed to an active successor, "
                    "%s left unassigned",
                    report["reassigned"], report["unassigned"],
                )
    except Exception as e:
        _migration_warning("route owner link", e)
    return report


async def _migrate_target_employee_link():
    """Move monthly targets from a Resigned/Inactive employee to the Active
    successor in the same house sharing their itop_number or pool_number.

    Report pages (activations, recharge, active-lso, active-sso) only read
    targets of Active employees, so targets left on a resigned predecessor
    silently disappear from every report even though they were set for the
    successor's month. Mirrors the retailer and supervisor-team handoff.
    A successor that already owns a target row for the same month keeps it.
    """
    for table, emp_type, label in (
        ("rso_targets", "rso", "RSO"),
        ("bp_targets", "bp", "BP"),
        ("supervisor_targets", "supervisor", "supervisor"),
    ):
        try:
            async with engine.begin() as conn:
                fixed = await conn.execute(text(
                    f"""
                    UPDATE {table} t
                    SET employee_id = s.id, house_id = s.house_id
                    FROM employees e
                    JOIN LATERAL (
                        SELECT a.id, a.house_id
                        FROM employees a
                        WHERE a.id <> e.id
                          AND a.house_id = e.house_id
                          AND lower(a.employee_type) = :emp_type
                          AND a.status = 'Active'
                          AND ((a.itop_number IS NOT NULL AND a.itop_number = e.itop_number)
                               OR (a.pool_number IS NOT NULL AND a.pool_number = e.pool_number))
                        ORDER BY (a.itop_number IS NOT NULL AND a.itop_number = e.itop_number) DESC,
                                 a.id DESC
                        LIMIT 1
                    ) s ON TRUE
                    WHERE t.employee_id = e.id
                      AND lower(e.employee_type) = :emp_type
                      AND e.status <> 'Active'
                      AND NOT EXISTS (
                          SELECT 1 FROM {table} t2
                          WHERE t2.employee_id = s.id
                            AND t2.target_date = t.target_date
                      )
                    """
                ), {"emp_type": emp_type})
                if fixed.rowcount:
                    logger.info(
                        f"Migration complete: moved {fixed.rowcount} {label} target row(s) to the active successor"
                    )
        except Exception as e:
            _migration_warning(f"{table} successor link", e)

async def _migrate_whatsapp_schedule_report_type():
    """Add report_type column to whatsapp_schedules."""
    try:
        async with engine.begin() as conn:
            schedule_exists = await conn.execute(text(
                "SELECT to_regclass('public.whatsapp_schedules') IS NOT NULL AS exists"
            ))
            if not schedule_exists.scalar():
                return
            await conn.execute(text(
                "ALTER TABLE whatsapp_schedules ADD COLUMN IF NOT EXISTS report_type VARCHAR(50) NOT NULL DEFAULT 'ga_live'"
            ))
            logger.info("Migration: added whatsapp_schedules.report_type")
    except Exception as e:
        _migration_warning("whatsapp_schedules.report_type", e)

async def _migrate_whatsapp_schedule_columns():
    try:
        async with engine.begin() as conn:
            exists = await conn.execute(text(
                "SELECT to_regclass('public.whatsapp_schedules') IS NOT NULL AS exists"
            ))
            if not exists.scalar():
                return
            await conn.execute(text(
                "ALTER TABLE whatsapp_schedules ADD COLUMN IF NOT EXISTS schedule_type VARCHAR(20) NOT NULL DEFAULT 'daily'"
            ))
            await conn.execute(text(
                "ALTER TABLE whatsapp_schedules ADD COLUMN IF NOT EXISTS interval_minutes INTEGER"
            ))
            logger.info("Migration complete: whatsapp_schedules interval columns ensured")
    except Exception as e:
        _migration_warning("whatsapp schedule columns", e)

async def _migrate_whatsapp_schedule_delivery_columns():
    """Add multi-recipient / duration / timezone columns to whatsapp_schedules."""
    try:
        async with engine.begin() as conn:
            exists = await conn.execute(text(
                "SELECT to_regclass('public.whatsapp_schedules') IS NOT NULL AS exists"
            ))
            if not exists.scalar():
                return
            await conn.execute(text(
                "ALTER TABLE whatsapp_schedules ADD COLUMN IF NOT EXISTS target_ids TEXT"
            ))
            await conn.execute(text(
                "ALTER TABLE whatsapp_schedules ADD COLUMN IF NOT EXISTS target_names TEXT"
            ))
            await conn.execute(text(
                "ALTER TABLE whatsapp_schedules ADD COLUMN IF NOT EXISTS starts_on DATE"
            ))
            await conn.execute(text(
                "ALTER TABLE whatsapp_schedules ADD COLUMN IF NOT EXISTS ends_on DATE"
            ))
            await conn.execute(text(
                "ALTER TABLE whatsapp_schedules ADD COLUMN IF NOT EXISTS timezone_name VARCHAR(50) DEFAULT 'Asia/Dhaka'"
            ))
            logger.info("Migration complete: whatsapp_schedules delivery columns ensured")
    except Exception as e:
        _migration_warning("whatsapp schedule delivery columns", e)

async def _migrate_whatsapp_schedule_time_window():
    """Add interval daily delivery-window columns to whatsapp_schedules.

    Defaults to working hours (08:00-21:00) so existing interval schedules
    no longer push GA live reports overnight (midnight / 1 AM / 2 AM sends).
    """
    try:
        async with engine.begin() as conn:
            exists = await conn.execute(text(
                "SELECT to_regclass('public.whatsapp_schedules') IS NOT NULL AS exists"
            ))
            if not exists.scalar():
                return
            await conn.execute(text(
                "ALTER TABLE whatsapp_schedules ADD COLUMN IF NOT EXISTS start_time VARCHAR(5) NOT NULL DEFAULT '00:00'"
            ))
            await conn.execute(text(
                "ALTER TABLE whatsapp_schedules ADD COLUMN IF NOT EXISTS end_time VARCHAR(5) NOT NULL DEFAULT '23:59'"
            ))
            # Apply the working-hours window to existing interval schedules so the
            # overnight-send regression is fixed immediately, not only for new rows.
            await conn.execute(text(
                "UPDATE whatsapp_schedules SET start_time='08:00', end_time='21:00' "
                "WHERE schedule_type='interval' AND (start_time='00:00' AND end_time='23:59' OR start_time IS NULL OR end_time IS NULL)"
            ))
            logger.info("Migration complete: whatsapp_schedules time window ensured")
    except Exception as e:
        _migration_warning("whatsapp schedule time window", e)

async def _migrate_whatsapp_schedule_send_as():
    """Add send_as column to whatsapp_schedules (image | document | pdf)."""
    try:
        async with engine.begin() as conn:
            exists = await conn.execute(text(
                "SELECT to_regclass('public.whatsapp_schedules') IS NOT NULL AS exists"
            ))
            if not exists.scalar():
                return
            await conn.execute(text(
                "ALTER TABLE whatsapp_schedules ADD COLUMN IF NOT EXISTS send_as VARCHAR(10) NOT NULL DEFAULT 'image'"
            ))
            logger.info("Migration complete: whatsapp_schedules send_as ensured")
    except Exception as e:
        _migration_warning("whatsapp schedule send_as", e)

async def _migrate_whatsapp_schedule_orientation():
    """Add orientation column to whatsapp_schedules (portrait | landscape)."""
    try:
        async with engine.begin() as conn:
            exists = await conn.execute(text(
                "SELECT to_regclass('public.whatsapp_schedules') IS NOT NULL AS exists"
            ))
            if not exists.scalar():
                return
            await conn.execute(text(
                "ALTER TABLE whatsapp_schedules ADD COLUMN IF NOT EXISTS orientation VARCHAR(10) NOT NULL DEFAULT 'portrait'"
            ))
            logger.info("Migration complete: whatsapp_schedules orientation ensured")
    except Exception as e:
        _migration_warning("whatsapp schedule orientation", e)

async def _migrate_whatsapp_schedule_report_params():
    """Add report_params column to whatsapp_schedules (JSON context per report type)."""
    try:
        async with engine.begin() as conn:
            exists = await conn.execute(text(
                "SELECT to_regclass('public.whatsapp_schedules') IS NOT NULL AS exists"
            ))
            if not exists.scalar():
                return
            await conn.execute(text(
                "ALTER TABLE whatsapp_schedules ADD COLUMN IF NOT EXISTS report_params TEXT"
            ))
            logger.info("Migration complete: whatsapp_schedules report_params ensured")
    except Exception as e:
        _migration_warning("whatsapp schedule report_params", e)


async def _migrate_ga_report_events_config():
    try:
        async with engine.begin() as conn:
            result = await conn.execute(text(
                "SELECT column_name FROM information_schema.columns "
                "WHERE table_name='ga_report_events' AND column_name='config'"
            ))
            if result.scalar():
                return
            logger.info("Migrating ga_report_events: adding config column...")
            await conn.execute(text("ALTER TABLE ga_report_events ADD COLUMN config JSON"))
            logger.info("Migration complete: ga_report_events.config")
    except Exception as e:
        _migration_warning("ga_report_events.config", e)

async def _migrate_house_whatsapp_columns():
    """Add WhatsApp gateway columns to houses table."""
    try:
        async with engine.begin() as conn:
            columns = [
                ("wa_api_key", "VARCHAR(200)"),
                ("wa_device_id", "VARCHAR(100)"),
                ("wa_device_secret", "VARCHAR(200)"),
                ("wa_jwt_token", "VARCHAR(500)"),
                ("wa_phone_number", "VARCHAR(20)"),
                ("wa_status", "VARCHAR(20) DEFAULT 'disconnected'"),
                ("wa_last_error", "VARCHAR(500)"),
                ("wa_last_connected_at", "TIMESTAMP WITHOUT TIME ZONE"),
            ]
            for col_name, col_def in columns:
                result = await conn.execute(text(
                    f"SELECT column_name FROM information_schema.columns "
                    f"WHERE table_name='houses' AND column_name='{col_name}'"
                ))
                if result.scalar():
                    continue
                await conn.execute(text(f"ALTER TABLE houses ADD COLUMN {col_name} {col_def}"))
                logger.info(f"Migration: added houses.{col_name}")
            logger.info("Migration complete: houses WhatsApp columns")
    except Exception as e:
        _migration_warning("houses WhatsApp columns", e)

async def _migrate_telegram_columns():
    """Add Telegram columns to houses and whatsapp_schedules tables."""
    try:
        async with engine.begin() as conn:
            house_columns = [
                ("telegram_chat_id", "VARCHAR(64)"),
                ("telegram_chat_name", "VARCHAR(200)"),
            ]
            for col_name, col_def in house_columns:
                result = await conn.execute(text(
                    f"SELECT column_name FROM information_schema.columns "
                    f"WHERE table_name='houses' AND column_name='{col_name}'"
                ))
                if result.scalar():
                    continue
                await conn.execute(text(f"ALTER TABLE houses ADD COLUMN {col_name} {col_def}"))
                logger.info(f"Migration: added houses.{col_name}")

            schedule_exists = await conn.execute(text(
                "SELECT to_regclass('public.whatsapp_schedules') IS NOT NULL AS exists"
            ))
            if schedule_exists.scalar():
                await conn.execute(text(
                    "ALTER TABLE whatsapp_schedules ADD COLUMN IF NOT EXISTS channel VARCHAR(16) NOT NULL DEFAULT 'whatsapp'"
                ))
                logger.info("Migration: added whatsapp_schedules.channel")
    except Exception as e:
        _migration_warning("telegram columns", e)

async def _migrate_subscription_billing():
    """Add subscription/billing columns to legacy subscription tables, idempotently."""
    try:
        async with engine.begin() as conn:
            for tbl, columns in (
                ("subscription_packages", [
                    ("slug", "VARCHAR(50)"),
                    ("currency", "VARCHAR(3) DEFAULT 'BDT'"),
                    ("billing_interval", "VARCHAR(16) DEFAULT 'monthly'"),
                    ("price_monthly", "NUMERIC(12,2)"),
                    ("price_yearly", "NUMERIC(12,2)"),
                    ("trial_days", "INTEGER DEFAULT 0"),
                    ("feature_flags", "JSON"),
                    ("allowed_modules", "JSON"),
                    ("limits", "JSON"),
                    ("sort_order", "INTEGER DEFAULT 0"),
                    ("is_deleted", "BOOLEAN DEFAULT FALSE"),
                    ("deleted_at", "TIMESTAMP WITHOUT TIME ZONE"),
                    ("deleted_by", "INTEGER"),
                ]),
                ("house_subscriptions", [
                    ("status", "VARCHAR(20) DEFAULT 'active'"),
                    ("current_period_start", "TIMESTAMP WITHOUT TIME ZONE"),
                    ("current_period_end", "TIMESTAMP WITHOUT TIME ZONE"),
                    ("trial_start", "TIMESTAMP WITHOUT TIME ZONE"),
                    ("trial_end", "TIMESTAMP WITHOUT TIME ZONE"),
                    ("grace_period_end", "TIMESTAMP WITHOUT TIME ZONE"),
                    ("cancel_at_period_end", "BOOLEAN DEFAULT FALSE"),
                    ("cancelled_at", "TIMESTAMP WITHOUT TIME ZONE"),
                    ("cancelled_by", "INTEGER"),
                    ("paused_at", "TIMESTAMP WITHOUT TIME ZONE"),
                    ("resume_at", "TIMESTAMP WITHOUT TIME ZONE"),
                    ("billing_interval", "VARCHAR(16) DEFAULT 'monthly'"),
                    ("currency", "VARCHAR(3) DEFAULT 'BDT'"),
                    ("is_deleted", "BOOLEAN DEFAULT FALSE"),
                    ("deleted_at", "TIMESTAMP WITHOUT TIME ZONE"),
                    ("deleted_by", "INTEGER"),
                ]),
            ):
                for col_name, col_def in columns:
                    result = await conn.execute(text(
                        f"SELECT column_name FROM information_schema.columns "
                        f"WHERE table_name='{tbl}' AND column_name='{col_name}'"
                    ))
                    if result.scalar():
                        continue
                    await conn.execute(text(f"ALTER TABLE {tbl} ADD COLUMN {col_name} {col_def}"))
                    logger.info(f"Migration: added {tbl}.{col_name}")

            # tier column must accept NULL (model declares nullable=True; custom plans use tier=null)
            result = await conn.execute(text(
                "SELECT is_nullable FROM information_schema.columns "
                "WHERE table_name='subscription_packages' AND column_name='tier'"
            ))
            if result.scalar() == "NO":
                await conn.execute(text(
                    "ALTER TABLE subscription_packages ALTER COLUMN tier DROP NOT NULL"
                ))
                logger.info("Migration: subscription_packages.tier is now nullable")

            # Backfill legacy alias -> price_monthly
            result = await conn.execute(text(
                "SELECT COUNT(*) FROM subscription_packages WHERE price_monthly IS NULL"
            ))
            if result.scalar():
                await conn.execute(text(
                    "UPDATE subscription_packages SET "
                    "price_monthly = COALESCE(price, 0), "
                    "price_yearly = COALESCE(price, 0) * 10 "
                    "WHERE price_monthly IS NULL"
                ))
                logger.info("Migration: backfilled subscription_packages.price_monthly/yearly")

            # Backfill slug from tier for legacy rows
            result = await conn.execute(text(
                "SELECT COUNT(*) FROM subscription_packages WHERE slug IS NULL"
            ))
            if result.scalar():
                await conn.execute(text(
                    "UPDATE subscription_packages SET slug = lower(tier::text) "
                    "WHERE slug IS NULL AND tier IS NOT NULL"
                ))
                logger.info("Migration: backfilled subscription_packages.slug")

            # Backfill status / periods on legacy house_subscriptions
            result = await conn.execute(text(
                "SELECT COUNT(*) FROM house_subscriptions WHERE current_period_start IS NULL"
            ))
            if result.scalar():
                await conn.execute(text(
                    "UPDATE house_subscriptions SET "
                    "current_period_start = start_date, "
                    "current_period_end = end_date, "
                    "status = CASE WHEN is_active THEN 'active' ELSE 'expired' END, "
                    "cancel_at_period_end = NOT auto_renew "
                    "WHERE current_period_start IS NULL"
                ))
                logger.info("Migration: backfilled house_subscriptions periods/status")
            logger.info("Migration complete: subscription billing columns ensured")
    except Exception as e:
        _migration_warning("subscription billing columns", e)


async def _migrate_subscription_package_live_uniqueness():
    """Scope plan slug/tier uniqueness to live (non-deleted) rows.

    The legacy schema put full UNIQUE constraints on ``slug`` and ``tier``.
    Soft-deleting a plan therefore kept reserving its identifiers forever, so
    re-creating a plan with the same name (or the same tier) failed with a DB
    IntegrityError / 500. Replace those constraints with partial unique
    indexes that ignore archived rows. Idempotent.
    """
    try:
        async with engine.begin() as conn:
            await conn.execute(text(
                "ALTER TABLE subscription_packages "
                "DROP CONSTRAINT IF EXISTS subscription_packages_tier_key"
            ))
            # Drop the old full unique slug index, keep a plain lookup index.
            await conn.execute(text("DROP INDEX IF EXISTS ix_subscription_packages_slug"))
            await conn.execute(text(
                "CREATE INDEX IF NOT EXISTS ix_subscription_packages_slug "
                "ON subscription_packages (slug)"
            ))
            await conn.execute(text(
                "CREATE UNIQUE INDEX IF NOT EXISTS uq_subscription_packages_slug_live "
                "ON subscription_packages (slug) "
                "WHERE is_deleted = false AND slug IS NOT NULL"
            ))
            await conn.execute(text(
                "CREATE UNIQUE INDEX IF NOT EXISTS uq_subscription_packages_tier_live "
                "ON subscription_packages (tier) "
                "WHERE is_deleted = false AND tier IS NOT NULL"
            ))
            logger.info("Migration complete: plan slug/tier uniqueness scoped to live rows")
    except Exception as e:
        _migration_warning("subscription package uniqueness", e)


async def _migrate_billing_tables_extra():
    """Idempotently add columns added after the original billing tables were created."""
    try:
        async with engine.begin() as conn:
            for tbl, columns in (
                ("payments", [
                    ("subscription_id", "INTEGER"),
                ]),
                ("payment_methods", [
                    ("label", "VARCHAR(120)"),
                    ("instructions", "VARCHAR(500)"),
                    ("is_active", "BOOLEAN DEFAULT TRUE"),
                    ("bank_name", "VARCHAR(120)"),
                    ("account_name", "VARCHAR(120)"),
                    ("account_number", "VARCHAR(60)"),
                    ("routing_number", "VARCHAR(30)"),
                    ("bkash_number", "VARCHAR(30)"),
                    ("nagad_number", "VARCHAR(30)"),
                    ("created_by", "INTEGER"),
                    ("gateway", "VARCHAR(32) DEFAULT 'manual'"),
                    ("is_default", "BOOLEAN DEFAULT FALSE"),
                    ("added_by", "INTEGER"),
                ]),
                ("house_subscriptions", [
                    ("trial_reminder_sent_at", "TIMESTAMP WITHOUT TIME ZONE"),
                ]),
                ("invoices", [
                    ("pdf_path", "VARCHAR(255)"),
                    ("pdf_generated_at", "TIMESTAMP WITHOUT TIME ZONE"),
                ]),
            ):
                for col_name, col_def in columns:
                    result = await conn.execute(text(
                        f"SELECT column_name FROM information_schema.columns "
                        f"WHERE table_name='{tbl}' AND column_name='{col_name}'"
                    ))
                    if result.scalar():
                        continue
                    await conn.execute(text(f"ALTER TABLE {tbl} ADD COLUMN {col_name} {col_def}"))
                    logger.info(f"Migration: added {tbl}.{col_name}")
            logger.info("Migration complete: billing tables extra columns ensured")
    except Exception as e:
        _migration_warning("billing tables extra columns", e)


async def _migrate_global_payment_methods():
    """Share active payment instructions across houses, preserving unique entries."""
    try:
        async with engine.begin() as conn:
            await conn.execute(text(
                "ALTER TABLE payment_methods ALTER COLUMN house_id DROP NOT NULL"
            ))
            await conn.execute(text(
                """
                UPDATE payment_methods AS pm
                SET house_id = NULL
                WHERE pm.is_deleted = false
                  AND pm.is_active = true
                  AND pm.id = (
                    SELECT MIN(candidate.id)
                    FROM payment_methods AS candidate
                    WHERE candidate.is_deleted = false
                      AND candidate.is_active = true
                      AND candidate.method_type IS NOT DISTINCT FROM pm.method_type
                      AND candidate.label IS NOT DISTINCT FROM pm.label
                      AND candidate.bank_name IS NOT DISTINCT FROM pm.bank_name
                      AND candidate.account_name IS NOT DISTINCT FROM pm.account_name
                      AND candidate.account_number IS NOT DISTINCT FROM pm.account_number
                      AND candidate.routing_number IS NOT DISTINCT FROM pm.routing_number
                      AND candidate.bkash_number IS NOT DISTINCT FROM pm.bkash_number
                      AND candidate.nagad_number IS NOT DISTINCT FROM pm.nagad_number
                      AND candidate.instructions IS NOT DISTINCT FROM pm.instructions
                  )
                """
            ))
        logger.info("Migration complete: active payment methods are shared across houses")
    except Exception as e:
        message = f"global payment methods migration failed: {e}"
        STARTUP_FATAL_ERRORS.append(message)
        logger.critical("FATAL: %s", message, exc_info=True)


async def _migrate_payment_transaction_reference():
    """Add the transaction-reference dedupe columns/index and backfill them.

    A payer-supplied reference (bKash TrxID / bank reference) is a *claim*, but
    the same claim must never back two payments. The normalized column plus a
    partial unique index is the database-level guard; ``payment_requests``
    checks it first so the caller gets a structured 409 instead of an
    IntegrityError. Runs after ``create_all`` because an existing table never
    gets new columns/indexes from metadata alone.
    """
    try:
        async with engine.begin() as conn:
            for col_name, col_def in (
                ("transaction_reference", "VARCHAR(120)"),
                ("transaction_reference_normalized", "VARCHAR(120)"),
            ):
                result = await conn.execute(text(
                    "SELECT column_name FROM information_schema.columns "
                    f"WHERE table_name='payments' AND column_name='{col_name}'"
                ))
                if result.scalar():
                    continue
                await conn.execute(text(f"ALTER TABLE payments ADD COLUMN {col_name} {col_def}"))
                logger.info(f"Migration: added payments.{col_name}")

            # Backfill from the JSON metadata written by earlier versions.
            await conn.execute(text(
                "UPDATE payments SET "
                "  transaction_reference = NULLIF(BTRIM(payment_meta->>'reference'), ''), "
                "  transaction_reference_normalized = UPPER(REGEXP_REPLACE("
                "      BTRIM(payment_meta->>'reference'), '\\s', '', 'g')) "
                "WHERE transaction_reference IS NULL "
                "  AND payment_meta->>'reference' IS NOT NULL"
            ))

            dupes = (await conn.execute(text(
                "SELECT transaction_reference_normalized, COUNT(*) FROM payments "
                "WHERE transaction_reference_normalized IS NOT NULL "
                "  AND is_deleted = false AND status <> 'failed' "
                "GROUP BY 1 HAVING COUNT(*) > 1"
            ))).all()
            if dupes:
                logger.critical(
                    "Duplicate payment transaction references found (unique index "
                    "cannot be created until they are resolved): %s", dupes,
                )

            await conn.execute(text(
                "CREATE UNIQUE INDEX IF NOT EXISTS uq_payment_transaction_reference "
                "ON payments (transaction_reference_normalized) "
                "WHERE transaction_reference_normalized IS NOT NULL "
                "  AND is_deleted = false AND status <> 'failed'"
            ))
            logger.info("Migration complete: payment transaction reference guard")
    except Exception as e:
        _migration_warning("payment transaction reference guard", e)


async def _migrate_receipt_batch_numbers():
    """Give every existing receipt an explicit, unique automatic batch number.

    Receipts created before auto-generation had no batch number and only used the
    document number as an implicit fallback while posting. Backfilling
    ``stock_documents.batch_number`` makes the value explicit and keeps it
    identical to the batch number already stored on ``product_batches`` rows.
    """
    try:
        async with engine.begin() as conn:
            result = await conn.execute(text(
                "UPDATE stock_documents "
                "SET batch_number = document_no "
                "WHERE document_type = 'receipt' "
                "  AND batch_number IS NULL "
                "  AND document_no IS NOT NULL"
            ))
            updated = result.rowcount or 0
            if updated > 0:
                logger.info("Migration complete: backfilled %d receipt batch number(s)", updated)
    except Exception as e:
        _migration_warning("receipt batch numbers", e)


async def _migrate_remove_payment_gateway_artifacts():
    """Drop the obsolete online-payment tables/columns (manual payments only).

    The SSLCommerz integration was removed: payments are received offline and
    recorded by an authorised admin. The gateway-only artifacts are dropped
    idempotently so an upgraded database matches the current models. Payments
    and payment methods themselves are kept — ``gateway`` there now means the
    manual channel (cash / bank / bkash / ...).
    """
    statements = (
        "DROP TABLE IF EXISTS payment_attempts CASCADE",
        "DROP TABLE IF EXISTS webhook_events CASCADE",
        "ALTER TABLE payments DROP COLUMN IF EXISTS gateway_val_id",
        "ALTER TABLE payments DROP COLUMN IF EXISTS gateway_bank_tran_id",
        "ALTER TABLE payments DROP COLUMN IF EXISTS card_type",
        "ALTER TABLE payments ALTER COLUMN gateway SET DEFAULT 'cash'",
        "ALTER TABLE payment_methods DROP COLUMN IF EXISTS brand",
        "ALTER TABLE payment_methods DROP COLUMN IF EXISTS last4",
        "ALTER TABLE payment_methods DROP COLUMN IF EXISTS token_ref",
        "ALTER TABLE payment_methods DROP COLUMN IF EXISTS customer_id",
        "ALTER TABLE payment_methods DROP COLUMN IF EXISTS is_email_verified",
        "ALTER TABLE payment_methods ALTER COLUMN gateway SET DEFAULT 'manual'",
        "ALTER TABLE house_subscriptions DROP COLUMN IF EXISTS gateway",
        "ALTER TABLE house_subscriptions DROP COLUMN IF EXISTS gateway_customer_id",
        "ALTER TABLE house_subscriptions DROP COLUMN IF EXISTS gateway_reference",
    )
    try:
        async with engine.begin() as conn:
            for stmt in statements:
                try:
                    await conn.execute(text(stmt))
                except Exception as exc:
                    # Missing table/column (fresh DB) or a non-PostgreSQL test DB.
                    logger.debug("Skipping (%s): %s", stmt, exc)
        logger.info("Migration complete: online payment gateway artifacts removed")
    except Exception as e:
        _migration_warning("remove payment gateway artifacts", e)


async def _migrate_drop_bp_retailer_codes():
    """Drop the obsolete ``bp_retailer_codes`` table.

    A BP owns exactly one assisted retailer code, stored on
    ``employees.assisted_retailer_code``. The separate assignment table and its
    management page were removed, and every BP report now reads the employee
    column directly. Dropping the table idempotently keeps an upgraded database
    in line with the current models. The module's permission rows are removed too
    — seeding only ever inserts, so a renamed/removed permission would otherwise
    keep showing up in the Permissions UI.
    """
    statements = (
        "DROP TABLE IF EXISTS bp_retailer_codes CASCADE",
        "DELETE FROM roles_permissions WHERE permission_id IN "
        "(SELECT id FROM permissions WHERE name LIKE 'bp_retailer_codes.%')",
        "DELETE FROM permissions WHERE name LIKE 'bp_retailer_codes.%'",
    )
    try:
        async with engine.begin() as conn:
            for stmt in statements:
                try:
                    await conn.execute(text(stmt))
                except Exception as exc:
                    # Missing table (fresh DB) or a non-PostgreSQL test DB.
                    logger.debug("Skipping (%s): %s", stmt, exc)
        logger.info("Migration complete: obsolete bp_retailer_codes module removed")
    except Exception as e:
        _migration_warning("drop bp_retailer_codes", e)


_STOCK_SALES_PLAN_KEYS = frozenset({"stock_sales", "/stock", "/sales"})


async def _module_migration_done(conn, key: str) -> bool:
    await conn.execute(text(
        "CREATE TABLE IF NOT EXISTS module_migrations ("
        "key VARCHAR(100) PRIMARY KEY, "
        "applied_at TIMESTAMP WITHOUT TIME ZONE DEFAULT CURRENT_TIMESTAMP)"
    ))
    result = await conn.execute(
        text("SELECT 1 FROM module_migrations WHERE key = :key"),
        {"key": key},
    )
    return result.scalar() is not None


async def _mark_module_migration(conn, key: str) -> None:
    await conn.execute(
        text("INSERT INTO module_migrations (key) VALUES (:key) ON CONFLICT DO NOTHING"),
        {"key": key},
    )


async def _migrate_drop_stock_sales_module():
    """Remove the Stock & Sales module completely.

    The module is being rebuilt from scratch, so its tables, permissions and
    plan grants are removed. Seeding only ever inserts, therefore stale
    ``stock.*`` / ``sales.*`` permission rows would otherwise keep appearing in
    the Permissions UI. The obsolete ``stock_added`` integration columns on
    ``lifting_records`` are dropped too. Idempotent.
    """
    statements = (
        "DROP TABLE IF EXISTS sales_records CASCADE",
        "DROP TABLE IF EXISTS daily_stock_snapshots CASCADE",
        "DROP TABLE IF EXISTS stock_adjustments CASCADE",
        "DROP TABLE IF EXISTS stock_transfer_orders CASCADE",
        "DROP TABLE IF EXISTS stock_ledger CASCADE",
        "DROP TABLE IF EXISTS stock_items CASCADE",
        "ALTER TABLE lifting_records DROP COLUMN IF EXISTS stock_added",
        "ALTER TABLE lifting_records DROP COLUMN IF EXISTS stock_added_at",
        "ALTER TABLE lifting_records DROP COLUMN IF EXISTS stock_added_by",
        "DELETE FROM roles_permissions WHERE permission_id IN "
        "(SELECT id FROM permissions WHERE name LIKE 'stock.%' OR name LIKE 'sales.%')",
        "DELETE FROM permissions WHERE name LIKE 'stock.%' OR name LIKE 'sales.%'",
    )
    migration_key = "drop_stock_sales_module"
    try:
        async with engine.begin() as conn:
            if await _module_migration_done(conn, migration_key):
                return
            for stmt in statements:
                try:
                    await conn.execute(text(stmt))
                except Exception as exc:
                    # Missing table (fresh DB) or a non-PostgreSQL test DB.
                    logger.debug("Skipping (%s): %s", stmt, exc)

            exists = await conn.execute(text(
                "SELECT to_regclass('public.subscription_packages') IS NOT NULL AS exists"
            ))
            if exists.scalar():
                rows = await conn.execute(text(
                    """
                    SELECT id, allowed_modules
                    FROM subscription_packages
                    WHERE allowed_modules IS NOT NULL
                      AND jsonb_typeof(allowed_modules::jsonb) = 'array'
                    FOR UPDATE
                    """
                ))
                updated = 0
                for pkg_id, current in rows:
                    new = [key for key in list(current or []) if key not in _STOCK_SALES_PLAN_KEYS]
                    if new == list(current or []):
                        continue
                    await conn.execute(
                        text(
                            "UPDATE subscription_packages "
                            "SET allowed_modules = :mods, updated_at = NOW() WHERE id = :id"
                        ),
                        {"mods": json.dumps(new), "id": pkg_id},
                    )
                    updated += 1
                if updated:
                    logger.info(
                        f"Migration: removed Stock & Sales keys from {updated} plan(s)"
                    )
            await _mark_module_migration(conn, migration_key)
        logger.info("Migration complete: Stock & Sales module removed")
    except Exception as e:
        _migration_warning("drop Stock & Sales module", e)


async def _migrate_bts_own_plan_module():
    """BTS was promoted from a `data_import` sub-page to its own plan module `bts`.

    A plan that grants the whole `data_import` module used to include the BTS page
    implicitly. After the split it would silently lose access, so add the `bts`
    module key to every such plan. Idempotent, and only touches plans that
    explicitly listed `data_import` (plans that granted individual leaves, or
    legacy NULL = unrestricted, are left exactly as they are).
    """
    try:
        async with engine.begin() as conn:
            exists = await conn.execute(text(
                "SELECT to_regclass('public.subscription_packages') IS NOT NULL AS exists"
            ))
            if not exists.scalar():
                return
            result = await conn.execute(text(
                """
                UPDATE subscription_packages
                SET allowed_modules = (
                        SELECT json_agg(item ORDER BY idx)
                        FROM (
                            SELECT idx, value AS item
                            FROM jsonb_array_elements(allowed_modules::jsonb)
                                 WITH ORDINALITY AS t(value, idx)
                            UNION ALL
                            SELECT 999999, '"bts"'::jsonb
                        ) s
                    ),
                    updated_at = NOW()
                WHERE allowed_modules IS NOT NULL
                  AND jsonb_typeof(allowed_modules::jsonb) = 'array'
                  AND NOT (allowed_modules::jsonb ? 'bts')
                  AND (allowed_modules::jsonb ? 'data_import')
                """
            ))
            if result.rowcount:
                logger.info(
                    f"Migration: granted the new 'bts' module to {result.rowcount} "
                    "plan(s) that already had 'data_import'"
                )
    except Exception as e:
        _migration_warning("bts standalone plan module", e)


# Legacy grant keys remapped onto surviving nav modules.
_COMMISSION_KEY_REMAP = {
    "commercial_sales": "commission",
    "/commercial/commission": "commission",
}
_CONNECTION_KEY_REMAP = {
    "whatsapp": "connections",
    "telegram": "connections",
    "/whatsapp": "/connections",
    "/telegram": "/connections",
}
# Keys with no surviving page — dropped (that page never existed).
_DROPPED_COMMERCIAL_KEYS = ("/commercial/expenses",)


def _rewrite_allowed_modules(modules: list) -> list:
    """Map a legacy `allowed_modules` list onto the post-split module catalog.

    - `commercial_sales`       -> `commission` (the group's only real page)
    - `/commercial/commission` -> `commission` (page moved to /commission)
    - `whatsapp` / `telegram`  -> `connections`
    - `/whatsapp` / `/telegram` -> `/connections`
    - `/commercial/expenses`   -> dropped (that page never existed)

    Order is preserved and duplicates are collapsed.
    """
    out = []
    for key in modules:
        if key in _DROPPED_COMMERCIAL_KEYS:
            continue
        key = _COMMISSION_KEY_REMAP.get(
            key, _CONNECTION_KEY_REMAP.get(key, key)
        )
        if key not in out:
            out.append(key)
    return out


async def _migrate_legacy_module_keys():
    """Remap retired module/page grants to their surviving nav modules.

    Preserve access for plans that still grant the retired commercial, WhatsApp
    or Telegram module/page keys. Legacy NULL (unrestricted) plans are untouched.
    Idempotent.
    """
    try:
        async with engine.begin() as conn:
            exists = await conn.execute(text(
                "SELECT to_regclass('public.subscription_packages') IS NOT NULL AS exists"
            ))
            if not exists.scalar():
                return
            rows = await conn.execute(text(
                """
                SELECT id, allowed_modules
                FROM subscription_packages
                WHERE allowed_modules IS NOT NULL
                  AND jsonb_typeof(allowed_modules::jsonb) = 'array'
                FOR UPDATE
                """
            ))
            updated = 0
            for pkg_id, current in rows:
                new = _rewrite_allowed_modules(list(current or []))
                if new == list(current or []):
                    continue
                await conn.execute(
                    text("UPDATE subscription_packages SET allowed_modules = :mods, updated_at = NOW() WHERE id = :id"),
                    {"mods": json.dumps(new), "id": pkg_id},
                )
                updated += 1
            if updated:
                logger.info(
                    "Migration: remapped legacy allowed_modules "
                    f"for {updated} plan(s)"
                )
    except Exception as e:
        _migration_warning("legacy plan module keys", e)


async def _migrate_seed_rule_contexts():
    """Seed the built-in report rule contexts (idempotent).

    Contexts are system-level config shared across houses. The built-in ones
    (GA Live, Activation Report, Active SSO) are marked is_system so they cannot
    be deleted; further contexts may be created at runtime via the rule-config
    API.
    """
    try:
        async with engine.begin() as conn:
            await conn.execute(text(
                """INSERT INTO rule_contexts
                     (context_key, name_en, name_bn, icon, sort_order, is_active, is_system, created_at, updated_at, is_deleted)
                   VALUES
                     ('ga_live', 'GA Live', 'GA Live', 'activity', 0, true, true, NOW(), NOW(), false),
                     ('activation_report', 'Activation Report', 'অ্যাক্টিভেশন রিপোর্ট', 'bar-chart-3', 1, true, true, NOW(), NOW(), false),
                     ('active_sso', 'Active SSO', 'অ্যাকটিভ এসএসও', 'target', 2, true, true, NOW(), NOW(), false)
                   ON CONFLICT (context_key) DO NOTHING"""
            ))
            logger.info("Seeded rule contexts")
    except Exception as e:
        logger.warning(f"Seed warning (rule_contexts): {e}")


async def _drop_legacy_ga_section_config_table():
    """Fresh-start: remove the legacy ga_section_configs table and its data.

    The universal rule-config engine replaces ga_section_configs entirely.
    No data is migrated — old section configs are discarded.
    """
    try:
        async with engine.begin() as conn:
            await conn.execute(text("DROP TABLE IF EXISTS ga_section_configs CASCADE"))
            logger.info("Removed legacy table: ga_section_configs")
    except Exception as e:
        _migration_warning("drop ga_section_configs", e)


async def _migrate_rule_apply_to():
    """Add the report-rule ``apply_to`` (page-section) dimension.

    Section-scoped rules let one report page run different rules in different
    places (e.g. summary vs rso vs bp vs supervisor on the activation report).
    Existing rules become ``apply_to = 'all'``.

    The "one active rule per (house, context, role, apply_to, column_key)"
    partial unique index is owned by ``_migrate_rule_column_key()`` (it runs
    immediately after this migration). We deliberately do NOT drop/recreate the
    index here: at this point ``column_key`` may not exist yet, and creating an
    index without ``column_key`` collides whenever a section already owns more
    than one active column-scoped rule (e.g. ach / market_ga / own_ga on the GA
    Live RSO table), which aborts this whole transaction with a
    UniqueViolationError and spams a warning on every startup.
    """
    try:
        async with engine.begin() as conn:
            await conn.execute(text(
                "ALTER TABLE report_rule_masters "
                "ADD COLUMN IF NOT EXISTS apply_to VARCHAR(50) NOT NULL DEFAULT 'all'"
            ))
            await conn.execute(text(
                "UPDATE report_rule_masters "
                "SET apply_to = 'all' WHERE apply_to IS NULL OR apply_to = ''"
            ))
    except Exception as e:
        _migration_warning("rule apply_to", e)


async def _migrate_rule_column_key():
    """Add the report-rule ``column_key`` (metric-column) dimension.

    Column-scoped rules let one report section run a different rule for each
    metric column (e.g. Achieved vs Market GA vs Own GA on the RSO table).
    Existing rules become ``column_key = 'all'`` and the "one active rule per
    (house, context, role, apply_to)" partial unique index is widened to include
    ``column_key`` so each column slot can own one active rule independently.
    """
    try:
        async with engine.begin() as conn:
            await conn.execute(text(
                "ALTER TABLE report_rule_masters "
                "ADD COLUMN IF NOT EXISTS column_key VARCHAR(50) NOT NULL DEFAULT 'all'"
            ))
            await conn.execute(text(
                "UPDATE report_rule_masters "
                "SET column_key = 'all' WHERE column_key IS NULL OR column_key = ''"
            ))
            await conn.execute(text(
                "CREATE INDEX IF NOT EXISTS ix_report_rule_masters_column_key "
                "ON report_rule_masters (column_key)"
            ))
            await conn.execute(text(
                "DROP INDEX IF EXISTS uq_rule_master_active_house_context_role"
            ))
            await conn.execute(text(
                "CREATE UNIQUE INDEX IF NOT EXISTS uq_rule_master_active_house_context_role "
                "ON report_rule_masters (house_id, context_key, target_role, apply_to, column_key) "
                "WHERE is_deleted = false AND is_active = true"
            ))
    except Exception as e:
        _migration_warning("rule column_key", e)


async def _migrate_rule_included_employee_user_id_fk():
    """Drop the FK on rule_included_employee_ids.user_id → users.id.

    employees.user_id is a loose reference (no FK to users) and may point to a
    user account that no longer exists. Enforcing the FK here made saving any
    rule with such an employee fail with an IntegrityError (surfaced as
    "Network Error" in the UI). The column is a loose reference of its own, so
    the hard FK is unnecessary.
    """
    try:
        async with engine.begin() as conn:
            tbl = await conn.execute(text(
                "SELECT to_regclass('public.rule_included_employee_ids') IS NOT NULL AS exists"
            ))
            if tbl.scalar():
                await conn.execute(text(
                    "ALTER TABLE rule_included_employee_ids "
                    "DROP CONSTRAINT IF EXISTS rule_included_employee_ids_user_id_fkey"
                ))
                logger.info("Migration: dropped rule_included_employee_ids user_id FK")
    except Exception as e:
        _migration_warning("rule_included_employee_ids user_id FK", e)


async def _migrate_rule_included_employee_to_emp_id():
    """Convert rule_included_employee_ids from user ids to employee ids.

    The column used to hold ``employees.user_id`` (the login), so employees
    without a login account could never be picked in Included Employees. It now
    holds ``employees.id``. Existing rows are translated through the login
    inside the rule's own house; rows whose login maps to no employee of that
    house are dropped because they were already unresolvable, and keeping the
    raw number would silently re-point them at an unrelated employee id.
    """
    try:
        async with engine.begin() as conn:
            table_exists = await conn.execute(text(
                "SELECT to_regclass('public.rule_included_employee_ids') IS NOT NULL"
            ))
            if not table_exists.scalar():
                return

            has_user_col = await conn.execute(text(
                "SELECT 1 FROM information_schema.columns "
                "WHERE table_name = 'rule_included_employee_ids' AND column_name = 'user_id'"
            ))
            if has_user_col.scalar():
                # Drop the (rule_id, user_id) unique constraint first. The mapping
                # below rewrites values in place and can transiently collide with a
                # not-yet-updated row (e.g. user_id=11 -> employee 3 while the row
                # user_id=3 still holds 3). A uniqueness violation there aborts the
                # whole migration and leaves the column half-converted.
                await conn.execute(text(
                    "ALTER TABLE rule_included_employee_ids "
                    "DROP CONSTRAINT IF EXISTS uq_rule_included_employee_id_rule_user"
                ))
                await conn.execute(text(
                    "DELETE FROM rule_included_employee_ids AS t "
                    "WHERE NOT EXISTS ("
                    "  SELECT 1 FROM employees AS e"
                    "  JOIN report_rule_masters AS r ON r.id = t.rule_id"
                    "  WHERE e.user_id IS NOT NULL"
                    "    AND e.user_id = t.user_id"
                    "    AND e.house_id = r.house_id)"
                ))
                await conn.execute(text(
                    "UPDATE rule_included_employee_ids AS t "
                    "SET user_id = ("
                    "  SELECT min(e.id) FROM employees AS e"
                    "  JOIN report_rule_masters AS r ON r.id = t.rule_id"
                    "  WHERE e.user_id = t.user_id AND e.house_id = r.house_id)"
                ))
                await conn.execute(text(
                    "ALTER TABLE rule_included_employee_ids RENAME COLUMN user_id TO employee_id"
                ))
                logger.info("Migration: rule_included_employee_ids.user_id → employee_id")

            # Two different logins may resolve to the same employee id within one
            # rule; keep the smallest row and drop the rest so the unique
            # constraint can be (re)created safely.
            await conn.execute(text(
                "DELETE FROM rule_included_employee_ids AS a "
                "USING rule_included_employee_ids AS b "
                "WHERE a.id > b.id AND a.rule_id = b.rule_id "
                "AND a.employee_id = b.employee_id"
            ))

            old_idx = await conn.execute(text(
                "SELECT 1 FROM pg_indexes "
                "WHERE schemaname = 'public' AND indexname = 'ix_rule_included_employee_ids_user_id'"
            ))
            if old_idx.scalar():
                await conn.execute(text(
                    "ALTER INDEX ix_rule_included_employee_ids_user_id "
                    "RENAME TO ix_rule_included_employee_ids_employee_id"
                ))

            old_con = await conn.execute(text(
                "SELECT 1 FROM pg_constraint "
                "WHERE conname = 'uq_rule_included_employee_id_rule_user'"
            ))
            if old_con.scalar():
                await conn.execute(text(
                    "ALTER TABLE rule_included_employee_ids "
                    "RENAME CONSTRAINT uq_rule_included_employee_id_rule_user "
                    "TO uq_rule_included_employee_id_rule_emp"
                ))
                logger.info("Migration: renamed rule_included_employee_ids unique constraint")
            else:
                new_con = await conn.execute(text(
                    "SELECT 1 FROM pg_constraint "
                    "WHERE conname = 'uq_rule_included_employee_id_rule_emp'"
                ))
                if not new_con.scalar():
                    await conn.execute(text(
                        "ALTER TABLE rule_included_employee_ids "
                        "ADD CONSTRAINT uq_rule_included_employee_id_rule_emp "
                        "UNIQUE (rule_id, employee_id)"
                    ))
                    logger.info("Migration: created rule_included_employee_ids unique constraint")
    except Exception as e:
        _migration_warning("rule_included_employee_ids employee_id", e)


async def _migrate_rso_productivity_columns():
    """Add the productivity target columns to an existing ``rso_targets`` table.

    ``Base.metadata.create_all`` never alters an existing table, so databases
    created before the productivity targets shipped keep the old schema and
    every read/write that touches the columns fails at query time. Mirrors
    alembic revision ``d7f0c2a15b84`` for deployments that boot through
    ``init_db`` instead of alembic.
    """
    columns = [
        ("productivity_c2c_tgt", "DOUBLE PRECISION"),
        ("productivity_trans_tgt", "DOUBLE PRECISION"),
    ]
    try:
        async with engine.begin() as conn:
            for column, ddl_type in columns:
                exists = await conn.execute(text(
                    "SELECT column_name FROM information_schema.columns "
                    "WHERE table_name = 'rso_targets' AND column_name = :c"
                ), {"c": column})
                if exists.scalar():
                    continue
                logger.info(f"Migrating rso_targets: adding {column} column...")
                await conn.execute(text(
                    f"ALTER TABLE rso_targets ADD COLUMN {column} {ddl_type} NOT NULL DEFAULT 0"
                ))
            logger.info("Migration complete: rso_targets productivity columns")
    except Exception as e:
        _migration_warning("rso_targets productivity columns", e)


async def _migrate_location_telemetry_columns():
    """Add the rich-macro fields (altitude + telemetry JSONB) to the location tables.

    ``Base.metadata.create_all`` never alters an existing table, so devices that
    already produced rows need an explicit ``ADD COLUMN`` pass for the new columns
    added to ``EmployeeLiveLocation`` / ``EmployeeLocation``.
    """
    targets = [
        ("employee_live_locations", "altitude", "DOUBLE PRECISION"),
        ("employee_live_locations", "telemetry", "JSONB"),
        ("employee_locations", "altitude", "DOUBLE PRECISION"),
        ("employee_locations", "telemetry", "JSONB"),
    ]
    try:
        async with engine.begin() as conn:
            for table, column, ddl_type in targets:
                exists = await conn.execute(text(
                    "SELECT column_name FROM information_schema.columns "
                    "WHERE table_name = :t AND column_name = :c"
                ), {"t": table, "c": column})
                if exists.scalar():
                    continue
                logger.info(f"Migrating {table}: adding {column} column...")
                await conn.execute(text(
                    f"ALTER TABLE {table} ADD COLUMN {column} {ddl_type}"
                ))
            logger.info("Migration complete: location telemetry/altitude columns")
    except Exception as e:
        _migration_warning("location telemetry columns", e)


async def _migrate_inventory_indexes():
    """Add the indexes behind the inventory list/serial endpoints.

    ``CREATE INDEX IF NOT EXISTS`` keeps the migration idempotent; the serial
    index lets a receipt's serial page read 500 rows in index order instead of
    sorting the whole voucher, and the document index pages a voucher list
    without a sort.
    """
    statements = (
        "CREATE INDEX IF NOT EXISTS ix_stock_serial_lines_document_id_id "
        "ON stock_serial_lines (document_id, id)",
        "CREATE INDEX IF NOT EXISTS ix_stock_documents_house_type_id "
        "ON stock_documents (house_id, document_type, id)",
        # Redundant single-column indexes: each one costs an extra index write
        # for every serial a receiving moves (100,000 rows per voucher), while
        # the composite/unique index that starts with the same column already
        # serves the lookups.
        "DROP INDEX IF EXISTS ix_serial_units_house_id",
        "DROP INDEX IF EXISTS ix_serial_units_product_id",
        "DROP INDEX IF EXISTS ix_serial_units_status",
        "DROP INDEX IF EXISTS ix_serial_units_current_employee_id",
        "DROP INDEX IF EXISTS ix_stock_serial_lines_document_id",
        "DROP INDEX IF EXISTS ix_inventory_ledger_product_id",
        "DROP INDEX IF EXISTS ix_inventory_ledger_created_at",
    )
    try:
        async with engine.begin() as conn:
            for stmt in statements:
                try:
                    await conn.execute(text(stmt))
                except Exception as exc:
                    # Missing table (fresh DB) or a non-PostgreSQL test DB.
                    logger.debug("Skipping (%s): %s", stmt, exc)
        logger.info("Migration complete: inventory indexes ensured")
    except Exception as e:
        _migration_warning("inventory indexes", e)


async def _migrate_qty_only_stock_sales(db_engine=None):
    """Additive qty-only stock balance model and backfill from serial units.

    Always invokes the revision (never short-circuits on "table exists") so
    partial backfills/index repairs replay. Serialized by advisory lock and
    boot-fatal on failure, matching other additive boot migrations.
    """
    active_engine = db_engine or engine
    try:
        async with active_engine.begin() as connection:
            if connection.sync_connection.dialect.name == "postgresql":
                await connection.execute(
                    text("SELECT pg_advisory_xact_lock(:key)"),
                    {"key": _BOOT_COLUMN_LOCK_KEY},
                )
            logger.info("Checking qty-only stock sales migration on boot...")
            await connection.run_sync(
                lambda sync_conn: _apply_alembic_revision(
                    "2026_12_01_qty_only_stock_sales.py",
                    "qty_only_stock_sales_migration",
                    sync_conn,
                )
            )
            logger.info("Migration complete: qty-only stock sales")
    except Exception as error:
        _startup_fatal("qty-only stock sales migration failed", error)


_INVENTORY_COST_TABLES = (
    "product_batches",
    "serial_units",
    "stock_documents",
    "stock_document_lines",
)
_INVENTORY_COST_COLUMNS = ("unit_cost", "face_value")


async def _migrate_drop_inventory_cost_columns():
    """Drop the unused per-receipt cost columns.

    Unit price and MRP are read from the selected product
    (``products.dd_lifting_price`` / ``products.mrp``), so a receiving no longer
    keeps its own copy. Idempotent: ``DROP COLUMN IF EXISTS`` on every restart.
    """
    statements = tuple(
        f"ALTER TABLE {table} DROP COLUMN IF EXISTS {column}"
        for table in _INVENTORY_COST_TABLES
        for column in _INVENTORY_COST_COLUMNS
    )
    try:
        async with engine.begin() as conn:
            for stmt in statements:
                try:
                    await conn.execute(text(stmt))
                except Exception as exc:
                    # Missing table (fresh DB) or a non-PostgreSQL test DB.
                    logger.debug("Skipping (%s): %s", stmt, exc)
        logger.info("Migration complete: inventory unit_cost/face_value columns removed")
    except Exception as e:
        _migration_warning("drop inventory cost columns", e)


async def _migrate_subscriptions_off_deleted_plans(db_engine=None) -> dict:
    """Re-point live subscriptions that still reference a soft-deleted plan.

    Soft-deleting a plan used to leave every existing subscriber attached to
    that archived row. The subscription kept working, but the plan's module
    grants were frozen at archive time and could silently hide whole modules
    (e.g. Reports) even though the house's users had the matching role
    permission. The replacement is the live plan carrying the same slug — the
    slug is unique among live plans, so the choice is deterministic. A plan
    with no live successor is reported and left untouched rather than guessed.
    Idempotent; safe to run on every boot.
    """
    from sqlalchemy import select, update

    from app.models.subscription import HouseSubscription, SubscriptionPackage
    from app.utils.timezone import now_naive

    target_engine = db_engine or engine
    report: dict = {"relinked": 0, "unresolved": []}

    try:
        async with target_engine.begin() as conn:
            stale_rows = (
                await conn.execute(
                    select(
                        HouseSubscription.id,
                        HouseSubscription.house_id,
                        SubscriptionPackage.id.label("plan_id"),
                        SubscriptionPackage.slug,
                        SubscriptionPackage.name,
                    )
                    .select_from(HouseSubscription)
                    .join(
                        SubscriptionPackage,
                        SubscriptionPackage.id == HouseSubscription.package_id,
                    )
                    .where(
                        HouseSubscription.is_deleted.is_(False),
                        SubscriptionPackage.is_deleted.is_(True),
                    )
                    .order_by(HouseSubscription.id)
                )
            ).all()

            for row in stale_rows:
                replacement_id = None
                if row.slug:
                    replacement_id = (
                        await conn.execute(
                            select(SubscriptionPackage.id).where(
                                SubscriptionPackage.is_deleted.is_(False),
                                SubscriptionPackage.is_active.is_(True),
                                SubscriptionPackage.slug == row.slug,
                            )
                        )
                    ).scalar()

                if replacement_id is None:
                    report["unresolved"].append(
                        {
                            "subscription_id": row.id,
                            "house_id": row.house_id,
                            "plan_id": row.plan_id,
                            "plan_name": row.name,
                            "slug": row.slug,
                        }
                    )
                    continue

                await conn.execute(
                    update(HouseSubscription)
                    .where(HouseSubscription.id == row.id)
                    .values(package_id=replacement_id, updated_at=now_naive())
                )
                report["relinked"] += 1

        if report["relinked"]:
            logger.warning(
                "Migration: re-linked %s subscription(s) from soft-deleted "
                "plans to their live replacement",
                report["relinked"],
            )
        for item in report["unresolved"]:
            logger.warning(
                "Migration: subscription %s (house %s) still references deleted "
                "plan %s (%s); no live plan with the same slug exists",
                item["subscription_id"],
                item["house_id"],
                item["plan_id"],
                item["plan_name"],
            )
    except Exception as e:
        _migration_warning("subscriptions on deleted plans", e)
    return report


async def _migrate_billing_fail_closed(db_engine=None) -> dict:
    """Deny-by-default rollout: never lock out a tenant that was working before.

    Turning a fail-open entitlement check into a fail-closed one is a behaviour
    change for every house that has no active plan. Shipping it without a
    migration would block all of those tenants on the next deploy. This
    idempotent pass makes the implicit state explicit instead:

    1. **Legacy audit** — every package-less, non-deleted subscription is
       logged. Those rows used to mean "unrestricted" and are the one remaining
       fail-open path, so operators must see them.
    2. Subscriptions with ``package_id IS NULL`` are attached to the
       legacy-unlimited plan to preserve their meaning.
    3. Active houses with no subscription row at all receive an explicit
       legacy-unlimited subscription (10 years), and are logged by name so the
       grant can be replaced with a real plan.

    Concurrency: the whole pass runs inside one transaction guarded by a
    PostgreSQL transaction-scoped advisory lock, so N workers booting at once
    serialize instead of each inserting a subscription. Every insert is also
    ``WHERE NOT EXISTS`` guarded, so a re-run is a no-op.

    Safety:
    - ``BILLING_LEGACY_BACKFILL_DRY_RUN`` reports the plan without writing.
    - In production a failure is fatal (``STARTUP_FATAL_ERRORS``) instead of
      leaving the fleet half-migrated and locking tenants out.

    Controlled by ``settings.BILLING_LEGACY_BACKFILL``.
    """
    from datetime import timedelta

    from sqlalchemy import and_, insert, literal, select, update

    from app.models.house import House
    from app.models.subscription import HouseSubscription, SubscriptionPackage
    from app.utils.timezone import now_naive
    from config.settings import settings

    target_engine = db_engine or engine
    slug = (settings.BILLING_LEGACY_PLAN_SLUG or "legacy-unlimited").strip()
    dry_run = bool(settings.BILLING_LEGACY_BACKFILL_DRY_RUN)
    now_dt = now_naive()
    # Explicit, long grandfather window; replaces the implicit "no plan = forever".
    legacy_end = now_dt + timedelta(days=3650)
    report: dict = {
        "dry_run": dry_run,
        "legacy_plan_id": None,
        "legacy_plan_created": False,
        "package_less_subscriptions": 0,
        "houses_without_plan": [],
        "repaired_package_less": 0,
        "granted_houses": 0,
    }

    try:
        async with target_engine.begin() as conn:
            # Serialize across every app instance booting at the same time.
            # Transaction-scoped: released automatically on commit/rollback.
            if conn.sync_connection.dialect.name == "postgresql":
                await conn.execute(
                    text("SELECT pg_advisory_xact_lock(:key)"),
                    {"key": _BILLING_MIGRATION_LOCK_KEY},
                )

            # --- 1. Legacy audit (always, even in dry-run) -----------------
            # These rows are the ONLY remaining fail-open path: a package-less
            # subscription is entitled ("legacy unlimited") by design. Every
            # such row must be visible to operators until it carries a real plan.
            legacy_stmt = (
                select(
                    HouseSubscription.id,
                    HouseSubscription.house_id,
                    House.name,
                    HouseSubscription.status,
                    HouseSubscription.end_date,
                )
                .select_from(HouseSubscription)
                .outerjoin(House, House.id == HouseSubscription.house_id)
                .where(
                    HouseSubscription.package_id.is_(None),
                    HouseSubscription.is_deleted.is_(False),
                )
                .order_by(HouseSubscription.id)
            )
            legacy_rows = (await conn.execute(legacy_stmt)).all()
            report["package_less_subscriptions"] = len(legacy_rows)
            if legacy_rows:
                logger.critical(
                    "BILLING AUDIT: %s package-less subscription(s) currently get "
                    "UNRESTRICTED access (fail-open legacy path). Attach a real plan: %s",
                    len(legacy_rows),
                    ", ".join(
                        f"sub={row.id} house={row.house_id}:{row.name}"
                        for row in legacy_rows[:25]
                    ),
                )

            has_sub = (
                select(HouseSubscription.id)
                .where(
                    HouseSubscription.house_id == House.id,
                    HouseSubscription.is_deleted.is_(False),
                )
                .exists()
            )
            missing_stmt = (
                select(House.id, House.name)
                .where(House.is_active.is_(True), ~has_sub)
                .order_by(House.id)
            )
            missing_houses = (await conn.execute(missing_stmt)).all()
            report["houses_without_plan"] = [
                {"id": hid, "name": name} for hid, name in missing_houses
            ]

            if not settings.BILLING_LEGACY_BACKFILL:
                logger.warning(
                    "Billing fail-closed rollout: backfill disabled "
                    "(BILLING_LEGACY_BACKFILL=false) — %s house(s) with no plan stay "
                    "blocked and %s package-less row(s) are blocked as 'no plan'.",
                    len(missing_houses), len(legacy_rows),
                )
                return report

            if not legacy_rows and not missing_houses:
                return report

            if dry_run:
                logger.warning(
                    "BILLING MIGRATION DRY RUN: would create/reuse plan '%s', repair "
                    "%s package-less subscription(s) and grant it to %s house(s): %s",
                    slug, len(legacy_rows), len(missing_houses),
                    ", ".join(f"{hid}:{name}" for hid, name in missing_houses[:50]),
                )
                return report

            # --- 2. Ensure the explicit legacy plan exists ------------------
            plan_id = (await conn.execute(
                select(SubscriptionPackage.id).where(
                    SubscriptionPackage.slug == slug,
                    SubscriptionPackage.is_deleted.is_(False),
                )
            )).scalar()

            if plan_id is None:
                plan_values = {
                    "name": "Legacy Unlimited",
                    "slug": slug,
                    "description": (
                        "Grandfathered plan: full access with no module or feature "
                        "restrictions. Granted to houses that existed before plan "
                        "enforcement; replace it with a real plan and an expiry date."
                    ),
                    "currency": "BDT",
                    "billing_interval": "monthly",
                    "price_monthly": 0,
                    "price_yearly": 0,
                    "trial_days": 0,
                    "feature_flags": ["reports", "import", "dms_sync", "export"],
                    "allowed_modules": None,
                    "limits": {},
                    "is_active": True,
                    "sort_order": 999,
                    "is_deleted": False,
                    "created_at": now_dt,
                    "updated_at": now_dt,
                }
                # ON CONFLICT DO NOTHING closes the race even when the advisory
                # lock is unavailable (e.g. a non-PostgreSQL engine).
                dialect = conn.sync_connection.dialect.name
                if dialect == "postgresql":
                    from sqlalchemy.dialects.postgresql import insert as pg_insert

                    # Bare ON CONFLICT DO NOTHING: slug uniqueness is now a
                    # PARTIAL index (live rows only), which PostgreSQL does not
                    # infer from `index_elements=["slug"]`.
                    await conn.execute(
                        pg_insert(SubscriptionPackage)
                        .values(**plan_values)
                        .on_conflict_do_nothing()
                    )
                elif dialect == "sqlite":
                    from sqlalchemy.dialects.sqlite import insert as sqlite_insert

                    await conn.execute(
                        sqlite_insert(SubscriptionPackage)
                        .values(**plan_values)
                        .on_conflict_do_nothing()
                    )
                else:
                    await conn.execute(insert(SubscriptionPackage).values(**plan_values))

                plan_id = (await conn.execute(
                    select(SubscriptionPackage.id).where(
                        SubscriptionPackage.slug == slug,
                        SubscriptionPackage.is_deleted.is_(False),
                    )
                )).scalar()
                report["legacy_plan_created"] = True
                logger.warning("Created legacy plan '%s' (id=%s)", slug, plan_id)

            report["legacy_plan_id"] = plan_id

            # --- 3. Repair package-less rows (preserve their meaning) -------
            if legacy_rows:
                result = await conn.execute(
                    update(HouseSubscription)
                    .where(
                        HouseSubscription.package_id.is_(None),
                        HouseSubscription.is_deleted.is_(False),
                    )
                    .values(package_id=plan_id, updated_at=now_dt)
                )
                report["repaired_package_less"] = result.rowcount or 0
                logger.warning(
                    "Billing rollout: attached legacy plan to %s package-less "
                    "subscription(s) so they keep full access",
                    report["repaired_package_less"],
                )

            # --- 4. Grant a plan to houses that had none --------------------
            if missing_houses:
                # `from_select` + NOT EXISTS keeps this idempotent: a second
                # run (or a concurrent worker) inserts nothing new.
                grant_cols = [
                    HouseSubscription.house_id,
                    HouseSubscription.package_id,
                    HouseSubscription.status,
                    HouseSubscription.start_date,
                    HouseSubscription.end_date,
                    HouseSubscription.current_period_start,
                    HouseSubscription.current_period_end,
                    HouseSubscription.auto_renew,
                    HouseSubscription.billing_interval,
                    HouseSubscription.currency,
                    HouseSubscription.is_deleted,
                    HouseSubscription.created_at,
                    HouseSubscription.updated_at,
                ]
                grant_src = select(
                    House.id,
                    literal(plan_id),
                    literal("active"),
                    literal(now_dt),
                    literal(legacy_end),
                    literal(now_dt),
                    literal(legacy_end),
                    literal(False),
                    literal("monthly"),
                    literal("BDT"),
                    literal(False),
                    literal(now_dt),
                    literal(now_dt),
                ).where(
                    and_(House.is_active.is_(True), ~has_sub)
                )
                result = await conn.execute(
                    insert(HouseSubscription).from_select(grant_cols, grant_src)
                )
                granted = result.rowcount
                report["granted_houses"] = (
                    granted if isinstance(granted, int) and granted >= 0
                    else len(missing_houses)
                )

                names = ", ".join(
                    f"{hid}:{name}" for hid, name in missing_houses[:20]
                )
                more = "" if len(missing_houses) <= 20 else f" (+{len(missing_houses) - 20} more)"
                logger.warning(
                    "Billing rollout: %s/%s house(s) had no plan and were granted '%s' "
                    "for 10 years so they stay online — assign real plans: %s%s",
                    report["granted_houses"], len(missing_houses), slug, names, more,
                )
            return report

    except Exception as exc:
        if settings.IS_PRODUCTION:
            # Fail the boot: serving a half-migrated fleet while fail-closed is
            # on would lock tenants out. Aborting keeps the previous version live.
            message = f"billing fail-closed rollout failed: {exc}"
            STARTUP_FATAL_ERRORS.append(message)
            logger.critical("FATAL: %s", message, exc_info=True)
        else:
            _migration_warning("billing fail-closed rollout", exc)
        return report


async def init_db():
    try:
        # Files staged from an employee modal that was never saved are useless
        # after a restart - purge them before serving traffic.
        from app.services.employee_documents import cleanup_stale_staging_files, ensure_storage_dirs
        from app.services.house_documents import ensure_storage_dir as ensure_house_documents_dir

        ensure_storage_dirs()
        ensure_house_documents_dir()
        cleanup_stale_staging_files()

        await _drop_legacy_ga_section_config_table()
        await _migrate_supervisor_member_rename()
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.create_all)
        await _migrate_users_selected_house_id()
        await _migrate_seed_rule_contexts()
        await _migrate_rule_apply_to()
        await _migrate_rule_column_key()
        await _migrate_rule_included_employee_user_id_fk()
        await _migrate_rule_included_employee_to_emp_id()
        await _migrate_employee_sr_no()
        await _migrate_employee_name()
        await _migrate_employee_photo_url()
        await _migrate_employee_bn_fields()
        await _migrate_house_bn_fields()
        await _migrate_supervisor_rso_pivot()
        await _migrate_retailer_employee_link()
        await _migrate_retailer_scratch_card_seller()
        await _migrate_retailer_routes()
        await _migrate_activation_route_code()
        await _migrate_activation_employee_id()
        await _migrate_supervisor_team_link()
        await _migrate_route_owner_link()
        await _migrate_route_master_columns()
        await _migrate_target_employee_link()
        await _migrate_retailer_filter_tag_id()
        await _migrate_retailer_markings()
        await _migrate_retailer_markings_hard_delete()
        await _migrate_retailer_marking_auto_source()
        await _migrate_retailer_marking_assignment_unique()
        await _migrate_house_live_sync_enabled()
        await _migrate_house_show_pull_button()
        await _migrate_house_letterhead()
        await _migrate_document_type_scope()
        await _migrate_document_fields()
        await _migrate_template_letterhead_mode()
        await _migrate_employee_document_generation_inputs()
        await _migrate_documents_module()
        await _migrate_resignation_upload_page()
        await _migrate_document_page_builder()
        await _migrate_house_billing_deactivation()
        await _migrate_app_settings_daily_sync()
        await _migrate_app_settings_favicon()
        await _migrate_app_settings_sim_serial_length()
        await _migrate_app_settings_maintenance()
        await _migrate_app_settings_google_oauth()
        await _migrate_live_activation_date_type()
        await _migrate_bp_target_remove_soft_delete()
        await _migrate_live_c2c_entity_ids()
        await _migrate_live_c2c_drop_soft_delete()
        await _migrate_live_c2c_inbound_files_destination()
        await _migrate_live_c2c_oauth_return_path()
        await _migrate_lifting_soft_delete()
        await _migrate_lifting_deposit_slip()
        await _migrate_lifting_pull_fields()
        await _migrate_rso_productivity_columns()
        await _migrate_indexes()
        await _migrate_location_telemetry_columns()
        await _migrate_whatsapp_schedule_columns()
        await _migrate_whatsapp_schedule_report_type()
        await _migrate_whatsapp_schedule_delivery_columns()
        await _migrate_whatsapp_schedule_time_window()
        await _migrate_whatsapp_schedule_send_as()
        await _migrate_whatsapp_schedule_orientation()
        await _migrate_whatsapp_schedule_report_params()
        await _migrate_ga_report_events_config()
        await _migrate_house_whatsapp_columns()
        await _migrate_telegram_columns()
        await _migrate_subscription_billing()
        await _migrate_subscription_package_live_uniqueness()
        await _migrate_billing_tables_extra()
        await _migrate_global_payment_methods()
        await _migrate_payment_transaction_reference()
        await _migrate_receipt_batch_numbers()
        await _migrate_remove_payment_gateway_artifacts()
        await _migrate_drop_bp_retailer_codes()
        await _migrate_drop_stock_sales_module()
        await _migrate_drop_inventory_cost_columns()
        await _migrate_inventory_indexes()
        await _migrate_qty_only_stock_sales()
        await _migrate_billing_fail_closed()
        await _migrate_subscriptions_off_deleted_plans()
        await _migrate_bts_own_plan_module()
        await _migrate_legacy_module_keys()
        try:
            # permissions.json is the source of truth: a deploy that adds a
            # permission key must not need a manual /admin/sync-permissions.
            from app.services.permission_sync import sync_permissions_from_config

            async with async_session() as session:
                await sync_permissions_from_config(session)
                await session.commit()
        except Exception:
            logger.exception("Could not sync permissions from config")
        await _sync_retailer_markings_on_startup()
        try:
            # A backup task never survives a process restart. Fail any row
            # still marked "running" unless another live worker keeps its
            # heartbeat fresh, so the UI never shows a permanently running job.
            from app.services.database_backup_service import reconcile_running_backups

            async with async_session() as session:
                repaired = await reconcile_running_backups(session)
            if repaired:
                logger.info("Marked %d interrupted backup(s) as failed on startup", repaired)
        except Exception:
            logger.exception("Could not reconcile interrupted database backups")
    except Exception as e:
        error_msg = str(e).lower()
        if "already exists" not in error_msg:
            _startup_fatal(f"database initialisation failed: {e}", e)
        else:
            logger.warning(
                "Some DB objects already exist (normal on restart). "
                "Dropping conflicting constraint and retrying..."
            )
            await _drop_conflicting_constraints()
            try:
                async with engine.begin() as conn:
                    await conn.run_sync(Base.metadata.create_all)
            except Exception as retry_error:
                retry_msg = str(retry_error).lower()
                if "ix_sales_house_date" in retry_msg:
                    logger.warning("Dropping conflicting sales index and retrying...")
                    try:
                        async with engine.begin() as conn:
                            await conn.execute(
                                text("DROP INDEX IF EXISTS ix_sales_house_date")
                            )
                        async with engine.begin() as conn:
                            await conn.run_sync(Base.metadata.create_all)
                    except Exception as final_error:
                        _startup_fatal(
                            f"database initialisation failed: {final_error}",
                            final_error,
                        )
                else:
                    _startup_fatal(
                        f"database initialisation failed: {retry_error}",
                        retry_error,
                    )

    if STARTUP_MIGRATION_WARNINGS:
        logger.warning(
            "Startup finished with %d migration warning(s): %s",
            len(STARTUP_MIGRATION_WARNINGS),
            "; ".join(STARTUP_MIGRATION_WARNINGS),
        )

async def _drop_conflicting_constraints():
    try:
        async with engine.begin() as conn:
            result = await conn.execute(text(
                "SELECT to_regclass('public.dms_reports') IS NOT NULL AS exists"
            ))
            dms_reports_exists = result.scalar()
            result2 = await conn.execute(text(
                "SELECT to_regclass('public.itopup_details') IS NOT NULL AS exists"
            ))
            itopup_details_exists = result2.scalar()

            if dms_reports_exists and not itopup_details_exists:
                await conn.execute(text("ALTER TABLE dms_reports RENAME TO itopup_details"))
                await conn.execute(text("ALTER INDEX dms_reports_pkey RENAME TO itopup_details_pkey"))
                await conn.execute(text("ALTER INDEX ix_dms_reports_report_date RENAME TO ix_itopup_details_report_date"))
                await conn.execute(text("ALTER INDEX ix_dms_reports_report_type RENAME TO ix_itopup_details_report_type"))
                await conn.execute(text("ALTER INDEX ix_dms_reports_retailer_id RENAME TO ix_itopup_details_retailer_id"))
                logger.info("Renamed dms_reports -> itopup_details (data preserved).")
            elif dms_reports_exists and itopup_details_exists:
                await conn.execute(text("ALTER TABLE dms_reports DROP CONSTRAINT IF EXISTS uix_house_retailer_type_date"))
                await conn.execute(text("DROP TABLE IF EXISTS dms_reports CASCADE"))
                logger.info("Dropped old dms_reports table (itopup_details already exists).")
    except Exception:
        await _rename_via_sync()

async def _rename_via_sync():
    try:
        from sqlalchemy import create_engine
        from config.settings import settings
        sync_engine = create_engine(settings.SYNC_DATABASE_URL)
        with sync_engine.begin() as conn:
            result = conn.execute(text(
                "SELECT to_regclass('public.dms_reports') IS NOT NULL"
            )).scalar()
            result2 = conn.execute(text(
                "SELECT to_regclass('public.itopup_details') IS NOT NULL"
            )).scalar()
            if result and not result2:
                conn.execute(text("ALTER TABLE dms_reports RENAME TO itopup_details"))
                conn.execute(text("ALTER INDEX dms_reports_pkey RENAME TO itopup_details_pkey"))
                conn.execute(text("ALTER INDEX ix_dms_reports_report_date RENAME TO ix_itopup_details_report_date"))
                conn.execute(text("ALTER INDEX ix_dms_reports_report_type RENAME TO ix_itopup_details_report_type"))
                conn.execute(text("ALTER INDEX ix_dms_reports_retailer_id RENAME TO ix_itopup_details_retailer_id"))
                logger.info("Renamed dms_reports -> itopup_details via sync (data preserved).")
            elif result and result2:
                conn.execute(text("ALTER TABLE dms_reports DROP CONSTRAINT IF EXISTS uix_house_retailer_type_date"))
                conn.execute(text("DROP TABLE IF EXISTS dms_reports CASCADE"))
                logger.info("Dropped old dms_reports via sync.")
    except Exception as cleanup_err:
        logger.warning(f"Table rename/cleanup error: {cleanup_err}")