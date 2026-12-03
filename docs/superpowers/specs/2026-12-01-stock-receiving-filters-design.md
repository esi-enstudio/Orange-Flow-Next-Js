# Stock Receiving Filters Design

## Intent

Help users quickly find receiving vouchers by keeping broad text search immediate and moving structured filters into a clear, responsive filter drawer.

## Goals

- Keep document number, invoice number, and supplier search immediate.
- Add staged status, product, and business-date range filters in the shared right-side filter drawer pattern.
- Show active-filter count and provide a reset action.
- Preserve house scoping, pagination, existing list behavior, bilingual UI, and mobile responsiveness.

## Non-goals

- No new backend query capabilities; the receiving endpoint already accepts status, product ID, and date range.
- No sorting, saved filters, or changes to receiving creation/posting behavior.

## Approaches

1. **Inline filters:** rejected because project UI rules require list filters in the right-side drawer.
2. **Right-side drawer with staged filters:** selected. It follows the GA Query reference and existing receiving API query parameters while keeping search immediate.
3. **Expand backend search/query behavior:** not needed for this scope because the supported filters already cover status, product, and date range.

## Design

Reuse `DateRangePicker` and `EntitySelector`. Keep draft filter state separate from applied state; Apply resets pagination and fetches with the selected filters, while Reset clears the staged and applied filters. Close/backdrop discards unapplied changes. Keep the existing selected-house request header.

## Constraints

- Follow the repository's right-side filter drawer, responsive, accessibility, and en/bn translation requirements.
- Do not add a test runner; validate with frontend lint and TypeScript checks.

## Builder decisions

- Filter fields: status, product, and business-date range.
- Search stays outside the drawer and remains immediate.
- The existing API query parameters are sufficient; no backend changes are planned.
