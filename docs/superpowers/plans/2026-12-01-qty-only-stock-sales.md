# Qty-Only Stock & Sales Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Remove serial-number input, validation, views, API fields and database
columns from stock/sales and make quantity the only movement unit.

**Architecture:** Introduce a house-scoped `stock_balances` quantity snapshot,
backfill it from existing serial statuses, then rewrite voucher/sale services to
move quantities atomically. Frontend forms and views switch to integer quantity
inputs; SIM inventory and scratch-card serial modules stay untouched.

**Tech Stack:** Next.js App Router, shadcn/Tailwind, i18n `translations.ts`,
FastAPI, SQLAlchemy async, PostgreSQL/Alembic, pytest, npm lint + TypeScript.

**Spec:** `docs/superpowers/specs/2026-12-01-qty-only-stock-sales-design.md`

## Global Constraints

- Work directly on `main`; no worktrees or feature branches unless explicitly asked.
- Every data-bearing model carries `house_id`; every query is house-scoped through
  `house_id` and `X-House-ID`.
- Every new/changed user-visible string has matching `en` and `bn` keys in
  `frontend/src/i18n/translations.ts`.
- Every mutation keeps its existing activity-log entry; balance changes are
  internal effects of audited voucher mutations.
- Existing `inventory.*` / `field_sales.*` permissions guard all changed pages and
  endpoints; no new permission key is introduced.
- No new page/module/route; `navItems`, `DynamicPageTitle`, `MODULE_LEAF_ROUTES`,
  `PATH_TO_MODULE`, `LEAF_TO_API_PREFIXES` and `permissions.json` need no new key.
  Run the parity tests to prove no accidental drift.
- Content-aware skeletons must match the new quantity tables/forms.
- Verify 375px / 768px / 1280px, no page-level horizontal scroll, 44x44px touch
  targets.
- Backend logic uses failing tests first. Frontend has no test runner; use
  lint/typecheck/targeted eslint and grep parity as evidence, never install a runner.
- Verification commands:
  - `cd frontend && npm run lint`
  - `cd frontend && npx tsc --noEmit`
  - `cd backend && python -m pytest -q`
  - `cd backend && python -m pytest -q tests/test_entitlement.py tests/test_house_access_guard.py tests/test_tenant_isolation.py`
  - `cd backend && python -m pytest -q tests/test_plan_modules_parity.py tests/test_module_coverage.py`

## Review Focus

1. **Zero/negative quantity or duplicate product lines** must be rejected before any balance write. Pin in Task 1 schema/service tests and Task 2 receipt/issue tests.
2. **Insufficient house or employee quantity** must fail atomically without partial balance movement. Pin in Task 2 `test_issue_rejects_over_quantity_without_balance_change` and Task 4 `test_sale_rejects_quantity_above_available_balance`.
3. **Return verification split** must sum exactly to the line quantity; accepted/damaged/rejected must move the correct balances. Pin in Task 2 `test_return_verify_quantity_split_moves_balances_correctly` and its sum-mismatch test.
4. **Cross-house access** must never read or move another house's balance. Pin in Task 2 and Task 4 tenant-scope tests plus the mandated tenancy guard suite.
5. **Migration replay on partially migrated DB** must backfill before dropping and stay idempotent. Pin in Task 1 backfill test and Task 7 drop/replay test.

---

### Task 1: Balance model and additive backfill migration

**Files:**
- Modify: `backend/app/models/stock.py`
- Modify: `backend/app/models/__init__.py`
- Modify: `docs/agents/database.md`
- Create: `backend/alembic/versions/2026_12_01_qty_only_stock_sales.py`
- Modify: `backend/app/services/db_service.py`
- Test: `backend/tests/test_qty_only_schema.py`

**Interfaces:**
- Produces: `StockBalance` (`stock_balances`) with `house_id`, `product_id`, `employee_id`, `location_key`, `quantity`, timestamps; unique `(house_id, product_id, location_key)`.
- Produces: `_migrate_qty_only_stock_sales()` invoked from `init_db()` after `_migrate_inventory_indexes()`.
- This task is additive only: serial tables/columns and serial schemas stay intact so the current code keeps running. Task 7 performs the destructive drop.

- [ ] **Step 1: Write failing migration test**

```python
def test_qty_migration_backfills_balance_from_serial_statuses():
    # Seed two available + one assigned serial for one house/product, run the
    # revision against a fresh database connection, then assert:
    # house balance quantity == 2 and employee:<id> balance quantity == 1.
    # Also assert a second upgrade() invocation leaves those rows unchanged.
    ...
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && python -m pytest -q tests/test_qty_only_schema.py`
Expected: FAIL on missing table/model/revision.

- [ ] **Step 3: Implement `StockBalance`**

Add the model to `backend/app/models/stock.py`, export it from `models/__init__.py`, and add `stock_balances` to the soft-delete exemption table in `docs/agents/database.md` with the derived-snapshot reason. Do not remove any serial model yet.

- [ ] **Step 4: Implement additive revision and boot hook**

Create an idempotent revision that creates `stock_balances`, adds
`inventory_ledger.location_key`, and backfills balances from `serial_units`
before any drop exists. Guard each object independently. Register
`_migrate_qty_only_stock_sales()` in `init_db()` after
`_migrate_inventory_indexes()` using the repo advisory-lock + `_startup_fatal()`
pattern; always invoke the revision.

- [ ] **Step 5: Run test to verify it passes**

Run: `cd backend && python -m pytest -q tests/test_qty_only_schema.py`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add backend/app/models backend/alembic/versions backend/app/services/db_service.py backend/tests/test_qty_only_schema.py docs/agents/database.md
git commit -m "feat: add qty balance model and backfill migration"
```

---

### Task 2: Quantity schemas and inventory quantity flows

**Files:**
- Modify: `backend/app/schemas/stock.py`
- Modify: `backend/app/services/inventory_service.py`
- Test: `backend/tests/test_qty_only_schema.py`
- Test: `backend/tests/test_inventory.py`
- Test: `backend/tests/test_inventory_api.py`

**Interfaces:**
- Consumes: `StockBalance` from Task 1.
- Produces: `ReceiptLineCreate`, `IssueLineCreate`, `ReturnCreate` with
  `quantity: int = Field(gt=0)` and no `serials` field; `ReturnVerifyLine`
  `{ line_id: int, accepted_quantity: int, damaged_quantity: int, rejected_quantity: int }`
  and `ReturnVerifyRequest.lines: List[ReturnVerifyLine]`.
- Produces:
  - `get_stock_balance(db, house_id, product_id, location_key, employee_id=None, for_update=False) -> Optional[StockBalance]`
  - `adjust_stock_balance(db, house_id, product_id, location_key, delta, employee_id=None) -> StockBalance`
  - `stock_summary(db, house_id, product_id=None, employee_id=None) -> dict` with `house.available`, `house.assigned`, `house.quarantine`, `by_product`, `by_employee`.
  - `list_stock_balances(db, house_id, page, per_page, employee_id=None, product_id=None, location_key=None, search=None) -> Tuple[List[StockBalance], int]`.
  - `list_documents(...) -> Tuple[List[StockDocument], int]` (remove serial count).

- [ ] **Step 1: Write failing schema/service tests**

Add these schema assertions to `backend/tests/test_qty_only_schema.py`:

```python
def test_stock_schemas_accept_quantity_only():
    assert "serials" not in ReceiptLineCreate.model_fields
    assert "serials" not in IssueLineCreate.model_fields
    assert "serials" not in ReturnCreate.model_fields
    with pytest.raises(ValidationError):
        ReceiptLineCreate(product_id=1, quantity=0)
    with pytest.raises(ValidationError):
        ReturnCreate(employee_id=1, product_id=1, quantity=-1)
```

```python
def test_return_verify_line_validates_nonnegative_split():
    assert ReturnVerifyLine(
        line_id=1, accepted_quantity=1, damaged_quantity=0, rejected_quantity=0
    ).accepted_quantity == 1
    with pytest.raises(ValidationError):
        ReturnVerifyLine(
            line_id=1, accepted_quantity=-1, damaged_quantity=0, rejected_quantity=0
        )
```

Add these service tests with the exact assertions:

```python
async def test_receipt_post_increments_house_balance_once(db, setup):
    doc = await svc.create_receipt(db, house_id=..., user_id=1,
        data=ReceiptCreate(lines=[ReceiptLineCreate(product_id=..., quantity=5)]))
    await svc.post_receipt(db, house_id=..., doc_id=doc.id, user_id=1)
    assert balance("house", product_id).quantity == 5
    assert ledger_quantity("receipt", doc.id) == 5
```

```python
async def test_issue_rejects_over_quantity_without_balance_change(db, setup):
    await receive_and_post(5)
    with pytest.raises(HTTPException) as exc:
        await svc.issue_stock(db, house_id=..., user_id=1,
            data=IssueCreate(employee_id=..., lines=[IssueLineCreate(product_id=..., quantity=6)]))
    assert exc.value.detail["detail"]["code"] == "INSUFFICIENT_STOCK"
    assert house_balance.quantity == 5
    assert employee_balance.quantity == 0
```

```python
async def test_issue_moves_house_quantity_to_employee(db, setup):
    await receive_and_post(5)
    doc = await svc.issue_stock(... quantity=3 ...)
    assert doc.total_quantity == 3
    assert house_balance.quantity == 2
    assert employee_balance.quantity == 3
```

```python
async def test_return_verify_quantity_split_moves_balances_correctly(db, setup):
    await receive_and_post(5); await issue(3)
    ret = await svc.create_return(db, ... quantity=3 ...)
    with pytest.raises(HTTPException):
        await svc.verify_return(db, ... decisions=[
            ReturnVerifyLine(line_id=..., accepted_quantity=2,
                             damaged_quantity=2, rejected_quantity=0)])
    verified = await svc.verify_return(db, ... decisions=[
        ReturnVerifyLine(line_id=..., accepted_quantity=1,
                         damaged_quantity=1, rejected_quantity=1)])
    assert verified.status == "verified"
    assert house_balance.quantity == 3
    assert quarantine_balance.quantity == 1
    assert employee_balance.quantity == 1
```

```python
async def test_balance_queries_are_house_scoped(db, setup):
    other = await svc.get_stock_balance(db, house_id=other_house_id, ...)
    assert other is None
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd backend && python -m pytest -q tests/test_qty_only_schema.py tests/test_inventory.py tests/test_inventory_api.py -k "quantity or balance or return_verify or qty_only"`
Expected: FAIL on missing quantity fields and serial helpers/behavior.

- [ ] **Step 3: Change stock schemas and rewrite receipt/issue/return service paths**

- Replace `serials` fields with `quantity` fields in `backend/app/schemas/stock.py`; remove serial validators and `SERIAL_LIST_FIELD`. Add `ReturnVerifyLine` / qty-only `ReturnVerifyRequest`.
- `create_receipt`: merge duplicate product lines by summing `quantity`; write `StockDocumentLine.quantity`; remove serial validation and bulk serial insert helpers.
- `post_receipt`: add house balance and `ProductBatch.quantity` by line; append one quantity ledger row per line; remove serial state checks.
- `permanently_delete_draft_receipt`: remove only document lines/document.
- `issue_stock`: lock house balance rows, reject `INSUFFICIENT_STOCK`, decrement house/increment employee, append `issue_out` and `issue_in` quantity ledger rows.
- `create_return`: validate employee balance, create submitted qty document without changing balances.
- `verify_return`: validate each line split sums to line quantity; apply accepted/damaged/rejected balance movements and quantity ledger rows.
- Replace `stock_summary` with a qty equivalent and simplify `list_documents` / `document_detail` to load lines only. Keep the existing `(items, total)` return shape for router compatibility.
- Do NOT delete `validate_issue_serials`, `list_serial_units`, `list_document_serials`, serial detail helpers, serial normalize/clean helpers, `RECEIPT_TEMP_TABLE`, serial insert helpers or `RECEIPT_BACKGROUND_THRESHOLD` usage yet: `backend/app/routers/inventory.py` still imports/calls them until Task 3. Task 3 removes the endpoints/imports; Task 7 deletes the leftovers when serial models are dropped. This keeps every intermediate commit importable and test-green.

- [ ] **Step 4: Run tests to verify they pass**

Run: `cd backend && python -m pytest -q tests/test_inventory.py tests/test_inventory_api.py`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add backend/app/schemas/stock.py backend/app/services/inventory_service.py backend/tests/test_qty_only_schema.py backend/tests/test_inventory.py backend/tests/test_inventory_api.py
git commit -m "feat: move inventory flows to quantity balances"
```

---

### Task 3: Inventory API surface

**Files:**
- Modify: `backend/app/routers/inventory.py`
- Test: `backend/tests/test_inventory_api.py`

**Interfaces:**
- Consumes: Task 2 service signatures.
- Produces: `GET /api/v1/inventory/stock-balances`; document detail no longer has `serials_count` or `serials`; removed serial endpoints return 404.

- [ ] **Step 1: Write failing API tests**

```python
def test_document_detail_has_quantity_lines_only(client, auth_headers):
    data = client.get("/api/v1/inventory/issues/1", headers=auth_headers).json()["data"]
    assert "serials" not in data
    assert "serials_count" not in data
    assert all("quantity" in line and "serials" not in line for line in data["lines"])


def test_serial_specific_endpoints_are_removed(client, auth_headers):
    for path in ("/api/v1/inventory/serials",
                 "/api/v1/inventory/issues/validate-serials"):
        assert client.get(path, headers=auth_headers).status_code == 404


def test_stock_balances_endpoint_is_house_scoped(client, auth_headers):
    data = client.get("/api/v1/inventory/stock-balances", headers=auth_headers).json()["data"]
    assert all(row["house_id"] == current_house_id for row in data)
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd backend && python -m pytest -q tests/test_inventory_api.py -k "quantity_lines_only or removed or stock_balances"`
Expected: FAIL because routes/serializer still expose serial data.

- [ ] **Step 3: Update router and serializers**

- Change `_doc_out` to serialize `lines` with product + quantity and remove `serials_count`/`serials`.
- Change `list_documents` consumers to unpack plain documents.
- Remove all serial endpoints and `IssueSerialValidationRequest` imports.
- Add paginated `GET /stock-balances` with permission guard and house headers; use Task 2 `list_stock_balances`.
- Keep `stock_summary` route but return the qty payload from Task 2.

- [ ] **Step 4: Run tests to verify they pass**

Run: `cd backend && python -m pytest -q tests/test_inventory_api.py`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add backend/app/routers/inventory.py backend/tests/test_inventory_api.py
git commit -m "feat: expose qty-only inventory API"
```

---

### Task 4: Field sales quantity flows and API

**Files:**
- Modify: `backend/app/schemas/field_sales.py`
- Modify: `backend/app/services/field_sales_service.py`
- Modify: `backend/app/routers/field_sales.py`
- Test: `backend/tests/test_field_sales.py`
- Test: `backend/tests/test_field_sales_api.py`

**Interfaces:**
- Consumes: Task 2 balance helpers.
- Produces: `SaleItem` with `quantity: int = Field(gt=0)` and no `serials`; sale detail lines with `quantity` and no `serials`; create/update/submit/approve use quantity only.

- [ ] **Step 1: Write failing field-sales schema and service tests**

Add to `backend/tests/test_field_sales.py`:

```python
def test_sale_item_schema_accepts_quantity_only():
    assert "serials" not in SaleItem.model_fields
    with pytest.raises(ValidationError):
        SaleItem(product_id=1, quantity=0, unit_price=Decimal("10"))
```

Then add the service tests:

```python
async def test_sale_rejects_quantity_above_available_balance(db, setup):
    await receive_and_issue(2)
    with pytest.raises(HTTPException) as exc:
        await fs.create_sale(db, house_id=..., user_id=1,
            data=SaleCreate(employee_id=..., items=[
                SaleItem(product_id=..., quantity=3, unit_price=Decimal("50"))]))
    assert exc.value.detail["detail"]["code"] == "INSUFFICIENT_STOCK"
    assert employee_balance.quantity == 2
```

```python
async def test_pending_sale_quantity_is_reserved_and_approval_decrements_once(db, setup):
    await receive_and_issue(3)
    first = await fs.create_sale(... quantity=2, submit=True ...)
    with pytest.raises(HTTPException) as exc:
        await fs.create_sale(... quantity=2 ...)
    assert exc.value.detail["detail"]["code"] == "INSUFFICIENT_STOCK"
    approved = await fs.approve_sale(...)
    assert approved.total_quantity == 2
    assert employee_balance.quantity == 1
    assert ledger_sale_quantity(first.id) == -2
```

```python
async def test_rejected_sale_releases_reserved_quantity(db, setup):
    ...
    await fs.reject_sale(...)
    sale = await fs.create_sale(... quantity=2 ...)
    assert sale.total_quantity == 2
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd backend && python -m pytest -q tests/test_field_sales.py tests/test_field_sales_api.py`
Expected: FAIL on serial validation.

- [ ] **Step 3: Change field-sales schema and rewrite service**

- Replace `SaleItem.serials` with `quantity: int = Field(gt=0)`; remove `_clean_serials` and serial validators.
- `validate_sale_items` becomes quantity validation against employee balance minus sum of submitted sale lines for the same employee/product, excluding the current sale.
- `_write_lines` creates `SaleLine` with `quantity`, `unit_price`, `total_amount`.
- `_totals` uses `item.quantity`.
- `_items_from_sale` and `_Item` use quantity; delete serial-line loops.
- `submit_sale` checks positive line quantity and reservation; `approve_sale` decrements employee balance by line quantity and appends one quantity ledger row per line; `reject_sale` unchanged.
- `get_sale`, `_idempotent_sale`, `list_sales`, `sales_dashboard` stop loading serial lines; qty-only output.

- [ ] **Step 4: Update API tests and router**

Assert sale payloads reject `serials` and detail has quantity lines only; remove `serials` from router serializer.

- [ ] **Step 5: Run tests and guard suites**

Run: `cd backend && python -m pytest -q tests/test_field_sales.py tests/test_field_sales_api.py`
Expected: PASS.

Run: `cd backend && python -m pytest -q tests/test_entitlement.py tests/test_house_access_guard.py tests/test_tenant_isolation.py tests/test_plan_modules_parity.py tests/test_module_coverage.py`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add backend/app/services/field_sales_service.py backend/app/routers/field_sales.py backend/tests/test_field_sales.py backend/tests/test_field_sales_api.py
git commit -m "feat: move field sales to quantity only"
```

---

### Task 5: Frontend forms and translations

**Files:**
- Modify: `frontend/src/i18n/translations.ts`
- Modify: `frontend/src/app/inventory/receiving/page.tsx`
- Modify: `frontend/src/app/inventory/issues/page.tsx`
- Modify: `frontend/src/app/inventory/returns/page.tsx`
- Modify: `frontend/src/app/sales/page.tsx`
- Delete: `frontend/src/components/inventory/SerialsInput.tsx`

**Interfaces:**
- Consumes: backend quantity payloads from Tasks 3–4.
- Produces: payloads `{ product_id, quantity, ... }` only; no `serials` keys.

- [ ] **Step 1: RED grep gate**

```bash
cd frontend
printf 'serial_input_refs=%s\n' "$(grep -R -l 'SerialsInput\|parseSerials' src/app/inventory/receiving/page.tsx src/app/inventory/issues/page.tsx src/app/inventory/returns/page.tsx src/app/sales/page.tsx | wc -l)"
```
Expected before implementation: `4`.

- [ ] **Step 2: Replace form state and validation**

- Replace `serials` / `serials_<id>` state and errors with `quantities: Record<number, string>` and `quantity_<id>` errors.
- Use integer `number` inputs with `min={1}`; validate required, integer and `> 0`; show field-level errors.
- Remove range parsing, duplicate/invalid preflight, `/validate-serials` calls, serial result rows and serial counters.
- Submit `lines: [{ product_id, quantity }]` (legacy single-product forms use `quantity`).
- Remove imports/usages of `SerialsInput` and `parseSerials`; delete the component file once no importer remains.

- [ ] **Step 3: Update translations**

In both `en` and `bn`, remove only stale serial-input keys that have no remaining reference. Add/update keys for quantity label, required/integer/positive validation and return-verification quantity sums. Keep key parity.

- [ ] **Step 4: GREEN gates**

```bash
cd frontend
printf 'serial_input_refs=%s\n' "$(grep -R -l 'SerialsInput\|parseSerials' src/app/inventory/receiving/page.tsx src/app/inventory/issues/page.tsx src/app/inventory/returns/page.tsx src/app/sales/page.tsx | wc -l)"
npm run lint
npx tsc --noEmit
npx eslint src/app/inventory/receiving/page.tsx src/app/inventory/issues/page.tsx src/app/inventory/returns/page.tsx src/app/sales/page.tsx
```
Expected: `0`, lint exit 0 (pre-existing warnings allowed), tsc exit 0, targeted eslint empty.

- [ ] **Step 5: Commit**

```bash
git add frontend/src/i18n/translations.ts frontend/src/app/inventory frontend/src/app/sales frontend/src/components/inventory
git commit -m "feat: replace stock and sales serial inputs with quantity"
```

---

### Task 6: Frontend quantity views

**Files:**
- Modify: `frontend/src/components/inventory/EmployeeStockPanel.tsx`
- Modify: `frontend/src/app/inventory/mother-stock/page.tsx`
- Modify: `frontend/src/app/inventory/issues/page.tsx`
- Modify: `frontend/src/app/inventory/returns/page.tsx`
- Modify: `frontend/src/app/sales/page.tsx`
- Delete: `frontend/src/components/inventory/IssueSerialDetails.tsx`

**Interfaces:**
- Consumes: `/v1/inventory/stock-balances`, qty-only document detail and sale detail.
- Produces: product-wise quantity tables; return verification lines with accepted/damaged/rejected quantities.

- [ ] **Step 1: RED grep gate**

```bash
cd frontend
printf 'serial_view_refs=%s\n' "$(grep -R -l 'IssueSerialDetails\|detail_serials_\|employee_stock_serials_\|serial_number' src/components/inventory/EmployeeStockPanel.tsx src/app/inventory/mother-stock/page.tsx src/app/inventory/issues/page.tsx src/app/inventory/returns/page.tsx src/app/sales/page.tsx | wc -l)"
```
Expected before implementation: at least `5`.

- [ ] **Step 2: Rewrite quantity views**

- `EmployeeStockPanel`: fetch `/v1/inventory/stock-balances?employee_id=...`; show product name/code + available qty; local product search; remove serial rows, copy, serial pagination and serial keys.
- `mother-stock`: replace serial rows/history with balance-by-product table; remove per-serial modal/columns.
- `issues` detail modal: delete `IssueSerialDetails` import/mount and serial skeleton; show product qty lines only.
- `returns`: replace per-serial accept/damaged/reject with per-line quantity inputs; client-side sum check; submit qty decisions.
- `sales`: replace serial chips in detail/history with product qty lines.
- Update skeletons to match each new qty table/form; keep responsive one-column mobile layout.

- [ ] **Step 3: GREEN gates**

```bash
cd frontend
printf 'serial_view_refs=%s\n' "$(grep -R -l 'IssueSerialDetails\|detail_serials_\|employee_stock_serials_\|serial_number' src/components/inventory/EmployeeStockPanel.tsx src/app/inventory/mother-stock/page.tsx src/app/inventory/issues/page.tsx src/app/inventory/returns/page.tsx src/app/sales/page.tsx | wc -l)"
npm run lint
npx tsc --noEmit
npx eslint src/components/inventory/EmployeeStockPanel.tsx src/app/inventory/mother-stock/page.tsx src/app/inventory/issues/page.tsx src/app/inventory/returns/page.tsx src/app/sales/page.tsx
```
Expected: `0`, lint exit 0, tsc exit 0, targeted eslint empty.

- [ ] **Step 4: Commit**

```bash
git add frontend/src/components/inventory frontend/src/app/inventory frontend/src/app/sales
git commit -m "feat: show stock and sales quantities without serial views"
```

---

### Task 7: Cleanup and full verification

**Files:**
- Verify all files from Tasks 1–6.
- Update: `docs/superpowers/specs/2026-12-01-qty-only-stock-sales-design.md` if implementation revealed a factual correction.

**Interfaces:**
- Consumes: all previous tasks.
- Produces: final clean tree and verified evidence.

- [ ] **Step 1: Complete destructive migration and remove serial models**

Amend `backend/alembic/versions/2026_12_01_qty_only_stock_sales.py` so the same
revision now drops `serial_units`, `stock_serial_lines`, `sale_serial_lines`,
`stock_locations`, serial-only ledger columns and serial indexes after backfill.
Remove serial model classes and their imports/relationships from
`backend/app/models/stock.py`, `backend/app/models/field_sales.py` and
`backend/app/models/__init__.py`. Add a test asserting a second `upgrade()` is a
no-op and that dropped tables/columns are absent.

- [ ] **Step 2: Serial residue audit**

```bash
grep -R -n "serials\|serial_number\|SerialUnit\|StockSerialLine\|SaleSerialLine" backend/app backend/tests frontend/src --exclude=translations.ts || true
```

Confirm remaining hits belong only to SIM inventory, scratch-card serials, SIM
replacement, DMS or unrelated external report columns. Document any exception.

- [ ] **Step 3: Backend full suite**

Run: `cd backend && python -m pytest -q`
Expected: PASS.

- [ ] **Step 4: Guard suites**

Run the four mandated backend commands from Global Constraints.
Expected: all PASS.

- [ ] **Step 5: Frontend gates and locale parity**

Run lint, tsc and targeted eslint for all changed frontend files. Grep each changed
translation key and assert both `en` and `bn` contain it exactly once.

- [ ] **Step 6: Responsive/locale checklist**

If an authenticated browser session is available, verify 375/768/1280px and no
horizontal scroll; otherwise record as unexecuted with the reason. Never claim
browser verification from code reading.

- [ ] **Step 7: Commit any final corrections and report**

```bash
git status --short
```
Expected: clean tree before final report.
