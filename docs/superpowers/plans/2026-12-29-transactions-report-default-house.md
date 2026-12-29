# Transactions Report Default House Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Automatically show the transactions report for one accessible house when the page loads.

**Architecture:** Reuse `AuthContext.selectedHouse` as the preferred default and the accessible-house list as fallback. Activate the existing default C2C/current-month report flow without changing the report API.

**Tech Stack:** Next.js App Router, React, TypeScript.

**Spec:** [2026-12-29-transactions-report-default-house-design.md](../specs/2026-12-29-transactions-report-default-house-design.md)

## Global Constraints

- Use only the active/assigned or accessible house.
- Preserve the current report defaults and filter drawer behavior.
- Do not change backend APIs or add a frontend test runner.

## Review Focus

- Auth may finish after the page initializes: wait for it before selecting a default house.
- A user with one assigned house must get that house, not an arbitrary option.
- A user with multiple houses should keep their active house and be able to change it via the existing drawer.
- No accessible house should not trigger a report request with an empty house ID.
- A default report must use the existing date and report-type defaults.

---

### Task 1: Default and load one accessible house

**Files:**
- Modify: `frontend/src/app/reports/transactions/page.tsx`
- Test: `frontend/e2e/transactions-report-default-house.spec.ts`

**Interfaces:**
- Consume `selectedHouse` from `useAuth()` and the existing `houses/accessible` response.
- Reuse `selectedHouseId`, `timeMode`, and `hasAppliedFilters` so the existing report-fetch effect remains the single fetch path.

- [x] Add a Playwright regression test proving an assigned house is sent in the default report request without pressing Apply.
- [x] Run `cd frontend && npm run test:e2e -- e2e/transactions-report-default-house.spec.ts` and confirm it fails before the implementation.
- [x] Resolve the default only after auth is ready; prefer `selectedHouse.id`, otherwise use the first accessible house.
- [x] Do not overwrite an already selected house; set the default month and enable report fetching only when a house exists.
- [x] Run `cd frontend && npm run test:e2e -- e2e/transactions-report-default-house.spec.ts`.
- [x] Run `cd frontend && npm run lint`.
- [x] Run `cd frontend && npx tsc --noEmit`.
- [x] Run `cd frontend && npm run test:e2e` (2 passed; existing `sales-route-details.spec.ts` failed independently on its employee row assertion).
