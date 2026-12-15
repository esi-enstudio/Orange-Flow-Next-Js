# Mother Stock — Damaged Column + Amount Column with Price Switch (Implementation Plan)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Rename the product table's Quarantine column to Damaged, add an Amount column (total quantity × MRP or DD lifting price), and add two mutually-exclusive switches above the table that pick the price basis (MRP default).

**Architecture:** The summary endpoint gains `mrp` and `dd_lifting_price` per product (additive, read-only). The page renders one extra column and a small switch pair above the table; the Amount cell recomputes from client state, with no extra request.

**Tech Stack:** FastAPI + SQLAlchemy (backend), Next.js App Router + React + Tailwind v4 + custom i18n `t()` (frontend).

**Spec:** `docs/superpowers/specs/2026-12-15-mother-stock-damaged-amount-column-design.md`

## Global Constraints

- Work on the `main` branch; commit directly, no worktrees or branches.
- Never modify the shared `inventory.status.quarantine` i18n key — other screens use it.
- Every user-visible string gets an `en` AND a `bn` key in `frontend/src/i18n/translations.ts`.
- No new permissions, no new endpoint, no schema change, no audit entry (read-only work).
- Frontend has no test runner — verification is `npm run lint` + `npx tsc --noEmit` + the responsive/i18n checklist.
- Touch targets stay at least 44×44px.
- Comments and code stay in English; reply to the user in Banglish.

## Review Focus

- A product with `mrp`/`dd_lifting_price` equal to `0` or `null` must render `BDT 0`, never `NaN` or a blank cell.
- The active switch must never be turnable off — clicking the checked switch keeps the current basis.
- At 375px the new column must scroll inside the table's existing `overflow-x-auto` wrapper, not the page body.
- `formatBDT` must keep lakh grouping (`1,20,000`) in both languages — the amount must not switch digit grouping when the UI language changes.
- A user scoped to their own employee stock (RSO) must see amounts exactly like the house-scoped user.

---

### Task 1: Summary payload carries MRP and DD lifting price

**Files:**
- Test: `backend/tests/test_inventory_api.py`
- Modify: `backend/app/services/inventory_service.py` (`stock_summary`, the `by_product.setdefault(...)` dict around line 898)

**Interfaces:**
- Consumes: existing `Product` columns `mrp: float`, `dd_lifting_price: float` (`backend/app/models/product.py:28-29`).
- Produces: `GET /api/v1/inventory/summary` → `data.by_product[].mrp: float | null`, `data.by_product[].dd_lifting_price: float | null`.

- [ ] **Step 1: Write the failing test**

Append to `backend/tests/test_inventory_api.py`, following the existing `_user(...)` / `X-House-ID` pattern used by `test_receiving_issue_return_flow_over_http`:

```python
async def test_stock_summary_carries_mrp_and_dd_lifting_price(api, db, data):
    app, client = api
    app.dependency_overrides[get_current_user] = lambda: _user(
        data["house"], ("inventory.view", "inventory.receive")
    )
    headers = {"X-House-ID": str(data["house"].id)}

    data["product"].mrp = 120.5
    data["product"].dd_lifting_price = 98.25
    await db.commit()

    created = await client.post(
        "/api/v1/inventory/receipts",
        headers=headers,
        json={
            "product_id": data["product"].id,
            "supplier": "Banglalink",
            "invoice_number": "INV-MRP-1",
            "expected_quantity": 3,
            "quantity": 3,
        },
    )
    assert created.status_code == 201, created.text

    summary = await client.get("/api/v1/inventory/summary", headers=headers)
    assert summary.status_code == 200, summary.text
    row = summary.json()["data"]["by_product"][0]
    assert row["mrp"] == 120.5
    assert row["dd_lifting_price"] == 98.25


async def test_stock_summary_prices_are_zero_when_unset(api, db, data):
    app, client = api
    app.dependency_overrides[get_current_user] = lambda: _user(
        data["house"], ("inventory.view", "inventory.receive")
    )
    headers = {"X-House-ID": str(data["house"].id)}

    created = await client.post(
        "/api/v1/inventory/receipts",
        headers=headers,
        json={
            "product_id": data["product"].id,
            "supplier": "Banglalink",
            "invoice_number": "INV-MRP-2",
            "expected_quantity": 1,
            "quantity": 1,
        },
    )
    assert created.status_code == 201, created.text

    summary = await client.get("/api/v1/inventory/summary", headers=headers)
    row = summary.json()["data"]["by_product"][0]
    assert row["mrp"] == 0.0
    assert row["dd_lifting_price"] == 0.0
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `cd backend && python -m pytest -q tests/test_inventory_api.py -k "mrp or prices_are_zero"`
Expected: 2 failed, both with `KeyError: 'mrp'`.

- [ ] **Step 3: Add the two fields to the summary entry**

In `backend/app/services/inventory_service.py`, inside `stock_summary`'s `by_product.setdefault(pid, {...})` dict (the block that already sets `"category"`, `"available"`, `"assigned"`, `"quarantine"`, `"total"`), add two entries, keeping the same `products[pid].x if pid in products else None` style already used for `product_name`:

```python
                "mrp": products[pid].mrp if pid in products else None,
                "dd_lifting_price": products[pid].dd_lifting_price if pid in products else None,
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `cd backend && python -m pytest -q tests/test_inventory_api.py`
Expected: all pass (2 new + existing).

- [ ] **Step 5: Commit**

```bash
git add backend/app/services/inventory_service.py backend/tests/test_inventory_api.py
git commit -m "feat(inventory): expose product mrp and dd lifting price in stock summary"
```

---

### Task 2: Shared Switch component

**Files:**
- Create: `frontend/src/components/ui/Switch.tsx`

**Interfaces:**
- Produces: default-exported `Switch` with props `{ checked: boolean; onCheckedChange: (checked: boolean) => void; label: string; disabled?: boolean; className?: string }`. Renders `<button type="button" role="switch">` with `aria-checked`, and a visible label inside the button so the accessible name comes from the text.

- [ ] **Step 1: Create the component**

Follow the toggle look already used in `frontend/src/app/settings/page.tsx:38` (`bg-primary-500` when on, `bg-gray-300 dark:bg-slate-600` when off, white knob), but raise the button hit area to `min-h-11` and keep the track visual smaller inside it:

```tsx
"use client";

import { cn } from "@/lib/utils";

interface SwitchProps {
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  label: string;
  disabled?: boolean;
  className?: string;
}

export function Switch({ checked, onCheckedChange, label, disabled, className }: SwitchProps) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      disabled={disabled}
      onClick={() => onCheckedChange(!checked)}
      className={cn(
        "inline-flex min-h-11 shrink-0 items-center gap-2 rounded-lg px-1 text-xs font-semibold transition-colors",
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-500 focus-visible:ring-offset-1",
        checked ? "text-gray-900 dark:text-gray-100" : "text-gray-500 dark:text-gray-400",
        disabled && "cursor-not-allowed opacity-50",
        className
      )}
    >
      <span
        aria-hidden="true"
        className={cn(
          "relative inline-flex h-6 w-11 items-center rounded-full transition-colors duration-200",
          checked ? "bg-primary-500" : "bg-gray-300 dark:bg-slate-600"
        )}
      >
        <span
          aria-hidden="true"
          className={cn(
            "inline-block h-5 w-5 rounded-full bg-white shadow-md transition-transform duration-200",
            checked ? "translate-x-[22px]" : "translate-x-0.5"
          )}
        />
      </span>
      <span className="whitespace-nowrap">{label}</span>
    </button>
  );
}

export default Switch;
```

- [ ] **Step 2: Verify it compiles and lints**

Run: `cd frontend && npx tsc --noEmit && npm run lint`
Expected: both succeed with no new errors.

- [ ] **Step 3: Commit**

```bash
git add frontend/src/components/ui/Switch.tsx
git commit -m "feat(ui): add accessible Switch component"
```

---

### Task 3: Mother Stock table — Damaged, Amount and price switches

**Files:**
- Modify: `frontend/src/app/inventory/mother-stock/page.tsx`
- Modify: `frontend/src/i18n/translations.ts` (`inventory.mother_stock` in `en` around line 4465 and in `bn` around line 11698)

**Interfaces:**
- Consumes: `Switch` from Task 2; `mrp` / `dd_lifting_price` from Task 1.
- Produces: nothing shared with later tasks.

- [ ] **Step 1: Extend the payload type and add the price-basis state**

In `ProductStock`, after `total: number;` add:

```ts
  mrp?: number | null;
  dd_lifting_price?: number | null;
```

Above `export default function MotherStockPage()`, add:

```ts
// Amount is a derived, display-only figure: total quantity × the price basis the
// user picks above the table. MRP is the default.
type PriceBasis = "mrp" | "dd";
```

Inside the component, next to the other `useState` calls:

```ts
  const [priceBasis, setPriceBasis] = useState<PriceBasis>("mrp");
```

And next to `formatBDT` (module scope), keep formatting as is; add a component-scope helper after `totalQuantity`:

```ts
  const priceFor = (product: ProductStock) =>
    priceBasis === "mrp"
      ? product.mrp ?? 0
      : product.dd_lifting_price ?? 0;
```

- [ ] **Step 2: Rename the header and add the Amount header**

Replace the `<th>` that renders `{t("inventory.status.quarantine")}` with `{t("inventory.mother_stock.damaged")}`, and add a new `<th>` after the Total header, using the exact classes of the neighbouring Total header:

```tsx
                        <th className="border border-gray-200 px-2 py-2 text-right dark:border-slate-700">
                          {t("inventory.mother_stock.amount")}
                        </th>
```

- [ ] **Step 3: Add the Amount cell**

After the Total `<td>` inside the row map, add:

```tsx
                          <td className="border border-gray-200 px-2 py-1 text-right whitespace-nowrap dark:border-slate-700">
                            {`BDT ${formatBDT(product.total * priceFor(product))}`}
                          </td>
```

- [ ] **Step 4: Add the switch row above the table**

Directly before the bordered table wrapper (the `overflow-x-auto rounded-xl border ...` div), inside the table's `lg:col-span-*` column, with `mb-2` for spacing. That column's truthy branch currently returns the table wrapper as its only element, so wrap both the wrapper and this new row in a fragment (`<> ... </>`) to keep it rendered only when `summary?.by_product?.length` is non-zero:

```tsx
                <div className="mt-2 flex flex-col gap-1 rounded-xl border border-gray-200 px-2 py-1 sm:flex-row sm:items-center sm:justify-between dark:border-slate-700">
                  <div className="flex flex-wrap items-center gap-x-3">
                    <span className="text-[11px] font-semibold uppercase tracking-wide text-gray-500 dark:text-gray-400">
                      {t("inventory.mother_stock.price_basis_label")}
                    </span>
                    <Switch
                      checked={priceBasis === "mrp"}
                      onCheckedChange={() => setPriceBasis("mrp")}
                      label={t("inventory.mother_stock.price_basis_mrp")}
                    />
                    <Switch
                      checked={priceBasis === "dd"}
                      onCheckedChange={() => setPriceBasis("dd")}
                      label={t("inventory.mother_stock.price_basis_dd")}
                    />
                  </div>
                  <p className="text-[11px] text-gray-500 dark:text-gray-400">
                    {t("inventory.mother_stock.amount_note")}
                  </p>
                </div>
```

`onCheckedChange` ignores the incoming boolean on purpose: a switch can only turn its own basis on, never turn the current one off (mutually exclusive, never empty).

- [ ] **Step 5: Import the Switch**

Add to the page's imports:

```ts
import { Switch } from "@/components/ui/Switch";
```

- [ ] **Step 6: Add the i18n keys**

In `translations.en.inventory.mother_stock`, after `total_stock`, add:

```ts
        damaged: "Damaged",
        amount: "Amount",
        price_basis_label: "Amount price",
        price_basis_mrp: "MRP",
        price_basis_dd: "DD Lifting Price",
        amount_note: "Amount = total quantity × selected price.",
```

In `translations.bn.inventory.mother_stock`, in the same position, add:

```ts
        damaged: "নষ্ট",
        amount: "অ্যামাউন্ট",
        price_basis_label: "অ্যামাউন্টের মূল্য",
        price_basis_mrp: "MRP",
        price_basis_dd: "ডিডি লিফটিং প্রাইস",
        amount_note: "অ্যামাউন্ট = মোট পরিমাণ × নির্বাচিত মূল্য।",
```

- [ ] **Step 7: Update the page guide (both languages)**

In `translations.en.inventory.mother_stock.guide`, change the overview to mention damaged stock and add one feature entry after `f3`:

```ts
          overview: "See how much quantity sits in house stock, with an employee, in damaged (quarantine) stock, or sold, plus the money value of each product.",
```

```ts
            f4: { title: "Amount column", desc: "Total quantity × the selected price — pick MRP or DD lifting price with the switches above the table. MRP is selected by default." },
```

In the `bn` guide, mirror both changes:

```ts
          overview: "কত পরিমাণ হাউজ স্টকে, কর্মীর কাছে, নষ্ট (কোয়ারেন্টিন) স্টকে বা বিক্রীত আছে দেখুন, সাথে প্রতিটি পণ্যের টাকার মূল্যও।",
```

```ts
            f4: { title: "অ্যামাউন্ট কলাম", desc: "মোট পরিমাণ × নির্বাচিত মূল্য — টেবিলের উপরের সুইচ দিয়ে MRP বা ডিডি লিফটিং প্রাইস বেছে নিন। ডিফল্ট MRP।" },
```

- [ ] **Step 8: Verify lint and types**

Run: `cd frontend && npx tsc --noEmit && npm run lint`
Expected: both succeed with no new errors.

- [ ] **Step 9: Manual checklist (report the result)**

- `/inventory/mother-stock` at 375px, 768px and 1280px: no page-level horizontal scroll; the table scrolls inside its own container; both switches are reachable and at least 44px tall.
- Amount shows `BDT <total × MRP>` on load; switching to DD Lifting Price changes every row instantly with no network request; the checked switch cannot be turned off.
- `en` and `bn` both render the new headers, switch labels and note; the shared Quarantine column on other inventory screens is unchanged.

- [ ] **Step 10: Commit**

```bash
git add frontend/src/app/inventory/mother-stock/page.tsx frontend/src/i18n/translations.ts
git commit -m "feat(mother-stock): add amount column with mrp/dd price switch and rename quarantine to damaged"
```
