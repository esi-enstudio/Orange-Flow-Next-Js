# Dedicated Stock Issue Page Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [x]`) syntax for tracking.

**Goal:** Replace the `New Issue` modal with a dedicated `/inventory/issues/new` page that selects house, employee and date, shows each product's available quantity, and shows line and grand totals at MRP.

**Architecture:** The new page is a client component that reuses the existing inventory endpoints and `EntitySelector`. It keeps a local draft of product lines, validates on the client, and posts the existing `IssueCreate` payload with an idempotency key. The list page keeps its detail modal; only the create modal is removed and its button links to the new route.

**Tech Stack:** Next.js App Router, React, TypeScript, Tailwind CSS, `EntitySelector`, existing `axios` helper and i18n store.

**Spec:** `docs/superpowers/specs/2026-12-06-inventory-issue-create-page-design.md`

## Global Constraints

- No backend, API, model or migration change.
- No new permission key. The page requires `inventory.issue`; the list keeps `inventory.view`.
- Every request that touches stock uses the chosen house through `houseHeaders(houseId)`.
- Amount is `quantity x Product.mrp`, display-only. It is never sent to or stored by the API.
- All new user-visible copy gets both `en` and `bn` keys under `inventory.issues`.
- Use `EntitySelector` for house, employee and product selection. Do not hand-build a select.
- The frontend has no test runner. Do not add one. Verification is `npm run lint`, `npx tsc --noEmit`, and the manual responsive/locale checklist.
- Touch targets are at least 44x44 (`min-h-11 min-w-11`), typing inputs use `cursor-text`, controls use `cursor-pointer`.
- Work on `main`; do not create a worktree or feature branch.

## Review Focus

- Direct visit to `/inventory/issues/new` without `inventory.issue` must render `AccessDenied`, never a usable form.
- Switching house after choosing an employee or products must clear that stale state so no cross-house value survives.
- A quantity above the current available stock (stock changed after load) must surface the backend `409` message and must not show a success toast.
- Double click or retry must not create two vouchers; the idempotency key handles it.
- A product with a zero or missing MRP must show a translated "MRP not set" hint instead of pretending the value is known.
- Switching en/bn while an error is visible must update the error text and browser title without a reload.

---

### Task 1: Translation keys and route title

**Files:**
- Modify: `frontend/src/i18n/translations.ts` (the `inventory.issues` object in the `en` block, around line 5667, and in the `bn` block, around line 13828)
- Modify: `frontend/src/components/layout/DynamicPageTitle.tsx` (`ROUTE_TITLE_MAP`)

**Interfaces:**
- Consumes: nothing.
- Produces: these `inventory.issues.*` keys for Task 2: `new_page_title`, `new_page_description`, `details_title`, `add_product`, `available_short`, `unit_price`, `line_amount`, `summary_title`, `total_quantity`, `total_amount`, `amount_note`, `back_to_issues`, `required_date`, `mrp_not_set`.

- [x] **Step 1: Add the `en` keys**

Inside `inventory.issues`, immediately after `create_desc`, add:

```ts
new_page_title: "New Stock Issue",
new_page_description: "Issue available house stock to an employee, then review quantities and amount before posting.",
details_title: "Issue details",
add_product: "Add product",
available_short: "Available",
unit_price: "MRP",
line_amount: "Line amount",
summary_title: "Issue summary",
total_quantity: "Total quantity",
total_amount: "Total amount",
amount_note: "Amount is calculated at MRP for reference only; it is not stored on the issue voucher.",
back_to_issues: "Back to issues",
required_date: "Select the business date.",
mrp_not_set: "MRP not set",
```

- [x] **Step 2: Add the matching `bn` keys**

Inside the Bangla `inventory.issues`, immediately after `create_desc`, add:

```ts
new_page_title: "নতুন স্টক ইস্যু",
new_page_description: "কর্মীকে হাউজের উপলব্ধ স্টক ইস্যু করুন, তারপর পোস্ট করার আগে পরিমাণ ও অ্যামাউন্ট যাচাই করুন।",
details_title: "ইস্যুর বিবরণ",
add_product: "পণ্য যোগ করুন",
available_short: "উপলব্ধ",
unit_price: "MRP",
line_amount: "লাইন অ্যামাউন্ট",
summary_title: "ইস্যু সারসংক্ষেপ",
total_quantity: "মোট পরিমাণ",
total_amount: "মোট অ্যামাউন্ট",
amount_note: "অ্যামাউন্ট শুধু রেফারেন্সের জন্য MRP দিয়ে হিসাব হয়; এটি ইস্যু ভাউচারে সংরক্ষণ হয় না।",
back_to_issues: "ইস্যু তালিকায় ফিরুন",
required_date: "ব্যবসায়িক তারিখ নির্বাচন করুন।",
mrp_not_set: "MRP নির্ধারিত নেই",
```

- [x] **Step 3: Register the browser title**

In `DynamicPageTitle.tsx` `ROUTE_TITLE_MAP`, add:

```ts
"/inventory/issues/new": { en: "New Stock Issue", bn: "নতুন স্টক ইস্যু" },
```

- [x] **Step 4: Verify**

Run: `cd frontend && npm run lint`
Expected: no new errors.

Run: `cd frontend && npx tsc --noEmit`
Expected: exit 0.

- [x] **Step 5: Commit**

```bash
git add frontend/src/i18n/translations.ts frontend/src/components/layout/DynamicPageTitle.tsx
git commit -m "feat(inventory): add issue page copy and title"
```

### Task 2: Dedicated issue creation page

**Files:**
- Create: `frontend/src/app/inventory/issues/new/page.tsx`

**Interfaces:**
- Consumes: the Task 1 keys; `EntitySelector`; `AccessDenied`; `PageGuideModal`; `apiError`, `houseHeaders` from `@/components/inventory/helpers`; `useAuth` (`hasPermission`, `selectedHouse`, `user`); `useRouter` from `next/navigation`; existing endpoints listed below.
- Produces: the route `/inventory/issues/new` used by Task 3.

Endpoint contracts used by this page:

- `GET /houses/accessible` returns `Array<{ id: number; name: string; code: string; display_name?: string }>`.
- `GET /v1/inventory/employees` with `X-House-ID` returns `{ data: Array<{ id: number; employee_name?: string | null; dms_code?: string | null; employee_type?: string | null; itop_number?: string | null; pool_number?: string | null }> }`.
- `GET /v1/inventory/products?in_stock_only=true` with `X-House-ID` returns `{ data: Array<{ id: number; product_code?: string | null; product_name: string; category: string; available_qty?: number; mrp?: number | null }> }`.
- `POST /v1/inventory/issues` with `X-House-ID` accepts `{ employee_id: number; business_date: string; notes?: string | null; lines: Array<{ product_id: number; quantity: number }>; idempotency_key: string }` and returns `{ data: { id: number } }`.

Local types:

```ts
type HouseOption = { id: number; name: string; code: string; display_name?: string };
type EmployeeOption = { id: number; employee_name?: string | null; dms_code?: string | null; employee_type?: string | null; itop_number?: string | null; pool_number?: string | null };
type ProductOption = { id: number; product_code?: string | null; product_name: string; category: string; available_qty?: number; mrp?: number | null };
type DraftLine = { product: ProductOption; quantity: string };
type FieldErrors = Record<string, string>;
```

Helpers:

```ts
const TODAY = new Date().toISOString().slice(0, 10);
function formatAmount(value: number): string {
  return value.toLocaleString(undefined, { maximumFractionDigits: 2 });
}
function createIdempotencyKey(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) return crypto.randomUUID();
  return `issue-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}
```

- [x] **Step 1: Create the component and base state**

Create the client component `NewStockIssuePage`. Import `useEffect`, `useMemo` and `useState` from React; `Link` and `useRouter` from Next; `ArrowLeft`, `Loader2`, `PackagePlus`, `Trash2` from `lucide-react`; and `toast`. State:

```ts
const { t } = useLanguage();
const { hasPermission, selectedHouse, user } = useAuth();
const [houses, setHouses] = useState<HouseOption[]>([]);
const [houseId, setHouseId] = useState("");
const [employees, setEmployees] = useState<EmployeeOption[]>([]);
const [products, setProducts] = useState<ProductOption[]>([]);
const [formLoading, setFormLoading] = useState(false);
const [loading, setLoading] = useState(true);
const [employeeId, setEmployeeId] = useState("");
const [businessDate, setBusinessDate] = useState(TODAY);
const [notes, setNotes] = useState("");
const [lines, setLines] = useState<DraftLine[]>([]);
const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
const [formError, setFormError] = useState<string | null>(null);
const [saving, setSaving] = useState(false);
const [idempotencyKey, setIdempotencyKey] = useState("");
```

Set the idempotency key on mount with `useEffect(() => setIdempotencyKey(createIdempotencyKey()), [])`.

- [x] **Step 2: Load accessible houses and pick a default**

Fetch `GET /houses/accessible`, falling back to `user?.houses`. Set `loading` false when done. Once houses and `selectedHouse` are known, default `houseId` to `selectedHouse.id` when it is in the list, otherwise the only accessible house. Never default to a house the user cannot access.

- [x] **Step 3: Load employees and products for the chosen house**

When `houseId` changes, clear `employeeId`, `lines`, `fieldErrors` and `formError`, then fetch employees and products in parallel with `houseHeaders(Number(houseId))`. Show `formLoading` while both load. On failure, clear both lists and toast `inventory.common.error_generic`.

- [x] **Step 4: Build the selector items**

House items use `display_name || name` as the label and `code` as the sublabel.

Employee items use `employee_name || dms_code || #id` as the label, `dms_code` plus the RSO iTop number or BP pool number as the sublabel, and the employee type as the badge.

Product items use `product_name` as the label, `product_code` as the sublabel, the category as the group, and `t("inventory.issues.stock_badge", { qty: available_qty ?? 0 })` as the badge.

Products already present in `lines` are filtered out of the picker.

- [x] **Step 5: Add line handlers**

`addProduct(id)` finds the product, returns early if already present, and appends `{ product, quantity: "" }`.

`removeLine(productId)` removes the line and its `qty_<id>` error.

`changeQuantity(productId, value)` replaces that line's quantity and clears `qty_<id>`.

`selectedProducts` and totals are derived with `useMemo`:

```ts
const totalQuantity = lines.reduce((sum, line) => sum + (Number.parseInt(line.quantity || "0", 10) || 0), 0);
const totalAmount = lines.reduce((sum, line) => sum + (Number.parseInt(line.quantity || "0", 10) || 0) * Number(line.product.mrp ?? 0), 0);
```

- [x] **Step 6: Validate and submit**

Validate: house required, employee required, business date required and not after `TODAY`, at least one line, and each line's quantity an integer from 1 to `available_qty`. Write errors to `fieldErrors` using `house`, `employee_id`, `business_date`, `lines`, `qty_<productId>`. Reuse `inventory.common.required_house`, `required_employee`, `required_product`, `required_date`, `invalid_quantity` and `insufficient_quantity`.

On submit, trim notes to `null` when empty, send the payload from the Interfaces block with `timeout: 300000`, then `toast.success(t("inventory.issues.issued_toast"))` and `router.push("/inventory/issues")`.

On API failure, use `apiError(err, t("inventory.common.error_generic"))`, set `formError`, map `fields.employee_id` to `employee_id`, `fields.product_id` to `lines`, and any other message to `formError`. Do not navigate on failure.

- [x] **Step 7: Render the page**

Follow the page header standard from `ui-ux.md`:

- Breadcrumb: Home / `nav.inventory` / `inventory.issues.title` / `inventory.issues.new_page_title`, current page with `aria-current="page"`.
- 40x40 icon tile with `PackagePlus`, the `h1`, `PageGuideModal pageKey="inventory.issues"`, and the `new_page_description` subtitle.
- A back link to `/inventory/issues` labelled `back_to_issues` with `ArrowLeft`.
- `AccessDenied` when `!hasPermission("inventory.issue")`.

Main layout is one column with a max width appropriate for a form (for example `max-w-5xl`):

1. **Issue details card** with a responsive grid: house `EntitySelector` (single, portal, required), employee `EntitySelector` (single, portal, required, disabled until a house is chosen), date input (`type="date"`, `max={TODAY}`), and a notes textarea. Show field errors below each control.
2. **Products card**: a heading, the `EntitySelector` labelled `add_product` in single mode (hidden label is fine only if a visible heading covers it), then the selected rows. Each row shows the product name/code/category, an `available_short` chip with `available_qty`, a quantity input (`type="number"`, `min=1`, `step=1`, `inputMode="numeric"`), `unit_price` at MRP (or `mrp_not_set` when MRP is falsy), `line_amount`, and a remove button. On mobile the row stacks; on `sm` and up it becomes a compact multi-column row. Show `qty_<id>` errors under the quantity input.
3. Empty product state when no lines exist, using `inventory.issues.products_empty` and `products_empty_desc`.
4. **Summary card** with `summary_title`, total products count, `total_quantity`, `total_amount`, and the `amount_note`.
5. Footer with Cancel (back to `/inventory/issues`) and submit buttons, both at least 44px, disabled while saving, submit showing a spinner and `inventory.common.saving`.

Loading state: content-aware skeletons for the details card and product rows while `loading` or `formLoading`; no bare spinner-only screen.

- [x] **Step 8: Verify**

Run: `cd frontend && npm run lint`
Expected: no new errors.

Run: `cd frontend && npx tsc --noEmit`
Expected: exit 0.

- [x] **Step 9: Commit**

```bash
git add frontend/src/app/inventory/issues/new/page.tsx
git commit -m "feat(inventory): add dedicated issue creation page"
```

### Task 3: Replace the list page create modal with navigation

**Files:**
- Modify: `frontend/src/app/inventory/issues/page.tsx`

**Interfaces:**
- Consumes: route `/inventory/issues/new` from Task 2.
- Produces: the list page without the create modal; the detail modal and filters stay unchanged.

- [x] **Step 1: Point the New Issue button at the new route**

Keep the `canIssue` permission check. Replace the `openCreateModal` button with a `Link` to `/inventory/issues/new` using the same classes and `Plus` icon. Keep `aria-label={t("inventory.common.new_issue")}`.

- [x] **Step 2: Remove create-modal state and effects**

Delete `houses`, `formHouseId`, `formEmployees`, `formProducts`, `formDataLoading`, `showCreate`, `saving`, `form`, `selectedEmployeeName`, `selectedProductIds`, `lineQuantities`, `formError`, `fieldErrors`, plus the accessible-houses effect and the employees/products effect. Keep `employees` (list filter), `openDetail`, `detail`, the filter drawer and pagination.

- [x] **Step 3: Remove create-only derived data and handlers**

Delete `houseItems`, `employeeItems`, `productItems`, `selectedProducts`, `totalQuantity`, `resetForm`, `openCreateModal`, `changeFormHouse`, `handleProductSelection` and `submitIssue`. Keep `openDetail` and the employee filter helpers.

- [x] **Step 4: Remove the create modal JSX**

Delete the entire `{showCreate ? ... : null}` block. Do not touch the detail modal or the filter drawer.

- [x] **Step 5: Remove now-unused imports and constants**

Remove `Loader2`, `Trash2`, `EmployeeStockPanel`, `ProductOption`, `HouseOption` and `TODAY` when they are no longer referenced. Keep `PackageMinus` because the header and empty state still use it. Keep `X` for the filter and detail modals.

- [x] **Step 6: Verify**

Run: `cd frontend && npm run lint`
Expected: no unused-import or unused-variable errors.

Run: `cd frontend && npx tsc --noEmit`
Expected: exit 0.

- [x] **Step 7: Commit**

```bash
git add frontend/src/app/inventory/issues/page.tsx
git commit -m "refactor(inventory): navigate to dedicated issue page"
```

### Task 4: Verification and completion gate

**Files:** none.

- [x] **Step 1: Run frontend lint**

Run: `cd frontend && npm run lint`
Expected: exit 0 with no new warnings or errors.

- [x] **Step 2: Run frontend typecheck**

Run: `cd frontend && npx tsc --noEmit`
Expected: exit 0.

- [ ] **Step 3: Check the list page**

Open `/inventory/issues`. Confirm the New Issue button navigates to `/inventory/issues/new`, the detail modal still opens, and the filter drawer still applies.

- [ ] **Step 4: Check the create page at 375 / 768 / 1280**

Confirm no horizontal scroll, 44x44 targets, one-column form on mobile, stacked product rows on mobile, and readable summary values at all three widths.

- [ ] **Step 5: Check en/bn**

Switch language. Confirm every new label, error and the browser tab title change language, and `<html lang>` follows.

- [ ] **Step 6: Check the Review Focus conditions**

Direct URL without `inventory.issue` -> AccessDenied. House switch clears employee and lines. Qty above available is rejected with the backend message. Double submit creates one voucher. Zero-MRP product shows `mrp_not_set`.

- [ ] **Step 7: Commit any final fixes**

```bash
git add -A
git commit -m "test(inventory): verify dedicated issue page"
```

Only commit if Step 3-6 produced changes; otherwise skip this commit.
