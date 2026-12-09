# iTopUp balance on stock issues + lifting/manual top-up

Date: 2026-12-09
Status: proposed

## Intent

Two gaps around the iTopUp money balance:

1. A stock issue voucher can carry an iTopUp amount (`stock_documents.itopup_amount`), but the issues list and its detail modal never show it.
2. Lifting records already compute `itopup_amount`, yet nothing credits that money to the mother SIM. The old "stock from lifting" flow that did this was removed with the Stock & Sales module. There is also no explicit manual "add balance" action, only the generic adjustment entry.

## Why now

The iTopUp daily-cycle schema was just added and the receipt page was fixed against it. The mother SIM balance and each issue voucher now carry real money, so operators need the amounts visible and a controlled way to fund the balance.

## Goals

- Show the voucher's iTopUp amount in the issues table and detail modal.
- Manual credits reuse the existing **New entry → Adjustment** action; no duplicate button.
- Add a **Lifting** tab on Finance → iTopUp that lists lifting records with their iTopUp amount, already-credited amount and pending amount, and credits selected pending records to the mother SIM.
- Credit through the existing ledger (`itopup_balance_ledger`) so every movement stays traceable and permission controlled.

## Non-goals

- No automatic credit when a lifting record is created or edited; crediting is an explicit action in the Lifting tab.
- No reversal of historic lifting credits that were already applied.
- No change to stock issue creation, receipt posting, sales settlement or transfer flows.
- No new permission key; reuse `itopup_balance.view` and `itopup_balance.create`.

## Approach (chosen)

**Finance page: existing entry form + lifting tab** (updated after review).

### 1. Issues table and modal

- Frontend only; `GET /api/v1/inventory/issues` and `/issues/{id}` already return `itopup_amount`.
- Add an `iTopUp` column to the desktop table and a field in the mobile accordion.
- Add an `iTopUp amount` row to the detail modal.
- Show `—` when the value is `0`; reuse `inventory.issues.itopup_amount`.

### 2. Manual credit (merged)

- After review, a separate **Add balance** button/endpoint was removed: it duplicated **New entry → Adjustment**, which already creates a manual `TopupEntry` and applies the positive `apply_itopup_change` with `reference_type="topup_entry"`.
- The single **New entry** action remains and its hint now states that adjustment adds money while usage/return lower the balance.

### 3. Lifting tab

- `GET /api/v1/finance/itopup/lifting` (paged, house scoped):
  - Lifting records with `is_deleted = false` and `status != Cancelled`.
  - Returns date, status, total bank deposit, lifting amount, `itopup_amount`, `credited_amount`, `pending_amount`.
  - `credited_amount` = sum of ledger rows for the mother SIM where `reference_type = 'lifting'` and `reference_id = lifting.id`, so the two historic credits (lifting #1 and #2) are recognised instead of re-credited.
- `POST /api/v1/finance/itopup/lifting/credit`:
  - Body: capped `lifting_ids` list (max 100), house checked server-side.
  - Each record is locked, the credited sum recomputed, and only `pending_amount` is credited — idempotent and safe against double clicks/concurrent boots.
  - Credits the mother SIM balance via `apply_itopup_change` (`movement_type="lifting_in"`, `reference_type="lifting"`, `reason` = lifting date).
  - Action button per row plus select-all-on-page bulk credit; no unbounded ID payload.
  - Activity log for the batch.
- Frontend tab: table (date, deposit, lifting, iTopUp, credited, pending, action), mobile cards, pagination, and an empty state. After crediting, refresh balances and the tab.

## Constraints

- `house_id` scoping on every query and mutation; never trust a client house or ID.
- All mutations write an activity-log entry.
- Bulk selection sends a capped ID list; backend re-resolves and re-validates.
- All copy needs `en` and `bn`.
- Page width and responsive rules follow the dashboard standard at 375/768/1280.

## Left to the builder

- Exact tab placement/order.
- Whether the Lifting tab shows all records or only pending ones by default; default: all active records, pending first.
