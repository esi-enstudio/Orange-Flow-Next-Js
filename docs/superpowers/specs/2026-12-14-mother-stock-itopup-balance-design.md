# Mother Stock — iTopUp Balance Card (Design)

## Intent and why

The Mother Stock page shows physical stock (SIM, scratch card, device) but a house
also holds an **iTopUp money balance**. Warehouse staff currently have to open
Finance → iTopUp to see it. Putting the house balance on the page they already
work in removes that context switch, and shows the split between the house
(mother SIM) and the employees holding iTopUp balance.

## Scope

Frontend only — `frontend/src/app/inventory/mother-stock/page.tsx`, its
translations, and its page guide. No backend or database change.

## Data source

`GET /api/itopup-balance` with `X-House-ID: <selectedHouse.id>` (existing
endpoint, existing permission `itopup_balance.view`):

```json
{ "success": true, "data": {
  "mother": [{ "house_id": 1, "house_name": "...", "balance": 1536256 }],
  "rso":    [{ "employee_id": 9, "name": "...", "dms_code": "...", "balance": 12000 }]
} }
```

- `mother[0].balance` is the house (Mother SIM) balance.
- `rso` holds employee balances, already house-scoped by the backend.

## UI

### 1. House balance in the page header

Placed immediately **before** the existing refresh button, in the same right-hand
group:

```
[icon] Mother Stock                 iTopUp Balance     [⟳]
       House stock, employee…       BDT 15,36,256
```

- Label: `text-[10px] sm:text-[11px]`, uppercase, muted.
- Value: `text-base sm:text-xl font-bold font-mono`, prefix `BDT `.
- Number grouping matches the user's example (`15,36,256` → lakh grouping,
  `en-IN`), 0–2 decimals (no trailing `.00`).
- Mobile (< sm): the header stacks — title/description first, then the balance
  block and refresh on the next row, right-aligned. No horizontal scroll at
  375px.
- No house selected → block hidden (page already shows the "select a house"
  notice).
- No `itopup_balance.view` permission → block hidden (permission rule; the page
  itself stays usable).
- Loading → small pulse skeleton sized like the label + value.
- Request failure → muted `—`, no toast (secondary metric; the page's refresh
  button re-fetches).

### 2. Employee iTopUp balances — small card beside the product table

The "Stock by product" table becomes the main block of the page and the
employee iTopUp balances sit in a **narrow card to its right** (option B as
clarified by the user):

- `lg` and up: two columns — product table spans 2/3 (`lg:col-span-2`), employee
  card spans 1/3; both stretch to the same row height (`items-stretch`).
- Below `lg`: single column, product table first, employee card underneath.
- Rows: employee name, `dms_code`, and balance right-aligned — small text
  (`text-xs` label, `text-sm` value), same `BDT` grouping.
- Employees whose balance is `0` are hidden (my call — reduces noise); if none
  has a balance, a muted empty-state line renders.
- Loading → 3 pulse skeleton rows; failure → muted "unavailable" line.

### 3. Sections removed from the page

The user asked to drop "Employee stock balances" and everything below it. The
following are removed from `mother-stock/page.tsx`, together with their state
and requests:

- the physical `by_employee` ("Employee stock balances") card,
- the product search box,
- the paginated stock-balances table (house / employee / quarantine rows),
- the pagination footer.

The page keeps: header, category cards, Stock by product table, and the new
employee iTopUp card. The backend `/v1/inventory/stock-balances` endpoint is
left untouched (other consumers may use it).

## Permission

No new permissions. The whole feature is gated by the existing
`itopup_balance.view`; users without it see neither the header block nor the
employee card.

## i18n

New keys under `inventory.mother_stock` in both `en` and `bn`:
`itopup_balance` (label), `itopup_employee_title`, `itopup_employee_desc`,
`itopup_employee_empty`, `itopup_unavailable`. The page guide gains one feature
entry describing the iTopUp balance block and employee card.

## Out of scope

- No transfer/edit actions from this card (Finance → iTopUp owns those).
- No backend changes: the removed table's endpoint stays in place, and the
  category/product summaries are untouched.

## Verification

- `cd frontend && npm run lint`
- `cd frontend && npx tsc --noEmit`
- 375 / 768 / 1280 widths: no horizontal scroll, balance block stacks under the
  title on mobile, refresh stays a 44×44 target.
- `en` + `bn` strings both render; house switch refetches both blocks.
