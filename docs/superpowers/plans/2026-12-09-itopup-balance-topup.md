# iTopUp Balance on Stock Issues + Lifting/Manual Top-up Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Show each stock issue voucher's iTopUp amount and add a Finance → iTopUp Lifting tab that credits pending lifting iTopUp money to the mother SIM exactly once, while manual credits stay in the existing New entry (adjustment) action.

**Architecture:** The issue list/detail serializer already returns `itopup_amount`, so that change is frontend-only. One new service function, `credit_itopup_from_lifting`, recomputes what was already booked from `itopup_balance_ledger` and credits only the pending remainder while holding row locks. The Finance page gains a Lifting tab that calls the new list/credit endpoints; manual credits reuse the existing New entry → Adjustment flow.

**Tech Stack:** FastAPI + SQLAlchemy async (PostgreSQL, SQLite in tests), Pydantic v2; Next.js App Router, TypeScript, Tailwind, lucide-react.

**Spec:** `docs/superpowers/specs/2026-12-09-itopup-balance-topup-design.md`

## Global Constraints

- Every query and mutation is scoped by `house_id` from `require_house_context`; never trust client-supplied houses or ids.
- Reuse `itopup_balance.view` and `itopup_balance.create`; no new permission key.
- Bulk credit payload carries at most 100 lifting ids (`TopupLiftingCredit.lifting_ids`).
- Every mutation writes an `activity_log` entry.
- Every user-visible string has `en` and `bn` values.
- Page width follows the dashboard standard; touch targets stay 44px at 375/768/1280.
- Money is stored quantized to 2 dp (`finance_service.money`).

## Review Focus

- A lifting record with `itopup_amount = 0` must not show a "Credited" badge; it shows `—`.
- Clicking Credit twice, or two concurrent requests, must never credit the same lifting money twice.
- Lifting, deleted lifting, and other-house lifting records must be rejected, not silently skipped, when explicitly selected.
- A manual add to an employee of another house must fail without creating a ledger row.
- A closed business date must refuse both manual adds and lifting credits through `assert_date_open`.

---

### Task 1: Backend request schemas

**Files:**
- Modify: `backend/app/schemas/finance.py`

**Interfaces:**
- Produces: `TopupLiftingCredit(lifting_ids: list[int], 1..100)`

- [x] **Step 1: Add the lifting credit model**

```python
class TopupLiftingCredit(BaseModel):
    lifting_ids: List[int] = Field(..., min_length=1, max_length=100)
```

- [x] **Step 2: Import `List` and verify**

Run: `cd backend && python -c "from app.schemas.finance import TopupLiftingCredit; print('ok')"`
Expected: `ok`

---

### Task 2: Service tests (failing first)

**Files:**
- Create: `backend/tests/test_itopup_lifting_balance.py`
- Test style: copy `backend/tests/test_finance.py` (`db` fixture, service-level calls).

**Interfaces:**
- Produces: expectations for `svc.list_itopup_lifting` and `svc.credit_itopup_from_lifting`.

- [x] **Step 1: Write four tests**

`test_list_itopup_lifting_reports_credited_and_pending`,
`test_credit_itopup_from_lifting_only_credits_pending`,
`test_credit_itopup_from_lifting_rejects_other_house`,
`test_credit_itopup_from_lifting_rejects_too_many_ids`.

Key assertions:

```python
assert by_id[pending.id]["pending_amount"] == 500.0
assert result["credited_total"] == 500.0
assert again["credited_total"] == 0.0
assert exc.value.status_code == 404
```

(The manual-credit tests written before review were removed with the duplicate endpoint in Task 6.)

- [x] **Step 2: Run to verify failure**

Run: `cd backend && python -m pytest -q tests/test_itopup_lifting_balance.py`
Expected: `AttributeError: module 'app.services.finance_service' has no attribute 'list_itopup_lifting'`.

---

### Task 3: Service implementation

**Files:**
- Modify: `backend/app/services/finance_service.py` (imports + append the lifting functions)

**Interfaces:**
- Consumes: `ITopUpBalance`, `ITopUpBalanceLedger`, `LiftingRecord`, `LiftingStatus`, `apply_itopup_change`, `get_itopup_balance`, `money`.
- Produces:
  - `list_itopup_lifting(db, *, house_id: int, page: int, per_page: int) -> tuple[list[dict], int]`
  - `credit_itopup_from_lifting(db, *, house_id: int, user_id: int | None, lifting_ids: list[int]) -> dict` with keys `credited_total`, `credited`, `skipped`.

- [x] **Step 1: `_credited_lifting_amounts` + `list_itopup_lifting`**

Aggregate `ITopUpBalanceLedger.amount` grouped by `reference_id` where `employee_id IS NULL`, `reference_type == "lifting"`, `reference_id IN ids`. Row fields: `id`, `lifting_date`, `status`, `total_bank_deposit`, `total_lifting_amount`, `itopup_amount`, `credited_amount`, `pending_amount = max(itopup - credited, 0)`. Exclude `is_deleted` and `Cancelled`.

- [x] **Step 2: `credit_itopup_from_lifting` (lock, recompute, credit pending)**

Order matters: validate count (<=100), lock the `House` row (`select(House.id)...with_for_update()`), lock/create the mother SIM `ITopUpBalance` row, lock the selected lifting rows `with_for_update()`, then recompute credited. Credit each `pending > 0` with `movement_type="lifting_in"`, `reference_type="lifting"`, `reference_id=record.id`.

- [x] **Step 3: Run tests**

Run: `cd backend && python -m pytest -q tests/test_itopup_lifting_balance.py`
Expected: `4 passed`.

---

### Task 4: API endpoints

**Files:**
- Modify: `backend/app/routers/finance.py`

**Interfaces:**
- Consumes: the two service functions from Task 3.
- Produces: `GET /api/v1/finance/itopup/lifting`, `POST /api/v1/finance/itopup/lifting/credit`.

- [x] **Step 1: Lifting list endpoint**

`TOPUP_VIEW`; return `data` + `_pagination(...)`.

- [x] **Step 2: Lifting credit endpoint**

`TOPUP_CREATE`; commit; `log_activity(... record_identifier="iTopUp lifting credit", new_values={lifting_ids, credited_total})`; return the service result.

- [x] **Step 3: Verify**

Run: `cd backend && python -m pytest -q tests/test_itopup_lifting_balance.py tests/test_finance.py tests/test_plan_modules_parity.py tests/test_module_coverage.py`
Expected: `40 passed`.

---

### Task 5: Issues table and modal

**Files:**
- Modify: `frontend/src/app/inventory/issues/page.tsx`

**Interfaces:**
- Consumes: `IssueRow.itopup_amount` (already returned by `_doc_out`).

- [x] **Step 1: Type + desktop column**

Add `itopup_amount?: number | null` and one right-aligned `inventory.issues.itopup_amount` column/cell showing `formatAmount(Number(row.itopup_amount ?? 0))` or `—` when `<= 0`.

- [x] **Step 2: Skeleton + mobile + modal**

Skeleton column count 7 → 8; add the field to the mobile accordion `<dl>`; add a `<tr>` to the detail modal after `total_quantity`.

- [x] **Step 3: Verify**

Run: `cd frontend && npx tsc --noEmit`
Expected: exit 0, no output.

---

### Task 6: Manual credit (merged into New Entry)

**Files:**
- Modify: `frontend/src/app/finance/itopup/page.tsx`
- Modify: `frontend/src/i18n/translations.ts`

- [x] **Step 1: Do not add a second button**

Review found that `New entry` with `entry_type="adjustment"` already does exactly what a separate **Add balance** action would do, so the duplicate button, modal, `add-balance` endpoint, `TopupBalanceAdd` schema and `add_topup_balance` service were removed.

- [x] **Step 2: Make the existing action clear**

`entry_desc` / `entry_hint` now say an adjustment adds money while usage and return lower the balance, in `en` and `bn`.

- [x] **Step 3: Verify**

Run: `cd frontend && npx tsc --noEmit`
Expected: exit 0.

---

### Task 7: Finance iTopUp Lifting tab

**Files:**
- Modify: `frontend/src/app/finance/itopup/page.tsx`

**Interfaces:**
- Consumes: `GET /v1/finance/itopup/lifting`, `POST /v1/finance/itopup/lifting/credit`.

- [x] **Step 1: Types + state + fetch**

`LiftingRow`, `Tab = ... | "lifting"`, `lifting`, `liftingPage`, `liftingPagination`, `liftingLoading`, `selectedLifting`, `crediting`; `fetchLifting`; mount effect `[tab, liftingPage, houseId]`; add to `refreshAll`.

- [x] **Step 2: Section UI**

Description + bulk **Credit selected** button; desktop table (checkbox, date, status, deposit, lifting, iTopUp, credited, pending, action); mobile cards with checkbox and per-row Credit; `TableSkeleton`; `EmptyState`; `Pagination`. Rows with `pending_amount <= 0` show `—` when `itopup_amount <= 0`, otherwise the Credited badge.

- [x] **Step 3: Verify**

Run: `cd frontend && npx tsc --noEmit && npm run lint`
Expected: tsc exit 0; lint `0 errors` (warnings may pre-exist).

---

### Task 8: Bilingual copy and page guide

**Files:**
- Modify: `frontend/src/i18n/translations.ts`

- [x] **Step 1: Add keys to both locales**

`finance.itopup.tabs.lifting` and `lifting.*` for `en` and `bn`.

- [x] **Step 2: Guide entries**

Add `features.f7` (Lifting tab), `steps.s5` (fund from lifting), `notes.n4` (no double credit) in both locales.

- [x] **Step 3: Verify**

Run: `cd frontend && npx tsc --noEmit`
Expected: exit 0.

---

### Task 9: Full verification

- [x] Backend suite: `cd backend && python -m pytest -q` → report actual summary.
- [x] Frontend: `cd frontend && npm run lint && npx tsc --noEmit` → report actual output.
- [ ] Manual responsive pass at 375 / 768 / 1280 for `/inventory/issues` and `/finance/itopup`.
