# Field Sales New Entry Page Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the `/sales` New Sale modal with a dedicated, type-aware sale entry page.

**Architecture:** Keep existing `/v1/sales` create/update API contracts. Extend `/v1/sales/employees` with identifiers and active route assignments, then add `/sales/new` and navigate create/edit flows to it.

**Tech Stack:** Next.js App Router, React, shadcn/Tailwind, FastAPI, SQLAlchemy, pytest.

**Spec:** `docs/superpowers/specs/2026-12-15-sales-new-entry-page-design.md`

## Global Constraints
- Every data access uses `X-House-ID` and existing house scoping.
- Every mutation remains permission-controlled and audited.
- Every user-visible string is bilingual en/bn.
- Route and employee fields use existing `EntitySelector` patterns.
- Page root uses dashboard width; no page-level outer padding.
- Desktop/mobile behavior is verified at 375, 768, and 1280px.

## Review Focus
- RSO route on a selected date: uses weekday `visit_days` and active EmployeeRoute/Route; test the Friday/tuesday mismatch and no-match cases.
- Employee type filtering: RSO, BP, Counter, and unknown types never leak across selections.
- Identifier format: RSO uses iTopUp, BP uses pool, DMS code is always included when available.
- Back/edit navigation: `/sales/new` create and `?id=<saleId>` edit both retain existing sale values and permissions.
- House switching: changing house clears selected employee and route before stale data can submit.

---

### Task 1: Extend sales employee API

**Files:**
- Modify: `backend/app/services/field_sales_service.py`
- Modify: `backend/tests/test_field_sales_api.py`

- [ ] **Step 1:** Add route/identifier assertions to `test_sales_employees_include_identifiers_and_routes`.
- [ ] **Step 2:** Run `cd backend && python3 -m pytest -q tests/test_field_sales_api.py::test_sales_employees_include_identifiers_and_routes`; confirm it passes.
- [ ] **Step 3:** Keep `sale_employees` house-scoped and include `itop_number`, `pool_number`, `employee_type`, and active routes.

### Task 2: Add dedicated sales entry page

**Files:**
- Create: `frontend/src/app/sales/new/page.tsx`
- Modify: `frontend/src/app/sales/page.tsx`
- Modify: `frontend/src/i18n/translations.ts`
- Modify: `frontend/src/components/layout/DynamicPageTitle.tsx`

- [ ] **Step 1:** Replace the `/sales` create action and edit action navigation with `/sales/new` and `/sales/new?id={saleId}`.
- [ ] **Step 2:** Remove the New Sale modal block from `/sales/page.tsx`.
- [ ] **Step 3:** Create the dedicated page with `Type`, `Business date`, `Employee`, `Route`, product and iTopUp/payment fields.
- [ ] **Step 4:** Load `/v1/sales/employees` and filter options by selected type; format name plus DMS and iTopUp/pool line.
- [ ] **Step 5:** Auto-set Route from the selected employee's active routes matching the selected date weekday and display `code · name`.
- [ ] **Step 6:** Remove the Retailer field and payload field from new-entry behavior.
- [ ] **Step 7:** Preserve create/edit, submit/draft, validation, house switching, iTopUp, and permission behavior.

### Task 3: Register translations and route title

**Files:**
- Modify: `frontend/src/i18n/translations.ts`
- Modify: `frontend/src/components/layout/DynamicPageTitle.tsx`

- [ ] **Step 1:** Add en/bn sale page strings for type, Counter, route auto-selection/no route, and page guide copy.
- [ ] **Step 2:** Register `/sales/new` in `ROUTE_TITLE_MAP`.

### Task 4: Verify

- [ ] **Step 1:** Run `cd backend && python3 -m pytest -q tests/test_field_sales_api.py` and report actual output.
- [ ] **Step 2:** Run `cd frontend && npm run lint`.
- [ ] **Step 3:** Run `cd frontend && npx tsc --noEmit`.
