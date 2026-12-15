# Mother Stock — Damaged Column + Amount Column with Price Switch (Design)

## Intent and why

The Mother Stock product table shows quantities only. Warehouse staff need to
see the **money value** of the stock they hold, and they need to read it either
at **MRP** (selling value) or at **DD lifting price** (what the house paid), so
the same table answers both questions without a second report.

While touching the table, the "Quarantine" column header is renamed to
"Damaged" — that is what the quantity actually means operationally.

## Scope

- `backend/app/services/inventory_service.py` — `stock_summary()` payload gains
  two fields per product (`mrp`, `dd_lifting_price`). Read-only, no new
  endpoint, no model or migration change (both columns already exist on
  `Product`).
- `backend/tests/test_inventory_api.py` — one test asserting the summary
  carries both prices.
- `frontend/src/app/inventory/mother-stock/page.tsx` — header rename, Amount
  column, price switch above the table.
- `frontend/src/components/ui/Switch.tsx` — small shared `role="switch"`
  control (no shadcn `switch` primitive is installed; this matches the existing
  toggle pattern already used in `settings/page.tsx`).
- i18n `en` + `bn` keys, and the page guide text.

## Data source

Existing `GET /api/v1/inventory/summary?X-House-ID` (permission `inventory.view`),
house-scoped server side. `by_product[]` gains:

```json
{ "product_id": 1, "product_name": "...", "product_code": "...",
  "category": "SIM", "available": 10, "assigned": 2, "quarantine": 0,
  "total": 12, "mrp": 99.0, "dd_lifting_price": 92.5 }
```

Missing product row ⇒ `mrp` / `dd_lifting_price` are `null`; the frontend treats
`null` as `0`.

## UI

### 1. Product table

```
Product        Available  Assigned  Damaged  Total   Amount
SIM 0101...           10         2        0     12   BDT 1,188
```

- Column order: Product, Available, Assigned, **Damaged**, Total, **Amount**.
- "Damaged" header uses a mother-stock-owned i18n key, **not** the shared
  `inventory.status.quarantine` key (that key is used by other screens and must
  not change).
- Amount = `total × selectedPrice`, formatted `BDT 1,20,000` (lakh grouping via
  the page's existing `formatBDT`, 0–2 decimals). Right-aligned, semibold.
- Price `0`/`null` ⇒ `BDT 0`.

### 2. Price switch above the table

Inside the table's own column, directly above the table, right aligned on
desktop and full width on mobile:

```
Amount price:   ( MRP ●——)  ( DD Lifting Price ——○ )   Amount = total qty × selected price.
```

- **Mutually exclusive** (user's choice A): turning one on turns the other off;
  the active one can never be turned off into an empty state.
- Default: **MRP on**.
- Two `role="switch"` buttons with `aria-checked`, 44×44 touch target, label
  text next to each.
- Both labels are bilingual (`MRP` stays `MRP` in both languages; "DD Lifting
  Price" is translated).
- Switching is pure client state — no request, no reload, the Amount column
  re-renders instantly.

## Permission

No new permissions. Table, Amount column and switch are governed by the
existing `inventory.view` gate on the page; the API stays behind the same
permission.

## i18n

New keys under `inventory.mother_stock` (`en` + `bn`):
`damaged` (column header), `amount` (column header), `price_basis_label`,
`price_basis_mrp`, `price_basis_dd`, `amount_note`. Page guide overview gains
"damaged" wording and one feature entry for the Amount column and price switch.

## Out of scope

- No totals footer row, no sorting, no export.
- No change to the shared `inventory.status.quarantine` key or to other pages.
- No new backend endpoint, no schema change, no audit entry (read-only work).

## Verification

- `cd backend && python -m pytest -q tests/test_inventory_api.py`
- `cd frontend && npm run lint`
- `cd frontend && npx tsc --noEmit`
- 375 / 768 / 1280: no horizontal scroll, switches reachable and 44×44, Amount
  column readable; `en` + `bn` both render; house switch keeps the selected
  price basis.
