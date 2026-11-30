# Issue Stock Modal — Employee Current Stock

Date: 2026-11-30

## Intent / Why

On `/inventory/issues`, the "Issue stock" modal currently shows only an aggregated
`{count} in hand` badge in the employee dropdown sublabel. That badge is being
removed from the dropdown. The user wants to see, immediately after choosing an
employee, what that employee actually holds right now — broken down by product —
and to drill into the serials of one product before deciding what to issue.

## Goals

1. Remove the `held_badge` ("in hand") segment from the **modal's** employee
   selector sublabel (the page filter drawer never had it).
2. After an employee is selected in the modal, show a read-only, product-wise
   stock panel: product name/code, quantity in hand, amount, and a total row.
3. Clicking a product row in that panel reveals that employee's serial list for
   the product, using the existing paginated serial API with "load more".
4. Keep it house-scoped, permission-aware, bilingual, responsive, and skeletoned.

## Non-goals

- No new API endpoint, no new database model/migration, no activity-log change
  (this is a read-only view).
- No change to issue validation, submission payload, or the issue voucher.
- No pre-filling of issue products/serials from the employee's stock panel.
- No change to the page-level employee filter.

## Constraints

- All reads use the house chosen in the modal via `X-House-ID` (`houseHeaders`).
- The page already requires `inventory.view`; the modal requires
  `inventory.issue`. No new permission key is introduced.
- Reuse existing endpoints only:
  - `GET /v1/inventory/summary?employee_id=<id>` → `data.by_product` with
    `product_name`, `product_code`, `category`, `assigned`, `returned`, `total`.
  - `GET /v1/inventory/serials?employee_id=<id>&product_id=<id>&page=&per_page=`
    → serial rows + pagination.
  - `GET /v1/inventory/products` → `mrp` per product for amount calculation.
- Use `EntitySelector` for the employee/product selectors; do not hand-build a
  select. Loading states use content-aware skeletons (`animate-pulse`).
- All new UI strings get `en` and `bn` keys under `inventory.issues` in
  `frontend/src/i18n/translations.ts`.

## Approaches

- **A (chosen).** Reuse the three existing endpoints above. No backend change.
  Trade-off: two/three requests and a paginated serial list, but lowest risk and
  no migration or new API surface.
- **B.** Add `GET /v1/inventory/employees/{id}/stock` returning products, amounts
  and serials in one payload. Cleaner frontend, but adds an endpoint plus tests.
  Rejected: unnecessary for a read-only panel.
- **C.** Embed every employee's stock in `/v1/inventory/employees`. Rejected:
  makes the dropdown payload heavy, and the in-hand badge is being removed.

## Decisions (builder calls)

- "In hand" means `assigned + returned`, matching the existing `assigned_count`
  query and the summary endpoint's `total` for an employee.
- **Amount = quantity in hand × `Product.mrp`**, formatted as a localized number.
  The currency/label text comes from translation keys, never hardcoded in JSX.
- The serial drill-down is triggered by clicking a row in the new stock panel —
  it is independent from the issue form's product selector, so browsing stock
  never mutates the issue draft.
- Selecting a different employee clears the stock panel and any open serial
  list; changing the house already clears employee/products and will also clear
  this panel.
- Serial list shows the first 20 with a "load more" button driven by the
  endpoint's `pagination.has_next`.

## Left to builder

Follow `writing-plans` for the task breakdown, then implement and verify with
`cd frontend && npm run lint` and `cd frontend && npx tsc --noEmit`. No backend
verification command is needed because this approach makes no backend change.
