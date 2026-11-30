# Stock Issue — Serial Details in Voucher View

Date: 2026-11-30

## Intent / Why

Audit/verification-er jonye `/inventory/issues` page-e ekta issue voucher khullei
user-ke dekhte hobe: kon product-er kon kon serial number issue hoyechhe.
Ekhon detail modal-e product name/code/category/quantity dekha jay, kintu
serial gulo API-te thakleo UI-te dekha jay na. Serial dekha, modhye search
kora ar clipboard-e copy kora — eta-i chai; kono mutation nahi.

`ISS` mane **Issue**: `DOC_PREFIX = {"issue": "ISS"}` ar number format
`ISS-{year}-{id:06d}` (`backend/app/services/inventory_service.py`). Tai
`ISS-2026-000017` = 2026-saler issue voucher, document row ID 17 (zero-padded).

## Goals

1. Existing voucher detail modal-e serial numbers dekhao — product-wise group
   kore, product name/code/category ar quantity-r sathe.
2. Modal-er bhitor-e ekta local search box diye serial number / product name /
   product code diye filter kora jabe; naya API call nahi.
3. Produto-wise `Copy` ar ekta `Copy all` button diye (search chiye thaka)
   serial gulo clipboard-e copy kora jabe.
4. Sab kichu bilingual (en/bn), skeleton/empty/error state-i thakbe, ar mobile
   bottom-sheet modal-e 375px-tho ke kaje chalbe.

## Non-goals

- Naya backend endpoint, naya model/migration, naya permission key nahi.
- Issue create modal, issue validation, submit payload ba table change nahi.
- Serial status change, re-issue, delete ba kono mutation nahi — read-only view.
- File export (Excel/PDF) ba print layout nahi.
- Paginated serial loading nahi: detail API already sob serial pathay.

## Constraints / Existing behavior

- Page `inventory.view`, detail endpoint `VIEW` + RSO/BP scope check
  (`backend/app/routers/inventory.py:886-899`). Copy/search frontend-only;
  naya permission lagbe na, activity log-o lagbe na.
- Detail API `GET /v1/inventory/issues/{id}` already `include_serials=True`
  diye `data.serials[]` pathay: `serial_number`, `serial_unit_id`,
  `product_id`, `status_before`, `status_after`, `action`.
- Frontend `IssueDetail` type-e `serials` field already achhe
  (`frontend/src/app/inventory/issues/page.tsx:111-115`); `openDetail()` modal
  fetch kore (`page.tsx:357-370`).
- Detail modal already bottom-sheet + scrollable (`max-h-[92vh] overflow-y-auto`)
  ar loading skeleton dekhay (`page.tsx:1448-1510`).
- Sob user-visible string `useLanguage().t()` diye, `translations.en` ar
  `translations.bn` — duitone-i key thakbe (`docs/agents/i18n.md`).
- Select/date control nahi, tai `EntitySelector`/`DateRangePicker` rule
  trigger hoy na. Search box existing input pattern follow korbe.
- Touch target ≥44px; modal-e horizontal scroll nahi (`docs/agents/responsive.md`).

## Approaches

- **A (chosen by user).** Existing detail modal-e product-wise serial section,
  local search, per-product `Copy` ar `Copy all`. Frontend-only; sob data
  already payload-e achhe. Trade-off: khub boro voucher-e modal-e scroll beshi
  hobe, kintu audit use-case-e eta-i kom friction.
- **B.** Naya full-page voucher detail route (`/inventory/issues/[id]`) with
  table/filters. Beshi jayga, kintu naya route + nav/title/module wiring ar
  beshi kode — choto chokhe overkill. Rejected.
- **C.** Backend-e paginated voucher-serial endpoint. Boro voucher-e scalable,
  kintu naya API + tests + approved frontend-only scope bhangbe. Rejected.

## Design (builder calls)

- **Grouping:** `detail.lines` order-e product group banabe; proti group-e
  `product_name`, `product_code`, `category`, `quantity` thakbe. Serial gulo
  `product_id` diye group korbe. `product_id` kono line-e na pele ekta
  translated "Unknown product" group-e dekhabey — kichu script drop korbe na.
- **Search:** ekta local query state; case-insensitive `includes` match
  `serial_number`, product name ba product code. Kono Debounce/API call nahi.
  Query thakle group header-e `filtered / total` count dekhabey. Query-r
  sathe kono match na pele translated "No matching serials" state.
- **Copy:** per-product button shudhu oi product-er **filtered** serial gulo
  copy korbe; `Copy all` sob group-er **filtered** serial gulo ek line-e ekta
  kore copy korbe. `navigator.clipboard.writeText()` use korbe; success/failure
  translated toast. Clipboard available na hole failure toast dekhabey,
  silent fail korbe na.
- **States:** detail loading skeleton-e naya section-er jonye-o kichu skeleton
  line thakbe. Serial list empty hole translated "No serials recorded" — search
  empty state theke alada.
- **Layout:** product header row + serial list; serial number `font-mono`,
  `break-all`, scrollable list (`max-h-...`). Search input ar copy button
  `min-h-11`; product/copy group header flex wrap korbe. Kono horizontal
  scroll nahi, modal existing `overflow-y-auto`-i use korbe.
- **i18n:** `inventory.issues.detail_serials_*` namespace-e en/bn pair —
  title, search placeholder, empty, no-match, unknown-product, copy, copy_all,
  copied, copy_error, result_count. Hardcoded user-visible English string nahi.

## Left to builder

Follow `writing-plans` for the task breakdown. Verification:
`cd frontend && npm run lint`, `cd frontend && npx tsc --noEmit`, en/bn key
parity check, ar 375/768/1280 check (browser available hole). Backend test
command needed nahi — backend change nahi.
