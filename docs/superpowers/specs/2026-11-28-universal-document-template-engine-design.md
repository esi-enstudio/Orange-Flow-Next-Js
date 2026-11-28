# Universal document template engine — extension design

Date: 2026-11-28
Status: Draft — awaiting approval

## Intent

Extend the existing document module into a reusable multi-page document engine without rewriting it. The system already has: template CRUD + house/global scope, append-only template versions, a flat AST with `page_break` blocks, image blocks backed by employee documents or private template assets, letterhead/signatory resolution, `resignation_pdf.render_pdf`-based generation, immutable `DocumentVersion` snapshots, generated-document history, RBAC and `X-House-ID` isolation.

This design adds the missing capabilities from the universal-engine spec as additive, independently shippable phases. It extends (does not supersede) `2026-11-26-template-editor-workspace-design.md`.

## Confirmed decisions

| Decision | Choice | Reason |
|---|---|---|
| Architecture | Extend in place | Keep AST v2 flat blocks and the A4 flow renderer; reuse existing PDF, letterhead and private-storage services. Lowest migration risk. |
| Document type scope | `house_id` nullable + scoped uniqueness | Global seeded rows stay global; houses define explicit overrides of a global row. A global `UNIQUE(code)` cannot coexist with an override that reuses that code, so uniqueness becomes per-scope. Satisfies the tenancy rule. |
| Generation input owner | Employee required now, dual-owner storage | Initial flow always has an employee, and `employee_documents` already has private storage + validation + streaming. The table gains a second optional owner so employee-less inputs need no new attachment system later. |
| Dynamic fields | DB-backed registry | Tenant-scoped registry table plus editor UI so administrators add fields and image sources without code changes. |
| Page model | Keep `page_break` | No nested `pages[]` rewrite in this delivery. Per-page size/header/footer remain out of scope. |
| Authoring canvas | No drag-drop / absolute positioning | Renderer is flow-based; adding it would require a renderer rewrite. Explicit deferral. |

## Non-goals for this delivery

- WYSIWYG drag-and-drop, resize handles, absolute/fixed positioning, two/three-column containers.
- A5/Letter/custom page size and per-page dimensions (A4 stays hardcoded in AST validation and PDF).
- PDF preview endpoint (preview stays HTML); CSS page-number margin boxes.
- Version rollback, unpublish, diff, or scheduled publishing.
- Changing `ActivityLog` to carry `house_id`, or introducing Alembic as the boot path.
- A new self-contained attachment subsystem for generation inputs.

---

## Architecture

### 1. Data model changes

All changes use `create_all()` plus idempotent `_migrate_*` steps registered in `init_db()` (`backend/app/services/db_service.py`). No new Alembic boot path.

**`DocumentType` (`document_types`) — clarification**

The previously stated "globally unique code + house override" was contradictory: `code = Column(..., unique=True)` prevents a house row from reusing a global code, so no override could exist. Scoped uniqueness replaces it.

Columns:
- `house_id = Column(Integer, ForeignKey("houses.id"), nullable=True, index=True)` — `NULL` means global default.
- `base_type_id = Column(Integer, ForeignKey("document_types.id"), nullable=True, index=True)` — set only on an override row; points to the global row it replaces.
- Remove `unique=True` from `code`; uniqueness is enforced by partial indexes created in `_migrate_document_type_scope()`.

Constraints and migration (idempotent, dialect-aware):
- Drop the legacy single-column unique constraint on `code`. On PostgreSQL find it via `pg_constraint`; on a fresh SQLite test database it does not exist. This is the only destructive DDL.
- `CREATE UNIQUE INDEX IF NOT EXISTS uq_document_types_global_code ON document_types (code) WHERE house_id IS NULL AND is_deleted = false`
- `CREATE UNIQUE INDEX IF NOT EXISTS uq_document_types_house_code ON document_types (house_id, code) WHERE house_id IS NOT NULL AND is_deleted = false`
- `CREATE UNIQUE INDEX IF NOT EXISTS uq_document_types_house_override ON document_types (house_id, base_type_id) WHERE house_id IS NOT NULL AND base_type_id IS NOT NULL AND is_deleted = false`
- `CREATE UNIQUE INDEX IF NOT EXISTS uq_document_types_global_name ON document_types (lower(name)) WHERE house_id IS NULL AND is_deleted = false`
- `CREATE UNIQUE INDEX IF NOT EXISTS uq_document_types_house_name ON document_types (house_id, lower(name)) WHERE house_id IS NOT NULL AND is_deleted = false`
- Backfill existing rows to `house_id = NULL`, `base_type_id = NULL`; seeded codes stay global.

Service invariants in the new `backend/app/services/document_types.py`:
- Global row: `house_id NULL`, `base_type_id NULL`. House row: `house_id NOT NULL`, `base_type_id` = an active global row id, and `code` must equal that global row's `code`. Overrides of overrides are rejected (`base_type.house_id` must be `NULL`).
- An override copies all editable fields (`name`, `name_bn`, `number_prefix`, `description`, `is_active`) at creation and then edits them independently; there is no field-level inheritance. Its `code` is immutable afterwards. One override per global type per house.
- Numbering stays collision-free: `DocumentNumberSequence` is keyed by `(house_id, document_type_id, year)`, and an override is a distinct `document_type_id`.

Lookup precedence:
1. `get_effective_type(db, house_id, code_or_id)` uses the active, undeleted row belonging to that house when one exists.
2. Otherwise it falls back to the active, undeleted global row with the same code (or id).
3. Another house's rows are never read. `GET /types` starts from globals and overlays the house's overrides keyed by `code`, so each logical type appears once, flagged with `is_override` and `base_type_id`.
4. Templates store the concrete `document_type_id`, so a house template points at the override while seeded global templates keep the global id. Deleting a global type is blocked while an override or live template references it; deleting an override is blocked while live templates reference it.

**New `DocumentField` (`document_fields`) — dynamic field / image-source registry**
- Columns: `id`, `house_id` nullable, `key`, `label`, `label_bn`, `source`, `data_type`, `field_type`, `options_json` JSONB, `default_value`, `is_readonly`, `is_required`, `is_active`, `is_built_in`, `created_by`, `updated_by`, `created_at`, `updated_at`, `is_deleted`, `deleted_at`, `deleted_by`.
- Index `ix_document_fields_scope` on `(house_id, is_active)`; partial unique indexes on `key` for global and house scopes, mirroring templates.
- Seeded from the current `document_ast.VARIABLES` with `is_built_in=True`; built-in rows may be deactivated but not key-edited.
- `document_ast.validate_variables_schema(..., registry=None)` and `collect_variables(..., registry=None)` keep the static `VARIABLES` as the default so existing unit tests and pure callers stay valid. API/service callers pass a merged registry.
- New `backend/app/services/document_registry.py`: `load_registry(db, house_id)` merges static built-ins with active house rows (house override wins by `key`), and returns text fields plus `data_type="image"` entries. `document_images.resolve_image_sources` uses the same merged registry for resolver keys; the two existing keys (`resignation_letter`, `employee_nid`) remain built in.

**`DocumentTemplate`**
- Add `letterhead_mode = Column(String(16), nullable=False, default="house")` with values `none | global | house`; migration backfills `"house"` so current output is unchanged.
- Generation `_resolve_letterhead`: `none` skips letterhead entirely; `global` uses `svc.resolve_letterhead` only; `house` keeps today's house-image-first behaviour.
- No new status column — `is_active` + published version remain the lifecycle.

**Generation inputs — clarification**

Confirmed: requiring an employee for the initial implementation is appropriate. The spec's workflow always selects one, `EmployeeDocument` already carries `house_id`, and the existing service provides MIME/size validation, private storage and authenticated streaming. Building a second upload pipeline now would duplicate that functionality.

Future employee-less inputs are supported without a new attachment system by making `employee_documents` the single private-file record table with two possible owners:
- Change `EmployeeDocument.employee_id` to `nullable=True` and add `generated_document_id = Column(Integer, ForeignKey("generated_documents.id"), nullable=True, index=True)` plus `input_key = Column(String(100), nullable=True)`, with an index on `(generated_document_id, input_key)`.
- Add owner invariant `ck_employee_document_owner`: exactly one of `employee_id` and `generated_document_id` is non-null. Enforce it in the service on every database; add the DB-level `CHECK` on PostgreSQL.
- Existing rows keep `employee_id`, so employee endpoints and `latest_document`/`latest_nid_documents` queries are unchanged in behaviour.
- `POST /upload-input` initially writes both `employee_id` (from the draft) and `generated_document_id`, with `input_key` set to the registry field key. A future employee-less generation input writes `employee_id = NULL` and only `generated_document_id`; no new table, storage root or streaming service is needed.
- All reads remain `house_id`-scoped, and the document-scoped download endpoint checks the document's house before streaming. Raw storage paths are never returned.

### 2. API changes

All routes stay under `/api/v1/documents` and follow `api-conventions.md` (pagination, error shapes). Every new mutation calls `log_activity` with `commit=False`; the router commits.

| Route | Change |
|---|---|
| `GET /api/v1/documents/types` | Now scope-aware (`X-House-ID`), paginated; returns global types plus house overrides. |
| `POST /api/v1/documents/types` | New; super admin only for global rows. |
| `PATCH /api/v1/documents/types/{id}` | New; scope-checked. |
| `DELETE /api/v1/documents/types/{id}` | New; soft delete, blocked when published templates reference the type. |
| `GET /api/v1/documents/fields` | New; paginated registry list (built-ins + house rows). |
| `POST /api/v1/documents/fields/{id}` style | New `POST`, `PATCH`, `DELETE` for house registry rows; global/built-in writes super-admin only. |
| `GET /api/v1/documents/generation-options` | New; given `document_type_id`, returns templates, fields and required image keys from the published version. |
| `POST /api/v1/documents/validate` | New; validates a draft payload (template, employee, fields, required images) without writing. |
| `POST /api/v1/documents/upload-input` | New; private upload bound to a draft document + input key. |
| `GET /api/v1/documents/{id}/inputs/{input_key}/file` | New; authenticated, house-scoped stream. |
| `GET /api/v1/documents/templates/{id}/versions` | Already exists; used by the new version-history UI. |
| `PATCH /api/v1/documents/templates/{id}` | Add `letterhead_mode` to the accepted payload. |

New permission keys in `backend/config/permissions.json`: `documents.types.view`, `documents.types.manage`, `documents.fields.view`, `documents.fields.manage`. Grant to admin/Distributor/Manager defaults consistently with `documents.templates.*`. Every key is enforced in the router before any data access.

### 3. AST and rendering (additive v2)

`AST_SCHEMA_VERSION` stays `2`. New block types are additive and old templates remain valid.

| Block | Shape | Renderer |
|---|---|---|
| `table` | `rows: string[][]`, `header_row: bool`, `widths_mm: number[]`, `align` | Escaped HTML `<table>` with fixed layout; plain text cells only. |
| `list` | `items: string[]`, `ordered: bool` | Escaped `<ol>/<ul>`. |
| `heading` / `paragraph` | Existing `bold` and `line_height` fields get UI controls | No renderer change. |
| `image` | `source_kind` may be `manual`, `dynamic`, or a registry key | Resolver consults merged registry; unknown key → `missing_images`. |

Variable substitution continues to escape text before injection. `validate_ast` still rejects unknown block types, so new blocks must be added to `BLOCK_TYPES` with full normalisation and clamping tests.

### 4. Frontend

- **New page** `/documents/types`: document type list + create/edit/delete modal, bilingual names, code, prefix, active flag, house/global scope, template count. Standard page header, `EntitySelector` for house, right-side filter drawer with `DateRangePicker` where dates are used, skeleton, permission gate, responsive table/card split.
- **Nav + plan wiring**: add `/documents/types` leaf to `frontend/src/lib/constants.ts` `navItems`, `backend/config/modules.py` `MODULE_LEAF_ROUTES`, `PATH_TO_MODULE`, `LEAF_TO_API_PREFIXES`, and `DynamicPageTitle` mapping. Run plan-module parity tests.
- **Editor** (`/documents/templates/[id]`): add `table` and `list` block buttons; wire `bold`/`line_height`; add sample-value editor (`previewValues` is currently permanently `{}`); add version-history panel using the existing versions endpoint; add letterhead-mode select; render the existing read-only-global notice; show field-level validation errors on save/publish.
- **Field registry UI**: in the editor options panel, list/register text and image fields with bilingual labels, source, type, options, default, required and readonly. Built-ins show locked keys.
- **Create page**: use `generation-options`; render field-level API errors next to inputs; show upload control for `image` fields and call `upload-input`; keep employee autofill and live preview.
- **History page**: replace inline date inputs with the mandated right-side filter drawer + `DateRangePicker`.
- All new strings get `en` and `bn` keys in `frontend/src/i18n/translations.ts`. All new buttons/actions are `hasPermission`-gated. Touch targets stay ≥44 px; verify 375/768/1280 with no horizontal scroll.

### 5. Tenancy, security, audit

- Every new query is house-scoped; global rows are readable by all houses but writable only by super admin.
- Document type deletion blocked while published templates reference it; field deletion blocked while a published `variables_schema` references its key.
- Uploads: allow-list MIME, max size, private storage, authenticated streaming, no path disclosure.
- `validate` and `generation-options` are read-only and use the same permission as preview/create.
- Every mutation writes `log_activity` with `module="document_template"` or `"documents"` as appropriate.

---

## Delivery phases (each phase complete, never a subset)

1. **Foundation** — document type scope + CRUD API/UI/permissions/nav/i18n/audit + tests.
2. **Registry** — `document_fields` table, seed, merged validation, registry API, editor UI + tests.
3. **Authoring** — table/list blocks, bold/line-height controls, sample values, version history, letterhead mode + tests.
4. **Generation UX** — generation-options, validate, upload-input, field-level errors, history filter drawer + tests.
5. **Hardening** — full suite, lint, typecheck, responsive/locale checklist, diff review.

## Verification (per AGENTS.md)

- `cd backend && python -m pytest -q`
- `cd backend && python -m pytest -q tests/test_entitlement.py tests/test_house_access_guard.py tests/test_tenant_isolation.py` (tenancy/billing)
- `cd backend && python -m pytest -q tests/test_plan_modules_parity.py tests/test_module_coverage.py` (new nav/leaf/module keys)
- `cd frontend && npm run lint`
- `cd frontend && npx tsc --noEmit`
- Manual 375/768/1280 check on every new/modified page.

No frontend test runner will be added.
