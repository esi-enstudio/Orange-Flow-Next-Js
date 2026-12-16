# Multi-Product Sale Entry — Design

**Date:** 2026-12-16
**Route:** `/sales/new`
**Status:** Approved by user

## Intent

On `/sales/new`, one employee must be able to sell multiple products in a
single sale, the active house must be selectable from the form, and the
iTopUp "Returned to mother SIM" amount must be derived automatically from
the balance and the sold amount.

## Decisions (confirmed with user)

- **Payment status is per line** (confirmed later, 2026-12-16): every product
  row carries its own `payment_status`; the sale-level `payment_status`
  column stays as a derived summary. `paid_amount` stays sale-level.
- **House selection changes the global active house** (persisted through
  `AuthContext.setSelectedHouse`), so the topbar switcher stays in sync.
  In edit mode the house field is read-only.

## Layout

1. House (EntitySelector, single) | Business date
2. Employee type | Employee
3. Route (read-only, existing weekday-based auto logic)
4. Products section — a line-item table, one row per product:
   `Product | Quantity | Unit price | Amount (read-only) | Payment | Remove`
   - `Amount = quantity × unit_price`
   - Selecting a product prefills unit price with MRP
   - A product already used in another row is excluded from that row's
     options
   - "Add product" button; minimum one line; remove disabled at one line
   - Rendered as a real `<table>` inside a contained horizontal scroller on
     small screens (the project's line-item table pattern), so the page
     itself never scrolls sideways
   - Table footer: Total row (total quantity, total amount)
   - Below the table: Paid amount (sale-level collected cash)
5. Notes
6. iTopUp section (permission-gated): current balance, iTopUp sold,
   Returned to mother SIM = `max(balance − sold, 0)` (read-only),
   auto-updates when sold or balance changes
7. Footer: Cancel | Save draft | Submit

## Behavior

- Changing house persists the global active house, then resets employee,
  product lines and iTopUp state; employees/products refetch for the new
  house. Edit mode: house field disabled.
- Edit loads every `sale.lines[]` row (including its `payment_status`); the
  PATCH payload replaces `items[]`.
- Backend supports `items[]` (max 50) with per-line `payment_status`, plus
  sale-level `paid_amount`, `itopup_sold`, `itopup_returned`.
- Sale-level `payment_status` is derived from the line statuses: one status
  keeps it; a cash/due mix reads as `partial`; any `other` reads as `other`.
- Validation: per-line product/quantity/unit price; positive integer
  quantity; `itopup_sold ≤ balance`; backend 422 field errors mapped to
  fields/line errors; iTopUp sold over balance blocked client-side.
- New user-visible strings in both `en` and `bn`.

## Non-goals

- No payment-ledger or report changes.
- No per-line paid amount (only the status is per line).
- No changes to `/sales` list structure beyond showing the line status in the
  detail modal.

## Files

- `frontend/src/app/sales/new/page.tsx`
- `frontend/src/app/sales/page.tsx` (detail modal line status)
- `frontend/src/i18n/translations.ts`
- `backend/app/models/field_sales.py` (`SaleLine.payment_status`)
- `backend/app/schemas/field_sales.py` (`SaleItem.payment_status`)
- `backend/app/services/field_sales_service.py` (write + derive)
- `backend/app/routers/field_sales.py` (line output)
- `backend/alembic/versions/2026_12_16_sale_line_payment_status.py`
- `backend/tests/test_field_sales.py`, `backend/tests/test_field_sales_api.py`

## Revision: employee-scoped product list

The Products picker lists only products the selected employee can still sell:
the house-scoped employee balance minus quantities reserved by submitted sales.
`available_quantity` is shown in the selector, the quantity input is capped at
it, and changing employee/type resets the lines. Editing a sale keeps a line
visible even if its product is no longer sellable, so no data is silently lost.

## Revision: lifting price and the money flow

Product lines are always priced at the retailer lifting price
(`products.ret_lifting_price`), not MRP: the input is read-only and the API
re-derives the price from the product so a client cannot set it. Products with
no lifting price keep the submitted value.

Under the table the form follows the cash flow of one sale: iTopUp sold, the
holder's current balance, the amount returning to the mother SIM
(`balance − sold`), and the collected cash:

```
paid = Σ(quantity × retailer lifting price) + iTopUp sold × (1 − 2.75%)
```

The rate comes from `GET /api/v1/sales/settings`, the paid input is read-only,
and the backend rejects any paid amount above that collectable total. The
separate iTopUp card is gone; these four fields are the whole iTopUp/payment UI.
