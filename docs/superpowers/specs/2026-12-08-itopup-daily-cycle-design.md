# iTopUp Daily Cycle — Design

Date: 2026-12-08
Status: Draft for approval

## Intent / Why

The house keeps its iTopUp money balance on the mother SIM. It issues balance to
RSOs together with product stock, and it can issue to the same RSO **more than
once** in a day. When the RSO gives a sale, the sale is also the settlement
point: the reported iTopUp sale is deducted and the remaining balance goes back
to the mother SIM. If the RSO returns less than the balance it held after the
reported sale, the difference is a shortage that becomes an RSO debt carried
forward until it is recovered.

Today the app can hold balances, move money by hand, and record manual
usage/return entries, but this issue -> sale -> settle cycle is not one
auditable unit. This design adds it on top of the existing stock issue voucher,
the existing field sale, and the existing iTopUp module.

## Goals

1. **Issue** — the New Stock Issue page accepts an iTopUp amount for the
   selected employee and transfers mother SIM -> RSO atomically with the stock
   issue voucher. The same RSO can be issued again later the same day.
2. **Sale + settle** — the New Sale Entry modal accepts an iTopUp sold amount
   and an iTopUp returned amount. When the sale is approved, the system:
   deducts the sold amount from the RSO, returns the entered amount to the
   mother SIM, records the shortage (if any), and snapshots the settlement.
3. **Shortage** — `balance after sold - returned` becomes an RSO debt with
   partial/full recovery history; it is never silently written off.
4. **Visibility** — a Daily Cycle view shows, per holder and per date, issued /
   sold / returned / shortage / balance, plus the outstanding-debt list.
5. House scoped, permission controlled, audited, bilingual (`en` + `bn`),
   responsive (375 / 768 / 1280), content-aware skeletons.

## Non-goals

- No change to product stock rules, product-sale cash booking or the cashbook.
- No new page route, nav item or module. All UI lives on existing pages.
- No new permission key. Reuse `itopup_balance.*`, `inventory.issue` and
  `field_sales.*`.
- No DMS auto-sync of iTopUp sales in this phase; the amounts are entered in the
  sale modal.
- No separate day-end settle modal. The sale approval is the settlement.
- No bulk "issue to all RSOs in one submit"; the existing per-employee issue
  voucher stays, and may be used repeatedly.
- No commission, Ramadan or target logic.
- No change to the existing manual `TopupEntry` reconciliation tab.

## Constraints

- Every read and write is house-scoped through `X-House-ID`, validated on the
  server. Never trust the house or amounts sent by the client.
- iTopUp is money: `Numeric(14, 2)` in the database, `Decimal` in the service.
  Never store or compute money with floats.
- `apply_itopup_change` already refuses a negative balance and locks the holder
  row; every cycle movement goes through it so the ledger stays append-only.
- Business dates use `resolve_business_date`; closed dates are blocked with
  `assert_date_open`.
- A settlement is created only from an approved sale. One settlement per sale;
  the same holder may settle several times in one day.
- An iTopUp settlement cannot be created for a business date that is already
  closed.
- The mother SIM must hold the amount being issued; otherwise the whole request
  fails and nothing is written.
- Every mutation writes an `activity_log` entry.

## Approaches

- **A — chosen.** Extend the existing `StockDocument` (issue) and `Sale`
  documents with iTopUp amounts, and settle from the sale approval inside the
  existing iTopUp module. One transaction per action, one settlement per sale,
  reuses the vouchers and pages the user already asked for.
- **B — standalone iTopUp distribution module.** A dedicated page and its own
  issue/sale documents. Cleaner separation, but duplicates the stock-issue and
  sale workflows, and adds nav, permission and module wiring the user does not
  want.
- **C — fully automatic from DMS C2C.** Post the day's sold amount from the DMS
  report and remove manual entry. Least typing, but depends on DMS mapping and
  removes house control over the reported sale. Rejected for this phase.

## Decisions (builder calls)

1. The iTopUp amount rides on the same voucher as the products
   (`itopup_amount` on `stock_documents`) and on the sale (`itopup_sold` and
   `itopup_returned` on `sales`). One submit = one atomic transaction.
2. The issue side-effect happens at issue posting, because issues are posted
   immediately and immutable. The sale/settlement side-effect happens at sale
   **approval**, not at draft, so a rejected sale never moves money.
3. The same RSO can receive iTopUp many times in a day. The cycle view sums the
   day's issues; there is no once-per-day issue limit.
4. The settlement is created by the sale approval. There is no separate
   settlement modal or endpoint. A sale that carries `itopup_sold > 0` and/or
   `itopup_returned > 0` is a settlement sale.
5. `itopup_returned` is the actual amount handed back. The modal defaults it to
   `current balance - itopup_sold`, and the user may lower it; the difference is
   the shortage. Returning more than the post-sale balance is a 422.
6. The shortage is posted as an `adjustment` so the holder balance returns to
   zero, and the settlement row keeps the debt. Debt is recovered separately.
7. Shortage recovery is bookkeeping only: it closes or reduces the debt with a
   note and an audit entry. The cash/salary side stays in payroll/finance and is
   out of scope.
8. Product-sale cash (`record_sale_cash`) is unchanged. iTopUp sale cash is out
   of scope in this phase; if the house wants it booked, it is a follow-up.
9. An **iTopUp-only sale** (no product line) is allowed when `itopup_sold > 0`
   or `itopup_returned > 0`. This is also the "return without selling" path.
   `SaleCreate.items` becomes optional with a validator: at least one of
   `items` (non-empty), `itopup_sold > 0`, or `itopup_returned > 0` is required.
   `approve_sale` accepts a sale with no product lines when an iTopUp amount is
   present.
10. The issue page allows an iTopUp-only voucher (no product lines) when the
    iTopUp amount is greater than zero.
11. Settlements are append-only. A wrong settlement is corrected with a **void**
    (`POST /settlements/{id}/void`, `itopup_balance.verify`), allowed only when
    no later iTopUp activity exists for the holder. Void reverses the sale's
    sold/returned/shortage movements with new ledger rows and marks the row
    `voided`; the sale stays approved and product stock is never touched. The
    corrected amounts are then entered through `POST /settlements` (re-settle),
    which is allowed only for a sale whose active settlement was voided.
12. The Daily Cycle table lists every holder with activity, a non-zero balance or
    a settlement on the selected date (RSO, BP or any employee that can hold
    iTopUp), not only `employee_type = 'rso'`.
13. Displaying balance numbers needs `itopup_balance.view`. If the user lacks
    it, the amount inputs still work and the server enforces availability; the
    on-page balance figures are hidden. No new balance-lookup endpoint.
14. The cycle response returns `balance` only for **today**. For a past date it
    returns the settlement snapshots and the day's document totals, never the
    live balance.
15. `idempotency_key` is stored on the sale (already) and on the settlement is
    derived from the sale: `(house_id, sale_id)` is unique, so a retried
    approval cannot create a second settlement.
16. Permissions:
    - Issue iTopUp inside the issue page: `inventory.issue` **and**
      `itopup_balance.create` (the section is hidden without the latter).
    - Enter iTopUp sold/returned in the sale modal: the sale creator may enter
      it. Approval applies it and requires `field_sales.approve` **and**
      `itopup_balance.create`.
    - View cycle/debts: `itopup_balance.view`.
    - Recover a shortage or void a settlement: `itopup_balance.verify`.

## Data model

### Changed models

- `StockDocument.itopup_amount` — `Numeric(14, 2)`, `NOT NULL`, default `0`.
  Only meaningful for `document_type = 'issue'`.
- `Sale.itopup_sold` — `Numeric(14, 2)`, `NOT NULL`, default `0`.
- `Sale.itopup_returned` — `Numeric(14, 2)`, `NOT NULL`, default `0`.
- `ITopUpTransfer.business_date` — `Date`, nullable (legacy rows), indexed.
- `ITopUpTransfer.reference_type` — `String(30)`, nullable.
- `ITopUpTransfer.reference_id` — `Integer`, nullable.
- `ITopUpTransfer.idempotency_key` — `String(120)`, nullable; unique together
  with `house_id`.

### New models

`itopup_daily_settlements`

| column | type | notes |
|---|---|---|
| id | Integer PK | |
| house_id | FK houses.id, not null, indexed | house isolation |
| employee_id | FK employees.id, not null, indexed | holder |
| sale_id | FK sales.id, not null, unique | one settlement per sale |
| business_date | Date, not null, indexed | business day of the sale |
| sold_amount | Numeric(14,2), not null, default 0 | copied from the sale |
| returned_amount | Numeric(14,2), not null, default 0 | actual returned |
| balance_before_return | Numeric(14,2), not null, default 0 | post-sale balance |
| shortage_amount | Numeric(14,2), not null, default 0 | debt |
| status | String(20), not null, default `'settled'` | `settled` / `shortage` / `recovered` / `voided` |
| notes | Text, nullable | |
| settled_by | FK users.id, nullable | |
| settled_at | DateTime, nullable | |
| voided_by | FK users.id, nullable | |
| voided_at | DateTime, nullable | |
| void_reason | String(500), nullable | |
| created_at / updated_at | DateTime | |

Unique: `(house_id, sale_id)` **partial**, `WHERE status <> 'voided'`, so one
sale keeps at most one active settlement and a voided one can be replaced.
Index: `(house_id, business_date)`, `(house_id, employee_id, business_date)`.

`itopup_shortage_recoveries`

| column | type | notes |
|---|---|---|
| id | Integer PK | |
| house_id | FK houses.id, not null, indexed | house isolation |
| settlement_id | FK itopup_daily_settlements.id, not null, indexed | |
| amount | Numeric(14,2), not null | recovery |
| note | String(255), nullable | |
| created_by | FK users.id, nullable | |
| created_at | DateTime | |

Recovered total = `SUM(recoveries.amount)`; a settlement is `recovered` when the
sum equals the shortage.

## API

All routes stay under the existing prefixes, so the plan-module wiring is
unchanged.

- `POST /api/v1/inventory/issues` — add optional `itopup_amount` (`>= 0`).
  On success: stock issue + mother->RSO transfer. May be called many times a day.
- `POST /api/v1/sales` / `PATCH /api/v1/sales/{id}` — add optional
  `itopup_sold` and `itopup_returned` (`>= 0`). `items` may be empty when an
  iTopUp amount is present.
- `POST /api/v1/sales/{id}/approve` — applies `itopup_sold`, returns
  `itopup_returned` to the mother SIM, creates the settlement and the shortage.
- `GET /api/v1/finance/itopup/cycle?date=YYYY-MM-DD` — per-holder rows:
  `employee_id`, `employee_name`, `issued`, `sold`, `returned`, `shortage`,
  `balance` (today only), `settlements`, `last_settlement`. The settlement
  list also includes voided rows so an authorized user can re-settle the sale;
  voided rows are excluded from active holder and summary totals.
  Requires `itopup_balance.view`.
- `GET /api/v1/finance/itopup/shortages?status=open|recovered|all` —
  outstanding and closed debts. Requires `itopup_balance.view`.
- `POST /api/v1/finance/itopup/shortages/{settlement_id}/recover` — body
  `{ amount, note }`. Requires `itopup_balance.verify`.
- `POST /api/v1/finance/itopup/settlements` — body
  `{ sale_id, itopup_sold, itopup_returned, notes }`. Re-settles an approved
  sale whose active settlement was voided. Requires `itopup_balance.verify`.
- `POST /api/v1/finance/itopup/settlements/{settlement_id}/void` — body
  `{ reason }`. Requires `itopup_balance.verify`.

Error shape follows the finance conventions (`detail` plus field errors where
applicable).

## Service behaviour

`issue_itopup_to_employee(db, house_id, employee_id, amount, business_date,
reference_type, reference_id, user_id, notes)`

1. If `amount <= 0`, no-op.
2. Mother SIM `-amount`, holder `+amount` through `apply_itopup_change`.
3. Insert an `ITopUpTransfer` with `movement='morning'`, the business date,
   reference and creator. Multiple rows per holder/date are allowed.

`settle_sale_itopup(db, house_id, sale, user_id)` (called from `approve_sale`)

1. If `sale.itopup_sold <= 0` and `sale.itopup_returned <= 0`, no-op.
2. Lock the holder row (`for_update`).
3. Reject a closed business date.
4. Reject if a settlement already exists for `sale.id` (unique).
5. `balance_before = holder.balance` (0 if no row).
6. Reject `sale.itopup_sold > balance_before` (400 insufficient).
7. Deduct `itopup_sold` as a `sale` movement.
8. Reject `sale.itopup_returned > balance_before - itopup_sold` (422).
9. `shortage = (balance_before - itopup_sold) - itopup_returned`.
10. Create the settlement row with `balance_before_return =
    balance_before - itopup_sold`.
11. If `itopup_returned > 0`: holder `-itopup_returned`, mother
    `+itopup_returned`.
12. If `shortage > 0`: holder `-shortage` as an `adjustment` so the cycle ends
    at zero; status is `shortage`.
13. Flush and return the settlement.

`recover_itopup_shortage(db, house_id, settlement_id, amount, note, user_id)`

1. Lock the settlement.
2. Reject `voided`, `amount <= 0` and `amount > shortage - recovered`.
3. Insert a recovery row.
4. Update status to `recovered` when fully recovered.

`void_itopup_settlement(db, house_id, settlement_id, reason, user_id)`

1. Lock the settlement; only `settled`, `shortage` or `recovered` can be voided.
2. Reject if any iTopUp activity exists for the holder after the settlement.
3. Reverse with new ledger rows: mother `-returned`, holder `+returned`;
   holder `+shortage`; holder `+sold` (the sale usage is reversed).
4. Mark the row `voided` with `voided_by/at/reason`. The sale stays approved and
   product stock is untouched; re-settling goes through `POST /settlements` with
   the corrected amounts.

## Frontend

### `frontend/src/app/inventory/issues/new/page.tsx`

- Add an "iTopUp Balance" card after the product section: mother-SIM available
  balance, selected holder's current balance, and an amount input (2 dp,
  `>= 0`).
- The card is hidden when the user lacks `itopup_balance.create`; the balance
  figures inside it are hidden without `itopup_balance.view`.
- An iTopUp-only voucher is allowed when `itopup_amount > 0`.
- Include `itopup_amount` in the payload and map backend field errors.
- No "one issue per day" restriction: the page can be submitted repeatedly.

### `frontend/src/app/sales/page.tsx`

- In the New Sale Entry modal add an "iTopUp" section: current balance, sold
  amount, returned amount (defaults to `balance - sold`), and a live shortage
  preview.
- Include `itopup_sold` and `itopup_returned` in create/update payloads; show
  them in the sale detail and in the approval confirmation.
- The product line becomes optional when an iTopUp amount is present, so an
  iTopUp-only or return-only entry can be reported.
- Approval is the settlement. The approval button shows the sold/returned
  amounts and the shortage before confirming.
- The iTopUp section is hidden when the user cannot read balances, but the
  amounts stay editable on the server contract.

### `frontend/src/app/finance/itopup/page.tsx`

- Add a **Daily Cycle** tab (fourth tab) with a business-date picker:
  - summary cards: issued, sold, returned, shortage, mother SIM, holders with
    balance;
  - per-holder table: issued, sold, returned, shortage, settlements, status;
  - the date's settlements list with status, amount and a Void action (gated by
    `itopup_balance.verify`); voided rows offer a Settle again action.
- Outstanding debts section (all dates): settlement date, holder, shortage,
  recovered, remaining, status, Recover action (modal with amount + note).
- No separate modal for the initial settlement; it is created by the sale.
  The correction modal is only available after a settlement has been voided.
- Keep the existing tabs untouched.

### i18n and titles

- Add `en` and `bn` keys for every new string under `inventory.issues`,
  `field_sales.common`, and `finance.itopup`.
- No new route, so `DynamicPageTitle.tsx` and `navItems` do not change.

## Audit

- Issue: extend the existing `inventory` activity-log entry with
  `itopup_amount`.
- Sale approval: extend the existing `field_sales` approval entry with
  `itopup_sold`, `itopup_returned`, `itopup_shortage`.
- Settlement: `finance` module, action `create`, record identifier = sale_no,
  new values = sold/returned/shortage.
- Settlement void: `finance` module, action `edit`, new values = status
  `voided` + reason.
- Recovery: `finance` module, action `edit`, new values = amount + new status.

## Verification

- `cd backend && python -m pytest -q`
- New test file `backend/tests/test_itopup_daily_cycle.py`:
  - issue moves mother -> holder and writes the ledger/transfer;
  - issue above mother balance returns 400 and writes nothing;
  - multiple issues to the same holder in one day are allowed and summed;
  - house isolation (other house holder / house id rejected);
  - sale draft/rejected does not change the balance, approval does;
  - an iTopUp-only sale (no product line) is allowed and settles;
  - a return-only sale returns the balance and creates no shortage;
  - settlement returns the balance, records the shortage, zeroes the holder;
  - returning more than the post-sale balance is 422;
  - a second settlement for the same sale is impossible (unique);
  - multiple settlement sales for the same holder/day are allowed;
  - void reverses the movements and lets the same sale be re-settled;
  - recover partial then full updates the status;
  - closed date is blocked;
  - permissions: missing `itopup_balance.create` / `verify` is refused.
- `cd backend && python -m pytest -q tests/test_plan_modules_parity.py tests/test_module_coverage.py`
  (new API paths stay under mapped prefixes).
- `cd frontend && npm run lint`
- `cd frontend && npx tsc --noEmit`
- Manual 375 / 768 / 1280 check: no horizontal scroll, 44x44 touch targets.
- Manual en/bn check: every new label and error switches language and
  `<html lang>` follows.

## Scope of change

Backend:
- `backend/app/models/stock.py` — `StockDocument.itopup_amount`.
- `backend/app/models/field_sales.py` — `Sale.itopup_sold`,
  `Sale.itopup_returned`.
- `backend/app/models/itopup_balance.py` — transfer columns + two new models.
- `backend/app/schemas/stock.py`, `field_sales.py`, `finance.py`.
- `backend/app/services/itopup_service.py` — issue, settle from sale, void,
  recover, cycle summary.
- `backend/app/services/inventory_service.py` — call issue after posting.
- `backend/app/services/field_sales_service.py` — call settle on approval.
- `backend/app/routers/inventory.py`, `field_sales.py`, `finance.py`.
- `backend/alembic/versions/<new>_itopup_daily_cycle.py`.
- `backend/tests/test_itopup_daily_cycle.py`.

Frontend:
- `frontend/src/app/inventory/issues/new/page.tsx`.
- `frontend/src/app/sales/page.tsx`.
- `frontend/src/app/finance/itopup/page.tsx`.
- `frontend/src/i18n/translations.ts`.

## Still open for the approver

1. iTopUp sale cash is not booked in this phase. Confirm that is acceptable.
2. Shortage recovery is bookkeeping only, not a cashbook or payroll action.
   Confirm.
