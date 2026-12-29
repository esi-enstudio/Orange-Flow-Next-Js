# Transactions Report Default House

## Intent

Show transaction records immediately on `/reports/transactions` for one house. Use the user's active assigned house; when no active house is available, use the first accessible house. A user assigned to one house therefore sees that house selected. Keep the existing default report type (`C2C`), current-month period, and filter drawer for changing filters.

## Scope and constraints

- Do not change backend filtering or house-access rules.
- Do not choose a house outside `houses/accessible` or the user's `selectedHouse`.
- Keep existing manual filter behavior after the initial report is loaded.
- No new user-visible copy is needed.

## Approaches

- **Auto-load the report (chosen):** initialize the report with the active/assigned house and existing defaults, then fetch automatically. This directly fulfills “show records by default.”
- **Preselect only:** populate the house field but retain the Apply gate. This leaves the page blank on first load, so it does not meet the request.

## Design

When auth and accessible-house data are ready, fill an unset report house from `selectedHouse`, falling back to the first accessible house. Initialize the default month and mark filters applied only once a house is available, so the existing report fetch path displays records. Do not overwrite an already selected house.
