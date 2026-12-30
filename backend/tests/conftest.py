import os

os.environ.setdefault("DB_USER", "test")
os.environ.setdefault("DB_PASS", "test")
os.environ.setdefault("DB_HOST", "localhost")
os.environ.setdefault("DB_PORT", "5432")
os.environ.setdefault("DB_NAME", "test_orangeflow")
os.environ.setdefault(
    "SECRET_KEY",
    "test-secret-key-0123456789abcdef0123456789abcdef",
)


import pytest_asyncio  # noqa: E402
from sqlalchemy.dialects.postgresql import JSONB  # noqa: E402,F401
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine  # noqa: E402
from sqlalchemy.ext.compiler import compiles  # noqa: E402
from sqlalchemy.pool import StaticPool  # noqa: E402


@compiles(JSONB, "sqlite")
def _compile_jsonb_sqlite(type_, compiler, **kw):
    """Some unrelated models (commission) use postgresql.JSONB; on SQLite the
    type has no renderer. Compile it as plain JSON so create_all works."""
    return "JSON"

# Register all relevant models on Base.metadata before create_all.
from app.models.base import Base  # noqa: E402,F401
from app.models.house import House  # noqa: E402,F401
from app.models.role import Role  # noqa: E402,F401
from app.models.user import User  # noqa: E402,F401
import app.models  # noqa: E402,F401


# In-memory SQLite with a single shared connection (StaticPool) keeps the
# schema and all test data on one connection for the whole session.
test_engine = create_async_engine(
    "sqlite+aiosqlite://",
    poolclass=StaticPool,
    connect_args={"check_same_thread": False},
)
TestSession = async_sessionmaker(test_engine, expire_on_commit=False)


@pytest_asyncio.fixture(autouse=True)
async def _clean():
    """Idempotent schema + full wipe before each test.

    In-memory SQLite with one shared connection (StaticPool), so tables
    persist across tests; we delete all rows before each test for isolation.
    """
    async with test_engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
        for table in reversed(Base.metadata.sorted_tables):
            await conn.execute(table.delete())
    yield


@pytest_asyncio.fixture
async def db():
    async with TestSession() as session:
        yield session


async def make_house(db, **overrides) -> House:
    kwargs = {
        "code": "H001",
        "name": "Test House",
        "email": "house@example.com",
    }
    kwargs.update(overrides)
    house = House(**kwargs)
    db.add(house)
    await db.commit()
    await db.refresh(house)
    return house


@pytest_asyncio.fixture
async def house(db):
    return await make_house(db)
