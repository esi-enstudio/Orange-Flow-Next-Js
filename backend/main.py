import logging
import re
import sys
import asyncio
import os
from datetime import datetime
from logging.handlers import RotatingFileHandler
from typing import Optional

from app.utils.timezone import BST

# Masks sensitive keys in logged device-ingest bodies (value may be an unquoted
# bare token, a quoted string, or empty until the next ``,``/newline/``}``).
_SENSITIVE_INGEST_RE = re.compile(
    r'("(?:clipboard_text|clipboard|webhook_base_url|webhook_url)"\s*:\s*)[^,\n}]*'
)

class BangladeshFormatter(logging.Formatter):
    def formatTime(self, record, datefmt=None):
        dt = datetime.fromtimestamp(record.created, tz=BST)
        return f"{dt.strftime('%Y-%m-%d %H:%M:%S')},{int(record.msecs):03d}"

# --- Logging Setup ---
if not os.path.exists('logs'): os.makedirs('logs')
log_formatter = BangladeshFormatter('%(asctime)s - %(name)s - %(levelname)s - %(message)s')
log_dir = 'logs'
os.makedirs(log_dir, exist_ok=True)
log_path = os.path.join(log_dir, 'orange_flow.log')
if not os.access(log_path, os.W_OK) if os.path.exists(log_path) else os.access(log_dir, os.W_OK):
    log_path = '/tmp/orange_flow.log'
file_handler = RotatingFileHandler(log_path, maxBytes=10*1024*1024, backupCount=5, encoding='utf-8')
file_handler.setFormatter(log_formatter)
console_handler = logging.StreamHandler(sys.stdout)
console_handler.setFormatter(log_formatter)
logging.basicConfig(level=logging.INFO, handlers=[file_handler, console_handler])
logger = logging.getLogger(__name__)


# --- ngrok helpers ---
def _read_ngrok_config_authtoken(config_path: str) -> Optional[str]:
    """Return the ``authtoken`` saved in ngrok's config file, if any."""
    try:
        with open(config_path, "r", encoding="utf-8") as config_file:
            for line in config_file:
                key, _, value = line.partition(":")
                if key.strip() == "authtoken":
                    return value.strip().strip("\"'") or None
    except OSError:
        return None
    return None


def _ensure_ngrok_auth_token(ngrok, pyngrok_config, token: str) -> None:
    """Make the ngrok agent use ``token``, tolerating an already-saved token.

    ``pyngrok.set_auth_token`` shells out to ``ngrok config add-authtoken`` and
    raises unless the agent answers "Authtoken saved" — but an agent whose
    config file already holds a token answers "Authtoken already set in
    configuration file: ...". Restarting a long-lived container always hit that
    and aborted the whole tunnel, so the write is skipped when the saved token
    already matches and "already set" is treated as success otherwise.
    """
    from pyngrok import conf

    saved = _read_ngrok_config_authtoken(conf.get_config_path(pyngrok_config))
    if saved == token:
        logger.info("Ngrok authtoken already configured, reusing it.")
        return
    try:
        ngrok.set_auth_token(token, pyngrok_config=pyngrok_config)
    except Exception as error:
        if "already set" not in str(error).lower():
            raise
        logger.info("Ngrok authtoken already configured, reusing it.")


from fastapi import FastAPI, Request
from fastapi.encoders import jsonable_encoder
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from fastapi.middleware.cors import CORSMiddleware
from starlette.middleware.base import BaseHTTPMiddleware
from fastapi.staticfiles import StaticFiles
import uvicorn

from config.settings import settings
from app.services.db_service import init_db
from app.core.automation_engine import engine
from app.core.automation_lock import automation_locks
from app.routers import admin_controller, admin_setup_controller
from app.middleware.plan_module_guard import PlanModuleGuard

# --- Routers ---
from app.routers.auth import router as auth_router
from app.routers.houses import router as houses_router
from app.routers.employees import router as employees_router
from app.routers.users import router as users_router
from app.routers.roles_permissions import router as roles_permissions_router
from app.routers.retailers import router as retailers_router
from app.routers.routes import router as routes_router
from app.routers.retailer_markings import router as retailer_markings_router
from app.routers.bts import router as bts_router
from app.routers.imports import router as imports_router
from app.routers.reports import router as reports_router
from app.routers.sim_issue_report import router as sim_issue_report_router
from app.routers.targets import router as targets_router
from app.routers.filters import router as filters_router
from app.routers.stats import router as stats_router
from app.routers.todos import router as todos_router
from app.routers.webhook import router as webhook_router
from app.routers.app_settings import (
    google_oauth_settings_router,
    router as app_settings_router,
)
from app.routers.rule_config import router as rule_config_router
from app.routers.dms import router as dms_router
from app.routers.products import router as products_router
from app.routers.lifting import router as lifting_router
from app.routers.lifting_pull import router as lifting_pull_router
from app.routers.commission import router as commission_router
from app.routers.bp_targets import router as bp_targets_router
from app.routers.zoom_in import router as zoom_in_router
from app.routers.scratch_cards import router as scratch_cards_router
from app.routers.scratch_card_serials import router as scratch_card_serials_router
from app.routers.cv import router as cv_router
from app.routers.sync import router as sync_router
from app.routers.sim_replacement import router as sim_replacement_router
from app.routers.shifts import router as shifts_router
from app.routers.itopup_balance import router as itopup_balance_router
from app.routers.inventory import router as inventory_router
from app.routers.damaged_stock import router as damaged_stock_router
from app.routers.replacements import router as replacements_router
from app.routers.activity_logs import router as activity_logs_router
from app.routers.field_sales import router as field_sales_router
from app.routers.finance import router as finance_router
from app.routers.whatsapp_schedules import router as whatsapp_schedules_router
from app.routers.whatsapp_contacts import router as whatsapp_contacts_router
from app.routers.whatsapp_gateway import router as whatsapp_gateway_router
from app.routers.whatsapp_connections import router as whatsapp_connections_router
from app.routers.telegram_bots import router as telegram_bots_router
from app.routers.connections import router as connections_router
from app.routers.transactions import router as transactions_router
from app.routers.ga_report_builder import router as ga_report_builder_router
from app.routers.ga_query import router as ga_query_router
from app.routers.report_builder import router as report_builder_router
from app.routers.otp import router as otp_router
from app.routers.system_logs import router as system_logs_router
from app.routers.plans import router as plans_router
from app.routers.subscriptions import router as subscriptions_router
from app.routers.billing import router as billing_router
from app.routers.notifications import router as notifications_router
from app.routers.admin_billing import router as admin_billing_router
from app.routers.deploy import router as deploy_router
from app.routers.database_backups import router as database_backups_router
from app.routers.restore_points import router as restore_points_router
from app.routers.location import router as location_router
from app.routers.monitoring import router as monitoring_router
from app.routers.live_c2c_automation import (
    configure_live_c2c_whatsapp_webhook_url,
    live_c2c_automation_scheduler,
    router as live_c2c_automation_router,
)

# ==========================================
# 1. FASTAPI SETUP
# ==========================================

app = FastAPI(title="OrangeFlow Management API")

from app.core.session_manager import session_manager
import gc

if not os.path.exists('uploads/profile_pics'):
    os.makedirs('uploads/profile_pics')

app.mount("/uploads", StaticFiles(directory="uploads"), name="uploads")

# Register Routers
app.include_router(admin_setup_controller.router, prefix="/api")
app.include_router(admin_controller.router, prefix="/api")
app.include_router(auth_router)
app.include_router(houses_router)
app.include_router(employees_router)
app.include_router(users_router)
app.include_router(roles_permissions_router)
app.include_router(retailers_router)
app.include_router(routes_router)
app.include_router(retailer_markings_router)
app.include_router(bts_router)
app.include_router(imports_router)
app.include_router(reports_router)
app.include_router(sim_issue_report_router)
app.include_router(targets_router)
app.include_router(filters_router)
app.include_router(stats_router)
app.include_router(todos_router)
app.include_router(webhook_router)
app.include_router(app_settings_router)
app.include_router(google_oauth_settings_router)
app.include_router(rule_config_router)
app.include_router(dms_router)
app.include_router(products_router)
app.include_router(lifting_router)
app.include_router(lifting_pull_router)
app.include_router(commission_router)
app.include_router(bp_targets_router)
app.include_router(zoom_in_router)
app.include_router(scratch_cards_router)
app.include_router(scratch_card_serials_router)
app.include_router(cv_router)
app.include_router(sync_router)
app.include_router(sim_replacement_router)
app.include_router(shifts_router)
app.include_router(itopup_balance_router)
app.include_router(inventory_router)
app.include_router(damaged_stock_router)
app.include_router(replacements_router)
app.include_router(field_sales_router)
app.include_router(activity_logs_router)
app.include_router(finance_router)
app.include_router(whatsapp_schedules_router)
app.include_router(whatsapp_contacts_router)
app.include_router(whatsapp_gateway_router)
app.include_router(whatsapp_connections_router)
app.include_router(telegram_bots_router)
app.include_router(connections_router)
app.include_router(transactions_router)
app.include_router(ga_report_builder_router)
app.include_router(ga_query_router)
app.include_router(report_builder_router)
app.include_router(otp_router)
app.include_router(system_logs_router)
app.include_router(plans_router)
app.include_router(subscriptions_router)
app.include_router(billing_router)
app.include_router(notifications_router)
app.include_router(admin_billing_router)
app.include_router(deploy_router)
app.include_router(database_backups_router)
app.include_router(restore_points_router)
app.include_router(location_router)
app.include_router(monitoring_router)
app.include_router(live_c2c_automation_router)

async def security_headers(request: Request, call_next):
    response = await call_next(request)
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["X-Frame-Options"] = "DENY"
    response.headers["X-XSS-Protection"] = "1; mode=block"
    # The Next.js proxy gzip-compresses and buffers responses, so an SSE stream
    # only reaches the browser when it ends. `no-transform` disables that
    # compression, keeping progress events incremental.
    if response.headers.get("content-type", "").startswith("text/event-stream"):
        response.headers["Cache-Control"] = "no-transform"
    return response

app.add_middleware(BaseHTTPMiddleware, dispatch=security_headers)
app.add_middleware(PlanModuleGuard)
# Added after PlanModuleGuard and before CORS so processing order is
# CORS (outermost, headers on every response) -> MaintenanceGuard -> plan
# guard -> security headers. The 503 body carries its own security headers.
from app.middleware.maintenance_guard import MaintenanceGuard  # noqa: E402
app.add_middleware(MaintenanceGuard)
app.add_middleware(
    CORSMiddleware,
    allow_origins=["http://localhost:3000", "http://127.0.0.1:3000", "https://orange-flow-next-js.vercel.app", "http://165.99.219.177:3000"],
    allow_origin_regex=r"https://orange-flow-next-.*\.vercel\.app",
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
    expose_headers=["Retry-After"],
)

@app.exception_handler(RequestValidationError)
async def validation_exception_handler(request: Request, exc: RequestValidationError):
    """Log device-ingest validation failures, then return the default 422 body.

    Device macro payloads are opaque and change often, so a bare 422 with no trace
    is impossible to debug. For the location ingest path we log the field errors and
    a one-line, sensitive-key-redacted view of the raw body (``clipboard_text`` and
    ``webhook_base_url`` are masked, matching what the ingest endpoint strips before
    storing). The response body keeps FastAPI's default ``{"detail": [...]}`` shape.
    """
    if request.url.path.startswith("/api/v1/location"):
        body = exc.body if isinstance(exc.body, dict) else {}
        logger.warning(
            "Location ingest validation failed on %s (keys=%s): %s",
            request.url.path,
            sorted(body.keys()),
            jsonable_encoder(exc.errors()),
        )
        try:
            raw = exc.body if isinstance(exc.body, (bytes, str)) else None
            if raw is None:
                raw = await request.body()
            raw = raw.decode("utf-8", "replace") if isinstance(raw, bytes) else raw
            raw = _SENSITIVE_INGEST_RE.sub(r"\1<redacted>", raw)
            logger.warning("Location ingest raw body: %r", raw[:4000])
        except Exception as _e:  # noqa: BLE001
            logger.warning("Location ingest raw body unavailable: %s", _e)
    return JSONResponse(
        status_code=422,
        content={"detail": jsonable_encoder(exc.errors())},
    )
    return JSONResponse(
        status_code=422,
        content={"detail": jsonable_encoder(exc.errors())},
    )


@app.exception_handler(Exception)
async def unhandled_exception_handler(request: Request, exc: Exception):
    logger.error(f"Unhandled error on {request.method} {request.url.path}: {exc}", exc_info=True)
    return JSONResponse(
        status_code=500,
        content={
            "success": False,
            "detail": "Internal server error",
            "error": {
                "code": "INTERNAL_SERVER_ERROR",
                "message": "Internal server error",
            },
        },
    )

@app.get("/")
async def root():
    return {"message": "OrangeFlow API is running"}


@app.get("/health")
async def health():
    """Liveness probe for the host monitor / CLI.

    The host probes ``/health`` directly against the container; without this
    route every check logged a ``404``. Deliberately dependency-free (no DB
    access) so it stays fast and cannot flap on a transient database hiccup.
    """
    return {"status": "ok"}

@app.post("/receive-otp")
@app.post("/receive-sms")
async def receive_otp(request: Request):
    payload = {}
    content_type = request.headers.get("content-type", "")
    if "application/json" in content_type:
        payload = await request.json()
    elif "application/x-www-form-urlencoded" in content_type or "multipart/form-data" in content_type:
        form = await request.form()
        payload = dict(form)
    else:
        try:
            payload = await request.json()
        except Exception:
            try:
                form = await request.form()
                payload = dict(form)
            except Exception:
                body = await request.body()
                payload = {"raw": body.decode("utf-8", errors="replace")}

    from app.core.otp_ingest import ingest_otp_payload
    result = await ingest_otp_payload(payload)

    logger.info("=" * 60)
    logger.info(f"🔐 OTP Received — House: {result.get('house_code')} | OTP: {result.get('otp_code')}")
    logger.info(f"📦 Full Payload: {payload}")
    logger.info("=" * 60)

    return {"status": "ok", "message": "OTP received"}

# ==========================================
# 2. SCHEDULER
# ==========================================

async def master_automation_scheduler():
    from app.services.Automation.Reports.ga_live import run_ga_live_sync, reset_daily_activations
    from app.services.Automation.dms_report_excel import cleanup_old_dms_reports
    from app.services.Automation.dms_sync_service import run_daily_auto_sync
    from app.utils.timezone import now
    if getattr(settings, "DISABLE_SCHEDULER", False): return
    logger.info("Master Automation Scheduler started...")
    await asyncio.sleep(20)
    last_auto_sync_date = None
    last_heartbeat = now()
    while True:
        try:
            now_time = now()
            today_date = now_time.date()
            hour = now_time.hour
            minute = now_time.minute

            if (now_time - last_heartbeat).total_seconds() >= 600:
                ga_status = 'Active' if 8 <= hour < 24 else 'Sleeping'
                daily_status = f"Daily Sync: {'Done' if last_auto_sync_date == today_date else 'Pending'}"
                mem = _get_memory_mb()
                logger.info(f"⏳ [Scheduler Heartbeat] Hour: {hour}, GA Sync {ga_status}, {daily_status}, Mem: {mem}MB")
                last_heartbeat = now_time

            # Midnight reset (00:00-00:05)
            if hour == 0 and minute < 5:
                logger.info("🌙 [Scheduler] 12:00 AM — Daily reset in progress...")
                await reset_daily_activations()
                await cleanup_old_dms_reports()
                try:
                    from app.services.location_service import cleanup_old_locations_task

                    await cleanup_old_locations_task()
                except Exception as loc_err:
                    logger.warning(f"[Scheduler] Location retention cleanup failed: {loc_err}")
                last_auto_sync_date = None
                await asyncio.sleep(300)
                continue

            # 7:00 AM — Daily report sync (Activation, iTopUp, Scratch Card, SIM Issue)
            if hour == 7 and last_auto_sync_date != today_date:
                logger.info("🌅 [Scheduler] 7:00 AM — Daily report sync starting...")
                await run_daily_auto_sync()
                last_auto_sync_date = today_date
                logger.info("✅ [Scheduler] Daily report sync completed.")
                await asyncio.sleep(60)
                continue

            # 8:00 AM - 11:59 PM — Live activation sync (every 5 minutes)
            if 8 <= hour < 24:
                async with automation_locks.ga_sync_lock:
                    await run_ga_live_sync()
                await asyncio.sleep(300)
            else:
                # 1:00 AM - 6:59 AM — Check every 1 minute (so as not to miss 7:00 AM)
                await asyncio.sleep(60)

        except Exception as e:
            logger.error(f"Scheduler Error: {str(e)}", exc_info=True)
            await asyncio.sleep(60)

def _get_memory_mb() -> int:
    try:
        import psutil
        return int(psutil.Process().memory_info().rss / 1024 / 1024)
    except ImportError:
        return 0

# ==========================================
# 2b. WHATSAPP REPORT DELIVERY SCHEDULER
# ==========================================

async def whatsapp_schedule_runner():
    """Dedicated loop that delivers due GA live report WhatsApp schedules.

    Runs every 30 seconds so deliveries fire close to the configured time
    without disturbing the main automation cadence.
    """
    from app.services.db_service import async_session
    from app.services.whatsapp_schedule_service import check_and_run_due_schedules
    from config.settings import settings as _settings
    if getattr(_settings, "DISABLE_SCHEDULER", False):
        return
    logger.info("WhatsApp Report Scheduler started...")
    await asyncio.sleep(25)
    while True:
        try:
            async with async_session() as session:
                await check_and_run_due_schedules(session)
        except Exception as e:
            logger.error(f"WhatsApp schedule runner error: {e}", exc_info=True)
        await asyncio.sleep(30)

async def live_c2c_daily_cleanup_scheduler():
    """Clear the Live C2C table after 12:00 AM Bangladesh time.

    Live C2C is a per-day snapshot. Every row created before today's midnight
    is removed, so a new day always starts from an empty `live_c2c` table.
    The check runs every 5 minutes instead of sleeping until exactly midnight,
    which also purges yesterday's rows right after a deploy or restart.
    """
    from app.services.db_service import async_session
    from app.services.live_c2c_service import clear_live_c2c_rows_before
    from app.utils.timezone import now_naive

    if getattr(settings, "DISABLE_SCHEDULER", False):
        return
    logger.info("Live C2C daily cleanup scheduler started...")
    await asyncio.sleep(30)
    last_cleanup_date = None
    while True:
        try:
            now_time = now_naive()
            today = now_time.date()
            if last_cleanup_date != today:
                cutoff = now_time.replace(hour=0, minute=0, second=0, microsecond=0)
                async with async_session() as session:
                    deleted = await clear_live_c2c_rows_before(session, cutoff)
                if deleted:
                    logger.info(
                        "Live C2C daily cleanup: removed %s row(s) created before %s",
                        deleted,
                        cutoff,
                    )
                last_cleanup_date = today
        except Exception as e:
            logger.error(f"Live C2C cleanup scheduler error: {e}", exc_info=True)
        await asyncio.sleep(300)


async def system_monitoring_scheduler():
    """Dedicated loop that collects system metrics and updates monitoring alerts."""
    from app.services.db_service import async_session
    from app.services.monitoring_service import collect_and_store_metrics
    from config.settings import settings as _settings
    if getattr(_settings, "DISABLE_SCHEDULER", False):
        return
    logger.info("System Monitoring Scheduler started...")
    await asyncio.sleep(20)
    while True:
        try:
            async with async_session() as session:
                await collect_and_store_metrics(session)
        except Exception as e:
            logger.error(f"System monitoring scheduler error: {e}", exc_info=True)
        await asyncio.sleep(60)
# ==========================================

async def main():
    max_retries = 30
    retry_delay = 5

    for i in range(max_retries):
        try:
            await init_db()
            from app.services.db_service import STARTUP_FATAL_ERRORS
            if STARTUP_FATAL_ERRORS:
                # A security-critical migration failed (e.g. the fail-closed
                # billing rollout). Serving traffic now would lock tenants out
                # or leave access policy half-applied. Fail fast, do not retry.
                logger.critical(
                    "Refusing to start: %s", "; ".join(STARTUP_FATAL_ERRORS)
                )
                sys.exit(1)
            logger.info("DB Connected Successfully!")
            break
        except Exception as e:
            logger.error(f"DB Connection Attempt {i+1} failed: {e}")
            if i < max_retries - 1:
                await asyncio.sleep(retry_delay)
            else:
                logger.error("Max DB retries reached. Exiting process.")
                sys.exit(1)

    try:
        from app.services.db_service import async_session
        from seed_db import seed_system_data
        async with async_session() as session:
            from app.models.user import User
            from sqlalchemy import select, func
            result = await session.execute(select(func.count()).select_from(User))
            if result.scalar() > 0:
                await seed_system_data(session)
                logger.info("Permissions synced from config.")
    except Exception as e:
        logger.warning(f"Permission sync skipped: {e}")

    from app.services.cache_service import cache_service
    await cache_service.connect()

    background_tasks = []
    ngrok_tunnel = None
    server_task = None
    engine_ok = False
    try:
        # Start engine FIRST and share browser with session_manager
        # (before server starts accepting requests, eliminating any race)
        try:
            await engine.start()
            session_manager.set_browser(engine.browser)
            engine_ok = True
            logger.info("🤖 Automation engine ready, browser shared with SessionManager")
        except Exception as e:
            logger.error(f"Failed to start automation engine: {e}")
            logger.info("API server continues running without automation engine")

        config = uvicorn.Config(app, host="0.0.0.0", port=8000, log_level="info")
        server = uvicorn.Server(config)
        server_task = asyncio.create_task(server.serve())
        background_tasks.append(server_task)

        if settings.START_NGROK:
            try:
                from pyngrok import ngrok, conf
                ngrok_cfg = conf.PyngrokConfig(request_timeout=30)
                if settings.NGROK_AUTH_TOKEN:
                    _ensure_ngrok_auth_token(ngrok, ngrok_cfg, settings.NGROK_AUTH_TOKEN)
                if settings.STATIC_DOMAIN:
                    domain_val = settings.STATIC_DOMAIN
                    if not domain_val.startswith("http"):
                        domain_val = f"https://{domain_val}"
                    ngrok_tunnel = ngrok.connect(
                        8000,
                        url=domain_val,
                        pyngrok_config=ngrok_cfg,
                    )
                else:
                    ngrok_tunnel = ngrok.connect(8000, pyngrok_config=ngrok_cfg)
                tunnels = [ngrok_tunnel] if ngrok_tunnel else ngrok.get_tunnels(pyngrok_config=ngrok_cfg)
                if tunnels:
                    public_url = tunnels[0].public_url
                    logger.info(f"🌐 Ngrok tunnel opened: {public_url}")
                    logger.info(f"📱 Configure SMS Forwarder to POST to: {public_url}/api/webhook/sms")
                    callback_url = configure_live_c2c_whatsapp_webhook_url(public_url)
                    logger.info(
                        "Live C2C WhatsApp callback URL resolved: %s",
                        callback_url,
                    )
                else:
                    logger.error("❌ Ngrok tunnel not available")
            except Exception as e:
                logger.error(f"❌ Failed to start ngrok: {e}")
                logger.info("⚠️  App running without ngrok tunnel")

        if settings.ENABLE_GA_SYNC and engine_ok:
            background_tasks.append(asyncio.create_task(master_automation_scheduler()))

        if settings.WA_GATEWAY_ENABLED:
            background_tasks.append(asyncio.create_task(whatsapp_schedule_runner()))

        if settings.BILLING_ENABLED:
            from app.services.billing_runner import billing_loop
            background_tasks.append(asyncio.create_task(billing_loop()))

        background_tasks.append(asyncio.create_task(system_monitoring_scheduler()))
        background_tasks.append(asyncio.create_task(live_c2c_daily_cleanup_scheduler()))
        background_tasks.append(asyncio.create_task(live_c2c_automation_scheduler()))

        logger.info("OrangeFlow API is Live on port 8000")

        # Wait for server task to finish (signals = clean shutdown)
        if server_task:
            try:
                await server_task
            except (asyncio.CancelledError, KeyboardInterrupt):
                pass

    except (KeyboardInterrupt, asyncio.CancelledError):
        logger.info("Server shutdown requested")
    except Exception:
        logger.critical("🔥 Fatal error in main loop", exc_info=True)
    finally:
        # Cancel all background tasks
        for task in background_tasks:
            if task is not server_task and not task.done():
                task.cancel()
        if background_tasks:
            await asyncio.gather(*[t for t in background_tasks if not t.done()], return_exceptions=True)

        # Cleanup cache
        try:
            await cache_service.close()
        except Exception as e:
            logger.warning(f"Cache close error: {e}")

        # Cleanup ngrok
        if ngrok_tunnel:
            try:
                from pyngrok import ngrok
                ngrok.disconnect(ngrok_tunnel.public_url)
                logger.info("Ngrok tunnel closed.")
            except Exception:
                pass

        # Stop session manager keepalive (before engine so pages close first)
        try:
            await session_manager.stop()
        except Exception as e:
            logger.warning(f"Session manager stop error: {e}")

        # Stop engine
        try:
            await engine.stop()
        except Exception as e:
            logger.warning(f"Engine stop error: {e}")

        gc.collect()
        logger.info("System closed successfully.")

if __name__ == "__main__":
    try:
        asyncio.run(main())
    except (KeyboardInterrupt, SystemExit): sys.exit(0)
