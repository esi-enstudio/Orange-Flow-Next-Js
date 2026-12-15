# Damaged Stock Management + Retailer Damaged SIM Replacement (Design)

Status: **implemented** (Part A + Part B; Part C deferred — see §5).

## 1. Intent

Today the system has exactly one damaged bucket: `stock_balances.location_key =
"quarantine"`, written only by return verification, with `employee_id = NULL`.
That means:

- damage is not attributed to the RSO/BP who held the unit,
- an employee can never "carry" damaged stock,
- a retailer who receives a defective SIM has no legitimate path to a replacement
  that does not count as a new sale.

This design adds two independent, fully auditable workflows on top of the
existing quantity-based inventory (no serial tracking, no parallel balance
table):

- **A. Employee damaged stock** — RSO/BP holds good stock and damaged stock
  separately; damaged stock physically returns to the house.
- **B. Retailer damaged SIM replacement** — a defective SIM sold to a retailer is
  swapped for a good one, with two distinct stock movements (cashier → RSO,
  RSO → retailer), and never as a sale.

## 2. Existing architecture we build on

| Concern | Existing mechanism | Reuse decision |
|---|---|---|
| Quantity balances | `stock_balances` unique `(house_id, product_id, location_key)` | **reuse**, add one new `location_key` namespace |
| Location buckets | `house`, `quarantine`, `employee:<id>` | add `employee_damaged:<id>` |
| Movement history | `inventory_ledger` (append-only, signed `quantity`, `location_key`, `employee_id`) | **reuse**, add movement types |
| Vouchers | `stock_documents` + `stock_document_lines` (`document_no`, `status`, `idempotency_key`, soft delete) | **reuse**, add `document_type="damage"` and `return_kind` |
| Document numbers | `_finalize_document_no` → `PREFIX-YYYY-000123` | add `DMG` prefix |
| Locking | `with_for_update(of=StockBalance)` in `adjust_stock_balance` | reuse for every new movement |
| Idempotency | `(house_id, idempotency_key)` unique + `_idempotent_document()` | reuse |
| Audit | `log_activity(...)` per mutation, called after commit | reuse, one entry per action |
| House isolation | `require_house_context` (`X-House-ID`) + service `house_id` argument | reuse |
| Employee scoping | `employee_scope_id(user)` forces RSO/BP to their own rows | extend to new endpoints |

`StockBalance` is a documented soft-delete exemption (`docs/agents/database.md`
§Soft Delete Exemptions) — the new bucket inherits that, it is not a new table.

### 2.1 Who is a "cashier"

There is **no cashier role and no `employee_type == "cashier"`** in the system,
and this change does not introduce one. "Cashier" is a UI word for *whoever
holds the verify permission*, exactly like today's `inventory.verify` gate on
`POST /returns/{doc_id}/verify`. The new `inventory.damaged.verify` and
`inventory.replacement.verify` keys follow the same rule: a house operator gets
them by creating a role in the Roles UI. No default role is granted
automatically (today only the two admin roles hold `inventory.*`), and the
frontend shows the queue only when `hasPermission(...)` is true.

Employee scoping stays `employee_scope_id(user)` → RSO/BP users see only their
own rows; managers/admins see the whole house.

## 3. Part A — Employee damaged stock

### 3.1 Balance model

One new `location_key` namespace, written only by the new service functions:

```
employee:<id>               good stock physically held by the employee  (exists)
employee_damaged:<id>       damaged stock physically held by the employee (new)
employee_replacement:<id>   replacement stock held by the employee pending
                            delivery to a retailer (new, Part B)
quarantine                  damaged stock physically in the house       (exists, unchanged)
house                       good stock in the house                     (exists)
```

`employee_replacement:<id>` is deliberately separate from `employee:<id>`:
a replacement received from the cashier is house stock in transit to a
retailer, not the RSO's own sellable stock. Keeping it in its own bucket means
the RSO's main stock is not inflated by a replacement and the pending
replacement can be monitored on its own.

`StockBalance.employee_id` is set on `employee_damaged:<id>` and
`employee_replacement:<id>` rows so per-employee queries and the existing
`ix_stock_balances_house_employee` index keep working.

**Consequence to fix in the same task:** `finance_service._snapshots()`
(`finance_service.py:637-650`) classifies buckets by prefix and currently sums
*every* row with `employee_id IS NOT NULL` into the employee "assigned" figure.
Damaged and replacement rows would inflate it. The classifier gains
`employee_damaged:` and `employee_replacement:` branches, and the employee
daily-closing snapshot gains `damaged` and `replacement` fields alongside
`assigned` (additive, no consumer breaks).

`inventory_service.stock_summary()` gets the same branches so house totals do
not double count, and `by_employee[]` rows gain a per-product breakdown of
`good` / `damaged` / `replacement` (this is also what the RSO/BP tables on
`/inventory/mother-stock` read — see §3.6). The house-level `available` /
`assigned` / `quarantine` figures keep their current meaning.

### 3.2 Marking stock damaged

`POST /api/v1/inventory/damages` (permission `inventory.damaged.mark`)

```json
{
  "employee_id": 42,
  "business_date": "2026-12-15",
  "reason": "screen broken in transit",
  "notes": "optional free text",
  "idempotency_key": "uuid-from-client",
  "lines": [{ "product_id": 7, "quantity": 2 }]
}
```

Service `mark_employee_damaged()`:

1. idempotency short-circuit, `get_active_employee(house, employee_id)`,
   `get_active_product` per line, duplicate products merged (same rule as
   `issue_stock`).
2. Per line, lock `employee:<id>` with `for_update=True` and require
   `available >= quantity`, else `409 INSUFFICIENT_STOCK` with
   `fields.quantity = "Need N more unit(s)"`.
3. Create `StockDocument(document_type="damage", status="posted",
   document_no="DMG-YYYY-NNNNNN", employee_id, reason, business_date,
   total_quantity)`, one line per product.
4. Move: `employee:<id> −q` and `employee_damaged:<id> +q`; ledger pair
   `damage_mark_out` (`employee:<id>`, negative) and `damage_mark_in`
   (`employee_damaged:<id>`, positive, `employee_id` set).
5. Caller commits, then `log_activity(module="inventory", action="create",
   record_identifier=document_no, new_values={document_type:"damage",
   employee_id, quantity, reason})`.

Damaged stock stays with the employee. Nothing reaches the house until a
damaged return is verified.

### 3.3 Damaged return to the house

Damaged returns reuse the existing return voucher instead of a parallel one:

- `stock_documents` gains `return_kind VARCHAR(12) NOT NULL DEFAULT 'good'`
  (`good` | `damaged`). Existing rows are `good`.
- `StockDocumentLine` unchanged; one product per voucher, same as today's
  `ReturnCreate`.

`POST /api/v1/inventory/returns` gains an optional `return_kind` field
(`inventory.damaged.return` when `damaged`; `inventory.return` when `good`).

`create_return()` for `return_kind="damaged"` validates against
`employee_damaged:<id>` instead of `employee:<id>` — same
`409 INSUFFICIENT_STOCK` shape. No balance moves at submission.

Verification — `POST /api/v1/inventory/returns/{id}/verify`
(`inventory.damaged.verify` for damaged returns, `inventory.verify` for good):

- For `return_kind="good"` the decision split keeps its 3-way shape
  (`accepted` / `damaged` / `rejected`) but the **damaged branch now credits
  `employee_damaged:<id>`** instead of `quarantine`. The employee's good stock
  is still reduced by `damaged`, so "the employee's total available stock is
  reduced correctly" and the unit is not double counted: from now on it can only
  leave the employee through a damaged return.
- For `return_kind="damaged"` the decision is 2-way
  (`approved_quantity` + `rejected_quantity` = line quantity):
  `approved` → `employee_damaged:<id> −q`, `quarantine +q`;
  `rejected` → ledger only, units stay damaged with the employee.
- Ledger: good split writes `return_accept` (house) and `return_damaged`
  (`employee_damaged:<id>`); damaged return writes `damaged_return_out`
  (`employee_damaged:<id>`, negative) and `damaged_return_in` (`quarantine`,
  positive).

`return_damaged` keeps its historical rows on `quarantine`; new rows carry the
new `location_key`, so `location_key` disambiguates the cutover. Documented in
the movement-type table, nothing is backfilled.

### 3.4 Movement types (Part A)

| movement | location_key | sign | written by |
|---|---|---|---|
| `damage_mark_out` | `employee:<id>` | − | mark damaged |
| `damage_mark_in` | `employee_damaged:<id>` | + | mark damaged |
| `return_damaged` | `employee_damaged:<id>` | + | good-return verify (damaged split) |
| `damaged_return_out` | `employee_damaged:<id>` | − | damaged return verify (approved) |
| `damaged_return_in` | `quarantine` | + | damaged return verify (approved) |
| `damaged_return_reject` | `employee_damaged:<id>` | + | damaged return verify (rejected) |

### 3.5 Permissions (Part A)

Added to the `inventory` module in `backend/config/permissions.json`:

```
inventory.damaged.view
inventory.damaged.mark
inventory.damaged.return
inventory.damaged.verify
```

Existing `inventory.view` still gates reading stock/summary. No default role is
granted automatically (matches today's behaviour: only admin roles hold
inventory permissions); grants happen through the Roles UI.

### 3.6 Mother-stock RSO / BP tables (original request)

`stock_summary()` `by_employee[]` gains:

```json
{ "employee_id": 42, "employee_name": "...", "employee_type": "rso",
  "dms_code": "DMS-1", "itopup_number": "01...",
  "assigned": 18, "damaged": 2, "replacement": 1,
  "products": [
    { "product_id": 7, "product_name": "SIM", "product_code": "SIM-01",
      "good": 10, "damaged": 2, "replacement": 1, "total": 12,
      "mrp": 99.0, "dd_lifting_price": 92.5 }
  ] }
```

Frontend renders two tables under the house table on
`/inventory/mother-stock`:

- **RSO stock**: `employee_type = "rso"`, columns Product (name + code, `(+2
  more)` when several), Qty, Damaged, Replacement, Total, Amount.
- **BP stock**: `employee_type = "bp"` (`bsp` / `rbsp` excluded), identical
  columns.
- `Total` and `Amount` keep their meaning from the house table
  (`Qty + Damaged` × selected price). `Replacement` is shown separately and is
  **not** added to `Total` or `Amount`: it is house stock in transit, not the
  employee's own holding.
- Employees with every quantity zero are hidden; no footer total on these two
  tables (house table keeps its `<tfoot>`).

### 3.7 Part A endpoints summary

| method | path | permission |
|---|---|---|
| POST | `/api/v1/inventory/damages` | `inventory.damaged.mark` |
| GET | `/api/v1/inventory/damages` | `inventory.damaged.view` |
| GET | `/api/v1/inventory/damages/{id}` | `inventory.damaged.view` |
| POST | `/api/v1/inventory/returns` (`return_kind="damaged"`) | `inventory.damaged.return` |
| POST | `/api/v1/inventory/returns/{id}/verify` (`return_kind="damaged"`) | `inventory.damaged.verify` |
| GET | `/api/v1/inventory/summary` (extended payload) | `inventory.view` |

## 4. Part B — Retailer damaged SIM replacement

### 4.0 Overlap with the existing `sim_replacement` module

There is already a serial-based module: `sim_replacement_requests` +
`SimReplacementLog` + `SimStockMovement`, API `/api/v1/sim-replacement`,
permissions `sim_replacement.*`, nav entry `SIM Replacement`, module key
`sim_management`. It records a **new SIM serial / MSISDN** and a reason, moves
`sim_inventory.available_quantity`, and has **no link to the original sale, no
`product_id`, and no quantity**. It never touches `stock_balances` or
`inventory_ledger`.

Decision for this change: the retailer damaged replacement is a **quantity-based
inventory workflow** in its own table, exactly as specified ("do not reintroduce
serial-based inventory logic"). The two modules answer different questions and
coexist; nothing in `sim_replacement` is modified, and its known
tenant-isolation gaps (unscoped `GET /sim-replacement/retailers`, unscoped
`POST /sim-replacement/bulk` retailer ids) are **not** copied here.

If the business only ever wants one replacement concept, retiring
`sim_replacement` is a separate cleanup task — out of scope.

### 4.1 Where the original sale comes from

`sales` + `sale_lines` is the only record of "this retailer bought N of this
product from this RSO on this date" with money attached. Every field the
requirement asks for maps to it:

| requirement | source |
|---|---|
| retailer | `sales.retailer_id` (`retailers.house_id` NOT NULL) |
| RSO / employee | `sales.employee_id`; a replacement defaults to `Retailer.employee_id` when the sale is not known |
| original sale reference | `sales.sale_no` / `sales.id` |
| product | `sale_lines.product_id` |
| eligible quantity | `SUM(sale_lines.quantity)` over `status='approved'`, `is_deleted=false`, same house + retailer + product |
| revenue | `sales.total_amount` / `sale_lines.total_amount` — **never written by this module** |

Revenue safety is structural: only `field_sales_service` approval writes sale
totals and `CashTransaction` (`record_sale_cash`, idempotent per `source_id`).
This module never inserts a `sales`/`sale_lines` row and never calls
`record_sale_cash`, so no replacement can become revenue.

`sim_issues` (DMS-imported, one row per SIM serial, `retailer_code`-keyed) is
*not* used for eligibility: it has no quantity, no product FK and no sale
number, and DMS-issued rows carry no product or price. Where a retailer's SIM
was issued through DMS rather than an internal sale, eligibility falls back to
the count of `sim_issues` rows for that `retailer_code` + `product_code`
(documented as a fallback, not the default path).

### 4.2 Model — `retailer_replacement_requests`

New table, soft-delete columns included (it is a transactional record, not a
snapshot, so it is **not** exempt per `docs/agents/database.md`).

| column | type | notes |
|---|---|---|
| `id` | int PK | |
| `house_id` | FK `houses.id` NOT NULL, indexed | tenant key |
| `request_no` | String(40) unique indexed | `RPL-YYYY-NNNNNN`, same generator as `_finalize_document_no` |
| `status` | String(24) NOT NULL default `submitted`, indexed | see §4.3 |
| `employee_id` | FK `employees.id` NOT NULL, indexed | the RSO/BP who owes the replacement |
| `retailer_id` | FK `retailers.id` NOT NULL, indexed | |
| `sale_id` | FK `sales.id` NULLABLE, indexed | original sale reference |
| `product_id` | FK `products.id` NOT NULL, indexed | |
| `requested_quantity` | int NOT NULL | |
| `approved_quantity` | int NOT NULL default 0 | |
| `delivered_quantity` | int NOT NULL default 0 | |
| `damage_reason` | String(40) NOT NULL | picklist (§9.2) |
| `reason_details` | Text NULL | free text |
| `reported_date` | Date NOT NULL | when the retailer reported it |
| `business_date` | Date NOT NULL | submission date, `resolve_business_date` |
| `issue_document_id` | FK `stock_documents.id` NULL | the house→RSO issue voucher |
| `notes` / `verification_notes` / `reject_reason` | Text / Text / String(255) | |
| `idempotency_key` | String(120) | unique `(house_id, idempotency_key)` |
| `received_by/at`, `verified_by/at`, `delivered_by/at`, `rejected_by/at` | FKs + DateTime | per-step actor stamps |
| `created_by`, `created_at`, `updated_at` | | |
| `is_deleted`, `deleted_at`, `deleted_by` | | soft delete |

Indexes: `(house_id, status, id)`, `(house_id, retailer_id)`,
`(house_id, employee_id)`, `(house_id, product_id)`, unique
`(house_id, idempotency_key)`.

One product per request. A retailer returning three different products produces
three requests — this keeps partial approval, partial delivery and eligibility
per product unambiguous, and avoids a second line table.

### 4.3 Statuses

```
submitted ──► received ──► replacement_issued ──► partially_delivered ──► completed
     │            │
     └────────────┴──────► rejected
```

- `submitted` → `received`: cashier acknowledges physical receipt (optional step).
- `received` / `submitted` → `replacement_issued`: approval. Atomic, issues the
  replacement immediately. Sets `approved_quantity`.
- `replacement_issued` → `partially_delivered` / `completed`: delivery
  confirmation(s).
- Any pre-approval state → `rejected` with a mandatory `reject_reason`.
- No transition out of `rejected` or `completed`. Every transition is guarded by
  the current status read **under `with_for_update`**, so duplicate approval is a
  `400 INVALID_STATUS`, never a double stock movement.

### 4.4 Stock movements

Approval (one transaction):

1. lock request row (`for_update`) and validate `status ∈ {submitted, received}`;
2. lock house balance for the product (`for_update=True`), require
   `available >= approved_quantity`, else
   `409 INSUFFICIENT_STOCK` with `fields.quantity = "House has N unit(s), needs M"`;
3. create `StockDocument(document_type="replacement", status="posted",
   document_no="RPL-YYYY-NNNNNN", employee_id, business_date)`;
4. move:
   - `house` **−q**, ledger `retailer_replacement_issue_out`
   - `employee_replacement:<id>` **+q**, ledger `retailer_replacement_issue_in`
   - `quarantine` **+q**, ledger `retailer_damaged_receipt`
5. set `status="replacement_issued"`, `approved_quantity`, `verified_by/at`,
   `issue_document_id`.

Delivery (`POST /{id}/deliver`, one transaction): lock request row, require
`delivered_quantity + d <= approved_quantity`, move
`employee_replacement:<id>` **−q** with ledger `retailer_replacement_delivery`,
accumulate `delivered_quantity`, then set `completed` when it reaches
`approved_quantity`, else `partially_delivered`.

The RSO's own stock (`employee:<id>`) is never touched by a replacement: the
replacement travels `house → employee_replacement → retailer`, so an RSO's
sellable quantity stays exactly where the sale left it and the pending
replacement is visible as its own monitored figure.

**Retailers have no balance bucket.** The system has never moved stock to a
retailer location — an approved sale decrements employee stock and stops. This
design keeps that boundary: the retailer's "5 good SIMs" is a sales fact, not an
inventory balance, so no `retailer:<id>` location key is introduced. Delivery
therefore only leaves the employee balance, and the retailer-side count is
derived from `sale_lines` minus replacements when a report needs it.

### 4.5 Movement types (Part B)

| movement | location_key | sign |
|---|---|---|
| `retailer_damaged_receipt` | `quarantine` | + |
| `retailer_replacement_issue_out` | `house` | − |
| `retailer_replacement_issue_in` | `employee_replacement:<id>` | + |
| `retailer_replacement_delivery` | `employee_replacement:<id>` | − |

### 4.6 Endpoints

Base `/api/v1/inventory/replacements` (already covered by
`PATH_TO_MODULE["/api/v1/inventory"]`).

| method | path | permission | notes |
|---|---|---|---|
| POST | `/` | `inventory.replacement.create` | validates house/retailer/employee/product, eligible quantity, `sale_id` belongs to retailer+house+approved |
| GET | `/` | `inventory.replacement.view` | filters `status`, `retailer_id`, `employee_id`, `product_id`, `date_from`, `date_to`, `search`; RSO/BP forced to own rows via `employee_scope_id` |
| GET | `/{id}` | `.view` | 403 on employee-scope mismatch |
| GET | `/eligibility` | `.view` | `?retailer_id&product_id` → `{sold, replaced, eligible}` for the UI |
| POST | `/{id}/receive` | `.verify` | optional acknowledgement |
| POST | `/{id}/approve` | `.verify` | `{approved_quantity, verification_notes}` — atomic issue |
| POST | `/{id}/reject` | `.verify` | `{reject_reason}` (required, non-empty) |
| POST | `/{id}/deliver` | `.deliver` | `{delivered_quantity, notes}` |

Eligibility check at create **and** re-checked at approval (stock and status are
validated at action time, never trusted from the client).

### 4.7 Permissions (Part B)

```
inventory.replacement.view
inventory.replacement.create
inventory.replacement.verify
inventory.replacement.deliver
```

RSO/BP hold `create` + `deliver` (their own retailers only); the house operator
holds `verify`. Nothing is granted to default roles automatically.

### 4.8 Damaged stock report

`GET /api/v1/inventory/damaged/report` (`inventory.damaged.view`), filters
`date_from`, `date_to`, `product_id`, `employee_id`, `location`
(`house` | `employee`), returns per product: `opening`, `marked`, `returned`,
`received_from_retailer`, `on_hand_house`, `on_hand_employee`, computed from
`inventory_ledger` movement types so it can never disagree with the balances.

## 5. Part C — House damaged → company settlement (deferred)

Out of scope for this change, but the business rule is recorded so the later
phase does not guess:

1. House damaged stock is returned to the company.
2. The company compensates either **in money** or **with replacement product**;
   the house damaged stock is adjusted accordingly (settled quantity leaves the
   damaged bucket).
3. If the company compensates with neither, the quantity is booked as a **house
   loss**.

That phase needs its own settlement document (per product, per company, with a
`settled_quantity`, a `compensation_type` of `money | product | none`, and the
resulting `loss_quantity`), a `house_damaged_settlement_out` ledger movement, a
finance hook for the money branch, a permission pair, and a report. It must not
be bolted onto Part A/B, which is why it stays separate.

## 6. Frontend surface

| page | purpose | permission |
|---|---|---|
| `/inventory/damaged` | employee damaged stock, mark damaged, submit damaged return, history | `inventory.damaged.view` |
| `/inventory/damaged/verification` | cashier queue: damaged returns + replacement requests | `inventory.damaged.verify` / `inventory.replacement.verify` |
| `/inventory/replacements` | create + list retailer damaged replacement requests | `inventory.replacement.view` / `inventory.replacement.create` |
| `/reports/damaged-stock` | damaged stock report (house / employee / retailer) | `inventory.damaged.view` |

All pages follow `docs/agents/ui-ux.md`: dashboard width (no `max-w-* mx-auto`,
no page-root padding), right-side filter drawer, `DateRangePicker`,
`EntitySelector` for employee/retailer/product, content-aware skeletons,
bilingual `en`/`bn` keys, `DynamicPageTitle`.

No bulk action ships in this change, so no selection contract is needed
(`docs/agents/bulk-operations.md`). If a "bulk approve" is ever added, it must
use the filter-snapshot contract — not the raw id array still present in the
legacy `POST /api/v1/sim-replacement/bulk-status` (listed in that doc's retrofit
backlog). This change does not touch that endpoint.

### 6.1 Code-level template and registration checklist

Copy the page anatomy from `frontend/src/app/inventory/mother-stock/page.tsx`
(root `w-full min-w-0 space-y-3 sm:space-y-5`, breadcrumb → icon tile → `h1` +
`PageGuideModal` → subtitle) and the drawer/filter behaviour from
`frontend/src/app/reports/ga-query/page.tsx`. Do **not** copy
`inventory/receiving` or `inventory/returns` page roots — both use
`p-4 sm:p-6`, which violates the dashboard-width rule, and `returns` uses raw
`<select>` instead of `EntitySelector`.

Reuse: `helpers.ts` (`houseHeaders`, `apiError`, `formatDate`),
`InventoryStatusBadge` (add colour + `inventory.status.*` keys for the new
statuses), `EntitySelector`, `DateRangePicker`, `ConfirmationModal`,
`AccessDenied`, `PageGuideModal`. No shared filter-drawer component exists — the
drawer block is hand-rolled per page today (same as every other module).

Registration, all in the same change:

| Layer | File |
|---|---|
| nav child (drives sidebar, plan grants and browser title) | `frontend/src/lib/constants.ts` inventory `children[]` |
| sub-route tab titles (only for routes not in `navItems`, e.g. `/inventory/damaged/new`) | `frontend/src/components/layout/DynamicPageTitle.tsx` `ROUTE_TITLE_MAP` |
| module leaves | `backend/config/modules.py` `MODULE_LEAF_ROUTES["inventory"]` |
| leaf → API prefixes | `backend/config/modules.py` `LEAF_TO_API_PREFIXES` |
| shared API prefixes | `backend/config/modules.py` `MODULE_SHARED_API_PREFIXES["inventory"]` (only for endpoints used by more than one leaf) |
| i18n | `frontend/src/i18n/translations.ts` — new namespaces as siblings of `inventory.returns`, **before** the `field_sales` block (`en` ~line 4651, `bn` ~line 11891), with a nested `guide.*` per page |
| guards | `python3 -m pytest -q tests/test_plan_modules_parity.py tests/test_module_coverage.py` |

## 7. Migration plan

1. Alembic revision `2026_12_15_damaged_stock` (hand-written, per-object guarded,
   idempotent, single head after `2026_12_08_itopup_daily_cycle`):
   - `stock_documents.return_kind` `VARCHAR(12) NOT NULL DEFAULT 'good'`
   - `retailer_replacement_requests` table (§4.2) with its indexes and the
     `(house_id, idempotency_key)` unique constraint
   - no change to `stock_balances` (new `location_key` values only) and no change
     to `inventory_ledger` (`movement_type` is a free string)
2. Register the same revision through an idempotent `_migrate_*` step in
   `init_db()` (`docs/agents/database.md` §Schema changes on existing
   deployments): advisory lock, one transaction, `_startup_fatal()` on failure.
3. Code-level wiring in the same change:
   - `inventory_service.DOCUMENT_TYPES` gains `"damage"`, `"replacement"`;
     `DOC_PREFIX` gains `DMG` and `RPL`
   - `permissions.json` inventory block gains the eight new keys
   - `config/modules.py` `MODULE_LEAF_ROUTES["inventory"]`,
     `LEAF_TO_API_PREFIXES`, and any genuinely shared prefix (new APIs live under
     `/api/v1/inventory`, already mapped by `PATH_TO_MODULE`)
   - `constants.ts` nav children + `DynamicPageTitle.ROUTE_TITLE_MAP` sub-routes
   - `InventoryStatusBadge` colour map + `inventory.status.*` keys

## 8. Test plan

Backend `backend/tests/test_damaged_stock.py` (Part A) and
`backend/tests/test_retailer_replacement.py` (Part B), HTTP level, same
fixtures as `test_inventory_api.py` (`_user` with a non-admin role so permission
checks are actually exercised, `api` client, two houses).

Part A:

1. mark damaged: good ↓, damaged ↑, ledger pair, insufficient good → 409
2. mark damaged twice with the same idempotency key → one document
3. good-return verify damaged split credits `employee_damaged`, not `quarantine`
4. damaged return: submit validates against the damaged bucket only
5. damaged return verify approved → house quarantine ↑; rejected → stays
6. split totals must equal line quantity (existing rule still enforced)
7. no double count: a marked unit cannot be returned as good
8. cross-house employee → 404; missing permission → 403
9. summary `by_employee[].products[]` shape + house totals unchanged
10. finance daily-closing snapshot: `assigned` excludes damaged, `damaged` exposed

Part B:

11. create request: eligible quantity from approved `sale_lines`, over-quantity →
    400 with `fields.quantity`
12. approval: house good ↓, house damaged ↑, employee good ↑, three ledger rows,
    `issue_document_id` set
13. approval with insufficient house stock → 409, **nothing** moved
14. duplicate approval → 400 `INVALID_STATUS`, stock unchanged
15. rejection requires a reason; rejected request cannot be approved afterwards
16. partial approval + partial delivery → `partially_delivered`, then `completed`
17. delivery cannot exceed `approved_quantity`
18. cross-house retailer / sale / employee → 400/404, nothing written
19. `sales` and `sale_lines` rows unchanged and no `CashTransaction` created by
    any replacement action (revenue isolation)
20. RSO scope: an RSO sees only their own requests, 403 on a foreign one
21. idempotent create with a repeated key → one row

Concurrency: SQLite ignores `with_for_update`, so the lock behaviour is covered
by asserting the read-under-lock + status guard path; a two-session
double-approval test runs where the DB supports locking (skip elsewhere), same
as the rest of the suite's approach.

Gates: `python3 -m pytest -q`, `pytest -q tests/test_plan_modules_parity.py
tests/test_module_coverage.py`, `cd frontend && npx tsc --noEmit`,
`cd frontend && npm run lint`.

## 9. Decisions locked

1. Part C (house → company settlement) — **deferred**, rule recorded in §5.
2. Damage reason — picklist `customer_return | transit_damage | handling |
   activation_failure | other` plus free-text details, with real `en`/`bn`
   labels from one shared option list (not duplicated per page).
3. Replacement stock — **never added to the RSO's own stock**. It lands in
   `employee_replacement:<id>` and is monitored/delivered from there, so the RSO
   table shows Qty unchanged and a separate Replacement figure. `Total` and
   `Amount` stay `Qty + Damaged`.
4. Defective SIM serial — **not captured**; quantity only.

Remaining small choice (decided, say if you disagree): the RSO/BP tables get a
`Replacement` column but it is excluded from `Total` and `Amount`, because that
quantity is house stock in transit rather than the employee's holding.

## 10. Delivery Summary

### Architectural changes
- New `stock_balances.location_key` namespaces: `employee_damaged:<id>` and `employee_replacement:<id>`.
- New model `RetailerReplacementRequest` (`retailer_replacement_requests`).
- `StockDocument` gains `return_kind` (`good` | `damaged`) and new document types `damage` (`DMG`) and `replacement` (`RPL`).
- `inventory_service.stock_summary()` and `finance_service._snapshots()` split employee assigned / damaged / replacement buckets; employee rows in `stock_summary()` include per-product `good` / `damaged` / `replacement`.
- Good-return verification now credits a damaged split to `employee_damaged:<id>`, not `quarantine`.
- Replacement actions never write `sales`, `sale_lines` or `CashTransaction`.

### Migration
- `backend/alembic/versions/2026_12_15_damaged_stock.py`, revision `2026_12_15_damaged_stock`, down revision `2026_12_08_itopup_daily_cycle`.
- Adds `stock_documents.return_kind` and creates `retailer_replacement_requests` with its indexes and `(house_id, idempotency_key)` unique constraint.
- Registered as an idempotent boot step in `db_service.init_db()`.

### Endpoints
- `POST /api/v1/inventory/damages`, `GET /api/v1/inventory/damages`, `GET /api/v1/inventory/damages/{id}`
- `POST /api/v1/inventory/damaged/returns`, `GET /api/v1/inventory/damaged/returns`, `POST /api/v1/inventory/damaged/returns/{id}/verify`
- `GET /api/v1/inventory/damaged/report`
- `POST /api/v1/inventory/replacements`, `GET /api/v1/inventory/replacements`, `GET /api/v1/inventory/replacements/eligibility`, `GET /api/v1/inventory/replacements/lookups/retailers`, `GET /api/v1/inventory/replacements/{id}`
- `POST /api/v1/inventory/replacements/{id}/receive`, `/approve`, `/reject`, `/deliver`

### Pages
- `/inventory/damaged` — employee damaged stock (marks + returns, mark/return modals)
- `/inventory/damaged/verification` — cashier verification queue (damaged returns + replacement requests)
- `/inventory/replacements` — retailer replacements list, create modal, deliver action
- `/reports/damaged-stock` — damaged stock report
- `/inventory/mother-stock` — RSO and BP stock tables added

### Permissions
- `inventory.damaged.view`, `inventory.damaged.mark`, `inventory.damaged.return`, `inventory.damaged.verify`
- `inventory.replacement.view`, `inventory.replacement.create`, `inventory.replacement.verify`, `inventory.replacement.deliver`
- Module leaves: `/inventory/damaged`, `/inventory/damaged/verification`, `/inventory/replacements`, `/reports/damaged-stock`.

### Ledger movement types
- `damage_mark_out`, `damage_mark_in`, `return_damaged`, `damaged_return_out`, `damaged_return_in`, `damaged_return_reject`
- `retailer_damaged_receipt`, `retailer_replacement_issue_out`, `retailer_replacement_issue_in`, `retailer_replacement_delivery`

### Verification (2026-12-15)
- `cd backend && python3 -m pytest -q` — 992 passed.
- `cd backend && python3 -m pytest -q tests/test_entitlement.py tests/test_house_access_guard.py tests/test_tenant_isolation.py tests/test_plan_modules_parity.py tests/test_module_coverage.py` — 83 passed.
- `cd frontend && npx tsc --noEmit` — exit 0.
- `cd frontend && npm run lint` — 0 errors, 273 pre-existing warnings.

### Unresolved assumptions
- Part C (house damaged → company settlement) is deferred per §5.
- Responsive 375 / 768 / 1280 visual pass was not run (no browser on this machine); page roots follow the dashboard-width rule and tables have the mobile accordion below `lg`.
- Defective SIM serials are not captured; replacement tracking is quantity-based.
