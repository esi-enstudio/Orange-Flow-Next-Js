# Damaged Stock + Retailer Replacement Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [x]`) syntax for tracking.

**Goal:** Add an auditable employee damaged-stock lifecycle and a quantity-based retailer damaged-SIM replacement workflow on top of the existing stock balance / ledger / document system, plus the RSO and BP stock tables on the mother-stock page.

**Architecture:** No new stock subsystem. `stock_balances` gains two `location_key` namespaces (`employee_damaged:<id>`, `employee_replacement:<id>`); damage marking and replacement issue reuse `StockDocument` vouchers, `adjust_stock_balance`, `InventoryLedger`, and the existing lock/idempotency helpers. Retailer replacement gets one new table (`retailer_replacement_requests`) and never writes `sales`, `sale_lines` or `CashTransaction`.

**Tech Stack:** FastAPI + SQLAlchemy (async) + Alembic + PostgreSQL, pytest (aiosqlite in tests), Next.js App Router + shadcn + Tailwind v4.

**Spec:** `docs/superpowers/specs/2026-12-15-damaged-stock-retailer-replacement-design.md`

## Global Constraints

- House isolation: every query filters `house_id` from `require_house_context` (`X-House-ID`); never trust a client-supplied house id.
- Permissions: every new endpoint has a `has_permission("inventory.<...>")` dependency; RSO/BP callers are forced to their own rows via `employee_scope_id(user)`.
- Audit: every mutation writes `log_activity(module="inventory", ...)` after the commit.
- Bilingual: every user-visible string gets `en` + `bn` keys.
- Page width: page roots are `w-full min-w-0 space-y-N`, never `max-w-* mx-auto` and never page-root `p-*`.
- Selects: `EntitySelector` only; dates: `DateRangePicker`; filters: right-side drawer only; tables: `<td className="px-2 py-1">`, mobile accordion below `lg`.
- No bulk actions in this change, so no selection contract is required.
- Frontend has no test runner (do not install one): verification is `npx tsc --noEmit` + `npm run lint` + the 375/768/1280 check.
- `python` does not exist on this machine; backend commands use `python3`.
- Never commit or push without an explicit instruction from the user. (Commit steps below are for the executor only when the user has authorised commits.)

## Review Focus

1. An RSO/BP user passing another employee's id to any damaged/replacement endpoint — expected `403`, not an empty 200.
2. Two concurrent approvals of the same replacement request — expected one stock movement and the second request rejected with `400 INVALID_STATUS`.
3. House damaged total after the change — a unit marked damaged at an employee must appear exactly once (employee bucket), never also in `quarantine`.
4. A retailer, sale or employee id from another house on replacement creation — expected `400`/`404` with nothing written.
5. Existing good-return verification — `accepted` still lands in `house`, and a `damaged` split no longer credits `quarantine`.

---

### Task 1: Schema foundation

**Files:**
- Create: `backend/app/models/retailer_replacement.py`
- Modify: `backend/app/models/stock.py` (`StockDocument` gains `return_kind`)
- Modify: `backend/app/services/inventory_service.py` (`DOCUMENT_TYPES`, `DOC_PREFIX`)
- Create: `backend/alembic/versions/2026_12_15_damaged_stock.py`
- Modify: `backend/app/services/db_service.py` (register `_migrate_damaged_stock` in `init_db()`)
- Modify: `backend/alembic/env.py` (import the new model)
- Test: `backend/tests/test_damaged_stock_schema.py`

**Interfaces:**
- Produces: `RetailerReplacementRequest` (table `retailer_replacement_requests`) with the columns listed in spec §4.2; `StockDocument.return_kind: str` (default `"good"`); `inventory_service.DOC_PREFIX` containing `"damage": "DMG"` and `"replacement": "RPL"`.

- [x] **Step 1: Write the failing test**

```python
# backend/tests/test_damaged_stock_schema.py
from app.models.base import Base

def test_replacement_table_columns():
    cols = Base.metadata.tables["retailer_replacement_requests"].columns
    for name in ("house_id", "request_no", "status", "employee_id", "retailer_id",
                 "product_id", "requested_quantity", "approved_quantity",
                 "delivered_quantity", "damage_reason", "is_deleted"):
        assert name in cols

def test_stock_documents_has_return_kind():
    col = Base.metadata.tables["stock_documents"].columns["return_kind"]
    assert col.nullable is False
    assert col.server_default is not None
```

- [x] **Step 2: Run it and confirm it fails**

Run: `cd backend && python3 -m pytest -q tests/test_damaged_stock_schema.py`
Expected: FAIL with `KeyError: 'retailer_replacement_requests'`.

- [x] **Step 3: Add the model and the column**

`backend/app/models/retailer_replacement.py` defines `RetailerReplacementRequest` exactly as spec §4.2, `__tablename__ = "retailer_replacement_requests"`, with `UniqueConstraint("house_id", "idempotency_key", name="uq_retailer_replacement_idempotency")` and `Index("ix_retailer_replacement_house_status", "house_id", "status", "id")`. `StockDocument` gains `return_kind = Column(String(12), nullable=False, server_default="good")` next to `document_type`. Extend `DOCUMENT_TYPES` with `"damage"`, `"replacement"` and `DOC_PREFIX` with `DMG`, `RPL`.

- [x] **Step 4: Write the Alembic revision**

`2026_12_15_damaged_stock.py`, `down_revision = "2026_12_08_itopup_daily_cycle"`, following the guarded style of `2026_12_01_qty_only_stock_sales.py` (inspector checks per object, SQLite branch for constraints, best-effort `downgrade`). It adds `stock_documents.return_kind` and creates `retailer_replacement_requests` with its indexes and unique constraint.

- [x] **Step 5: Register the boot step**

In `db_service.py`, add `_migrate_damaged_stock()` that calls the same revision through `_ensure_boot_column` / `_apply_alembic_revision`, inside the advisory lock, and call it from `init_db()`. Import the model in `alembic/env.py`.

- [x] **Step 6: Run the schema tests**

Run: `cd backend && python3 -m pytest -q tests/test_damaged_stock_schema.py tests/test_boot_inventory_schema.py`
Expected: PASS.

- [x] **Step 7: Commit**

```bash
git add backend/app/models/retailer_replacement.py backend/app/models/stock.py backend/app/services/inventory_service.py backend/alembic/versions/2026_12_15_damaged_stock.py backend/app/services/db_service.py backend/alembic/env.py backend/tests/test_damaged_stock_schema.py
git commit -m "feat(inventory): add damaged stock and retailer replacement schema"
```

---

### Task 2: Bucket classification in summary and daily closing

**Files:**
- Modify: `backend/app/services/inventory_service.py:859-953` (`stock_summary`)
- Modify: `backend/app/services/finance_service.py:637-680` (`_snapshots`)
- Test: `backend/tests/test_inventory_api.py` (extend), `backend/tests/test_inventory.py` (extend)

**Interfaces:**
- Produces: `stock_summary()` returns `by_employee[]` items with `assigned: int`, `damaged: int`, `replacement: int`, and `products: [{product_id, product_name, product_code, good, damaged, replacement, total, mrp, dd_lifting_price}]`.
- Produces: `_snapshots()` employee rows gain `damaged` and `replacement`.

- [x] **Step 1: Write the failing test**

```python
# extend tests/test_inventory.py
@pytest.mark.asyncio
async def test_summary_splits_employee_damaged_and_replacement(setup):
    # seed: employee:{id} = 10, employee_damaged:{id} = 2, employee_replacement:{id} = 1
    summary = await stock_summary(db, house_id=setup["house"].id)
    row = next(r for r in summary["by_employee"] if r["employee_id"] == setup["rso"].id)
    assert (row["assigned"], row["damaged"], row["replacement"]) == (10, 2, 1)
    assert row["products"][0]["good"] == 10
    assert summary["house"]["quarantine"] == 0  # employee damaged is not house damaged
```

- [x] **Step 2: Run it and confirm it fails**

Run: `cd backend && python3 -m pytest -q tests/test_inventory.py -k splits_employee`
Expected: FAIL with `KeyError: 'replacement'`.

- [x] **Step 3: Implement the classification**

In `stock_summary`, classify `location_key` with the existing prefix style: `"house"`, `"quarantine"`, `employee:` (good), `employee_damaged:`, `employee_replacement:`; build the per-employee product map from the same single pass. In `_snapshots`, add the two `elif` branches so `assigned` only counts `employee:` rows, and add `damaged`/`replacement` to the employee snapshot dict.

- [x] **Step 4: Run the tests**

Run: `cd backend && python3 -m pytest -q tests/test_inventory.py tests/test_inventory_api.py`
Expected: PASS, including the existing house-total tests.

- [x] **Step 5: Commit**

```bash
git add backend/app/services/inventory_service.py backend/app/services/finance_service.py backend/tests/test_inventory.py backend/tests/test_inventory_api.py
git commit -m "feat(inventory): split employee damaged and replacement buckets in summary"
```

---

### Task 3: Mark stock damaged

**Files:**
- Create: `backend/app/services/damaged_stock_service.py`
- Create: `backend/app/routers/damaged_stock.py`
- Create: `backend/app/schemas/damaged_stock.py`
- Modify: `backend/main.py` (`include_router`)
- Test: `backend/tests/test_damaged_stock.py`

**Interfaces:**
- Consumes: `inventory_service.adjust_stock_balance`, `get_stock_balance`, `get_active_employee`, `get_active_product`, `resolve_business_date`, `_ledger_row`, `_finalize_document_no`, `_idempotent_document`, `_error`.
- Produces: `async mark_employee_damaged(db, *, house_id: int, user_id: int | None, data: DamageMarkCreate) -> StockDocument`; route `POST /api/v1/inventory/damages`, `GET /api/v1/inventory/damages`, `GET /api/v1/inventory/damages/{doc_id}`.
- Produces: `DamageMarkCreate(employee_id: int, business_date: date | None, reason: str, notes: str | None, idempotency_key: str | None, lines: list[DamageMarkLine])`, `DamageMarkLine(product_id: int, quantity: int > 0)`.
- Produces: ledger movement types `damage_mark_out` (`employee:<id>`, negative) and `damage_mark_in` (`employee_damaged:<id>`, positive).

- [x] **Step 1: Write the failing tests**

First add the shared helpers at the top of `backend/tests/test_damaged_stock.py` (copied from the `api`/`data`/`_user` fixtures in `test_inventory_api.py`):

```python
async def _qty(db, kind: str, data) -> int:
    """kind: 'house' | 'quarantine' | 'employee' | 'employee_damaged'."""
    key = {"employee": f"employee:{data['employee'].id}",
           "employee_damaged": f"employee_damaged:{data['employee'].id}"}.get(kind, kind)
    row = await get_stock_balance(db, data["house"].id, data["product"].id, key)
    return row.quantity if row else 0

async def _movements(db) -> list[str]:
    rows = (await db.execute(select(InventoryLedger.movement_type).order_by(InventoryLedger.id))).scalars().all()
    return list(rows)
```

```python
async def test_mark_damaged_moves_stock(api, data, db):
    # issue 5 to the RSO first (existing /issues endpoint), then:
    res = await api.post("/api/v1/inventory/damages", json={
        "employee_id": data["employee"].id, "reason": "handling",
        "lines": [{"product_id": data["product"].id, "quantity": 2}],
    }, headers={"X-House-ID": str(data["house"].id)})
    assert res.status_code == 201
    assert await _qty(db, "employee_damaged", data) == 2
    assert await _qty(db, "employee", data) == 3
    movements = await _movements(db)
    assert movements == ["damage_mark_out", "damage_mark_in"]

async def test_mark_damaged_insufficient(api, data):
    res = await api.post("/api/v1/inventory/damages", json={
        "employee_id": data["employee"].id, "reason": "handling",
        "lines": [{"product_id": data["product"].id, "quantity": 99}],
    }, headers={"X-House-ID": str(data["house"].id)})
    assert res.status_code == 409
    assert res.json()["detail"]["code"] == "INSUFFICIENT_STOCK"

async def test_mark_damaged_idempotent(api, data):
    # same idempotency_key twice -> one document, one stock movement

async def test_rso_cannot_mark_another_employee(api, data):
    # caller user has an employee_profile for employee A (rso);
    # posting employee_id = employee B -> 403, nothing written
```

- [x] **Step 2: Run and confirm failure**

Run: `cd backend && python3 -m pytest -q tests/test_damaged_stock.py`
Expected: FAIL with `404` (route missing).

- [x] **Step 3: Implement the service and router**

`mark_employee_damaged` follows spec §3.2 steps 1-4: idempotency short-circuit, `get_active_employee`, merge duplicate products, lock `employee:<id>` per line and reject shortage with `409 INSUFFICIENT_STOCK` (`fields.quantity = "Need N more unit(s)"`), create `StockDocument(document_type="damage", status="posted", reason=data.reason, ...)`, move both balances, add the two ledger rows. Router: `has_permission("inventory.damaged.mark")` for POST, `inventory.damaged.view` for GETs, `require_house_context`, `await db.commit()` then `log_activity(action="create")`.

- [x] **Step 4: Run the tests**

Run: `cd backend && python3 -m pytest -q tests/test_damaged_stock.py`
Expected: PASS.

- [x] **Step 5: Commit**

```bash
git add backend/app/services/damaged_stock_service.py backend/app/routers/damaged_stock.py backend/app/schemas/damaged_stock.py backend/main.py backend/tests/test_damaged_stock.py
git commit -m "feat(inventory): mark employee stock damaged"
```

---

### Task 4: Damaged return and the good-return damaged split

**Files:**
- Modify: `backend/app/services/inventory_service.py` (`create_return`, `verify_return`)
- Modify: `backend/app/schemas/stock.py` (`ReturnCreate.return_kind`)
- Modify: `backend/app/routers/damaged_stock.py` (two routes)
- Test: `backend/tests/test_damaged_stock.py`, `backend/tests/test_inventory.py`

**Interfaces:**
- Consumes: `create_return(db, *, house_id, user_id, data, return_kind="good")`.
- Produces: `ReturnCreate.return_kind: Literal["good", "damaged"] = "good"`; `DamagedReturnVerifyLine(line_id, approved_quantity, rejected_quantity)`, `DamagedReturnVerifyRequest(lines, notes)`.
- Produces: routes `POST /api/v1/inventory/damaged/returns`, `GET /api/v1/inventory/damaged/returns`, `POST /api/v1/inventory/damaged/returns/{doc_id}/verify`.
- Produces: ledger types `damaged_return_out`, `damaged_return_in`, `damaged_return_reject`.

- [x] **Step 1: Write the failing tests**

```python
async def test_good_return_damaged_split_credits_employee_bucket(api, data, db):
    # submitted good return of 3, verify accepted=1 damaged=2 rejected=0
    assert await _qty(db, "house", data) == 1
    assert await _qty(db, "employee_damaged", data) == 2
    assert await _qty(db, "quarantine", data) == 0

async def test_damaged_return_requires_damaged_balance(api, data):
    # no damaged balance -> POST /damaged/returns with qty 1 -> 409 INSUFFICIENT_STOCK

async def test_damaged_return_verify_moves_to_house(api, data, db):
    # mark 2 damaged, submit return 2, verify approved=2 -> quarantine 2, employee_damaged 0

async def test_damaged_return_rejects_foreign_employee(api, data):
    # RSO scope cannot read or verify another employee's damaged return -> 403
```

- [x] **Step 2: Run and confirm failure**

Run: `cd backend && python3 -m pytest -q tests/test_damaged_stock.py -k "return"`
Expected: FAIL.

- [x] **Step 3: Implement**

`create_return` takes `return_kind` and validates against `employee_damaged:<id>` when it is `"damaged"`, persisting `return_kind` on the document. `verify_return` branches on `doc.return_kind`: good keeps `accepted → house` and now sends `damaged → employee_damaged:<id>` (`return_damaged`); damaged sends `accepted → quarantine` (`damaged_return_out` from the employee bucket + `damaged_return_in` to `quarantine`) and `rejected` writes `damaged_return_reject` without moving stock. Reject a damaged-kind decision with `damaged_quantity > 0` as `400 VALIDATION_ERROR`. The damaged router maps `approved_quantity` onto `accepted_quantity` before calling `verify_return`, and gates the verify route on `inventory.damaged.verify`.

- [x] **Step 4: Run the regression tests**

Run: `cd backend && python3 -m pytest -q tests/test_damaged_stock.py tests/test_inventory.py tests/test_inventory_api.py`
Expected: PASS. `tests/test_inventory.py::...return_verify...` must be updated in the same step because quarantine no longer receives the damaged split.

- [x] **Step 5: Commit**

```bash
git add backend/app/services/inventory_service.py backend/app/schemas/stock.py backend/app/routers/damaged_stock.py backend/tests/test_damaged_stock.py backend/tests/test_inventory.py
git commit -m "feat(inventory): employee damaged returns and damage attribution on return verify"
```

---

### Task 5: Damaged stock report

**Files:**
- Modify: `backend/app/routers/damaged_stock.py`
- Modify: `backend/app/services/damaged_stock_service.py`
- Test: `backend/tests/test_damaged_stock.py`

**Interfaces:**
- Produces: `GET /api/v1/inventory/damaged/report?date_from&date_to&product_id&employee_id&location` → `{success, data: [{product_id, product_name, product_code, marked, returned_to_house, received_from_retailer, on_hand_house, on_hand_employee}]}`, `location ∈ {"house", "employee"}`.

- [x] **Step 1: Write the failing test**

```python
async def test_damaged_report_totals_match_ledger(api, data, db):
    # mark 2 damaged, then verify a damaged return of 1
    res = await api.get("/api/v1/inventory/damaged/report", headers={"X-House-ID": str(data["house"].id)})
    row = res.json()["data"][0]
    assert row["marked"] == 2 and row["returned_to_house"] == 1
    assert row["on_hand_employee"] == 1 and row["on_hand_house"] == 1
```

- [x] **Step 2: Run and confirm failure** — `404`, route missing.

- [x] **Step 3: Implement** — aggregate `InventoryLedger` by `movement_type` in the four damaged/replacement types, grouped by product, house-scoped, date-filtered on `created_at`; on-hand figures read `stock_balances` for the same products so the report can never disagree with balances.

- [x] **Step 4: Run** — `cd backend && python3 -m pytest -q tests/test_damaged_stock.py` → PASS.

- [x] **Step 5: Commit**

```bash
git add backend/app/routers/damaged_stock.py backend/app/services/damaged_stock_service.py backend/tests/test_damaged_stock.py
git commit -m "feat(inventory): damaged stock report"
```

---

### Task 6: Create a replacement request and eligibility

**Files:**
- Create: `backend/app/services/replacement_service.py`
- Create: `backend/app/routers/replacements.py`
- Create: `backend/app/schemas/replacement.py`
- Modify: `backend/main.py`
- Test: `backend/tests/test_retailer_replacement.py`

**Interfaces:**
- Produces: `async create_replacement_request(db, *, house_id, user_id, data) -> RetailerReplacementRequest`; `async replacement_eligibility(db, *, house_id, retailer_id, product_id) -> dict` returning `{sold, replaced, eligible}`.
- Produces: routes `POST /api/v1/inventory/replacements`, `GET /api/v1/inventory/replacements`, `GET /api/v1/inventory/replacements/eligibility`, `GET /api/v1/inventory/replacements/{id}`.
- Produces: `ReplacementCreate(employee_id, retailer_id, product_id, requested_quantity > 0, sale_id | None, damage_reason, reason_details | None, reported_date, notes | None, idempotency_key | None)`.

- [x] **Step 1: Write the failing tests**

Extend the `data` fixture with a `Retailer` (same house, `employee_id = employee.id`) and seed one **approved** `Sale` + `SaleLine` of 5 SIMs to that retailer, so eligibility has a source.

```python
async def test_create_replacement_enforces_eligibility(api, data, db):
    # approved sale of 5 SIMs to the retailer
    ok = await api.post("/api/v1/inventory/replacements", json={..., "requested_quantity": 2}, headers=house)
    assert ok.status_code == 201
    over = await api.post("/api/v1/inventory/replacements", json={..., "requested_quantity": 4}, headers=house)
    assert over.status_code == 400
    assert over.json()["detail"]["fields"]["requested_quantity"]

async def test_create_replacement_rejects_foreign_retailer(api, data):
    # retailer from house 2 -> 400/404, no row written

async def test_create_replacement_idempotent(api, data):
    # same idempotency_key twice -> one row

async def test_rso_only_sees_own_replacements(api, data):
    # RSO-scoped caller: list excludes another employee's request, GET -> 403
```

- [x] **Step 2: Run and confirm failure** — `404`.

- [x] **Step 3: Implement**

`create_replacement_request` validates house/retailer/employee/product (retailer `house_id` must match, employee via `get_active_employee`), resolves `employee_id` from `Retailer.employee_id` when the caller omits it, validates `sale_id` (same house, same retailer, `status="approved"`, `is_deleted=False`), computes `eligible` as the approved `sale_lines` sum minus previously approved replacement quantities, and rejects `requested_quantity > eligible` with `400 VALIDATION_ERROR` and a `requested_quantity` field message. Generates `request_no` with the `RPL-` prefix and the shared finalizer.

- [x] **Step 4: Run** — `cd backend && python3 -m pytest -q tests/test_retailer_replacement.py` → PASS.

- [x] **Step 5: Commit**

```bash
git add backend/app/services/replacement_service.py backend/app/routers/replacements.py backend/app/schemas/replacement.py backend/main.py backend/tests/test_retailer_replacement.py
git commit -m "feat(inventory): retailer damaged replacement requests"
```

---

### Task 7: Approve and reject a replacement request

**Files:**
- Modify: `backend/app/services/replacement_service.py`
- Modify: `backend/app/routers/replacements.py`
- Test: `backend/tests/test_retailer_replacement.py`

**Interfaces:**
- Produces: `async approve_replacement(db, *, house_id, request_id, user_id, approved_quantity, notes) -> RetailerReplacementRequest`; `async reject_replacement(db, *, house_id, request_id, user_id, reject_reason) -> RetailerReplacementRequest`.
- Produces: routes `POST /{id}/receive`, `POST /{id}/approve`, `POST /{id}/reject`.
- Produces: ledger types `retailer_damaged_receipt` (`quarantine`, +), `retailer_replacement_issue_out` (`house`, −), `retailer_replacement_issue_in` (`employee_replacement:<id>`, +).

- [x] **Step 1: Write the failing tests**

```python
async def test_approve_moves_three_balances_atomically(api, data, db):
    # house 100, employee 0, quarantine 0 before; request of 2 submitted
    rid = (await api.post("/api/v1/inventory/replacements", json={
        "employee_id": data["employee"].id, "retailer_id": data["retailer"].id,
        "product_id": data["product"].id, "requested_quantity": 2,
        "damage_reason": "activation_failure", "reported_date": "2026-12-14",
    }, headers=house)).json()["data"]["id"]
    res = await api.post(f"/api/v1/inventory/replacements/{rid}/approve",
                         json={"approved_quantity": 2}, headers=house)
    assert res.status_code == 200
    assert await _qty(db, "house", data) == 98
    assert await _qty(db, "quarantine", data) == 2
    assert await _qty(db, "employee_replacement", data) == 2
    assert await _movements(db)[-3:] == ["retailer_damaged_receipt", "retailer_replacement_issue_out", "retailer_replacement_issue_in"]
    assert await _sales_unchanged(db)

async def test_approve_insufficient_house_stock(api, data, db):
    # house 1, approve 2 -> 409 INSUFFICIENT_STOCK, no balance changed

async def test_double_approve_rejected(api, data, db):
    # second approve -> 400 INVALID_STATUS, balances unchanged
```

- [x] **Step 2: Run and confirm failure** — route missing.

- [x] **Step 3: Implement**

`approve_replacement` locks the request row (`with_for_update`), requires `status ∈ {"submitted","received"}`, requires `0 < approved_quantity <= requested_quantity`, locks the house balance and rejects a shortage with `409 INSUFFICIENT_STOCK`, creates the `StockDocument(document_type="replacement", status="posted")` voucher, applies the three balance moves with the three ledger rows, and sets `status="replacement_issued"`, `approved_quantity`, `verified_by/at`, `issue_document_id`. `approved_quantity == 0` is not allowed; approval of zero is a rejection. Rejection requires a non-empty `reject_reason` and only works before approval.

- [x] **Step 4: Run** — `cd backend && python3 -m pytest -q tests/test_retailer_replacement.py` → PASS.

- [x] **Step 5: Commit**

```bash
git add backend/app/services/replacement_service.py backend/app/routers/replacements.py backend/tests/test_retailer_replacement.py
git commit -m "feat(inventory): atomic replacement approval with immediate issue"
```

---

### Task 8: Deliver the replacement to the retailer

**Files:**
- Modify: `backend/app/services/replacement_service.py`
- Modify: `backend/app/routers/replacements.py`
- Test: `backend/tests/test_retailer_replacement.py`

**Interfaces:**
- Produces: `async deliver_replacement(db, *, house_id, request_id, user_id, delivered_quantity, notes) -> RetailerReplacementRequest`.
- Produces: route `POST /{id}/deliver`; ledger type `retailer_replacement_delivery` (`employee_replacement:<id>`, −).

- [x] **Step 1: Write the failing tests**

```python
async def test_partial_then_full_delivery(api, data, db):
    # approve 3, deliver 2 -> partially_delivered, replacement bucket 1
    # deliver 1 more -> completed, replacement bucket 0

async def test_delivery_cannot_exceed_approved(api, data):
    # approve 3, deliver 4 -> 400 VALIDATION_ERROR, no movement
```

- [x] **Step 2: Run and confirm failure** — route missing.

- [x] **Step 3: Implement** — lock the request row, allow `status ∈ {"replacement_issued","partially_delivered"}`, require `delivered_quantity > 0` and `delivered + existing <= approved_quantity`, move `employee_replacement:<id>` down through `adjust_stock_balance`, and write the ledger row directly with `InventoryLedger(document_id=None, document_no=request.request_no, ...)` (the pattern `field_sales_service` uses for sale movements).

- [x] **Step 4: Run** — `cd backend && python3 -m pytest -q tests/test_retailer_replacement.py` → PASS.

- [x] **Step 5: Commit**

```bash
git add backend/app/services/replacement_service.py backend/app/routers/replacements.py backend/tests/test_retailer_replacement.py
git commit -m "feat(inventory): replacement delivery confirmation"
```

---

### Task 9: Permissions, module wiring and navigation

**Files:**
- Modify: `backend/config/permissions.json:377-387`
- Modify: `backend/config/modules.py` (`MODULE_LEAF_ROUTES`, `LEAF_TO_API_PREFIXES`)
- Modify: `frontend/src/lib/constants.ts:261-273`
- Modify: `frontend/src/components/layout/DynamicPageTitle.tsx:8-42`
- Modify: `frontend/src/i18n/translations.ts` (`nav.*`, `inventory.status.*`, en + bn)

**Interfaces:**
- Produces: permissions `inventory.damaged.view|mark|return|verify`, `inventory.replacement.view|create|verify|deliver`.
- Produces: leaf routes `/inventory/damaged`, `/inventory/damaged/verification`, `/inventory/replacements`; status keys `damage_mark`, `replacement_issued`, `partially_delivered`, `completed`, `received`.

- [x] **Step 1: Write the failing guard test**

```python
# backend/tests/test_plan_modules_parity.py is existing; extend the params list
("inventory", "/inventory/replacements", ("/api/v1/inventory/replacements",)),
```

Run: `cd backend && python3 -m pytest -q tests/test_plan_modules_parity.py tests/test_module_coverage.py`
Expected: FAIL on the new leaf.

- [x] **Step 2: Add the permission keys and module leaves**, then re-run the same command → PASS.

- [x] **Step 3: Add nav children + `ROUTE_TITLE_MAP` + i18n keys** (`nav.inventory_damaged`, `nav.inventory_damaged_verification`, `nav.inventory_replacements`, status labels, `inventory.common.*` reuse). Both `en` and `bn`, inserted before the `field_sales` block.

- [x] **Step 4: Verify the frontend compiles**

Run: `cd frontend && npx tsc --noEmit && npm run lint`
Expected: no new errors (warnings count unchanged).

- [x] **Step 5: Commit**

```bash
git add backend/config/permissions.json backend/config/modules.py backend/tests/test_plan_modules_parity.py frontend/src/lib/constants.ts frontend/src/components/layout/DynamicPageTitle.tsx frontend/src/i18n/translations.ts
git commit -m "feat(inventory): register damaged stock and replacement pages"
```

---

### Task 10: Mother-stock RSO and BP stock tables

**Files:**
- Modify: `frontend/src/app/inventory/mother-stock/page.tsx`
- Modify: `frontend/src/i18n/translations.ts` (`inventory.mother_stock.*`)

**Interfaces:**
- Consumes: `GET /v1/inventory/summary` `by_employee[]` from Task 2.

- [x] **Step 1: Implement the two tables** below the house table, same width, same column rhythm (`<td className="px-2 py-1">`), mobile accordion under `lg`:

```
RSO stock
Product                     Qty  Damaged  Replacement  Total  Amount
SIM 0101...                 10        2            1     12   BDT 1,188
  (+2 more)
```

- [x] **Step 2: Filter by `employee_type`** — RSO table `rso`, BP table `bp`; hide employees whose `assigned + damaged + replacement` is 0; no `<tfoot>` on these two tables.

- [x] **Step 3: Reuse `priceFor` / `formatBDT`** for Amount (`(good + damaged) × selected price`), and do **not** add replacement to Total or Amount.

- [x] **Step 4: Add bilingual keys** `rso_stock_title`, `bp_stock_title`, `replacement`, `more_products` (`{count}`) in `en` + `bn`.

- [x] **Step 5: Verify**

Run: `cd frontend && npx tsc --noEmit && npm run lint`
Then 375 / 768 / 1280: no horizontal scroll, Amount readable, both languages render.

- [x] **Step 6: Commit**

```bash
git add frontend/src/app/inventory/mother-stock/page.tsx frontend/src/i18n/translations.ts
git commit -m "feat(inventory): RSO and BP stock tables on mother stock"
```

---

### Task 11: Employee damaged stock page

**Files:**
- Create: `frontend/src/app/inventory/damaged/page.tsx`
- Modify: `frontend/src/i18n/translations.ts` (`inventory.damaged.*` incl. `guide.*`)

**Interfaces:**
- Consumes: `POST/GET /v1/inventory/damages`, `POST/GET /v1/inventory/damaged/returns`.

- [x] **Step 1: Build the page** with the mother-stock header block (breadcrumb, icon tile, `h1` + `PageGuideModal pageKey="inventory.damaged"`, subtitle), a right-side filter drawer (employee via `EntitySelector`, `DateRangePicker`, status), and one table listing damage marks and damaged returns with `InventoryStatusBadge`.

- [x] **Step 2: Mark-damaged modal** — employee `EntitySelector` (single), product rows (product + qty, staged add), reason picklist, notes, submit with `crypto.randomUUID()` idempotency key; surface backend `fields` errors.

- [x] **Step 3: Submit-damaged-return modal** — employee + product + quantity, client validation against the damaged figure from `GET /v1/inventory/summary`.

- [x] **Step 4: Gate by permission** — page `inventory.damaged.view`, mark button `inventory.damaged.mark`, return button `inventory.damaged.return`; `AccessDenied` otherwise.

- [x] **Step 5: Add bilingual keys** for every label, empty state, toast, and `guide.overview` + `guide.features.f1..f3` + `guide.steps.s1..s3`.

- [x] **Step 6: Verify** `npx tsc --noEmit && npm run lint`, then the 375/768/1280 pass.

- [x] **Step 7: Commit**

```bash
git add frontend/src/app/inventory/damaged/page.tsx frontend/src/i18n/translations.ts
git commit -m "feat(inventory): employee damaged stock page"
```

---

### Task 12: Cashier verification queue

**Files:**
- Create: `frontend/src/app/inventory/damaged/verification/page.tsx`
- Modify: `frontend/src/i18n/translations.ts` (`inventory.damaged_verification.*`)

**Interfaces:**
- Consumes: `GET /v1/inventory/damaged/returns?status=submitted`, `POST /v1/inventory/damaged/returns/{id}/verify`, `GET /v1/inventory/replacements?status=submitted|received`.

- [x] **Step 1: Two clearly separated sections** — "Employee damaged returns" and "Retailer replacement requests", each with its own count badge, empty state and table.

- [x] **Step 2: Verify drawers/modals** — damaged return: per-line approved/rejected inputs with a "must equal submitted" guard; replacement: `approved_quantity` (capped at requested), verification notes, reject with a mandatory reason.

- [x] **Step 3: Gate** — page visible with either `inventory.damaged.verify` or `inventory.replacement.verify`; each action checks its own key.

- [x] **Step 4: Add bilingual keys** including the guide block.

- [x] **Step 5: Verify** `npx tsc --noEmit && npm run lint` + responsive check.

- [x] **Step 6: Commit**

```bash
git add frontend/src/app/inventory/damaged/verification/page.tsx frontend/src/i18n/translations.ts
git commit -m "feat(inventory): cashier verification queue"
```

---

### Task 13: Retailer replacements page

**Files:**
- Create: `frontend/src/app/inventory/replacements/page.tsx`
- Modify: `frontend/src/i18n/translations.ts` (`inventory.replacements.*`)
- Modify: `frontend/src/components/inventory/InventoryStatusBadge.tsx` (colours for the new statuses if not added in Task 9)

**Interfaces:**
- Consumes: `GET /v1/inventory/replacements`, `GET /v1/inventory/replacements/eligibility`, `POST /v1/inventory/replacements`, `POST /{id}/deliver`.

- [x] **Step 1: List page** — filters drawer (status, retailer, employee, product, date range, search), table with request number, retailer, RSO, product, requested/approved/delivered quantities, status badge, detail modal.

- [x] **Step 2: Create modal** — retailer `EntitySelector` (remote search on `/v1/retailers`), product selector (SIM category), optional sale reference, quantity with a live eligible-quantity hint from `/eligibility`, damage reason picklist, reported date.

- [x] **Step 3: Deliver action** — only for `replacement_issued` / `partially_delivered` and only with `inventory.replacement.deliver`; quantity capped at `approved - delivered`.

- [x] **Step 4: Add bilingual keys** + guide.

- [x] **Step 5: Verify** `npx tsc --noEmit && npm run lint` + responsive check.

- [x] **Step 6: Commit**

```bash
git add frontend/src/app/inventory/replacements/page.tsx frontend/src/components/inventory/InventoryStatusBadge.tsx frontend/src/i18n/translations.ts
git commit -m "feat(inventory): retailer damaged replacement page"
```

---

### Task 14: Damaged stock report page

**Files:**
- Create: `frontend/src/app/reports/damaged-stock/page.tsx`
- Modify: `frontend/src/lib/constants.ts` (nav child under the Reports group)
- Modify: `backend/config/modules.py` — add `"/reports/damaged-stock"` to `MODULE_LEAF_ROUTES["reports"]` and `LEAF_TO_API_PREFIXES["/reports/damaged-stock"] = ("/api/v1/inventory/damaged/report",)`
- Modify: `frontend/src/i18n/translations.ts`

**Interfaces:**
- Consumes: `GET /v1/inventory/damaged/report`.

- [x] **Step 1: Register the route** — the page belongs to the `reports` plan module; the single inventory report endpoint is allow-listed for that leaf only (do **not** add it to `MODULE_SHARED_API_PREFIXES`, which would open it to every inventory leaf). The endpoint keeps its own `inventory.damaged.view` permission, so a reports-only user without that permission still gets `403`. Run `python3 -m pytest -q tests/test_plan_modules_parity.py tests/test_module_coverage.py`.

- [x] **Step 2: Build the report page** — filter drawer (date range, product, employee, location), table of marked / returned / received-from-retailer / on-hand figures, content-aware skeleton, empty state.

- [x] **Step 3: Add bilingual keys** + guide; gate on `inventory.damaged.view`.

- [x] **Step 4: Verify** `npx tsc --noEmit && npm run lint` + responsive check.

- [x] **Step 5: Commit**

```bash
git add frontend/src/app/reports/damaged-stock/page.tsx backend/config/modules.py frontend/src/lib/constants.ts frontend/src/i18n/translations.ts
git commit -m "feat(inventory): damaged stock report page"
```

---

### Task 15: Full verification and delivery notes

**Files:** none (verification only).

- [x] **Step 1: Backend suite**

Run: `cd backend && python3 -m pytest -q`
Expected: all pass (967 existing + new).

- [x] **Step 2: Tenancy and plan guards**

Run: `cd backend && python3 -m pytest -q tests/test_entitlement.py tests/test_house_access_guard.py tests/test_tenant_isolation.py tests/test_plan_modules_parity.py tests/test_module_coverage.py`

- [x] **Step 3: Frontend gates**

Run: `cd frontend && npx tsc --noEmit && npm run lint`
Expected: 0 errors; warning count not increased.

- [x] **Step 4: Manual responsive + locale pass** at 375 / 768 / 1280 on all four new pages, `en` and `bn`, no horizontal scroll, 44×44 targets.

- [x] **Step 5: Write the delivery summary** into the spec doc (architectural changes, migration, endpoints, pages, permissions, ledger types, test results, unresolved assumptions) and report it to the user. No commit unless the user asks.
