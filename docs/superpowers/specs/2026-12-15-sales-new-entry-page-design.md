# Field Sales New Entry Page Design

## Intent
Replace the `/sales` New Sale modal with a dedicated `/sales/new` page and make sale attribution follow employee type and route.

## Goals
- Add first-line `Type` and `Business date` controls.
- Support RSO, BP, Counter, and other configured employee types.
- Filter the Employee field by selected type.
- Display employee names with DMS code and iTopUp/pool identifier.
- Remove Retailer fields and use the RSO's active route for the selected business date.
- Keep existing sale items, payment, iTopUp, draft, submit, validation, permission, house isolation, and audit behavior.

## Approaches
- Dedicated page: create `/sales/new` and navigate from `/sales`; this gives the clearest mobile form and browser back workflow.
- Page + API payload extension: add route and identifier data to `/api/v1/sales/employees`, preserving the existing sales create/update contracts.

## Rules
- Employee format: `Employee name`, second line `DMS code · iTopUp number` for RSO or `DMS code · pool number` for BP; BP/Counter fallback rules are defined by the existing employee identifier conventions.
- RSO route: from active `EmployeeRoute` links whose route is active and whose `visit_days` contains the selected business date weekday.
- If no matching route exists, leave Route empty and show a validation error rather than guessing.
- Route display format: `Route code · Route name`.
- Page root follows dashboard width and no outer padding.
- Add Page Guide content, bilingual strings, permission gating, and 375/768/1280 responsive behavior.
