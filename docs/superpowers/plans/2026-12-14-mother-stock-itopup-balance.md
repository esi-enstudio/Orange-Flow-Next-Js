# Mother Stock — iTopUp Balance Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Show the house iTopUp (Mother SIM) balance in the Mother Stock page header and employee iTopUp balances in a small card beside a full-bordered "Stock by product" table, while removing the physical employee-stock table.

**Architecture:** Frontend-only change in one page. A second read-only request (`GET /api/itopup-balance` with `X-House-ID`) feeds two UI blocks; the existing page layout is reduced to header → category cards → product table + employee iTopUp card. No backend, DB, permission or audit changes.

**Tech Stack:** Next.js App Router (client component), React hooks, Tailwind CSS, lucide-react icons, axios `@/lib/api`, bilingual `useLanguage` translations.

**Spec:** `docs/superpowers/specs/2026-12-14-mother-stock-itopup-balance-design.md`

## Global Constraints

- Frontend has **no test runner**; do not install one. Verification is `npm run lint` + `npx tsc --noEmit` plus the responsive/locale checklist (AGENTS.md).
- Every user-visible string gets both `en` and `bn` keys in `frontend/src/i18n/translations.ts`.
- Permission gate: the whole feature renders only when `hasPermission("itopup_balance.view")`; the page itself still requires `inventory.view`.
- House scoping: every request sends `X-House-ID` via `houseHeaders(houseId)`; no request when `houseId` is missing.
- Money format: `BDT ` prefix, lakh grouping (`en-IN`), 0–2 decimals, no trailing `.00`.
- Root of the page keeps dashboard width — no `max-w-* mx-auto`, no outer padding.
- Remove the physical employee-stock UI (by_employee card, search box, stock-balances table, pagination) and its state/requests; leave the backend endpoint untouched.
- Touch targets stay ≥ 44×44 (refresh button keeps `min-h-11 min-w-11`).

## Review Focus

- **No iTopUp rows yet (new house):** header shows `BDT 0` (not blank), employee card shows the empty line.
- **Permission denied (`itopup_balance.view` missing):** neither block renders and no request fires; page otherwise works.
- **Request failure / 403 from the billing gate:** header shows `—`, employee card shows the muted unavailable line, no repeated toast.
- **Many employees / long names:** header stays one line on desktop, employee list truncates names, no horizontal scroll at 375px.
- **House switch while a fetch is in flight:** stale response must not overwrite the new house's numbers (guard with a request id, same pattern as other pages).

---

### Task 1: iTopUp data layer

**Files:**
- Modify: `frontend/src/app/inventory/mother-stock/page.tsx` (types, helpers, state, fetch, refresh handler)
- Modify: `frontend/src/i18n/translations.ts` (`inventory.mother_stock` en + bn keys)

**Interfaces:**
- Produces: `interface ItopupHolder { employee_id: number; name: string | null; dms_code: string | null; balance: number }`, `interface ItopupData { houseBalance: number | null; holders: ItopupHolder[] }`, `function formatBDT(value: number): string`, `canViewItopup: boolean`, `fetchItopup(): Promise<void>`, state `itopup: ItopupData | null`, `itopupLoading: boolean`, `itopupError: boolean`.
- Consumes: `hasPermission`, `selectedHouse`, `houseHeaders`, `axios`, `t`.

- [ ] **Step 1: Add the types and formatter**

Add near the existing `Summary` interface:

```ts
interface ItopupHolder {
  employee_id: number;
  name: string | null;
  dms_code: string | null;
  balance: number;
}

interface ItopupData {
  houseBalance: number | null;
  holders: ItopupHolder[];
}

// Lakh grouping (15,36,256) matches how BDT is written locally; decimals only
// appear when the stored balance actually carries them.
function formatBDT(value: number): string {
  return value.toLocaleString("en-IN", {
    minimumFractionDigits: 0,
    maximumFractionDigits: 2,
  });
}
```

- [ ] **Step 2: Add the fetch with a stale-response guard**

Import `useRef` from React (the file currently imports `useCallback, useEffect, useMemo, useState`). Add state next to the summary state. `hasPermission` is re-created on every render, so it must **not** go into a `useCallback` dependency array — derive a boolean first:

```ts
const canViewItopup = hasPermission("itopup_balance.view");
const [itopup, setItopup] = useState<ItopupData | null>(null);
const [itopupLoading, setItopupLoading] = useState(false);
const [itopupError, setItopupError] = useState(false);
const itopupRequestId = useRef(0);
```

Add the callback next to `fetchSummary` (deps are `[houseId, canViewItopup]`):

```ts
const fetchItopup = useCallback(async () => {
  if (!houseId || !canViewItopup) {
    setItopup(null);
    setItopupLoading(false);
    setItopupError(false);
    return;
  }
  const requestId = ++itopupRequestId.current;
  setItopupLoading(true);
  setItopupError(false);
  try {
    const res = await axios.get("/itopup-balance", { headers: houseHeaders(houseId) });
    if (requestId !== itopupRequestId.current) return;
    const data = res.data?.data ?? {};
    const mother = Array.isArray(data.mother)
      ? data.mother.find((row: { house_id: number }) => row.house_id === houseId)
      : null;
    setItopup({
      houseBalance: mother?.balance ?? 0,
      holders: Array.isArray(data.rso) ? data.rso : [],
    });
  } catch {
    if (requestId !== itopupRequestId.current) return;
    setItopup(null);
    setItopupError(true);
  } finally {
    if (requestId === itopupRequestId.current) setItopupLoading(false);
  }
}, [houseId, canViewItopup]);
```

Note: `axios` here is the default client from `@/lib/api` whose `baseURL` is `/api`, so `"/itopup-balance"` resolves to `/api/itopup-balance`. No toast on failure — it is a secondary metric.

- [ ] **Step 3: Fetch on mount / house change and on refresh**

Add below the summary effect:

```ts
useEffect(() => {
  fetchItopup();
}, [fetchItopup]);
```

Change the header refresh `onClick` to call `fetchSummary(); fetchItopup();`.

- [ ] **Step 4: Add the translation keys (en + bn)**

In the `en` `inventory.mother_stock` block (after `chip_damaged`) and the `bn` block at the same position:

```ts
itopup_balance: "iTopUp Balance",
itopup_employee_title: "Employee iTopUp balances",
itopup_employee_desc: "Balance currently held by employees in this house.",
itopup_employee_empty: "No employee is holding an iTopUp balance.",
itopup_unavailable: "iTopUp balance unavailable right now.",
```

```ts
itopup_balance: "আইটপআপ ব্যালেন্স",
itopup_employee_title: "কর্মীর আইটপআপ ব্যালেন্স",
itopup_employee_desc: "এই হাউসের কর্মীদের কাছে থাকা ব্যালেন্স।",
itopup_employee_empty: "কোনো কর্মীর কাছে আইটপআপ ব্যালেন্স নেই।",
itopup_unavailable: "এখন আইটপআপ ব্যালেন্স দেখানো যাচ্ছে না।",
```

- [ ] **Step 5: Verify**

Run: `cd frontend && npx tsc --noEmit`
Expected: exit 0 (temporary unused-symbol warnings are fine only until Task 2 uses the state).

- [ ] **Step 6: Commit**

```bash
git add frontend/src/app/inventory/mother-stock/page.tsx frontend/src/i18n/translations.ts
git commit -m "feat(inventory): load house and employee iTopUp balances for mother stock"
```

---

### Task 2: Header balance block before the refresh button

**Files:**
- Modify: `frontend/src/app/inventory/mother-stock/page.tsx` (header JSX)

**Interfaces:**
- Consumes: `itopup`, `itopupLoading`, `itopupError`, `formatBDT`, `canViewItopup`, `houseId`, `fetchSummary`, `fetchItopup`.

- [ ] **Step 1: Restructure the header row**

Replace the header container `div` (currently `flex items-start justify-between gap-2 sm:gap-3`) with a responsive column that keeps the title first and puts the balance block + refresh in one group:

```tsx
<div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
  {/* existing icon + title + description block, unchanged */}
  <div className="flex shrink-0 items-center justify-between gap-3 sm:justify-end">
    {canViewItopup && houseId ? (
      <div className="min-w-0 text-left sm:text-right">
        <p className="text-[10px] font-semibold uppercase tracking-wide text-gray-400 dark:text-gray-500 sm:text-[11px]">
          {t("inventory.mother_stock.itopup_balance")}
        </p>
        {itopupLoading && !itopup ? (
          <div className="mt-1 h-5 w-24 animate-pulse rounded-md bg-gray-200 dark:bg-slate-700 sm:ml-auto" />
        ) : (
          <p
            className="text-base font-bold font-mono text-gray-900 dark:text-gray-100 sm:text-xl"
            title={itopupError ? t("inventory.mother_stock.itopup_unavailable") : undefined}
          >
            {itopup?.houseBalance == null ? "—" : `BDT ${formatBDT(itopup.houseBalance)}`}
          </p>
        )}
      </div>
    ) : null}
    {/* existing refresh button, unchanged */}
  </div>
</div>
```

- [ ] **Step 2: Verify the block is absent without permission or house**

Temporarily reason through both branches (no code needed): `canViewItopup` false or `houseId` undefined hides the whole block; the refresh button remains.

- [ ] **Step 3: Verify**

Run: `cd frontend && npx tsc --noEmit && npx eslint src/app/inventory/mother-stock/page.tsx`
Expected: 0 errors.

- [ ] **Step 4: Commit**

```bash
git add frontend/src/app/inventory/mother-stock/page.tsx
git commit -m "feat(inventory): show house iTopUp balance in mother stock header"
```

---

### Task 3: Two-column layout, bordered product table, employee iTopUp card, remove old table

**Files:**
- Modify: `frontend/src/app/inventory/mother-stock/page.tsx` (body JSX + dead state removal)

**Interfaces:**
- Consumes: `formatBDT`, `itopup`, `itopupLoading`, `itopupError`, `summary`.
- Produces: nothing used by later tasks.

- [ ] **Step 1: Remove the physical balance table and its state**

Delete from the page:

- `PER_PAGE`, `interface BalanceRow`, `interface PaginationMeta`, `function locationLabel`;
- state `rows`, `pagination`, `page`, `searchInput`, `search`, `loading`;
- `fetchBalances`, the effect calling it, the search-debounce effect, and the house-change effect that resets search/page;
- the JSX blocks: search input wrapper, the balance table/skeleton/pagination wrapper, and the `by_employee` card;
- now-unused imports (`Search` from lucide, `useMemo` only if it is no longer used — it still is, keep it).

Keep `apiError` (used by `fetchSummary`), `useCallback`, `useEffect`, `useMemo`, `formatQty`.

- [ ] **Step 2: Build the two-column row**

Replace the standalone `Stock by product` card with:

```tsx
<div className="grid grid-cols-1 gap-3 sm:gap-4 lg:grid-cols-3 lg:items-stretch">
  <div className="min-w-0 rounded-2xl border border-gray-100 bg-white p-4 dark:border-slate-800 dark:bg-slate-900 lg:col-span-2">
    {/* product table */}
  </div>
  <div className="min-w-0 rounded-2xl border border-gray-100 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
    {/* employee iTopUp card */}
  </div>
</div>
```

- [ ] **Step 3: Make the product table fully bordered**

Use a bordered wrapper and give every header/body cell a border:

```tsx
<div className="mt-2 overflow-x-auto rounded-xl border border-gray-200 dark:border-slate-700">
  <table className="w-full border-collapse text-sm">
    <thead className="bg-gray-50 text-[11px] uppercase text-gray-500 dark:bg-slate-800/50 dark:text-gray-400">
      <tr>
        <th className="border border-gray-200 px-2 py-2 text-left dark:border-slate-700">…</th>
        {/* every th: border border-gray-200 dark:border-slate-700, numeric ones text-right */}
      </tr>
    </thead>
    <tbody>
      {summary.by_product.map((product) => (
        <tr key={product.product_id}>
          {/* every td: border border-gray-200 px-2 py-1 dark:border-slate-700 */}
        </tr>
      ))}
    </tbody>
  </table>
</div>
```

Keep the existing column content (product name + code, available, assigned, quarantine, total) and empty-state text when `summary.by_product` is empty.

- [ ] **Step 4: Build the employee iTopUp card**

```tsx
<h2 className="text-sm font-bold text-gray-900 dark:text-gray-100">
  {t("inventory.mother_stock.itopup_employee_title")}
</h2>
<p className="mt-0.5 text-xs text-gray-500 dark:text-gray-400">
  {t("inventory.mother_stock.itopup_employee_desc")}
</p>
{itopupLoading ? (
  <div className="mt-3 space-y-3">
    {Array.from({ length: 3 }).map((_, index) => (
      <div key={index} className="space-y-1.5 animate-pulse">
        <div className="h-3 w-28 rounded bg-gray-200 dark:bg-slate-700" />
        <div className="h-2.5 w-16 rounded bg-gray-100 dark:bg-slate-800" />
      </div>
    ))}
  </div>
) : itopupError ? (
  <p className="mt-3 text-xs text-gray-500 dark:text-gray-400">
    {t("inventory.mother_stock.itopup_unavailable")}
  </p>
) : (itopup?.holders.filter((holder) => holder.balance > 0).length ?? 0) === 0 ? (
  <p className="mt-3 text-xs text-gray-500 dark:text-gray-400">
    {t("inventory.mother_stock.itopup_employee_empty")}
  </p>
) : (
  <ul className="mt-3 divide-y divide-gray-50 dark:divide-slate-800">
    {itopup?.holders
      .filter((holder) => holder.balance > 0)
      .map((holder) => (
        <li key={holder.employee_id} className="flex items-center justify-between gap-2 py-2">
          <div className="min-w-0">
            <p className="truncate text-xs font-semibold text-gray-700 dark:text-gray-200">
              {holder.name || holder.dms_code || `#${holder.employee_id}`}
            </p>
            {holder.dms_code ? (
              <p className="truncate text-[10px] text-gray-400 dark:text-gray-500">{holder.dms_code}</p>
            ) : null}
          </div>
          <p className="shrink-0 font-mono text-sm font-bold text-gray-900 dark:text-gray-100">
            {formatBDT(holder.balance)}
          </p>
        </li>
      ))}
  </ul>
)}
```

- [ ] **Step 5: Verify**

Run: `cd frontend && npx tsc --noEmit && npm run lint`
Expected: `0 errors`; no new warnings from this page.

- [ ] **Step 6: Commit**

```bash
git add frontend/src/app/inventory/mother-stock/page.tsx
git commit -m "feat(inventory): bordered product table with employee iTopUp card, drop stock balance table"
```

---

### Task 4: Page guide entry

**Files:**
- Modify: `frontend/src/i18n/translations.ts` (`inventory.mother_stock.guide.features` en + bn)

**Interfaces:**
- Consumes: existing `PageGuideModal pageKey="inventory.mother_stock"`.

- [ ] **Step 1: Add `f4` to the guide features (en)**

```ts
f4: { title: "iTopUp balance", desc: "The house iTopUp (Mother SIM) balance sits beside the page title; employee iTopUp balances are listed beside the product table." },
```

- [ ] **Step 2: Add `f4` to the guide features (bn)**

```ts
f4: { title: "আইটপআপ ব্যালেন্স", desc: "হাউসের আইটপআপ (মাদার সিম) ব্যালেন্স পেজ টাইটেলের পাশে থাকে; কর্মীদের আইটপআপ ব্যালেন্স প্রোডাক্ট টেবিলের পাশে ছোট করে দেখানো হয়।" },
```

- [ ] **Step 3: Verify the guide renders**

Run: `cd frontend && npx tsc --noEmit`
Expected: exit 0.

- [ ] **Step 4: Responsive + locale manual check**

At 375 / 768 / 1280 px: header stacks then splits, balance block never wraps the refresh button off-screen, product table scrolls inside its own border, employee card sits under the table below `lg` and beside it at `lg+`. Toggle `en`/`bn`: label, big amount, card title/desc/empty text and guide entry all switch language.

- [ ] **Step 5: Final verification**

Run:
```bash
cd frontend && npm run lint
cd frontend && npx tsc --noEmit
```
Expected: `0 errors`; tsc exit 0.

- [ ] **Step 6: Commit**

```bash
git add frontend/src/i18n/translations.ts docs/superpowers/specs/2026-12-14-mother-stock-itopup-balance-design.md
git commit -m "docs(i18n): describe iTopUp balances in mother stock page guide"
```
