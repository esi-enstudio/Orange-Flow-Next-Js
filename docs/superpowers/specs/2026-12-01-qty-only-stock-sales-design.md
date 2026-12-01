# Qty-Only Stock & Sales — Design

Date: 2026-12-01
Status: Draft for approval

## Problem

Stock receiving, issue, return and field-sales flows currently require serial
numbers. The user wants these modules to work on **quantity only** from now on.
Every serial-number input field, client-side helper, API field, validation path,
read model and database column/table belonging to these flows must be removed.
SIM inventory and scratch-card serial modules are separate product areas and
must stay unchanged.

Chosen approach: **Full removal** with a quantity backfill before dropping the
serial schema. Existing serial identities are not preserved; existing stock
quantities and voucher quantities are preserved.

## Goals

1. Stock and sales forms accept `product_id` + positive integer `quantity`; no
   serial textarea, range, parse, copy, search or per-serial status UI.
2. Stock and sales API schemas accept quantity only and reject serial fields as
   unknown input.
3. Stock balances are represented as quantities per house/product/location
   (house, employee, quarantine) instead of rows of `serial_units`.
4. Voucher detail, lists, dashboards and employee stock show quantities only.
5. Database no longer contains serial tables or serial-number columns for the
   stock/sales domain.
6. Existing permissions, house isolation, bilingual copy, audit logging,
   responsive layout and loading skeletons remain intact.

## Scope

### In scope

- Frontend:
  - `frontend/src/app/inventory/receiving/page.tsx`
  - `frontend/src/app/inventory/issues/page.tsx`
  - `frontend/src/app/inventory/returns/page.tsx`
  - `frontend/src/app/inventory/mother-stock/page.tsx`
  - `frontend/src/app/sales/page.tsx`
  - `frontend/src/app/sales/my-stock/page.tsx`
  - `frontend/src/components/inventory/EmployeeStockPanel.tsx`
  - `frontend/src/components/inventory/IssueSerialDetails.tsx` (delete)
  - `frontend/src/components/inventory/SerialsInput.tsx` (delete if no other
    stock/sales importer remains)
  - `frontend/src/i18n/translations.ts`
- Backend:
  - `backend/app/models/stock.py`
  - `backend/app/models/field_sales.py`
  - `backend/app/models/__init__.py`
  - `backend/app/schemas/stock.py`
  - `backend/app/schemas/field_sales.py`
  - `backend/app/services/inventory_service.py`
  - `backend/app/services/field_sales_service.py`
  - `backend/app/routers/inventory.py`
  - `backend/app/routers/field_sales.py`
  - `backend/app/services/db_service.py`
  - a new idempotent Alembic revision under `backend/alembic/versions/`
  - affected backend tests
- Documentation/planning artifacts required by the repo workflow.

### Out of scope

- `frontend/src/app/sim-inventory/page.tsx`
- scratch-card serial import/list/allocation
- SIM replacement EV kit / swap serials
- DMS `SerialRangeInput`
- unrelated report columns named `serial_number` that come from external data
  sources rather than stock/sales serial tracking

## Data model

### New quantity balance table

Add `StockBalance` (`stock_balances`) as the source of truth for current stock:

| Column | Rule |
|---|---|
| `id` | integer primary key |
| `house_id` | FK `houses.id`, not null, indexed |
| `product_id` | FK `products.id`, not null, indexed |
| `employee_id` | FK `employees.id`, nullable; NULL means house/quarantine |
| `location_key` | `house`, `quarantine`, or `employee:<id>`; not null |
| `quantity` | integer, not null, default `0` |
| `created_at`, `updated_at` | standard timestamps |

Constraints/indexes:

- unique `(house_id, product_id, location_key)`
- index `(house_id, location_key)`
- index `(house_id, employee_id)`

`stock_balances` is a transactionally maintained derived snapshot: rows are
created/updated/removed only by stock and sales posting logic. It therefore
needs no user-facing delete/restore API and is listed as a soft-delete exemption
in `docs/agents/database.md` with that reason. All balance reads and writes are
house-scoped.

### Voucher tables

- Keep `stock_documents`, `stock_document_lines`, `sales` and `sale_lines`.
- `quantity` becomes the only movement unit on both line models.
- Product lines require `quantity > 0`.
- Remove `StockDocument.serial_lines`, `Sale.serial_lines`,
  `SaleLine.serial_lines` relationships entirely.

### Tables/columns removed

Tables:

- `serial_units`
- `stock_serial_lines`
- `sale_serial_lines`
- `stock_locations` (replaced by `stock_balances.location_key` and a
  `location_key` string on ledger rows)

Columns:

- `inventory_ledger.serial_unit_id`
- `inventory_ledger.serial_number`
- `inventory_ledger.location_id`
- `inventory_ledger.status_before`
- `inventory_ledger.status_after`
- `inventory_ledger` serial-only indexes

`inventory_ledger` remains append-only and quantity-based:
`house_id`, `product_id`, `location_key`, `document_id`, `document_no`,
`movement_type`, `quantity`, `employee_id`, `note`, `created_by`, `created_at`.

### Migration

Create one Alembic revision and call it from a new `_migrate_qty_only_stock_sales()`
boot step in `init_db()`:

1. Always invoke the revision (never short-circuit on “table exists”), using the
   repo's advisory-lock + `_startup_fatal()` pattern.
2. Guard every DDL object independently so replay is safe.
3. Before dropping old tables, backfill `stock_balances`:
   - `status = available` → house balance, grouped by product
   - `status = assigned` or `returned` → employee balance, grouped by employee/product
   - `status = damaged` or `quarantine` → quarantine balance
   - `sold` is not added to any current balance
   - quantities are `COUNT(*)` of serial rows for that product/location
4. Populate `inventory_ledger.location_key` from `stock_locations` before
   dropping `location_id`.
5. Drop serial tables, serial columns and serial indexes with `IF EXISTS`.
6. The same revision is replay-safe under a later `alembic upgrade head`.

## Backend behaviour

### Receiving

- `ReceiptLineCreate`: `product_id`, `quantity > 0`, optional `expected_quantity`
  and `notes`. Remove `serials`.
- `ReceiptCreate`: keep multi-line payload; legacy single-product payload uses
  `product_id` + `quantity`. Remove `serials` and serial validators.
- Remove `SERIAL_TRACKED_CATEGORIES` checks: any active product can be received
  by quantity.
- `create_receipt` writes one `StockDocumentLine` per product with `quantity`.
- `post_receipt`:
  - validate every line quantity > 0;
  - add `line.quantity` to the house `StockBalance`;
  - add `line.quantity` to `ProductBatch.quantity`;
  - append one `InventoryLedger` row per line with `movement_type = receipt`;
  - mark the document posted.
- Draft permanent delete removes only document lines/document; no serial units
  exist to clean up.

### Issue

- `IssueLineCreate`: `product_id`, `quantity > 0`.
- `IssueCreate`: legacy `product_id` + `quantity`, or `lines`.
- Remove `/issues/validate-serials`, `validate_issue_serials` and all serial
  preflight/mismatch errors.
- `issue_stock`:
  - lock the house `StockBalance` rows for requested products;
  - reject any product whose `quantity` is below the requested amount with a
    translated-by-client field error code (`INSUFFICIENT_STOCK`);
  - decrement house balance and increment employee balance in the same
    transaction;
  - append two quantity ledger rows (`issue_out`, `issue_in`), one per line;
  - create voucher lines with requested quantities.
- Issue vouchers remain posted immediately, as today.

### Return

- `ReturnCreate`: `employee_id`, `product_id`, `quantity > 0`, reason, notes.
- `create_return`:
  - validate employee product balance covers `quantity`;
  - create a `submitted` return voucher with one quantity line;
  - do not change balances yet (same as today's pending-return rule).
- Replace per-serial `ReturnDecision` with line-level qty decisions:
  `ReturnVerifyLine { line_id, accepted_quantity, damaged_quantity, rejected_quantity }`.
  Sum must equal the line quantity.
- `verify_return`:
  - `accepted_quantity` → employee balance decreases, house balance increases;
  - `damaged_quantity` → employee balance decreases, quarantine balance increases;
  - `rejected_quantity` → employee balance unchanged;
  - append ledger rows with the corresponding movement types and quantities;
  - mark the document verified once every line is fully decided.

### Sales

- `SaleItem`: `product_id`, `quantity > 0`, `unit_price`, notes.
- `_totals` uses `item.quantity`; no serial parsing.
- Create/update validate requested quantity against
  `employee balance - sum(quantity of submitted sales for same employee/product,
  excluding the current sale)`. This preserves the existing pending-reservation
  rule without a new reservation table.
- `submit_sale` requires at least one line with positive quantity and re-checks
  the same reservation rule.
- `approve_sale` decrements the employee balance by each line's quantity and
  appends one `sale` ledger row per line with `quantity = -line.quantity`.
- `reject_sale` leaves balances unchanged; rejection releases the reservation
  automatically because submitted sales are excluded by status.
- Sale detail/list/dashboard return product lines with quantity only.

### API surface removed

- `GET /api/v1/inventory/serials`
- `GET /api/v1/inventory/serials/{serial_id}/history`
- `GET /api/v1/inventory/receipts/{id}/serials`
- `GET /api/v1/inventory/issues/{id}/serials`
- `GET /api/v1/inventory/returns/{id}/serials`
- `POST /api/v1/inventory/issues/validate-serials`

Replace serial browsing with:

- `GET /api/v1/inventory/stock-balances` — house-scoped, filter by
  `employee_id`, `product_id`, `location_key`, page/per_page/search.
- Existing document/detail endpoints return `lines` with product + quantity and
  no `serials` / `serials_count` keys.
- `stock_summary` returns quantities by location instead of serial statuses.

## Frontend behaviour

- Receiving/issue/sale forms use integer `number` inputs with `min=1`; return
  form likewise. Validation errors appear directly below the quantity field.
- Remove `SerialsInput`, `parseSerials`, cross-duplicate/range feedback, serial
  preflight buttons and serial validation rows.
- Delete `IssueSerialDetails`; issue voucher modal shows only product quantity
  lines.
- Rewrite `EmployeeStockPanel` to show product-wise available quantities with
  local product search. Remove serial rows, serial pagination and copy actions.
- Mother-stock page replaces serial rows/history with a balance-by-product
  table; no per-serial detail modal.
- Return verification uses one row per product line with accepted/damaged/
  rejected quantity inputs and a sum check.
- Sales detail/history shows product lines with quantity only.
- Content-aware skeletons match the new quantity tables/forms.
- All new/edited strings get `en` and `bn` keys; stale serial-only keys are
  removed from both locales with no orphan keys.
- Layouts remain one-column below `sm`, with no page-level horizontal scroll and
  44x44px control targets; verify at 375/768/1280px.

## Permissions, tenancy and audit

- No new permission keys. Existing `inventory.*` / `field_sales.*` permissions
  continue to guard the same pages and endpoints.
- Every new/updated query stays house-scoped through `house_id` and
  `X-House-ID`; the new balance model carries `house_id`.
- Existing document/sale mutations already write activity logs; no new mutation
  endpoint is introduced. Balance changes are internal effects of audited
  voucher mutations.
- Plan-module registration is unchanged; no route or nav item is added.

## Testing strategy

Backend tests (fail first, then implement):

- receipt creates quantity lines and posting increments house balance exactly once;
- issue rejects over-quantity and moves house → employee balance atomically;
- return submit does not change balance; verify splits accepted/damaged/rejected
  quantities correctly;
- sale quantity validation respects pending sales and approval decrements once;
- idempotency, soft-delete and cross-house isolation still hold;
- migration backfills balances from old serial data before dropping tables;
- schema rejects `serials` input and accepts only positive integer `quantity`.

Frontend verification:

- `npm run lint`
- `npx tsc --noEmit`
- targeted `npx eslint` on changed files
- grep parity for affected `en`/`bn` keys
- manual 375/768/1280 layout checks if an authenticated browser session is
  available; otherwise report as unexecuted.

## Risks and decisions

- **Irreversible serial loss:** chosen by the user. Only quantities are
  backfilled; individual serial identities cannot be recovered after migration.
- **No derived recompute on every read:** `stock_balances` is maintained in the
  posting transaction, so reads stay fast and deterministic. A ledger-only
  approach was rejected because it would rescan history for every sale/issue.
- **Pending sale reservations:** kept by summing submitted sale lines rather
  than adding a reservation table, minimizing new schema.
- **SIM/scratch modules:** untouched even though they contain serial data; they
  are independent from stock/sales voucher serial tracking.
- **API breaking change:** intentional. No v2 shim; old serial payloads are
  rejected after the cutover.
