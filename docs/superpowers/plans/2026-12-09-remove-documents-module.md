# Remove the Documents Module Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Delete the Documents module, the document-automation engine, Resignation Documents and House Letterhead from the product, including their database tables and columns.

**Architecture:** Remove the backend engine as one unit so the app stays importable (routers, models, services, schemas, adjacent routers, boot migrations), then remove nav/routes/UI, then strip config, permissions, translations and tests. A guarded one-shot boot migration drops the 12 tables and the two feature-specific column sets, and purges the removed permission rows.

**Tech Stack:** FastAPI, SQLAlchemy async (PostgreSQL live, SQLite in tests), Alembic; Next.js App Router, TypeScript, Tailwind, lucide-react.

**Spec:** `docs/superpowers/specs/2026-12-09-remove-documents-module-design.md`

## Global Constraints

- Work on `main`; no worktree or feature branch.
- Do not commit: the working tree already contains unrelated uncommitted changes from the iTopUp task.
- Never touch `stock_documents`, `house_documents` rows, `employee_documents` rows, or `houses.proprietor_signature_path`.
- House documents (signature + scanned papers) and employee attachments must keep working.
- The destructive migration is one-shot and idempotent; it must never fail boot on a fresh database.
- Every removed translation key is removed from both `en` and `bn`.
- Physical files under `private_uploads/` are not deleted.
- No new user-visible strings are introduced, so no new `en`/`bn` keys are needed.

## Review Focus

- **Boot on an existing database:** the migration must drop the tables and columns in the correct order and be replayable; a second boot must be a no-op.
- **Fresh database:** `create_all` must not recreate any document table after the models are removed.
- **Kept house endpoints:** signature/document upload must not write dropped letterhead columns.
- **Kept employee document stream:** must require `employees.document_view` only, with no dangling resignation permission check.
- **Alembic:** the revision chain must keep exactly one head after two revisions are deleted.
- **Residual references:** no frontend/backend/config reference to the removed feature may remain.

---

### Task 1: Remove the backend engine and adjacent dependencies

**Files:**
- Delete: `backend/app/routers/documents.py`, `backend/app/routers/document_pages.py`
- Delete: `backend/app/models/documents.py`
- Delete: `backend/app/schemas/documents.py`, `backend/app/schemas/document_pages.py`
- Delete: `backend/app/services/document_assets.py`, `document_ast.py`, `document_images.py`, `document_inputs.py`, `document_numbering.py`, `document_pages.py`, `document_pdf.py`, `document_registry.py`, `document_render.py`, `document_seed.py`, `document_service.py`, `document_types.py`, `template_assets.py`, `house_letterhead.py`, `resignation_pdf.py`
- Delete: `backend/alembic/versions/c7d8e9f0a1b2_add_document_template_assets.py`, `backend/alembic/versions/e9f1a2b3c4d5_add_document_page_builder.py`
- Delete: `backend/tests/integration/test_document_numbering_postgres.py`
- Modify: `backend/main.py:156-157, 241-242`
- Modify: `backend/alembic/versions/2026_12_01_qty_only_stock_sales.py:19`
- Modify: `backend/app/models/__init__.py:93+`
- Modify: `backend/app/models/house.py:67-75`
- Modify: `backend/app/models/employee_document.py:41-78`
- Modify: `backend/app/services/employee_documents.py` (remove `latest_document`, `latest_nid_documents`, `store_image_document`)
- Modify: `backend/app/routers/employees.py` (resignation endpoints + imports + stream permission)
- Modify: `backend/app/routers/houses.py` (letterhead endpoints, loader, touch helper, response shape)
- Modify: `backend/app/services/db_service.py` (import, `LETTERHEAD_MODES`, all document migrations/seed)
- Modify: `backend/tests/test_house_documents.py:181-182`

**Interfaces:**
- Produces: an importable backend with no document engine; `_load_house(db, house_id, current_user) -> House` replaces `_load_letterhead_house`.

- [ ] **Step 1: Delete the engine files**

Delete every file listed above. Then run:

```bash
cd backend && ls app/services/document_*.py app/services/template_assets.py app/services/house_letterhead.py app/services/resignation_pdf.py app/routers/documents.py app/routers/document_pages.py app/models/documents.py 2>&1
```

Expected: every path reports `No such file or directory`.

- [ ] **Step 2: Unregister the routers in `backend/main.py`**

Remove the two import lines (`from app.routers.documents import router as documents_router`, `... document_pages ...`) and the two `app.include_router(...)` calls.

- [ ] **Step 3: Rewire the Alembic chain**

In `backend/alembic/versions/2026_12_01_qty_only_stock_sales.py`, set:

```python
down_revision: Union[str, None] = "b6c7d8e9f0a1"
```

- [ ] **Step 4: Remove the model imports and columns**

`app/models/__init__.py`: delete the `from app.models.documents import (...)` block and its `__all__` entries.

`app/models/house.py`: delete `letterhead_image_path`, `letterhead_layout`, `letterhead_updated_by`, `letterhead_updated_at`; keep `proprietor_signature_path` and update the comment.

`app/models/employee_document.py`: delete `generated_document_id`, `input_key`, `ix_employee_documents_generated_input`, `ck_employee_document_owner`; make `employee_id` `nullable=False`; keep all other columns and indexes. Update the class docstring to describe employee-owned attachments only.

- [ ] **Step 5: Remove resignation code from the kept employee endpoints**

`app/services/employee_documents.py`: delete `latest_document`, `latest_nid_documents`, `store_image_document`.

`app/routers/employees.py`:
- Delete `resignation-overview`, `GET`/`POST`/`PATCH`/`DELETE` under `/{emp_id}/resignation-documents`, and the resignation package PDF endpoint.
- Delete `RESIGNATION_LETTER_TYPES`, `NID_TYPES`, `NID_NAME_HINTS`, `_resignation_nid_scans`, `_assert_resignation_employee`.
- Delete the `latest_document`, `latest_nid_documents`, `store_image_document`, `house_letterhead`, `build_resignation_html`, `render_pdf`, `safe_pdf_filename` imports.
- In `stream_employee_document`, replace the resignation branch with a single `employees.document_view` check:

```python
if not user_has_permission(current_user, "employees.document_view"):
    raise HTTPException(
        status_code=403, detail="You do not have permission to perform this action."
    )
```

- [ ] **Step 6: Remove letterhead from the kept house endpoints**

`app/routers/houses.py`:
- Delete the `/{house_id}/letterhead*` endpoints (`GET`, `GET image`, `POST image`, `DELETE image`, `PUT`, `POST preview`) and `LetterheadLayoutIn`, `LetterheadPreviewIn`.
- Rename `_load_letterhead_house` to `_load_house`; keep its body.
- Delete `_touch_letterhead` and every call to it (signature upload, signature delete, document upload, document delete). `_log_letterhead` may be renamed to `_log_house_document` for clarity.
- Remove `house_letterhead`, `resignation_pdf`, and `now_naive` imports.
- In `GET /{house_id}/documents`, delete the `house_letterhead.serialize` call and the `"letterhead"` key from the response. Keep `signature`, `documents`, `document_types`.
- Update the section comment so it no longer promises a letterhead upload.

- [ ] **Step 7: Remove document boot migrations from `db_service.py`**

- Delete `import app.models.documents` (line 56).
- Delete `LETTERHEAD_MODES` usage and its import at the `_migrate_template_letterhead_mode` site.
- Delete functions and helpers: `_migrate_document_page_builder`, `_migrate_house_letterhead`, `_migrate_document_type_scope`, `_document_field_index_shape`, `_migrate_document_fields`, `_migrate_template_letterhead_mode`, `_migrate_employee_document_generation_inputs`, `_sqlite_rebuild_employee_documents`, `_migrate_documents_module`, `_migrate_resignation_upload_page`, plus the `_DOCUMENT_*` index constants.
- Delete their calls in the startup sequence (currently around lines 3894-3901). Do not delete migrations for employee/house/stock document storage or Bangla fields.

- [ ] **Step 8: Adjust the kept house-documents test**

In `backend/tests/test_house_documents.py`, replace the `/letterhead` assertion with the `/documents` response:

```python
listing = await client.get(f"/api/houses/{house.id}/documents")
assert listing.json()["signature"]["has_signature"] is True
```

- [ ] **Step 9: Verify the backend imports and the kept features**

Run with dummy env:

```bash
cd backend && DB_USER=x DB_PASS=x DB_HOST=localhost DB_PORT=5432 DB_NAME=x SECRET_KEY=test-secret-key-0123456789abcdef0123456789abcdef python -c "import main; print('import ok')"
```

Expected: `import ok`.

```bash
cd backend && python -m pytest -q tests/test_house_documents.py tests/test_employee_document_storage.py tests/test_boot_live_c2c_destination_migration.py
```

Expected: all pass.

```bash
cd backend && python -m alembic heads
```

Expected: exactly one head, and it is not either deleted revision.

---

### Task 2: Backend config, permissions and test cleanup

**Files:**
- Modify: `backend/config/modules.py:57, 232-239, 373-392, 435-437`
- Modify: `backend/config/permissions.json`
- Delete: `backend/tests/test_document_ast_blocks.py`, `test_document_ast_image_block.py`, `test_document_field_registry.py`, `test_document_generation_inputs.py`, `test_document_images.py`, `test_document_letterhead_image.py`, `test_document_letterhead_mode.py`, `test_document_pages.py`, `test_document_render_image.py`, `test_document_types_management.py`, `test_documents_foundation.py`, `test_documents_preview_ast.py`, `test_documents_resignation_images.py`, `test_documents_templates.py`, `test_house_letterhead.py`, `test_letterhead_bangla_values.py`, `test_resignation_bangla_parity.py`, `test_resignation_documents.py`, `test_resignation_template_seed.py`, `test_template_assets.py`
- Modify: `backend/tests/test_plan_modules_parity.py:190-193`
- Modify: `backend/tests/test_module_coverage.py:125`

**Interfaces:**
- Produces: `config.modules` with no `documents` module, `MODULE_LEAF_ROUTES`, `LEAF_TO_API_PREFIXES` or `MODULE_SHARED_API_PREFIXES` entry; permissions config with no removed keys.

- [ ] **Step 1: Remove the module wiring**

In `backend/config/modules.py` delete the `("/api/v1/documents", "documents")` base-module entry, the `"documents": (...)` block in `MODULE_LEAF_ROUTES`, the `"/documents*"` entries in `LEAF_TO_API_PREFIXES`, and the `"documents"` entry in `MODULE_SHARED_API_PREFIXES`.

- [ ] **Step 2: Remove permission keys**

In `backend/config/permissions.json`:
- Delete the whole `"documents": { ... }` group (17 keys).
- Delete every `documents.*` string from every `default_roles` permission list.
- Delete `employees.resignation_view`, `employees.resignation_upload`, `employees.resignation_delete`, `employees.resignation_generate` from the employees group and every role list.
- Delete `houses.letterhead_view`, `houses.letterhead_edit` from the houses group and every role list.
- Keep `houses.document_view/upload/delete` and `employees.document_*`.

- [ ] **Step 3: Delete the removed tests and fix the quota tests**

Delete the 20 test files listed above. In `test_plan_modules_parity.py` delete `test_document_types_leaf_is_registered`. In `test_module_coverage.py` delete the assertion that references `/documents/types`; keep the test function if it still asserts other leaves.

- [ ] **Step 4: Verify**

```bash
cd backend && python -m pytest -q tests/test_plan_modules_parity.py tests/test_module_coverage.py tests/test_house_documents.py tests/test_employee_document_storage.py
```

Expected: all pass.

```bash
cd backend && grep -rn "documents\.\|resignation_view\|letterhead_view" config/permissions.json config/modules.py
```

Expected: no output.

---

### Task 3: Destructive database cleanup migration

**Files:**
- Modify: `backend/app/services/db_service.py` (add migration + call)
- Test: `backend/tests/test_boot_remove_documents_module.py`

**Interfaces:**
- Produces: `_migrate_drop_document_automation()` called once in the startup migration sequence.

- [ ] **Step 1: Write the failing boot test**

Create `backend/tests/test_boot_remove_documents_module.py`, following the temporary-SQLite pattern in `tests/test_boot_inventory_schema.py`. The test must:
- create a legacy schema with raw DDL containing the 12 document tables, `employee_documents.generated_document_id/input_key` + `ck_employee_document_owner`, `houses.letterhead_image_path/letterhead_layout/letterhead_updated_by/letterhead_updated_at`, and a `permissions` row named `documents.view` linked in `roles_permissions`;
- run `_migrate_drop_document_automation()` twice;
- assert every document table is gone, the four employee-document/generation objects are gone, the four house columns are gone, the permission and role link are gone, and the second run does not raise.

- [ ] **Step 2: Run it to verify failure**

```bash
cd backend && python -m pytest -q tests/test_boot_remove_documents_module.py
```

Expected: `AttributeError` / `ImportError` for `_migrate_drop_document_automation`.

- [ ] **Step 3: Implement the migration**

In `db_service.py` add:

```python
_REMOVED_DOCUMENT_TABLES = (
    "document_versions",
    "generated_document_pages",
    "generated_documents",
    "document_number_sequences",
    "document_template_assets",
    "document_template_versions",
    "template_pages",
    "document_fields",
    "document_letterheads",
    "document_signatories",
    "document_templates",
    "document_types",
)
_REMOVED_PERMISSION_NAMES = (...)  # documents.* + employees.resignation_* + houses.letterhead_*

async def _migrate_drop_document_automation() -> None: ...
```

Implementation requirements:
- PostgreSQL: `DROP TABLE IF EXISTS <name> CASCADE`; drop `employee_documents` FK(s) referencing `generated_documents` and `ck_employee_document_owner`, then `DROP COLUMN IF EXISTS generated_document_id, input_key`; `ALTER TABLE houses DROP COLUMN IF EXISTS ...`; delete `roles_permissions` rows for removed permission ids, then the `permissions` rows.
- SQLite: `PRAGMA foreign_keys=OFF`; drop the tables; rebuild `employee_documents` from `Base.metadata.tables["employee_documents"]` copying only the intersection of legacy and new columns, recreate indexes, rename; `ALTER TABLE houses DROP COLUMN ...`; delete permission rows the same way; `PRAGMA foreign_keys=ON`.
- Introspect existence before each step so a fresh database and a second run are no-ops.
- Use `_migration_warning`/`_startup_fatal` exactly like the neighbouring migrations.
- Call it from the startup sequence where the removed document migrations used to run.

- [ ] **Step 4: Verify**

```bash
cd backend && python -m pytest -q tests/test_boot_remove_documents_module.py
```

Expected: pass, and the second run is a no-op.

```bash
cd backend && python -m pytest -q tests/test_house_documents.py tests/test_employee_document_storage.py tests/test_plan_modules_parity.py tests/test_module_coverage.py
```

Expected: all pass.

---

### Task 4: Remove the frontend routes, nav and UI

**Files:**
- Delete: `frontend/src/app/documents/**`
- Delete: `frontend/src/app/employees/resignation-documents/page.tsx`
- Delete: `frontend/src/app/houses/letterhead/page.tsx`
- Delete: `frontend/src/components/houses/LetterheadPreview.tsx`
- Delete: `frontend/src/lib/documents.ts`, `frontend/src/lib/letterhead.ts`
- Modify: `frontend/src/lib/constants.ts`
- Modify: `frontend/src/components/layout/DynamicPageTitle.tsx`
- Modify: `frontend/src/components/layout/Sidebar.tsx`
- Modify: `frontend/src/app/houses/page.tsx`
- Modify: `frontend/src/app/houses/_components/HouseCard.tsx`
- Modify: `frontend/src/app/houses/_components/HouseDocumentsModal.tsx`
- Modify: `frontend/src/app/employees/page.tsx`

**Interfaces:**
- Produces: no `/documents`, `/employees/resignation-documents` or `/houses/letterhead` route; House Documents modal only handles signature and scanned papers.

- [ ] **Step 1: Delete the route trees and helpers**

Delete the files listed above. Do not touch `src/app/houses/_components/HouseDocumentsModal.tsx` or other house/employee document files.

- [ ] **Step 2: Remove nav and page titles**

`constants.ts`: delete the Documents nav group and the Resignation Documents child; remove `FileText`, `Building2`, `PenTool` from the lucide import if no longer used.

`DynamicPageTitle.tsx`: delete `"/employees/resignation-documents"`, the five `"/documents*"` entries, `"/houses/letterhead"`, and the three `PATTERN_TITLES` regex entries for document routes.

- [ ] **Step 3: Remove the sidebar special case**

`Sidebar.tsx`: delete the `isResignationLetterheadActive` state, its `useEffect`, and simplify `activeHref` back to `activeNavHref(filteredNavItems, pathname)`.

- [ ] **Step 4: Remove the letterhead action from Houses**

`houses/page.tsx`: remove `onLetterhead` and `canLetterhead` props from `HouseCard`.

`HouseCard.tsx`: remove the props `onLetterhead`, `canLetterhead`, the letterhead button, the `FileText` icon if unused, and simplify the actions condition to `(canEdit || canDocuments)`.

- [ ] **Step 5: Remove the letterhead block from the House Documents modal**

`HouseDocumentsModal.tsx`:
- Remove `letterhead` from `DocumentsData`.
- Remove `{ type: "letterhead" }` from `DeleteTarget`.
- Remove letterhead state (`letterheadImageUrl`, `letterheadFile`, `letterheadInput`), the blob-fetch effect, `uploadLetterhead`, the delete branch, and the entire letterhead JSX section.
- Keep signature and other-document behaviour unchanged.

- [ ] **Step 6: Remove the employee link**

`employees/page.tsx`: delete the `employees.resignation_view` link block in the view modal and the now-unused `FileText` import.

- [ ] **Step 7: Verify**

```bash
cd frontend && npx tsc --noEmit
```

Expected: exit 0, no output.

```bash
cd frontend && npx eslint src/lib/constants.ts src/components/layout/Sidebar.tsx src/components/layout/DynamicPageTitle.tsx src/app/houses/page.tsx src/app/houses/_components/HouseCard.tsx src/app/houses/_components/HouseDocumentsModal.tsx src/app/employees/page.tsx
```

Expected: no errors.

---

### Task 5: Strip translations, update docs, full verification

**Files:**
- Modify: `frontend/src/i18n/translations.ts`
- Modify: `docs/agents/bulk-operations.md:133`

**Interfaces:**
- Produces: both locales free of the removed feature keys.

- [ ] **Step 1: Remove the `en` and `bn` keys**

Using brace-matched removal (script or careful edits), delete these from both locales:
- `nav.documents`, `nav.document_history`, `nav.document_create`, `nav.document_templates`, `nav.document_generate`, `nav.document_types`, `nav.document_letterheads`, `nav.document_signatories`, `nav.resignation_docs`.
- Top-level `documents`, `resignation_docs`, `document_types`, `document_letterheads`, `document_signatories`, `document_create`, `document_template_editor`, `document_detail`, `document_pages_editor`, `document_pages_create`, `document_studio`, `houses_letterhead`.
- `houses.letterhead` (whole namespace).
- Inside `houses.documents`: `letterhead_title`, `letterhead_hint`, `letterhead_too_large`, `toast_letterhead_saved`, `toast_letterhead_deleted`, `letterhead_delete_confirm` (if present), and change `subtitle` so it no longer mentions letterhead.

Verify the two locales still have the same key set (script a recursive key diff; expected empty).

- [ ] **Step 2: Update the docs example**

In `docs/agents/bulk-operations.md`, replace the `frontend/src/app/documents/templates/page.tsx` example row with a still-existing page/router pair (for example `frontend/src/app/retailers/page.tsx` if it has a bulk delete; otherwise remove the row).

- [ ] **Step 3: Full verification**

```bash
cd backend && python -m pytest -q
```

Report the actual summary.

```bash
cd frontend && npx tsc --noEmit && npm run lint
```

Report the actual output; lint must stay at 0 errors.

```bash
cd /home/neelemil/projects/Orange-Flow-Next-Js && grep -rn "api/v1/documents\|/documents/\|resignation-documents\|houses/letterhead\|document_template_editor\|document_detail\|document_pages_editor\|document_pages_create\|document_studio" frontend/src backend/app backend/config backend/alembic backend/tests
```

Expected: no hit; stock/house/employee-document hits are allowed only when they match `stock_documents`, `house_documents` or `employee_documents` paths.

- [ ] **Step 4: Final sweep**

```bash
cd /home/neelemil/projects/Orange-Flow-Next-Js && git status --short
git diff --stat
```

Confirm only the intended files changed and no document table name survives in `backend/app`, `backend/config`, `backend/alembic` or `frontend/src`.
