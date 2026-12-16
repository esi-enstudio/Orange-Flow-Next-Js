# Multi-Product Sale Entry Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `/sales/new` gains an explicit house selector, multiple product
lines for one employee, a compact per-line row (`Product | Quantity | Unit
price | Amount`), a sale-level payment row, and an auto-derived read-only
iTopUp returned amount.

**Architecture:** Frontend-only change to the existing client component.
Draft line state replaces the single `productId/quantity/unitPrice` state;
the payload sends `items[]`. House changes go through
`AuthContext.setSelectedHouse`, so all house-scoped data and the topbar
switcher stay consistent. No backend changes — the API already accepts up
to 50 items and derives totals/settlement server-side.

**Tech Stack:** Next.js App Router (client component), React state,
shadcn `EntitySelector`, existing `DateRangePicker` (not used here),
Tailwind, `react-hot-toast`, i18n `en` + `bn`.

**Spec:** `docs/superpowers/specs/2026-12-16-sales-new-multi-product-design.md`

## Global Constraints

- Frontend-only; no backend, schema, permission, or audit changes.
- No frontend test runner exists and none may be added.
- Verification per task: `cd frontend && npx tsc --noEmit` and
  `cd frontend && npx eslint src/app/sales/new/page.tsx` (0 errors).
- Every new user-visible string needs `en` and `bn` keys in
  `frontend/src/i18n/translations.ts` under `field_sales.common` /
  `field_sales.daily`.
- House isolation: every API call keeps `houseHeaders(houseId)`; the house
  list comes only from `user.houses` (accessible houses from `/auth/me`).
- Permissions unchanged: `field_sales.create` for new, `field_sales.edit`
  for edit; house selection is not a permission.
- Payment status stays sale-level; `itopup_returned = max(balance − sold, 0)`.
- Page root keeps `w-full min-w-0` with no `max-w-* mx-auto` and no outer
  padding; 44px minimum touch targets; no horizontal scroll at 375/768/1280.

## Review Focus

- Submitting with exactly one iTopUp amount and no product line (already
  valid today) must still submit `items: []` plus iTopUp values.
- Editing a sale with two or more lines must hydrate all lines and PATCH
  the full replacement `items[]` without dropping rows.
- Changing house in the middle of a half-filled form must clear stale
  employee/product/iTopUp selections and never post a line whose product
  belongs to the previous house.
- Duplicate product rows must be impossible from the UI, and quantity
  errors must attach to the specific line, not a global field.
- iTopUp returned must stay read-only and blank/0-safe when the balance is
  unknown (no view permission) or when sold is cleared.

---

### Task 1: Add bilingual copy for the new controls

**Files:**
- Modify: `frontend/src/i18n/translations.ts` (en `field_sales.common` /
  `field_sales.daily`, bn counterparts)

**Interfaces:**
- Produces keys used by Tasks 2–4: `field_sales.common.house`,
  `.select_house`, `.search_houses`, `.no_houses`, `.products_title`,
  `.add_product`, `.remove_product`, `.amount`, `.total_quantity`,
  `.itopup_auto_hint`, `.line_required`.

- [ ] **Step 1: Add the en keys** inside the existing `field_sales.common`
  object: `house: "House"`, `select_house: "Select house"`,
  `search_houses: "Search houses..."`, `no_houses: "No house available"`,
  `products_title: "Products"`, `add_product: "Add product"`,
  `remove_product: "Remove product"`, `amount: "Amount"`,
  `total_quantity: "Total quantity"`,
  `itopup_auto_hint: "Automatically set from the balance minus iTopUp sold."`,
  `line_required: "Add at least one product, or an iTopUp amount."`

- [ ] **Step 2: Add the identical bn keys** at the same positions in the
  bn `field_sales.common` object: `house: "হাউজ"`, `select_house: "হাউজ নির্বাচন করুন"`,
  `search_houses: "হাউজ খুঁজুন..."`, `no_houses: "কোনো হাউজ পাওয়া যায়নি"`,
  `products_title: "পণ্যসমূহ"`, `add_product: "পণ্য যোগ করুন"`,
  `remove_product: "পণ্য সরান"`, `amount: "টাকা"`,
  `total_quantity: "মোট পরিমাণ"`,
  `itopup_auto_hint: "ব্যালেন্স থেকে আইটপআপ বিক্রি বাদ দিয়ে স্বয়ংক্রিয়ভাবে সেট হয়।"`,
  `line_required: "অন্তত একটি পণ্য অথবা একটি আইটপআপ পরিমাণ দিন।"`

- [ ] **Step 3: Verify**

Run: `cd frontend && npx tsc --noEmit`
Expected: exit 0.

- [ ] **Step 4: Commit**

```bash
git add frontend/src/i18n/translations.ts
git commit -m "feat(i18n): add multi-product sale entry copy"
```

---

### Task 2: Replace single-product state with draft line state and house switching

**Files:**
- Modify: `frontend/src/app/sales/new/page.tsx` (state block, effects,
  submit handler)

**Interfaces:**
- Consumes: `useAuth().user.houses`, `useAuth().setSelectedHouse`,
  `useAuth().selectedHouse`.
- Produces:
  ```ts
  interface SaleLineDraft {
    key: string;        // crypto.randomUUID()
    product_id: string;
    quantity: string;
    unit_price: string;
  }
  const [lines, setLines] = useState<SaleLineDraft[]>([newLineDraft()]);
  const [pendingHouseId, setPendingHouseId] = useState<number | null>(null);
  const [lineErrors, setLineErrors] = useState<Record<string, Record<string, string>>>({});
  const totalQuantity: number;
  const totalAmount: number;
  ```

- [ ] **Step 1: Add the line helpers** above the component or in the
  component body:

  ```ts
  function newLineDraft(): SaleLineDraft {
    return { key: crypto.randomUUID(), product_id: "", quantity: "", unit_price: "" };
  }
  function lineAmount(line: SaleLineDraft): number {
    const qty = Number(line.quantity || 0);
    return Number.isInteger(qty) && qty > 0 ? qty * Number(line.unit_price || 0) : 0;
  }
  ```

- [ ] **Step 2: Replace `productId`, `quantity`, `unitPrice` state** with
  the `lines` state above and derive totals:

  ```ts
  const totalQuantity = lines.reduce((sum, line) => {
    const qty = Number(line.quantity || 0);
    return sum + (Number.isInteger(qty) && qty > 0 ? qty : 0);
  }, 0);
  const totalAmount = lines.reduce((sum, line) => sum + lineAmount(line), 0);
  ```

- [ ] **Step 3: Add house handlers**:

  ```ts
  const houses = [...(user?.houses ?? [])].sort((a, b) => a.name.localeCompare(b.name));
  const handleHouseChange = async (ids: (string | number)[]) => {
    const nextId = ids[0] != null ? Number(ids[0]) : null;
    if (!nextId || nextId === houseId || editingId) return;
    setPendingHouseId(nextId);
    try {
      await setSelectedHouse(nextId);
      setSaleType("");
      setEmployeeId("");
      setLines([newLineDraft()]);
      setFieldErrors({});
      setLineErrors({});
      setItopupSold("");
      setItopupReturned("");
      setHolderITopUp(null);
    } catch {
      toast.error(t("common.house_switcher_error"));
    } finally {
      setPendingHouseId(null);
    }
  };
  ```

  `user` and `setSelectedHouse` come from `useAuth()`.

- [ ] **Step 4: Hydrate edit mode into lines** — replace the single
  `line = sale.lines?.[0]` block with:

  ```ts
  const saleLines = sale.lines?.length
    ? sale.lines.map((line) => ({
        key: crypto.randomUUID(),
        product_id: String(line.product_id),
        quantity: String(line.quantity),
        unit_price: String(line.unit_price),
      }))
    : [newLineDraft()];
  setLines(saleLines);
  ```

- [ ] **Step 5: Update submit validation and payload** — build `items[]`
  from the filled lines, validate each line separately, and send:

  ```ts
  const filledLines = lines.filter((line) => line.product_id);
  filledLines.forEach((line) => {
    const qty = Number(line.quantity);
    if (!Number.isInteger(qty) || qty <= 0) {
      lineErrors[line.key] = { quantity: t("inventory.common.invalid_quantity") };
    }
  });
  const payloadItems = filledLines.map((line) => ({
    product_id: Number(line.product_id),
    quantity: Number(line.quantity),
    unit_price: Number(line.unit_price || 0),
  }));
  ```

  The product/iTopUp requirement becomes: at least one filled line, or an
  iTopUp amount. Keep `payment_status`, `paid_amount`, `itopup_sold`,
  `itopup_returned`, `submit` sale-level.

- [ ] **Step 6: Verify**

Run: `cd frontend && npx tsc --noEmit`
Expected: exit 0 (UI JSX still referencing old state may fail — complete
Task 3 before committing if so).

---

### Task 3: Build the multi-line UI, summary row, and read-only iTopUp returned

**Files:**
- Modify: `frontend/src/app/sales/new/page.tsx` (form JSX, iTopUp section)

**Interfaces:**
- Consumes: `lines`, `lineErrors`, `totalQuantity`, `totalAmount`,
  `handleHouseChange`, helpers from Task 2.
- Produces: line row grid `Product | Quantity | Unit price | Amount |
  Remove`, add/remove handlers, derived returned value.

- [ ] **Step 1: Add house + business date row** at the top of the form
  grid. House uses `EntitySelector single` with
  `items={houses.map((house) => ({ id: house.id, label: house.name, sublabel: house.code }))}`,
  `selectedIds={houseId ? [houseId] : []}`,
  `onChange={handleHouseChange}`, placeholder
  `t("field_sales.common.select_house")`,
  search/empty/areas from Task 1, `disabled={Boolean(editingId) || pendingHouseId !== null || loading || saving}`,
  and no select-all.

- [ ] **Step 2: Replace the single product/quantity/price fields with a
  products section**:

  ```tsx
  <section className="md:col-span-2 ...">
    <div className="flex items-center justify-between gap-2">
      <h2 className="text-sm font-bold">{t("field_sales.common.products_title")}</h2>
      <button type="button" onClick={addLine} disabled={saving} className="...min-h-11 cursor-pointer">
        <Plus className="size-4" /> {t("field_sales.common.add_product")}
      </button>
    </div>
    {/* Line-item table inside a contained horizontal scroller (the project's
        pattern from inventory/issues/new), columns:
        Product | Quantity | Unit price | Amount | Remove */}
    <div className="overflow-x-auto">
      <table className="w-full min-w-[640px] border-collapse text-sm">
        {/* thead: Product, Quantity, Unit price, Amount, sr-only actions */}
        {/* tbody: one <tr> per line — EntitySelector (hideLabel, portal) with the
            products picked by other lines removed, quantity and unit price
            number inputs, read-only amount cell, remove icon button disabled
            when lines.length === 1 */}
      </table>
    </div>
  </section>
  </section>
  ```

  Selecting a product sets `unit_price` to the product MRP when present.
  Line errors render under that line's field from `lineErrors[line.key]`.

- [ ] **Step 3: Add the sale-level summary row** (one row, wraps on
  mobile): Total quantity (`totalQuantity`), Total amount
  (`totalAmount.toFixed(2)`), Payment status (`EntitySelector single`,
  values `cash|due|partial|other`, label
  `t("field_sales.common.payment_status")`), Paid amount (number input).
  Disable payment/paid while `saving`.

- [ ] **Step 4: Make returned read-only and derived**:

  ```ts
  const derivedItopupReturned =
    holderITopUp == null ? "" : Math.max(holderITopUp - Number(itopupSold || 0), 0).toFixed(2);
  ```

  The returned input renders `value={derivedItopupReturned}`,
  `readOnly`, `aria-readonly="true"`, `tabIndex={-1}`, muted background,
  `cursor-not-allowed`, and the `itopup_auto_hint` caption. Submit sends
  `itopup_returned: Number(derivedItopupReturned || 0)`.
  Clear `holderITopUp`/sold when employee changes.

- [ ] **Step 5: Update skeleton** to a house/date/type/employee row plus
  two product-line row shapes and the summary row, so the loading layout
  matches the final form.

- [ ] **Step 6: Verify**

Run: `cd frontend && npx tsc --noEmit && npx eslint src/app/sales/new/page.tsx`
Expected: exit 0, no errors.

- [ ] **Step 7: Commit**

```bash
git add frontend/src/app/sales/new/page.tsx
git commit -m "feat(sales): support multiple product lines and house selection"
```

---

### Task 4: Final verification and responsive checklist

**Files:**
- No new files.

- [ ] **Step 1: Run the full frontend checks**

```bash
cd frontend && npm run lint
cd frontend && npx tsc --noEmit
```

Expected: 0 errors; warnings must be pre-existing only.

- [ ] **Step 2: Manual checklist at 375 / 768 / 1280**
- [ ] House field, item rows, summary row and iTopUp section have no
      horizontal scroll.
- [ ] New/Edit both hydrate correctly; edit keeps the house field disabled.
- [ ] Adding 3 products shows 3 rows, correct per-line amount and total.
- [ ] Duplicate product cannot be selected twice.
- [ ] iTopUp sold updates returned instantly; returned input cannot be
      typed into; sold above balance shows the field error.
- [ ] Submit sends one sale with all `items[]`; list page shows the total
      and lines in the detail modal.
- [ ] Save draft and submit both work with iTopUp-only sales.
- [ ] Both `en` and `bn` render every new label; no hardcoded copy.

- [ ] **Step 3: Commit any fixes**

```bash
git add -A frontend/src/app/sales/new/page.tsx frontend/src/i18n/translations.ts
git commit -m "fix(sales): polish multi-product entry layout"
```

---

## Implementation status (2026-12-16)

Implemented inline in the same session. Verification actually run:
`cd frontend && npx tsc --noEmit` (exit 0) and `cd frontend && npm run lint`
(0 errors, 272 pre-existing warnings). Manual 375/768/1280 pass still
pending a browser check.

Where the shipped code differs from the steps above:

- The products section is a real line-item `<table>` inside an
  `overflow-x-auto` wrapper with `min-w-[640px]` — the same pattern as
  `frontend/src/app/inventory/issues/new/page.tsx` — instead of per-line
  grid cards. Contained scrolling is the documented exception in
  `docs/agents/responsive.md`; the document itself never scrolls sideways.
- Business date uses the shared `DatePicker` instead of a native
  `<input type="date">`.
- Payment status uses `EntitySelector` (single) instead of a native
  `<select>`, per the mandated primitive rule.
- `itopup_returned` derives `max(balance - sold, 0)` **only when an iTopUp
  sold amount is entered**. Deriving it unconditionally would have settled
  the holder's entire balance back to the mother SIM on every product-only
  sale.
- `items` is omitted from the PATCH when no line is filled, because
  `SaleUpdate.items` has `min_length=1`. Editing a sale that already has
  lines therefore requires keeping at least one line
  (`line_required_edit`).
- iTopUp fields are omitted from the payload entirely when the user lacks
  `itopup_balance.create`, so an unrelated edit cannot zero a value they
  cannot see.
- Edit hydration is guarded by a ref so switching language mid-form no
  longer wipes the entered lines.

## Addendum (2026-12-16): per-line payment status

User revision after the first pass: the subtotal card was removed, a Total row
was added to the products table, and payment status moved from sale-level into
every product row.

Decisions confirmed with the user:

- Status only per line; no per-line paid amount. `paid_amount` stays the
  sale-level collected cash.
- The sale-level payment status field is removed from the form. The DB column
  stays as a derived summary.

Implementation:

- `sale_lines.payment_status` (`String(20)`, non-null, server default `cash`)
  via `alembic/versions/2026_12_16_sale_line_payment_status.py`.
- `SaleItem.payment_status` (default `cash`) and `_write_lines` persist it.
- `_derive_payment_status` rolls the lines up into the sale-level status: one
  status keeps it; cash/due/partial mix → `partial`; any `other` → `other`.
  `create_sale` and `update_sale` both use the derived value, so a payload
  cannot override the lines.
- `_sale_out` returns `payment_status` on every line.
- `/sales/new`: Payment column in the line-item table (EntitySelector single,
  `hideLabel`, `portal`), sale-level selector removed, Paid amount kept below
  the table, skeleton updated.
- `/sales`: the detail modal shows each line's payment status.

Verification run this pass:

- `cd backend && python3 -m pytest -q tests/test_field_sales.py tests/test_field_sales_api.py`
  → 21 passed.
- `cd frontend && npx tsc --noEmit` → exit 0.
- `cd frontend && npx eslint src/app/sales/new/page.tsx src/app/sales/page.tsx`
  → clean.
- Full `python3 -m pytest -q` cannot complete in this environment: `openpyxl`,
  `pandas` and `alembic` are missing from the interpreter that has `pytest`
  (collection errors in report/live-c2c/boot-migration modules, all
  pre-existing and unrelated to field sales).

## Addendum 2 (2026-12-16): product picker is employee-scoped

The product picker must only offer products the selected employee can still
sell.

- `GET /api/v1/sales/products?employee_id=` now returns only products with a
  positive free quantity for that employee (`StockBalance` balance minus
  quantities reserved by `submitted` sales), plus `available_quantity`.
- The employee is resolved house-scoped (`get_active_employee`), so a foreign
  or inactive employee is a 404; field users are scoped to their own profile.
- Without `employee_id` the endpoint keeps returning the full active catalog
  (kept for other callers).
- `/sales/new` fetches the list per selected employee, shows `Available: N`
  in the selector sublabel, caps the quantity input at the free quantity and
  blocks over-quantity client-side before the backend 409.
- Changing employee or employee type resets the product lines, because stock
  belongs to one employee.
- Edit mode keeps a line visible if its product is no longer sellable, so
  opening a draft never silently drops data.
- i18n: `select_employee_first`, `available_quantity`, `insufficient_stock`
  (en + bn).

Verification this pass: `python3 -m pytest -q tests/test_field_sales.py
tests/test_field_sales_api.py` → 22 passed; `npx tsc --noEmit` clean;
`npx eslint src/app/sales/new/page.tsx src/i18n/translations.ts` clean.

## Addendum 3 (2026-12-16): lifting price, iTopUp flow and derived paid amount

User revision:

- Below the products table the fields now read in business order: iTopUp sold →
  current balance (under the sold field) → Returned to mother SIM → Paid amount.
  The separate iTopUp card was removed; nothing is duplicated.
- Every product line is priced at the **retailer lifting price**
  (`products.ret_lifting_price`), never MRP, in the UI and in the API.
- Paid amount is derived, not typed:
  `products total + (iTopUp sold − 2.75%)`.
  The service charge rate is served by `GET /api/v1/sales/settings` so the form
  never hardcodes it.

Backend:

- `app/constants/field_sales.py` owns `ITOPUP_SERVICE_CHARGE_RATE = 0.0275`.
- `_line_prices` / `_line_unit_price`: `_write_lines` and `_totals` take the
  product's `ret_lifting_price` when it is above zero, else keep the submitted
  price (products imported before lifting prices existed). The client therefore
  cannot choose a price.
- `_itopup_net` + `_collectable_total`: `paid_amount` may reach
  `products total + iTopUp net`, and 400s above it. Cash with no explicit
  `paid_amount` still defaults to the full collectable total; due stays 0.
- `GET /api/v1/sales/products` returns `ret_lifting_price` on every row;
  `GET /api/v1/sales/settings` exposes the service-charge rate.

Frontend (`/sales/new`):

- Unit price input is read-only, filled from the product's retailer lifting
  price (MRP only as a last resort when a product has no lifting price), and
  hydration re-prices existing drafts once the catalog loads.
- Paid amount input is read-only and shows
  `totalAmount + itopupSold × (1 − rate)`; the payload sends that value.
- i18n: `paid_amount_hint` (en + bn).

Verification this pass:

- `cd backend && python3 -m pytest -q tests/test_field_sales.py tests/test_field_sales_api.py`
  → 27 passed.
- `cd frontend && npx tsc --noEmit` → exit 0.
- `cd frontend && npx eslint src/app/sales/new/page.tsx src/i18n/translations.ts`
  → clean.
