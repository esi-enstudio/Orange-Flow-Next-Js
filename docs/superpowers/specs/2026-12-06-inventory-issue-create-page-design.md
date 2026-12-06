# Dedicated Stock Issue Page

Date: 2026-12-06

## Intent / Why

On `/inventory/issues`, the "New Issue" button currently opens a modal. Creating
a stock issue is a multi-field document entry (house, employee, business date,
several product lines, quantities, amounts), and a modal is cramped on mobile
and loses state easily. The user wants the button to navigate to a dedicated
page instead. On that page, selecting a product must show its current available
quantity, and entering a quantity must show the line total and the grand total.

## Goals

1. `New Issue` navigates to a dedicated route instead of opening a modal.
2. The new page selects house, employee and business date.
3. The product section adds products one at a time; choosing a product shows its
   current available quantity in the selected house.
4. Entering a quantity shows the line amount and the grand total.
5. Keep the existing server-side issue contract, house isolation, permission
   checks, validation, i18n (`en` + `bn`), page-title registration, skeletons
   and responsive behaviour.
6. Remove the now-unused issue creation modal from the list page.

## Non-goals

- No new API endpoint, database model or migration.
- No change to issue posting rules, ledger writes or employee balances.
- No persistence of unit price or amount on the issue voucher. The amount is a
  UI preview only because `stock_document_lines` has no price column.
- No change to the detail modal or to the list filters.
- No new permission key.

## Constraints

- Route guard uses the existing `inventory.issue` permission; the list keeps
  `inventory.view`. Unauthorised users get `AccessDenied`.
- Every read and write is scoped to the chosen house through `X-House-ID`
  (`houseHeaders`). The house picker only lists accessible houses, and changing
  it clears employee/products so no cross-house data leaks into the form.
- Reuse existing endpoints only:
  - `GET /houses/accessible` for the house picker.
  - `GET /v1/inventory/employees` for active employees of the chosen house.
  - `GET /v1/inventory/products?in_stock_only=true` for products with available
    quantity plus `mrp`.
  - `POST /v1/inventory/issues` with `employee_id`, `business_date`, `notes`,
    `lines[]` and `idempotency_key`.
- Use `EntitySelector` for house, employee and product selection. Do not
  hand-build a select.
- All new user-visible strings get `en` and `bn` keys under `inventory.issues`.
- `Amount = quantity x Product.mrp`, matching the existing employee stock panel
  valuation. Money is formatted as a localized number; no hardcoded currency
  text in JSX.
- The new sub-route is not a nav item, so register it in
  `DynamicPageTitle.tsx` `ROUTE_TITLE_MAP` for the browser tab title.

## Approaches

- **A (chosen).** Document-style line builder: an issue-details card
  (house/employee/date/notes), a product picker that appends rows, and a row per
  product with available quantity, quantity input, MRP, line amount and remove
  action, plus a totals footer. Matches voucher/ERP convention, scans well with
  many products, and stacks cleanly on mobile.
- **B.** Product card grid, like the outgoing modal. Good for one to three
  products, but grows long and makes amounts harder to compare.
- **C.** Spreadsheet-like table with a dropdown per row. Efficient on desktop
  but poor on mobile and conflicts with the `EntitySelector` standard.

## Decisions (builder calls)

- Route: `/inventory/issues/new`.
- After a successful post, show a success toast and navigate back to
  `/inventory/issues`; no detail modal is opened from the new page.
- House default: the globally selected house when present, otherwise the only
  accessible house, otherwise empty. Changing house resets employee and all
  product lines.
- Employee change does not clear product lines because products are house
  scoped, not employee scoped. Changing house does clear everything.
- Products are added one at a time; already selected products are filtered out
  of the picker so the same product cannot appear twice. Quantity is required,
  an integer, greater than zero and no greater than available quantity.
- Business date defaults to today, cannot be in the future, and matches the
  backend rule.
- Notes are optional with the same maximum length the API accepts.
- A UUID `idempotency_key` is generated when the page loads and regenerated
  after a successful submit, so a retry or double click cannot create two
  vouchers.
- Client validation shows field and row errors in place; backend errors are
  mapped to the matching field when the API returns them.
- The list page keeps the detail modal and search/filter drawer; only the
  create modal, its state and its now-unused imports are removed.
- Loading uses content-aware skeletons for the page data and disabled states
  while saving. Submit is disabled while saving.
- New summary labels show total products, total quantity and total amount.

## Scope of change

- Add `frontend/src/app/inventory/issues/new/page.tsx`.
- Edit `frontend/src/app/inventory/issues/page.tsx` to link to the new route and
  delete the create modal.
- Add `/inventory/issues/new` to `DynamicPageTitle.tsx`.
- Add `en` and `bn` keys to `frontend/src/i18n/translations.ts`.

## Verification

- `cd frontend && npm run lint`
- `cd frontend && npx tsc --noEmit`
- Manual responsive check at 375px, 768px and 1280px: no horizontal scroll,
  44x44 touch targets, one-column form on mobile.
- Manual en/bn switch check: every label, error and browser title changes
  language, and `<html lang>` follows.
- No backend test run is needed because this change makes no backend change.
