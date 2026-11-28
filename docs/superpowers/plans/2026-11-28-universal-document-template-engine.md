# Universal Document Template Engine Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Extend the existing document module with authorable document types, a tenant-scoped dynamic field/image registry, richer block types, template-level letterhead control, generic generation inputs, and the frontend needed to use them — without rewriting the AST or PDF engine.

**Architecture:** Extend the current AST-v2 flat-block + `page_break` model in place. Add scoped document-type overrides and a DB-backed field registry as additive models behind services; thread the merged registry through validation, preview and generation. Reuse `employee_documents` as the single private-file record table with a second optional owner for generation inputs, and reuse `resignation_pdf.render_pdf` for output. No nested `pages[]`, drag-drop, custom page sizes, PDF-preview route, or version rollback in this plan.

**Tech Stack:** Next.js App Router (client pages), shadcn/ui + Tailwind CSS v4, Python FastAPI, SQLAlchemy + PostgreSQL, pytest, ESLint + `tsc --noEmit`.

**Spec:** `docs/superpowers/specs/2026-11-28-universal-document-template-engine-design.md` (also read `docs/agents/*` and root `AGENTS.md`).

## Global Constraints

- API prefix is `/api/v1/documents`; list endpoints use `page=1`, `per_page=20`, `per_page <= 100`; error bodies are `{"code", "message", "fields"}`.
- Backend verification uses `cd backend && .venv/bin/python -m pytest -q` (bare `python` is not installed; system `python3` lacks `lxml`).
- `AST_SCHEMA_VERSION = 2` stays unchanged; `MAX_BLOCKS = 300`, `MAX_FIELDS = 100`, `MAX_TEXT = 20000`; `page.format` stays A4.
- Schema changes use `create_all()` plus idempotent `_migrate_*` steps registered in `init_db()`; no Alembic boot path, no UUID primary keys, no new audit architecture. Additive columns need both the ORM definition and the boot migration.
- `house_id NULL` means global; every scoped query filters `house_id`; scoped writes require `X-House-ID` through `require_house_context`.
- Every new permission key must be declared in `backend/config/permissions.json`, granted to the intended role defaults, and checked in the router before data access. Admin/super-admin bypass is existing behaviour.
- Every user-visible string needs matching `en` and `bn` keys in `frontend/src/i18n/translations.ts`. Code, comments, commits and log messages stay English.
- UI uses shadcn + Tailwind, `EntitySelector`, `DateRangePicker`, the right-side filter drawer, the shared page-header pattern, ≥44 px touch targets, and 375/768/1280 layouts with no horizontal scroll. Frontend has **no** test runner; verify with `npm run lint` and `npx tsc --noEmit`.
- Read the relevant guide in `frontend/node_modules/next/dist/docs/` before writing frontend code (per `frontend/AGENTS.md`).
- Work stays on `main`; no worktree or feature branch. Frontend-design/shadcn/tailwind skills guide composition but never override the mandated primitives in `AGENTS.md`.

## Review Focus

1. A house override reusing a global type `code`, or a foreign-house type id sent via `X-House-ID`, must resolve to the house's own effective type or 404 — never another house's row. → Task 2: `test_override_code_and_foreign_type_id_resolve_safely`.
2. Deleting a global type that still has house overrides or live templates, or deleting an override with live templates, must be blocked. → Task 2: `test_delete_type_with_dependents_is_blocked`.
3. An unknown registry key or a changed `source` in `variables_schema` must be rejected, including when a house override exists. → Task 5: `test_registry_rejects_unknown_key_and_source_override`.
4. Editing a house registry field after a template version is saved must not mutate that version's stored schema or previously generated documents. → Task 5: `test_saved_version_schema_is_immutable_under_registry_override`.
5. A generation-input upload with a foreign-house draft or no employee must fail before any file is stored. → Task 11: `test_upload_input_requires_employee_and_house_match`.

---

## File structure

| File | Responsibility |
|---|---|
| `backend/app/services/document_types.py` (new) | Scope-aware type CRUD, override invariants, effective-type lookup, delete guards. |
| `backend/app/services/document_registry.py` (new) | Merge static `VARIABLES` with active house `DocumentField` rows into one validation registry. |
| `backend/app/services/document_inputs.py` (new) | Store/stream generation inputs through `employee_documents` with dual-owner invariant. |
| `backend/app/models/documents.py` | Add `house_id`/`base_type_id` to types, `DocumentField`, `letterhead_mode` on templates. |
| `backend/app/models/employee_document.py` | Add `generated_document_id`/`input_key`, make `employee_id` nullable. |
| `backend/app/services/db_service.py` | Register `_migrate_document_type_scope`, `_migrate_document_fields`, `_migrate_template_letterhead_mode`, `_migrate_document_generation_inputs`. |
| `backend/app/services/document_seed.py` | Seed `DocumentField` rows from `document_ast.VARIABLES`; keep type seeds global. |
| `backend/app/services/document_ast.py` | Add `table`/`list` block types; optional `registry` arg on validators/collectors. |
| `backend/app/services/document_service.py` | Thread `registry` into version creation and validation helpers. |
| `backend/app/services/document_images.py` | Resolve registry-backed image sources. |
| `backend/app/services/document_render.py` | Render `table`/`list` blocks. |
| `backend/app/routers/documents.py` | All new routes, permission guards, registry threading, letterhead-mode enforcement, audit. |
| `backend/config/permissions.json`, `backend/config/modules.py` | New permission keys and `/documents/types` leaf wiring. |
| `frontend/src/app/documents/types/**` (new) | Document type management page and modals. |
| `frontend/src/app/documents/templates/[id]/_components/*`, `page.tsx` | Registry UI, block palette, sample values, version history, letterhead mode. |
| `frontend/src/app/documents/create/page.tsx` | generation-options, validate, upload input, field-level errors. |
| `frontend/src/app/documents/page.tsx` | Right-side filter drawer with `DateRangePicker`. |
| `frontend/src/lib/constants.ts`, `frontend/src/i18n/translations.ts` | Nav leaf and bilingual copy. |

---

## Phase 1 — Foundation: document type management

### Task 1: Scoped document type model, migration and service

**Files:**
- Modify: `backend/app/models/documents.py` (`DocumentType`), `backend/app/services/db_service.py` (`_migrate_documents_module`, `init_db` registration), `backend/app/services/document_seed.py`
- Create: `backend/app/services/document_types.py`
- Test: `backend/tests/test_document_types_management.py`

**Interfaces:**
- Consumes: `DocumentType`, `document_ast.VARIABLES` (seed unchanged), `init_db()` migration ordering.
- Produces:
  - `DocumentType.house_id: int | None`, `DocumentType.base_type_id: int | None`
  - `_migrate_document_type_scope()` registered before `_migrate_documents_module()`
  - `class DocumentTypeError(Exception)` constructed as `DocumentTypeError(status_code: int, code: str, message: str, fields: dict | None = None)`
  - `async def list_document_types(db, *, house_id: int | None, page: int, per_page: int, search: str | None) -> tuple[list[DocumentType], int]`
  - `async def get_effective_type(db, house_id: int | None, *, type_id: int | None = None, code: str | None = None) -> DocumentType`
  - `async def create_document_type(db, *, house_id: int | None, code: str, name: str, name_bn: str | None, number_prefix: str, description: str | None, is_active: bool, user) -> DocumentType`
  - `async def create_type_override(db, *, house_id: int, base_type_id: int, name: str, name_bn: str | None, number_prefix: str, description: str | None, is_active: bool, user) -> DocumentType`
  - `async def update_document_type(db, row: DocumentType, *, house_id: int | None, user, changes: dict) -> DocumentType`
  - `async def delete_document_type(db, row: DocumentType, *, house_id: int | None, user) -> None`

- [ ] **Step 1: Write the failing tests** in `backend/tests/test_document_types_management.py`

```python
def test_global_and_house_codes_coexist(db, house):
    # create global code "NOC" via create_document_type(house_id=None)
    # create override code "NOC" via create_type_override(house_id=house.id, base_type_id=global.id)
    # assert both rows exist and override.base_type_id == global.id

def test_override_rejects_second_override_and_foreign_base(db, other_house_type):
    # create_type_override with base_type_id pointing to another house row raises
    # DocumentTypeError(status_code=422, code="INVALID_OVERRIDE", ...)

def test_get_effective_type_prefers_house_row(db, house, global_type, override):
    # get_effective_type(db, house.id, code="NOC").id == override.id
    # get_effective_type(db, other_house.id, code="NOC").id == global_type.id

def test_migration_document_type_scope_is_idempotent():
    # call _migrate_document_type_scope() twice; assert no exception and indexes exist
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `cd backend && .venv/bin/python -m pytest -q tests/test_document_types_management.py -k "scope or effective or override or migration"`
Expected: FAIL — module `app.services.document_types` missing / `house_id` column absent.

- [ ] **Step 3: Implement the model, migration and service**

Drop `unique=True` from `DocumentType.code`. Add both columns. In `_migrate_document_type_scope()`: drop the legacy single-column `code` unique constraint (PostgreSQL: discover via `pg_constraint`; fresh SQLite: skip), backfill `house_id`/`base_type_id` to `NULL`, then create the six partial indexes named and keyed exactly as in the design doc (`uq_document_types_global_code`, `uq_document_types_house_code`, `uq_document_types_house_override`, `uq_document_types_global_name`, `uq_document_types_house_name`). Register the migration immediately before `_migrate_documents_module()` in `init_db()`. In the service, enforce: global rows have both ids `NULL`; overrides have `house_id`, an active global `base_type_id`, and `code == base.code`; code is immutable on update; delete is soft (`is_deleted`, `deleted_at`, `deleted_by`).

- [ ] **Step 4: Run the tests to verify they pass**

Run: `cd backend && .venv/bin/python -m pytest -q tests/test_document_types_management.py`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add backend/app/models/documents.py backend/app/services/db_service.py backend/app/services/document_seed.py backend/app/services/document_types.py backend/tests/test_document_types_management.py
git commit -m "feat: scope document types with house overrides"
```

### Task 2: Document type API, permissions and audit

**Files:**
- Modify: `backend/app/routers/documents.py` (replace the `GET /types` handler at lines 838-845; add three handlers), `backend/config/permissions.json`, `backend/tests/test_document_types_management.py`

**Interfaces:**
- Consumes: every `document_types.*` signature from Task 1, `log_activity`, `has_permission`, `require_house_context`, `serialize_type`.
- Produces: `GET /api/v1/documents/types`, `POST /api/v1/documents/types`, `PATCH /api/v1/documents/types/{type_id}`, `DELETE /api/v1/documents/types/{type_id}`; permission keys `documents.types.view`, `documents.types.manage`.

- [ ] **Step 1: Write the failing tests** (append to Task 1's test file)

```python
def test_override_code_and_foreign_type_id_resolve_safely(client, house, other_house_type):
    # GET /api/v1/documents/types with X-House-ID returns one entry per code, override wins
    # GET/PATCH/DELETE /types/{other_house_type.id} with this house header -> 404

def test_delete_type_with_dependents_is_blocked(client, db, global_type, override):
    # DELETE global_type -> 409 DOCUMENT_TYPE_IN_USE while override or live template references it
    # DELETE override -> 409 DOCUMENT_TYPE_IN_USE while a live template references it

def test_type_list_is_paginated(client, house):
    # GET /types?page=1&per_page=20 -> {"success": True, "data": [...], "total", "page", "per_page"}

def test_type_mutations_require_permission(client, role_without_types_manage):
    # POST/PATCH/DELETE -> 403; GET -> 200

def test_type_mutations_write_audit_log(client, db):
    # create/update/delete each insert ActivityLog(module="documents", action in {"create","edit","delete"})
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `cd backend && .venv/bin/python -m pytest -q tests/test_document_types_management.py -k "api or paginated or permission or audit or dependents or resolve_safely"`
Expected: FAIL — 404/405 on the new routes, missing permission keys.

- [ ] **Step 3: Implement routes, permission keys and audit**

Keep `GET /types` backward compatible: `data` remains the effective-type list consumed by `/documents/create`, `/documents/templates` and history, with `page`/`per_page`/`total` added alongside it. Map `DocumentTypeError.status_code/code/message/fields` into the project error shape (404 for foreign rows, 409 for in-use, 422 for invalid override, 403 for global writes by non-super-admin). Declare both permission keys under `modules.documents.permissions` and add them to every role default list that currently grants `documents.templates.view`/`manage`. Audit every mutation with `log_activity(..., commit=False)` before the router commit.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `cd backend && .venv/bin/python -m pytest -q tests/test_document_types_management.py`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add backend/app/routers/documents.py backend/config/permissions.json backend/tests/test_document_types_management.py
git commit -m "feat: document type API with scoped permissions and audit"
```

### Task 3: Document type UI and nav/plan wiring

**Files:**
- Create: `frontend/src/app/documents/types/page.tsx`, `frontend/src/app/documents/types/_components/DocumentTypeModal.tsx`, `frontend/src/app/documents/types/_components/DocumentTypeDeleteButton.tsx`
- Modify: `frontend/src/lib/constants.ts`, `frontend/src/i18n/translations.ts`, `backend/config/modules.py`, `backend/tests/test_plan_modules_parity.py`, `backend/tests/test_module_coverage.py`

**Interfaces:**
- Consumes: the four type routes from Task 2, `hasPermission`, `EntitySelector`, `PageGuideModal`, `AccessDenied`, `ConfirmationModal`.
- Produces: nav leaf `/documents/types`, `i18n` namespace `document_types`, leaf→API mapping for `/api/v1/documents/types`.

- [ ] **Step 1: Write the failing parity tests**

```python
def test_document_types_leaf_is_registered():
    assert "/documents/types" in MODULE_LEAF_ROUTES["documents"]

def test_document_types_leaf_maps_to_type_api():
    assert "/api/v1/documents/types" in LEAF_TO_API_PREFIXES["/documents/types"]
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `cd backend && .venv/bin/python -m pytest -q tests/test_plan_modules_parity.py tests/test_module_coverage.py -k "document_types"`
Expected: FAIL — leaf absent.

- [ ] **Step 3: Wire nav, leaves and permissions**

Add `/documents/types` to `MODULE_LEAF_ROUTES["documents"]` and `LEAF_TO_API_PREFIXES` in `backend/config/modules.py`; add the child nav item with `permission: "documents.types.view"` after `Document Templates` in `frontend/src/lib/constants.ts`.

- [ ] **Step 4: Run the parity tests to verify they pass**

Run: `cd backend && .venv/bin/python -m pytest -q tests/test_plan_modules_parity.py tests/test_module_coverage.py`
Expected: PASS.

- [ ] **Step 5: Build the management page and modals**

Standard header (breadcrumb, 40×40 icon, `PageGuideModal`, subtitle, divider); search + right-side filter drawer; desktop table + 375 px cards; skeleton/error/empty states; create/edit modal with code, bilingual names, prefix, description, active, house/global scope and "override global type" choice; delete button with `ConfirmationModal`; all actions `hasPermission("documents.types.manage")`-gated. Add `en` + `bn` keys for every new label, error, title and guide line.

- [ ] **Step 6: Verify and commit**

Run: `cd frontend && npm run lint && npx tsc --noEmit`
Expected: exit 0, no new errors.
Commit with `git commit -m "feat: document type management UI"`.

## Phase 2 — Dynamic field and image-source registry

### Task 4: DocumentField model, migration and seed

**Files:**
- Modify: `backend/app/models/documents.py`, `backend/app/services/db_service.py`, `backend/app/services/document_seed.py`
- Test: `backend/tests/test_document_field_registry.py`

**Interfaces:**
- Consumes: `document_ast.VARIABLES`, `init_db()` ordering.
- Produces: `DocumentField` with columns `house_id`, `key`, `label`, `label_bn`, `source`, `type`, `data_type`, `options_json`, `default_value`, `is_readonly`, `is_required`, `is_active`, `is_built_in`, audit + soft-delete columns; `_migrate_document_fields()`; `async def seed_field_registry(db) -> None`.

- [ ] **Step 1: Write the failing tests**

```python
def test_document_fields_table_and_indexes(db):
    # DocumentField row persists with house_id=None, key="employee_name", is_built_in=True
    # asserts index ix_document_fields_scope exists

def test_seed_creates_one_builtin_row_per_variable(db):
    await seed_field_registry(db)
    assert set(row.key for row in builtins) == set(document_ast.VARIABLES)
    await seed_field_registry(db)  # idempotent; count unchanged

def test_field_scope_uniqueness(db, house):
    # global key "custom_field" and house key "custom_field" coexist; second house duplicate raises IntegrityError
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `cd backend && .venv/bin/python -m pytest -q tests/test_document_field_registry.py`
Expected: FAIL — table/model missing.

- [ ] **Step 3: Implement model, migration and seed**

Add partial unique indexes `uq_document_fields_global_key` / `uq_document_fields_house_key` following the type indexes. Register `_migrate_document_fields()` before `_migrate_documents_module()`. Extend `seed_documents_module()` to call `seed_field_registry()`; seed only missing keys and never overwrite edited rows.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `cd backend && .venv/bin/python -m pytest -q tests/test_document_field_registry.py`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add backend/app/models/documents.py backend/app/services/db_service.py backend/app/services/document_seed.py backend/tests/test_document_field_registry.py
git commit -m "feat: tenant-scoped document field registry table"
```

### Task 5: Merge registry into validation, preview and generation

**Files:**
- Create: `backend/app/services/document_registry.py`
- Modify: `backend/app/services/document_ast.py`, `backend/app/services/document_service.py`, `backend/app/services/document_images.py`, `backend/app/routers/documents.py`
- Test: `backend/tests/test_document_field_registry.py`

**Interfaces:**
- Consumes: `DocumentField`, `document_ast.VARIABLES`, `document_images.resolve_image_sources`, `svc.add_version`, `svc.create_template`.
- Produces:
  - `async def load_registry(db, house_id: int | None) -> dict[str, dict]` — values have keys `label`, `label_bn`, `source`, `type`, `data_type`, `options`, `default_value`, `is_readonly`, `is_required`, `is_built_in`; house rows override static entries by `key`; deactivated rows are omitted.
  - `validate_ast(payload, registry: dict[str, dict] | None = None) -> dict`
  - `validate_variables_schema(payload, ast=None, registry: dict[str, dict] | None = None) -> dict`
  - `resolve_image_sources(db, *, house_id: int, template_id: int, employee, ast: dict, registry: dict[str, dict] | None = None) -> tuple[dict, list]`
  - `svc.create_template(..., registry=None)`, `svc.add_version(..., registry=None)`, `svc._validated_ast(content_json, registry=None)`, `svc._validated_schema(variables_schema, ast, registry=None)`
  - Add `image` and `checkbox` to `document_ast.FIELD_TYPES`; image registry entries use `data_type="image"` and resolver source `employee.document:<doc_type>`.

- [ ] **Step 1: Write the failing tests** (append to Task 4's test file)

```python
def test_registry_rejects_unknown_key_and_source_override(registry):
    # validate_variables_schema({"fields":[{"key":"not_registered"}]}, registry=...) raises AstError "Unknown variable key"
    # changing "source" of "employee_name" raises "Variable source cannot be changed"

def test_house_field_overrides_static_label(registry_with_house_row):
    assert registry["employee_name"]["label"] == house_row.label

def test_registry_image_source_resolves_employee_document(db, house, employee, registry):
    # dynamic source "employee.document:nid" resolves to an employee document data URI

def test_saved_version_schema_is_immutable_under_registry_override(db, house, saved_version, registry):
    # mutate house field label, reload saved version; variables_schema unchanged and render output unchanged
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `cd backend && .venv/bin/python -m pytest -q tests/test_document_field_registry.py -k "registry or immutable"`
Expected: FAIL — `load_registry` missing / validators ignore registry.

- [ ] **Step 3: Implement registry threading**

`load_registry` builds from `VARIABLES`, then overlays active house rows. Validators default `registry=None` to `VARIABLES` so existing tests and old stored versions keep working. `validate_ast` allows registry image keys in addition to `IMAGE_SOURCES`. `resolve_image_sources` handles `employee.document:<doc_type>` via `employee_documents.latest_document`, leaving unknown keys in `missing`. In `backend/app/routers/documents.py`, load the registry once in create-template, add-version, `/variables`, `/render/preview` and `/render/preview-ast`, then pass it down; the generation path uses the schema already frozen in `DocumentTemplateVersion`, so no registry lookup is needed there.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `cd backend && .venv/bin/python -m pytest -q tests/test_document_field_registry.py tests/test_documents_preview_ast.py tests/test_document_ast_image_block.py`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add backend/app/services/document_registry.py backend/app/services/document_ast.py backend/app/services/document_service.py backend/app/services/document_images.py backend/app/routers/documents.py backend/tests/test_document_field_registry.py
git commit -m "feat: merge scoped field registry into validation and rendering"
```

### Task 6: Registry API, permissions and audit

**Files:**
- Modify: `backend/app/routers/documents.py`, `backend/config/permissions.json`, `backend/tests/test_document_field_registry.py`

**Interfaces:**
- Consumes: `load_registry`, `DocumentField`, `log_activity`, `has_permission`.
- Produces: `GET/POST/PATCH/DELETE /api/v1/documents/fields`, permission keys `documents.fields.view`, `documents.fields.manage`.

- [ ] **Step 1: Write the failing tests**

```python
def test_registry_api_lists_builtins_and_house_rows(client, house):
    # GET /fields -> built-ins plus house row, label_bn present, is_built_in flag

def test_registry_api_blocks_builtin_key_edit_and_global_write(client, non_super_admin):
    # PATCH built-in -> 403; POST global row by non-super-admin -> 403

def test_registry_api_audits_mutations(client, db):
    # POST/PATCH/DELETE insert ActivityLog(module="document_template")
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `cd backend && .venv/bin/python -m pytest -q tests/test_document_field_registry.py -k "api"`
Expected: FAIL — routes missing.

- [ ] **Step 3: Implement routes and permission keys**

List returns registry entries serialized from `load_registry`. Create/update/delete operate on house rows only; built-in key edits and global writes require super admin. Validate `key` against `PLACEHOLDER_RE`, `type` against `FIELD_TYPES`, and `source` against the allowed dotted prefixes. Soft-delete rows and block deletion when a published `variables_schema` references the key. Declare and grant both permission keys exactly as in Task 2; audit every mutation.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `cd backend && .venv/bin/python -m pytest -q tests/test_document_field_registry.py`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add backend/app/routers/documents.py backend/config/permissions.json backend/tests/test_document_field_registry.py
git commit -m "feat: field registry API with permissions and audit"
```

## Phase 3 — Authoring capabilities

### Task 7: Template letterhead mode

**Files:**
- Modify: `backend/app/models/documents.py`, `backend/app/services/db_service.py`, `backend/app/services/document_service.py`, `backend/app/routers/documents.py`, `backend/tests/test_document_letterhead_mode.py` (new)

**Interfaces:**
- Consumes: `_resolve_letterhead_for_house` (`backend/app/routers/documents.py:185-201`), `svc.resolve_letterhead`, `house_letterhead.image_fs_path`, `svc.create_template`, `svc.update_template`.
- Produces: `DocumentTemplate.letterhead_mode: str` with values `none | global | house`, default/backfill `house`; `_migrate_template_letterhead_mode()`; generation honours the mode.

- [ ] **Step 1: Write the failing tests**

```python
@pytest.mark.parametrize("mode,expect_house_image", [("none", False), ("global", False), ("house", True)])
def test_letterhead_mode_controls_generation(db, house, mode, expect_house_image):
    # saved version + configured house image; generated HTML contains house image only when expect_house_image
    # mode="global" still uses the legacy letterhead record

def test_letterhead_mode_migration_default_is_house(db):
    assert DocumentTemplate(...).letterhead_mode == "house"
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `cd backend && .venv/bin/python -m pytest -q tests/test_document_letterhead_mode.py`
Expected: FAIL — column absent.

- [ ] **Step 3: Implement mode, migration and resolution**

Add the column and idempotent boot migration. Accept `letterhead_mode` in template create/update payloads and in `svc.create_template`/`update_template` changes. In `_render_document_version`, short-circuit letterhead resolution to `None` for `none`; for `global`, call `svc.resolve_letterhead` directly (skip the house-image-first helper); for `house`, keep the current helper unchanged. Saved documents keep their own letterhead snapshots, so old output is unchanged.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `cd backend && .venv/bin/python -m pytest -q tests/test_document_letterhead_mode.py tests/test_documents_templates.py -k "letterhead or template"`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add backend/app/models/documents.py backend/app/services/db_service.py backend/app/services/document_service.py backend/app/routers/documents.py backend/tests/test_document_letterhead_mode.py
git commit -m "feat: template-level letterhead mode"
```

### Task 8: Additive `table` and `list` AST blocks

**Files:**
- Modify: `backend/app/services/document_ast.py`, `backend/app/services/document_render.py`, `backend/tests/test_document_ast_blocks.py` (new)

**Interfaces:**
- Consumes: `BLOCK_TYPES`, `ALIGNMENTS`, `_block_html`, `validate_ast`, `MAX_TEXT`.
- Produces: normalized shapes
  - `table`: `{"id", "type": "table", "rows": list[list[str]], "header_row": bool, "widths_mm": list[float], "align": str}`
  - `list`: `{"id", "type": "list", "items": list[str], "ordered": bool, "align": str}`
  - Limits: `MAX_TABLE_ROWS = 50`, `MAX_TABLE_COLS = 20`, `MAX_LIST_ITEMS = 100`, cell/item text clamped to 2000 chars, `widths_mm` clamped to 10–190.

- [ ] **Step 1: Write the failing tests**

```python
def test_table_block_normalises_and_clamps():
    # assert exact normalized dict for a 2x2 table with header_row=True, widths_mm=[30, 140], align="center"
    # assert over-wide width clamps to 190 and over-long cell text to 2000

def test_list_block_normalises_and_rejects_over_limit():
    # ordered list with 3 items; 101 items raises AstError

def test_table_and_list_render_escaped_html():
    # cell "<script>alert(1)</script>" appears escaped in render_html output; no raw <script>

def test_old_v2_ast_without_new_blocks_still_validates():
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `cd backend && .venv/bin/python -m pytest -q tests/test_document_ast_blocks.py`
Expected: FAIL — unknown block types.

- [ ] **Step 3: Implement validation and rendering**

Add `table`/`list` to `BLOCK_TYPES`; normalize in `validate_ast` with the pinned limits; extend `collect_variables` to scan `rows` and `items`; add escaped `<table>`/`<ol>`/`<ul>` branches in `document_render._block_html` using the existing `_substitute`/escaping path.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `cd backend && .venv/bin/python -m pytest -q tests/test_document_ast_blocks.py tests/test_document_render_image.py tests/test_document_ast_image_block.py`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add backend/app/services/document_ast.py backend/app/services/document_render.py backend/tests/test_document_ast_blocks.py
git commit -m "feat: table and list blocks in document AST"
```

### Task 9: Editor options — registry, version history, metadata, letterhead mode

**Files:**
- Modify: `frontend/src/app/documents/templates/[id]/_components/OptionsPanel.tsx`, `frontend/src/app/documents/templates/[id]/page.tsx`, `frontend/src/i18n/translations.ts`

**Interfaces:**
- Consumes: `GET /api/v1/documents/fields`, `GET .../templates/{id}/versions`, `PATCH .../templates/{id}`, `POST .../versions`.
- Produces: editor state actions for registry CRUD, version selection and template metadata.

- [ ] **Step 1: Add real sample values and version-history state**

Replace the permanently empty `previewValues` with editable inputs for the schema's non-readonly fields; store selected version number from the versions list and pass it to the saved-preview request. Add registry UI sections: list built-ins + house rows, add/edit house fields (bilingual labels, type, source, options, default, required, readonly, active), with `EntitySelector` only where an entity is chosen. Add template metadata controls for `name`, `description`, `is_active`, `is_default` and `letterhead_mode` via `PATCH /templates/{id}`. Render the existing read-only-global notice when `editable` is false.

- [ ] **Step 2: Verify**

Run: `cd frontend && npm run lint && npx tsc --noEmit`
Expected: exit 0, no new errors.

- [ ] **Step 3: Commit**

```bash
git add frontend/src/app/documents/templates/'[id]'/_components/OptionsPanel.tsx frontend/src/app/documents/templates/'[id]'/page.tsx frontend/src/i18n/translations.ts
git commit -m "feat: editor registry, version history and template metadata"
```

### Task 10: Editor block palette and layout controls

**Files:**
- Modify: `frontend/src/app/documents/templates/[id]/_components/editorTypes.ts`, `frontend/src/app/documents/templates/[id]/_components/OptionsPanel.tsx`, `frontend/src/app/documents/templates/[id]/_components/PageList.tsx`, `frontend/src/i18n/translations.ts`

**Interfaces:**
- Consumes: `makeBlock`, `addOptions`, `splitPages`, the AST shapes from Task 8.
- Produces: `table` and `list` entries in `addOptions`, editable `bold`/`line_height` for heading/paragraph, and a translated save validation banner.

- [ ] **Step 1: Implement**

Add `table`/`list` to `BlockType`, `makeBlock()` defaults and `addOptions`; expose cell/row/item editing, `header_row`, `ordered`, `widths_mm` and alignment in the property panel; wire `bold` and `line_height` (already present in AST defaults, clamped 6–40 and 1.0–3.0); keep the 300-block cap; show translated `INVALID_TEMPLATE` errors on save/publish. No drag-drop or custom select — use shadcn/EntitySelector primitives.

- [ ] **Step 2: Verify**

Run: `cd frontend && npm run lint && npx tsc --noEmit`
Expected: exit 0, no new errors.

- [ ] **Step 3: Commit**

```bash
git add frontend/src/app/documents/templates/'[id]'/_components frontend/src/i18n/translations.ts
git commit -m "feat: editor table/list blocks and typography controls"
```

## Phase 4 — Generation UX

### Task 11: Generation input storage and endpoints

**Files:**
- Modify: `backend/app/models/employee_document.py`, `backend/app/services/db_service.py`, `backend/app/routers/documents.py`, `backend/config/permissions.json`
- Create: `backend/app/services/document_inputs.py`
- Test: `backend/tests/test_document_generation_inputs.py` (new)

**Interfaces:**
- Consumes: `employee_documents` helpers, `GeneratedDocument`, `require_house_context`, `log_activity`.
- Produces:
  - `EmployeeDocument.employee_id` nullable; `generated_document_id: int | None`; `input_key: str | None`; index `(generated_document_id, input_key)`; owner invariant `ck_employee_document_owner`.
  - `async def store_generation_input(db, *, document: GeneratedDocument, employee: Employee, input_key: str, upload, user) -> EmployeeDocument`
  - `async def get_generation_input(db, *, document_id: int, input_key: str, house_id: int) -> EmployeeDocument`
  - Routes `POST /api/v1/documents/upload-input`, `GET /api/v1/documents/{document_id}/inputs/{input_key}/file`.

- [ ] **Step 1: Write the failing tests**

```python
def test_upload_input_requires_employee_and_house_match(client, db, foreign_house_draft, draft_without_employee):
    # foreign-house draft -> 404 and no EmployeeDocument row
    # draft without employee -> 422 INPUT_EMPLOYEE_REQUIRED and no file on disk

def test_upload_input_stores_private_file_and_metadata(client, db, draft, employee, png_upload):
    # row has employee_id, generated_document_id, input_key, house_id, original filename, mime, size
    # download endpoint streams bytes; download with other-house header -> 404

def test_owner_invariant_is_enforced(db, house, generated_document):
    # row with both employee_id and generated_document_id NULL raises
    # row with only generated_document_id succeeds (future employee-less input)
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `cd backend && .venv/bin/python -m pytest -q tests/test_document_generation_inputs.py`
Expected: FAIL — routes/columns/services absent.

- [ ] **Step 3: Implement schema, service and routes**

Add nullable `employee_id`, the two columns and the index; enforce the owner invariant in the service on all databases and add the PostgreSQL `CHECK`. Reuse existing `employee_documents` MIME/size validation and private `store_image_document` — do not create a new storage root. `store_generation_input` writes both owner ids and `input_key = <registry field key>`; the download route checks the document's `house_id` before delegating to `employee_documents.document_file_path`. Add `documents.create`/`documents.edit` guards and audit both routes.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `cd backend && .venv/bin/python -m pytest -q tests/test_document_generation_inputs.py tests/test_employee_document_storage.py`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add backend/app/models/employee_document.py backend/app/services/db_service.py backend/app/services/document_inputs.py backend/app/routers/documents.py backend/config/permissions.json backend/tests/test_document_generation_inputs.py
git commit -m "feat: generation inputs in private employee document storage"
```

### Task 12: Generation options and validation endpoints

**Files:**
- Modify: `backend/app/routers/documents.py`, `backend/config/permissions.json`, `backend/tests/test_document_generation_inputs.py`

**Interfaces:**
- Consumes: `get_effective_type`, `load_registry`, `svc.latest_version`, `document_ast.collect_required_image_keys`.
- Produces: `GET /api/v1/documents/generation-options`, `POST /api/v1/documents/validate`.

- [ ] **Step 1: Write the failing tests**

```python
def test_generation_options_returns_house_effective_template_and_fields(client, house):
    # type override is returned, global template list still available, fields come from published schema

def test_validate_reports_missing_required_image_before_any_draft_write(client, db):
    # POST /validate with required image absent -> 422 IMAGE_SOURCE_MISSING and no GeneratedDocument row

def test_generation_options_foreign_template_is_excluded(client, other_house_template):
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `cd backend && .venv/bin/python -m pytest -q tests/test_document_generation_inputs.py -k "options or validate"`
Expected: FAIL — routes missing.

- [ ] **Step 3: Implement routes**

`generation-options` accepts `document_type_id` (effective lookup), returns active published templates house-scoped, the registry fields and required image keys. `validate` accepts the same payload shape as draft `POST /documents` but performs no writes: re-resolve type/template/employee, run `svc._validated_schema`, check required fields and `collect_required_image_keys`, and return `{"success": True, "data": {"valid": true}}` or the standard error shape. Guard both with `documents.create`/`documents.templates.view`.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `cd backend && .venv/bin/python -m pytest -q tests/test_document_generation_inputs.py`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add backend/app/routers/documents.py backend/config/permissions.json backend/tests/test_document_generation_inputs.py
git commit -m "feat: generation options and dry-run validation endpoints"
```

### Task 13: Create Document page — options, uploads, field errors

**Files:**
- Modify: `frontend/src/app/documents/create/page.tsx`, `frontend/src/i18n/translations.ts`

**Interfaces:**
- Consumes: `generation-options`, `validate`, `upload-input`, existing draft/generate/download flow.
- Produces: schema-driven upload controls for registry fields with `data_type="image"`.

- [ ] **Step 1: Implement**

Replace the direct type/template fetches with `generation-options`; call `validate` before Generate and render field-level errors from `fields` next to the matching input (keep the existing banner for non-field errors). Ensure a draft exists before the first image upload: if no draft id is present, call `POST /api/v1/documents` once with the selected type/template/employee and reuse the returned id for all later `PATCH`/`upload-input` calls. Render an upload control for each image field that calls `upload-input` with that draft id, shows the private preview via the authenticated file endpoint, and offers replace/remove; keep employee selection mandatory; preserve `X-House-ID`, debounced preview and permission gates.

- [ ] **Step 2: Verify**

Run: `cd frontend && npm run lint && npx tsc --noEmit`
Expected: exit 0, no new errors.

- [ ] **Step 3: Commit**

```bash
git add frontend/src/app/documents/create/page.tsx frontend/src/i18n/translations.ts
git commit -m "feat: template-driven generation inputs and field errors"
```

### Task 14: History filter drawer

**Files:**
- Modify: `frontend/src/app/documents/page.tsx`, `frontend/src/i18n/translations.ts`

**Interfaces:**
- Consumes: existing filter components under `frontend/src/components/filters/` and `DateRangePicker`.
- Produces: no API change.

- [ ] **Step 1: Implement**

Move search, status, document type and date range out of the inline filter section into the project's right-side filter drawer; replace the two native `input[type=date]` with `DateRangePicker`; keep apply/clear behaviour, 20-row pagination, summary cards, desktop table and mobile cards unchanged; add bilingual copy.

- [ ] **Step 2: Verify**

Run: `cd frontend && npm run lint && npx tsc --noEmit`
Expected: exit 0, no new errors.

- [ ] **Step 3: Commit**

```bash
git add frontend/src/app/documents/page.tsx frontend/src/i18n/translations.ts
git commit -m "feat: document history filter drawer"
```

## Phase 5 — Verification and hardening

### Task 15: Full verification, responsive and locale pass

**Files:** none (review/fix only)

- [ ] **Step 1: Run backend suites**

Run: `cd backend && .venv/bin/python -m pytest -q`
Expected: all pass, no new failures.

Run: `cd backend && .venv/bin/python -m pytest -q tests/test_entitlement.py tests/test_house_access_guard.py tests/test_tenant_isolation.py`
Expected: all pass.

Run: `cd backend && .venv/bin/python -m pytest -q tests/test_plan_modules_parity.py tests/test_module_coverage.py`
Expected: all pass.

- [ ] **Step 2: Run frontend checks**

Run: `cd frontend && npm run lint && npx tsc --noEmit`
Expected: exit 0, 0 errors.

- [ ] **Step 3: Manual checklist**

Check every new/modified page at 375/768/1280 px for no horizontal scroll and ≥44 px touch targets; toggle en/bn and verify browser title, `<html lang>`, breadcrumbs, subtitles, empty/error states and all new keys; verify global rows are read-only for non-super-admin; verify generated PDFs from before these changes still download unchanged.

- [ ] **Step 4: Final diff review**

Run: `git diff --stat && git status --short`
Expected: only intended files changed, no worktree/branch changes, no application code edited outside the tasks above.

---

## Self-review notes

- Spec coverage: type management → Tasks 1–3; field/image registry → 4–6; template version display/letterhead → 7, 9; richer blocks → 8, 10; generation options/validate/upload → 11–13; filter drawer → 14; hardening → 15. Explicit non-goals (drag-drop, nested `pages[]`, custom page size, PDF preview, rollback) are intentionally absent.
- Backward compatibility: existing `GET /types` response shape, static-validator defaults, seeded global types and old `DocumentVersion` snapshots are preserved by Tasks 1, 2 and 5.
- Type consistency: `DocumentTypeError`, `load_registry`, `get_effective_type`, `store_generation_input`, `letterhead_mode` and the `table`/`list` shapes use the same names in every task that references them.
- Execution handoff: no execution method has been supplied yet — ask the human partner to review, then choose subagent-driven or native.
