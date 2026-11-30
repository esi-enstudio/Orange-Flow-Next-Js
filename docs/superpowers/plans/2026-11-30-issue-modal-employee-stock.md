# Issue Stock Modal — Employee Current Stock Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Show the selected employee's current product-wise stock (qty + amount) and a per-product serial list inside the `/inventory/issues` "Issue stock" modal, and remove the "(in hand)" text from the employee dropdown.

**Architecture:** Frontend-only. A new read-only `EmployeeStockPanel` component fetches `GET /v1/inventory/summary?employee_id=` for product balances, `GET /v1/inventory/products` for MRP, and `GET /v1/inventory/serials?employee_id=&product_id=` for the drill-down. It is mounted below the employee selector in the existing modal and cleared whenever employee or house changes. No backend change.

**Tech Stack:** Next.js App Router (client component), React hooks, TypeScript, axios via `@/lib/api`, Tailwind CSS, `EntitySelector`, `useLanguage().t()`, `houseHeaders`.

**Spec:** `docs/superpowers/specs/2026-11-30-issue-modal-employee-stock-design.md`

## Global Constraints

- Every API call carries `X-House-ID` from the **modal's** `formHouseId`, never from the page filter (`houseHeaders(Number(formHouseId))`).
- Page requires `inventory.view`; the modal requires `inventory.issue`. No new permission key, no `permissions.json` change.
- No database model, no migration, no activity-log entry — this is a read-only view.
- All user-visible strings come from `useLanguage().t()` and must exist under both `translations.en.inventory.issues` and `translations.bn.inventory.issues`.
- Use `EntitySelector` for selects; never hand-build a select or date control.
- Loading uses content-aware `animate-pulse` skeletons; empty/error states are translated and distinct from loading.
- Frontend has **no test runner** and one must not be installed (AGENTS.md). Verification gates are `npm run lint`, `npx tsc --noEmit`, and the manual checklist in Task 4.

## Review Focus

| Input / condition | Expected behavior | Pinned in |
|---|---|---|
| Employee changed while a serial list is expanded | Panel and serial list reset to the new employee; no stale serials remain | Task 3, step 3 |
| House changed while an employee is selected | Employee, products, stock panel and serials clear; new requests use the new house header | Task 3, step 4 |
| Selected employee holds no stock | Translated empty state, not an endless skeleton | Task 2, step 3 + Task 4 |
| Product has more than 20 serials | "Load more" appears only while `pagination.has_next` is true and appends the next page | Task 2, step 5 |
| Language toggled to বাংলা | No dotted key path visible; `<html lang>` becomes `bn` | Task 4, step 2 |
| 375px viewport | No horizontal scroll; qty/amount rows stack and touch targets remain ≥44px | Task 4, step 3 |

---

### Task 1: Bilingual copy for the stock panel

**Files:**
- Modify: `frontend/src/i18n/translations.ts:5678-5722` (`en.inventory.issues`)
- Modify: `frontend/src/i18n/translations.ts:13814-13858` (`bn.inventory.issues`)

**Interfaces:**
- Consumes: nothing.
- Produces: keys `inventory.issues.employee_stock_*` and removal of `held_badge` from both languages.

- [x] **Step 1: Add English keys**

Insert directly after `held_badge` in `en.inventory.issues`, then delete the `held_badge` line:

```ts
employee_stock_title: "Current stock",
employee_stock_desc: "Stock currently held by the selected employee in this house.",
employee_stock_empty: "This employee is not holding any stock in this house.",
employee_stock_error: "Could not load employee stock.",
employee_stock_retry: "Retry",
employee_stock_product: "Product",
employee_stock_qty: "Qty",
employee_stock_amount: "Amount (Tk)",
employee_stock_total: "Total",
employee_stock_serials_title: "Serials for {product}",
employee_stock_serials_empty: "No serials found for this product.",
employee_stock_serials_loading: "Loading serials...",
employee_stock_serials_error: "Could not load serials.",
employee_stock_load_more: "Load more",
```

- [x] **Step 2: Add matching Bengali keys**

Insert at the same position in `bn.inventory.issues`, then delete its `held_badge` line:

```ts
employee_stock_title: "বর্তমান স্টক",
employee_stock_desc: "নির্বাচিত কর্মচারীর এই হাউসে বর্তমানে থাকা স্টক।",
employee_stock_empty: "এই কর্মচারীর এই হাউসে কোনো স্টক নেই।",
employee_stock_error: "কর্মচারীর স্টক লোড করা যায়নি।",
employee_stock_retry: "আবার চেষ্টা করুন",
employee_stock_product: "পণ্য",
employee_stock_qty: "পরিমাণ",
employee_stock_amount: "অর্থমূল্য (টাকা)",
employee_stock_total: "মোট",
employee_stock_serials_title: "{product} এর সিরিয়াল",
employee_stock_serials_empty: "এই পণ্যের কোনো সিরিয়াল পাওয়া যায়নি।",
employee_stock_serials_loading: "সিরিয়াল লোড হচ্ছে...",
employee_stock_serials_error: "সিরিয়াল লোড করা যায়নি।",
employee_stock_load_more: "আরও দেখুন",
```

- [x] **Step 3: Verify no dead key remains**

Run: `cd frontend && grep -rn "held_badge" src/ || true`
Expected: no output (the only usage is removed in Task 3).

---

### Task 2: Employee stock panel component

**Files:**
- Create: `frontend/src/components/inventory/EmployeeStockPanel.tsx`

**Interfaces:**
- Consumes: `axios` from `@/lib/api`, `houseHeaders` from `@/components/inventory/helpers`, `useLanguage` from `@/i18n/useLanguage`, translation keys from Task 1.
- Produces: `export default function EmployeeStockPanel(props: EmployeeStockPanelProps)` where:

```ts
export interface EmployeeStockPanelProps {
  houseId: number | null;
  employeeId: number | null;
  employeeName?: string | null;
}

interface EmployeeStockLine {
  product_id: number;
  product_name: string;
  product_code: string | null;
  category: string | null;
  qty: number;
  amount: number | null;
}

interface SerialsPagination {
  has_next: boolean;
}
```

Behavior contract: when `houseId` or `employeeId` is null, render nothing. Otherwise fetch summary + products in parallel, render qty/amount rows plus a total row, and on row click fetch/display serials with `per_page=20` and append pages on "Load more". Any in-flight request from a previous prop pair must be ignored.

- [x] **Step 1: Create the component with props, state and fetch effects**

Implement `EmployeeStockPanelProps` and `EmployeeStockLine` exactly as declared above. Internal state: `lines: EmployeeStockLine[] | null`, `loading: boolean`, `error: boolean`, `expandedProductId: number | null`, `serials: { serial_number: string }[]`, `serialsPage: number`, `serialsPagination: SerialsPagination | null`, `serialsLoading: boolean`, `serialsError: boolean`. Error flags are booleans so translated text is produced at render and follows language changes. Use a `cancelled` flag in each effect cleanup so stale responses from a former employee/house are discarded.

- [x] **Step 2: Fetch the product-wise summary**

`axios.get("/v1/inventory/summary", { params: { employee_id: employeeId }, headers: houseHeaders(houseId) })` → `res.data.data.by_product`. For each row, `qty = row.total` (in-hand = assigned + returned for an employee-scoped summary) and `amount = qty * mrp` when MRP is known, otherwise `null`. Read `mrp` from `GET /v1/inventory/products` with the same house headers (no `in_stock_only` param — products held by an employee may be out of stock in the house); if a summary product is missing there, try the existing `GET /products` catalog for a fallback MRP. On denial, leave the amount `null` for a translated `N/A` row. Sort rows by `product_name`. Set `lines`, then `loading = false`; on failure set `error = true` and `lines = []`. Retry button re-runs the fetch.

- [x] **Step 3: Render the summary with skeleton, empty and error states**

Header: `t("inventory.issues.employee_stock_title")` with optional `employeeName`, plus `t("inventory.issues.employee_stock_desc")`. Three states before content: skeleton (`animate-pulse`, three rows), translated error with retry, translated empty. Column headers use `employee_stock_product` / `employee_stock_qty` / `employee_stock_amount`. Format numbers with `toLocaleString()`; never concatenate a hardcoded currency string in JSX. Footer row uses `employee_stock_total`, or `employee_stock_total_partial` when any amount is unknown, with summed qty and known amount. Use a responsive grid (`grid-cols-1 sm:grid-cols-[1fr_auto_auto]`) so it stacks at 375px.

- [x] **Step 4: Fetch and render the serial drill-down**

On row click, toggle `expandedProductId`; when non-null, call `axios.get("/v1/inventory/serials", { params: { employee_id: employeeId, product_id: expandedProductId, page: serialsPage, per_page: 20 }, headers: houseHeaders(houseId) })`. Show `employee_stock_serials_loading` while loading, `employee_stock_serials_empty` for an empty page, `employee_stock_serials_error` on failure, otherwise `res.data.data` serial numbers in a scrollable list under `employee_stock_serials_title` with `{ product }`. Reset `serialsPage` to 1 and clear serials whenever `expandedProductId` changes.

- [x] **Step 5: Add "load more"**

When `serialsPagination?.has_next` is true, render a `min-h-11` button labeled `employee_stock_load_more`; clicking it sets `serialsPage + 1` and appends the next page to `serials` (deduplicate by `serial_number`).

- [x] **Step 6: Verify the component compiles**

Run: `cd frontend && npx tsc --noEmit`
Expected: no errors. (The component is not yet mounted; lint runs in Task 4.)

---

### Task 3: Mount panel in the issue modal and remove the in-hand badge

**Files:**
- Modify: `frontend/src/app/inventory/issues/page.tsx:302-317` (`employeeItems`), `:173-186` (form state), `:374-409` (`resetForm` / `changeFormHouse`), `:1093-1125` (employee selector + new panel)

**Interfaces:**
- Consumes: `EmployeeStockPanel` default export and `EmployeeStockPanelProps` from Task 2.
- Produces: no exported API; modal state now carries `selectedEmployeeName`.

- [x] **Step 1: Import the panel and remove the badge**

Add `import EmployeeStockPanel from "@/components/inventory/EmployeeStockPanel";`. In `employeeItems`, delete the `t("inventory.issues.held_badge", ...)` entry from the `sublabel` array so only DMS code and employee number remain.

- [x] **Step 2: Track the selected employee name**

Add state `const [selectedEmployeeName, setSelectedEmployeeName] = useState<string | null>(null);`. In the employee `EntitySelector` `onChange`, set it to `formEmployees.find((e) => String(e.id) === String(ids[0]))?.employee_name ?? null` when an id is selected, else `null`.

- [x] **Step 3: Clear the panel when the employee changes**

In the same `onChange`, clear `selectedEmployeeName` before assigning the new value. The panel unmounts for one render because `form.employee_id` is empty at that moment, which guarantees the previous employee's serial list cannot survive the change.

- [x] **Step 4: Clear the panel on house change and form reset**

In `resetForm`, set `selectedEmployeeName` to `null`. In `changeFormHouse`, also set it to `null` (the existing code already clears `form.employee_id`, `formEmployees` and `formProducts`).

- [x] **Step 5: Mount the panel below the employee field**

Immediately after the employee `EntitySelector` `<div>` in the modal grid, add a full-width wrapper:

```tsx
<div className="md:col-span-2">
  {form.employee_id && formHouseId ? (
    <EmployeeStockPanel
      houseId={Number(formHouseId)}
      employeeId={Number(form.employee_id)}
      employeeName={selectedEmployeeName}
    />
  ) : null}
</div>
```

Do not change the issue product selector or the submit payload.

- [x] **Step 6: Verify the wired page compiles and lints**

Run: `cd frontend && npx tsc --noEmit && npm run lint`
Expected: both exit 0, no warnings introduced by this change.

---

### Task 4: Final verification and checklist

**Files:** none (verification only).

- [x] **Step 1: Run both frontend gates** — `npm run lint` exit 0: `✖ 279 problems (0 errors, 279 warnings)` (pre-existing warnings only); `npx tsc --noEmit` exit 0 with no output.

Run: `cd frontend && npm run lint && npx tsc --noEmit`
Expected: both pass. Report the exact output.

- [ ] **Step 2: Locale check** — not executed: no dev server or backend session was available. Static parity check passed: all 16 `employee_stock_*` keys exist in both `en` and `bn`; error strings are translated at render, so en↔bn switching updates them.

Toggle `LanguageSwitcher` on `/inventory/issues`, open the modal, select an employee and a product row. Confirm no `inventory.issues.*` key path renders, all new strings switch between en/bn, and `<html lang>` flips between `en` and `bn`.

- [ ] **Step 3: Responsive check** — not executed: no dev server was available. Static check passed: three stacked `grid-cols-1 sm:grid-cols-*` rows and three `min-h-11` touch targets.

At 375px, 768px and 1280px, open the modal and confirm: no horizontal scroll, summary columns stack on mobile, "Load more" and row buttons are ≥44px tall, and the panel scrolls inside the modal without pushing the submit button off-screen.

- [ ] **Step 4: House/permission sanity check** — not executed in browser. Static check passed: all three inventory requests use `houseHeaders(houseId)`; the catalog fallback carries the same headers; the page/modal keep their existing `inventory.view` / `inventory.issue` gates.

Confirm every new request sends the modal house header (Network tab) and that a user without `inventory.issue` cannot open the modal (the "New issue" button remains hidden).

## Project Module Checklist (from AGENTS.md)

| Requirement | Status |
|---|---|
| DB model + `house_id` + index | N/A — no new model; reads existing `serial_units` / `products` |
| `permissions.json` | N/A — reuses `inventory.view` / `inventory.issue` |
| Audit log entry | N/A — read-only UI |
| i18n `en` + `bn` keys | Task 1 + review remediation — 16 keys, both languages |
| `navItems` / `DynamicPageTitle` | N/A — existing route, no new page |
| `MODULE_LEAF_ROUTES` / `PATH_TO_MODULE` / `LEAF_TO_API_PREFIXES` | N/A — no new route or module key |
| Content-aware skeleton | Task 2, step 3 |
| 375 / 768 / 1280 responsive checks | Not executed — no dev server; static touch-target/grid checks only |

## Commit Strategy

One commit per task, with messages: `feat: localize employee stock panel`, `feat: add employee stock panel to issue modal`, `feat: show employee stock in issue modal`. If execution is inline, squash into a single `feat: show employee current stock in issue modal` commit.

## Review remediation

- Error state stores booleans; translated strings are produced in render so a
  language switch updates visible errors (review finding 1).
- `GET /products` catalog is used only when `/v1/inventory/products` lacks MRP
  for a summary product; on denial the row shows a translated `N/A` and the
  footer says total of known amounts (review finding 2). No backend change.
- Browser locale/responsive/permission checks remain unexecuted and are recorded
  as such above rather than claimed complete (review finding 3).

