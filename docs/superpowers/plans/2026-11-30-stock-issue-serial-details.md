# Stock Issue Serial Details Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Show the serial numbers of an issued voucher product-wise inside the existing `/inventory/issues` detail modal, with local search and clipboard copy for verification/audit.

**Architecture:** Frontend-only. A focused `IssueSerialDetails` client component receives `lines` and `serials` from the already-loaded voucher detail payload, groups serials by product, filters them locally, and copies the currently visible serials. It is mounted below the product list in the existing detail modal. No new endpoint, model, migration, route, or permission key.

**Tech Stack:** Next.js App Router client component, React hooks, TypeScript, Tailwind CSS, lucide-react, `react-hot-toast`, `useLanguage().t()`.

**Spec:** `docs/superpowers/specs/2026-11-30-stock-issue-serial-details-design.md`

## Global Constraints

- Backend `GET /v1/inventory/issues/{id}` already returns `data.serials` via `include_serials=True` (`backend/app/routers/inventory.py:886-899`). Do not change backend code.
- Page uses `inventory.view`; detail endpoint uses `VIEW` plus RSO/BP scope check. Search/copy are read-only frontend actions — no new permission key, no `permissions.json` change, no activity-log entry.
- Every user-visible string comes from `useLanguage().t()` and must exist in both `translations.en.inventory.issues` and `translations.bn.inventory.issues`.
- Use existing shadcn/Tailwind patterns and Lucide icons; no hand-built select/date control is involved. Every clickable control gets `cursor-pointer`; disabled controls use `disabled:cursor-not-allowed`.
- Modal stays a mobile bottom sheet with `max-h-[92vh] overflow-y-auto`. No document-level horizontal scroll; controls keep ≥44px touch targets (`min-h-11`).
- Frontend has no test runner and one must not be installed. Verification gates are `npx tsc --noEmit`, `npm run lint`, targeted `npx eslint`, and the manual checklist in Task 4.
- Do not change the issue create modal, table, submit payload, serial validation, or page filter drawer.

## Review Focus

| Input / condition | Expected behavior | Pinned in |
|---|---|---|
| Search text matches a product name/code | All serials of that product remain visible; not just serial-number matches | Task 2, step 3 |
| Search has no matches | Translated “no match” state, distinct from “no serials recorded” | Task 2, step 4 |
| `Copy all` while a search is active | Only currently visible serials are copied, one per line | Task 2, step 5 |
| Clipboard API unavailable or rejected | Translated error toast — no silent failure, no unhandled rejection | Task 2, step 5 |
| Serial has a `product_id` absent from `detail.lines` | Serial is kept in a translated “Unlisted product” group, never dropped | Task 2, step 2 |
| 375px modal width | No horizontal scroll; buttons/search are ≥44px | Task 4, step 3 |

---

### Task 1: Bilingual copy for the serial section

**Files:**
- Modify: `frontend/src/i18n/translations.ts` (`en.inventory.issues` near the existing `employee_stock_*` keys, and the matching `bn.inventory.issues` block)

**Interfaces:**
- Consumes: nothing.
- Produces: keys `inventory.issues.detail_serials_*` in both languages.

- [ ] **Step 1: Add English keys**

Insert into `en.inventory.issues`:

```ts
detail_serials_title: "Serials",
detail_serials_search: "Search serial, product name or code",
detail_serials_copy: "Copy",
detail_serials_copy_all: "Copy all",
detail_serials_copied: "Serials copied",
detail_serials_copy_error: "Could not copy serials",
detail_serials_empty: "No serials recorded for this issue",
detail_serials_no_match: "No serials match this search",
detail_serials_unknown_product: "Unlisted product",
detail_serials_count: "{shown} of {total}",
```

- [ ] **Step 2: Add matching Bengali keys**

Insert at the same position in `bn.inventory.issues`:

```ts
detail_serials_title: "সিরিয়াল",
detail_serials_search: "সিরিয়াল, পণ্যের নাম বা কোড দিয়ে খুঁজুন",
detail_serials_copy: "কপি",
detail_serials_copy_all: "সব কপি",
detail_serials_copied: "সিরিয়াল কপি হয়েছে",
detail_serials_copy_error: "সিরিয়াল কপি করা যায়নি",
detail_serials_empty: "এই ইস্যুতে কোনো সিরিয়াল নেই",
detail_serials_no_match: "এই খোঁজার সাথে কোনো সিরিয়াল মেলেনি",
detail_serials_unknown_product: "অনাবৃত পণ্য",
detail_serials_count: "{shown} / {total}",
```

- [ ] **Step 3: Verify parity**

Run: `cd frontend && for key in detail_serials_title detail_serials_search detail_serials_copy detail_serials_copy_all detail_serials_copied detail_serials_copy_error detail_serials_empty detail_serials_no_match detail_serials_unknown_product detail_serials_count; do printf '%s=%s\n' "$key" "$(grep -c "$key:" src/i18n/translations.ts)"; done`

Expected: each line ends `=2`.

- [ ] **Step 4: Commit**

```bash
git add frontend/src/i18n/translations.ts
git commit -m "feat: localize issue serial detail copy"
```

---

### Task 2: Issue serial details component

**Files:**
- Create: `frontend/src/components/inventory/IssueSerialDetails.tsx`

**Interfaces:**
- Consumes: translation keys from Task 1, `useLanguage` from `@/i18n/useLanguage`, `Search`/`Copy` icons from `lucide-react`, `toast` from `react-hot-toast`.
- Produces: default export with this exact props contract:

```ts
export interface IssueSerialLine {
  id: number;
  product_id: number;
  product_name?: string | null;
  product_code?: string | null;
  category?: string | null;
  quantity: number;
}

export interface IssueSerialEntry {
  serial_number: string;
  product_id?: number | null;
  serial_unit_id?: number | null;
  status_before?: string | null;
  status_after?: string | null;
  action?: string | null;
}

export interface IssueSerialDetailsProps {
  lines: IssueSerialLine[];
  serials: IssueSerialEntry[];
}
```

Internal types and helper (module-level, pure):

```ts
interface SerialGroup {
  key: string;
  label: string;
  code: string | null;
  category: string | null;
  quantity: number | null;
  serials: IssueSerialEntry[];
  total: number;
}

function buildSerialGroups(
  lines: IssueSerialLine[],
  serials: IssueSerialEntry[],
  query: string,
  unknownLabel: string
): SerialGroup[];

function copyText(text: string): Promise<boolean>;
```

- [ ] **Step 1: Verify RED gate**

Run: `test -f frontend/src/components/inventory/IssueSerialDetails.tsx && echo EXISTS || echo MISSING_EXPECTED`

Expected: `MISSING_EXPECTED`.

- [ ] **Step 2: Implement props and grouping**

Create the file with the interfaces above. `buildSerialGroups` builds groups in `lines` order, then appends an unlisted-product group last for serials whose `product_id` matches no line. Pass `t("inventory.issues.detail_serials_unknown_product")` as `unknownLabel`; never drop a serial whose product cannot be resolved.

- [ ] **Step 3: Implement local search**

Add `const [query, setQuery] = useState("")`. Normalize with `query.trim().toLowerCase()`. A group matches when its label or code contains the needle; when it does, all serials of that group stay visible. Otherwise keep only serials whose `serial_number` contains the needle. Expose a `min-h-11` search input with `Search` icon; use `detail_serials_search` for both placeholder and `aria-label`. Group header shows `t("inventory.issues.detail_serials_count", { shown, total })` only when a query is active.

- [ ] **Step 4: Implement states**

Render section header with `detail_serials_title`, `detail_serials_count` (pass the total as both `shown` and `total`), and a `min-h-11` `Copy all` button. When `serials.length === 0`, show `detail_serials_empty`. When groups exist but visible count is 0, show `detail_serials_no_match`. Otherwise render each group with a `min-h-11` `Copy` button; header shows product label, code/category, and `quantity` when available; serial numbers use `font-mono break-all` inside a `max-h-40 overflow-y-auto` list. Use `key={group.key}` and keep group headers `min-w-0` so long names never cause horizontal scroll.

- [ ] **Step 5: Implement copy with fallback**

Use a `copyText(text: string): Promise<boolean>` helper: try `navigator.clipboard?.writeText`, otherwise create a hidden readonly `<textarea>`, select it, call `document.execCommand("copy")`, remove it; return `false` only if both paths fail/throw. `Copy` copies that group’s visible serial numbers joined by `\n`; `Copy all` copies all visible serial numbers joined by `\n` and is disabled when visible count is 0. On success `toast.success(t("...detail_serials_copied"))`; on failure `toast.error(t("...detail_serials_copy_error"))`.

- [ ] **Step 6: Verify component compiles and lints cleanly**

Run: `cd frontend && npx tsc --noEmit && npx eslint src/components/inventory/IssueSerialDetails.tsx`

Expected: both exit 0, no output.

- [ ] **Step 7: Commit**

```bash
git add frontend/src/components/inventory/IssueSerialDetails.tsx
git commit -m "feat: add issue serial details component"
```

---

### Task 3: Mount the serial section in the voucher detail modal

**Files:**
- Modify: `frontend/src/app/inventory/issues/page.tsx:1-38` (imports), `:1448-1510` (detail modal)

**Interfaces:**
- Consumes: `IssueSerialDetails` default export and its prop types from Task 2.
- Produces: no exported API. Existing `IssueLine` and `IssueDetail.serials` are structurally compatible with the component props.

- [ ] **Step 1: Verify RED gate**

Run: `cd frontend && printf 'mount_count=%s\n' "$(grep -c 'IssueSerialDetails' src/app/inventory/issues/page.tsx)"`

Expected: `mount_count=0`.

- [ ] **Step 2: Import and mount**

Add `import IssueSerialDetails from "@/components/inventory/IssueSerialDetails";`. Inside the detail modal, immediately after the product-list `<div className="mb-3">...</div>` and before the `detail.notes` block, add:

```tsx
{!detailLoading && detail ? (
  <IssueSerialDetails
    lines={detail.lines ?? []}
    serials={detail.serials ?? []}
  />
) : null}
```

Do not change `openDetail`, the API call, the products section, or the notes section.

- [ ] **Step 3: Verify wired page compiles and lints cleanly**

Run: `cd frontend && npx tsc --noEmit && npx eslint src/app/inventory/issues/page.tsx src/components/inventory/IssueSerialDetails.tsx`

Expected: both exit 0, no new warnings.

- [ ] **Step 4: Commit**

```bash
git add frontend/src/app/inventory/issues/page.tsx
git commit -m "feat: show serial details in issue voucher view"
```

---

### Task 4: Final verification and checklist

**Files:** none (verification only).

- [ ] **Step 1: Run both frontend gates**

Run: `cd frontend && npm run lint && npx tsc --noEmit && npx eslint src/app/inventory/issues/page.tsx src/components/inventory/IssueSerialDetails.tsx`

Expected: all exit 0. Report the exact lint summary line including the warning count; targeted eslint output must be empty.

- [ ] **Step 2: Locale parity check**

Re-run Task 1 Step 3 command. Expected: all ten keys `=2`. Confirm no dotted `inventory.issues.detail_serials_*` path renders when a voucher with serials is opened.

- [ ] **Step 3: Responsive check**

At 375px, 768px and 1280px, open a voucher detail modal and confirm: no horizontal scroll, search/copy controls ≥44px tall, serial list scrolls inside the modal, and the close button remains reachable. If no dev server/backend is available, record the check as not executed rather than claiming a pass.

- [ ] **Step 4: Behavior check with a real voucher**

Open `ISS-2026-000017` (or any issued voucher with serials). Confirm product-wise serials match `detail.serials`; a serial-number search, a product-name search, a no-match search, per-product `Copy`, `Copy all`, and the clipboard-failure toast all behave as specified. If no authenticated browser session is available, record which steps were not executed.

## Project Module Checklist (from AGENTS.md)

| Requirement | Status |
|---|---|
| DB model + `house_id` + index | N/A — reads existing voucher serial lines |
| `permissions.json` | N/A — reuses `inventory.view` / existing detail endpoint |
| Audit log entry | N/A — read-only view and clipboard copy |
| i18n `en` + `bn` keys | Task 1 |
| `navItems` / `DynamicPageTitle` | N/A — existing route, no new page |
| `MODULE_LEAF_ROUTES` / `PATH_TO_MODULE` / `LEAF_TO_API_PREFIXES` | N/A — no new route or module key |
| Content-aware skeleton | Existing modal skeleton extended with serial-section placeholder lines during detail loading (final review fix) |
| 375 / 768 / 1280 responsive checks | Task 4, step 3 |

## Commit Strategy

One commit per task: `feat: localize issue serial detail copy`, `feat: add issue serial details component`, `feat: show serial details in issue voucher view`.
