# Stock Receiving Filters Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a responsive, bilingual filter drawer to Stock Receiving so users can filter vouchers by status, product, and business-date range.

**Architecture:** Keep text search immediate in the toolbar. Store draft and applied drawer filters separately; submit the applied status, product ID, and date range through the existing house-scoped receiving list request.

**Tech Stack:** Next.js App Router, React state, TypeScript, Tailwind, Framer Motion, `EntitySelector`, shared `DateRangePicker`, existing inventory API.

**Spec:** `docs/superpowers/specs/2026-12-01-stock-receiving-filters-design.md`

## Global Constraints

- All user-visible filter copy has matching English and Bangla keys.
- Filters use the right-side drawer with staged Apply; do not add inline filters.
- Date filtering uses shared `DateRangePicker`; product selection uses `EntitySelector`.
- Keep existing house-scoped requests, list pagination, and immediate search behavior.
- No new frontend test runner; verify with lint and TypeScript checks.

## Review Focus

- Closing with X or the backdrop must discard un-applied filter edits; opening the drawer must preload applied values.
- Applying or clearing filters must reset pagination and send only the active filter parameters.
- Selecting a product after server-side search must retain its selected label even when search results change.
- A new house context must not reuse stale product options from the previous house.
- Date range and drawer layout must remain usable at 375px without document-level horizontal scroll.

---

### Task 1: Add staged receiving filters

**Files:**
- Modify: `frontend/src/app/inventory/receiving/page.tsx`
- Modify: `frontend/src/i18n/translations.ts`

**Interfaces:**
- Consumes: `GET /v1/inventory/receipts` query parameters `status`, `product_id`, `date_from`, and `date_to`; `GET /v1/inventory/products` with the active `X-House-ID`.
- Produces: filter drawer state in `StockReceivingPage`; no API or shared-component interface changes.

- [ ] Add matching `en`/`bn` keys under `inventory.receiving.filters` for drawer title/open label, status, product, date range, Apply, and Reset.
- [ ] Add draft/applied state for status, product ID, and `{ from, to }` business-date range; opening the drawer copies applied values into draft state.
- [ ] Replace the inline status select with a `SlidersHorizontal` trigger immediately after search; show the number of active applied filter fields.
- [ ] Implement the right-side `AnimatePresence`/`motion.aside` drawer, blurred backdrop, one-column fields, accessible close action, and mobile full-width layout.
- [ ] Use `EntitySelector` for status and product, preload product options for the selected house when opening the drawer, and use the shared `DateRangePicker`.
- [ ] Apply sends the active filter values to `fetchReceipts` and resets pagination; Reset clears all applied and draft filters and reloads page one; close/backdrop discards draft edits.
- [ ] Keep immediate search and house headers unchanged; confirm loading, empty, and pagination states continue to work with filters.
- [ ] Run `cd frontend && npm run lint`; expected: exit 0 (existing warnings may remain).
- [ ] Run `cd frontend && npx tsc --noEmit`; expected: exit 0.
- [ ] Manually verify at 375px, 768px, and 1280px: drawer sizing, no page overflow, product/status selection, staged close, Apply, and Reset.

## Module Checklist

This changes filters on an existing module; no new module or route is introduced.

- Database model + `house_id` + index: not applicable; existing schema/API filters are reused.
- `permissions.json`: not applicable; existing Stock Receiving view permission remains.
- Audit log entry: not applicable; this is a read-only filter interaction.
- i18n `en` + `bn`: covered in Task 1.
- `navItems` / `DynamicPageTitle`: not applicable; route is unchanged.
- `MODULE_LEAF_ROUTES` + `PATH_TO_MODULE` + `LEAF_TO_API_PREFIXES`: not applicable; route/API wiring is unchanged.
- Skeleton state: existing loading skeleton remains.
- Responsive checks: covered in Task 1 at 375px / 768px / 1280px.
