# Remove the Documents module and the document-automation stack

## Intent

The operator does not want the **Documents** sidebar module any more. It must
be gone as a feature: no menu entry, no `/documents` pages, no API, no models,
no services, no permissions, no translations, no tests, and no database tables
left behind. The related **Resignation Documents** workflow is built on the
same document-template engine, so it is removed with it (user chose option C).
The **House Letterhead** page exists only to feed the resignation letter, so it
is removed too.

## Goals

- The sidebar has no `Documents` group and no `Resignation Documents` child
  under Employee Hub.
- `frontend/src/app/documents/**`, `frontend/src/app/employees/resignation-documents/**`
  and `frontend/src/app/houses/letterhead/**` no longer exist.
- The backend no longer exposes `/api/v1/documents/**` or `/api/document-pages/**`.
- The 12 document tables and the letterhead columns are dropped from the
  database at boot.
- No remaining frontend or backend reference to the removed pages, routes,
  permissions, services, or translation keys.
- House profile documents (signature + scanned papers) still work; employee
  attachments still work.

## Non-goals

- No changes to stock documents (`stock_documents`), house documents
  (`house_documents`), or employee attachments (`employee_documents` rows).
- No change to any other module.
- Historical spec/plan documents under `docs/superpowers/` are not deleted.

## Scope inventory

### Frontend removed

- `src/app/documents/**` (21 files: history, create, generate, templates,
  template editor, template pages, types, letterheads, signatories, `[id]`).
- `src/app/employees/resignation-documents/page.tsx`.
- `src/app/houses/letterhead/page.tsx`.
- `src/components/houses/LetterheadPreview.tsx`.
- `src/lib/documents.ts`, `src/lib/letterhead.ts`.

### Frontend modified

- `src/lib/constants.ts`: remove the Documents nav group and the
  Resignation Documents child; drop now-unused icon imports.
- `src/components/layout/DynamicPageTitle.tsx`: remove the removed routes.
- `src/components/layout/Sidebar.tsx`: remove the resignation-letterhead
  active-link special case.
- `src/app/houses/page.tsx` + `_components/HouseCard.tsx`: remove the
  Letterhead action and its props/permission.
- `src/app/houses/_components/HouseDocumentsModal.tsx`: remove the letterhead
  upload/preview/delete block and the `letterhead` field from `DocumentsData`;
  keep signature and other documents.
- `src/app/employees/page.tsx`: remove the "Resignation Documents" link in the
  employee view modal.
- `src/i18n/translations.ts`: remove `nav.documents`, the seven
  `nav.document_*` keys, `nav.resignation_docs`, the top-level `documents`,
  `resignation_docs`, `document_types`, `document_letterheads`,
  `document_signatories`, `document_create` namespaces (the nested
  `documents.document_history` goes with `documents`), the extra guide
  namespaces `document_template_editor`, `document_detail`,
  `document_pages_editor`, `document_pages_create`, `document_studio`, the
  `houses.letterhead` namespace, the `houses_letterhead` guide namespace, and
  the letterhead keys inside `houses.documents` — in both `en` and `bn`.
- `src/app/employees/page.tsx`: drop the now-unused `FileText` import with the
  link.
- `docs/agents/bulk-operations.md`: replace the deleted documents example row.

### Backend removed

- Routers: `app/routers/documents.py`, `app/routers/document_pages.py`
  (the latter serves `/api/v1/documents/studio`).
- Models: `app/models/documents.py` (12 tables).
- Schemas: `app/schemas/documents.py`, `app/schemas/document_pages.py`.
- Services: `document_assets`, `document_ast`, `document_images`,
  `document_inputs`, `document_numbering`, `document_pages`, `document_pdf`,
  `document_registry`, `document_render`, `document_seed`, `document_service`,
  `document_types`, `template_assets`, `house_letterhead`, `resignation_pdf`.
- Alembic revisions: `c7d8e9f0a1b2_add_document_template_assets.py` and
  `e9f1a2b3c4d5_add_document_page_builder.py`.
- `backend/tests/integration/test_document_numbering_postgres.py`.

### Backend modified

- `main.py`: unregister both routers.
- `backend/alembic/versions/2026_12_01_qty_only_stock_sales.py`: set
  `down_revision` to `b6c7d8e9f0a1` so the chain stays linear after the two
  document revisions are deleted.
- `app/models/__init__.py`: remove the documents model imports.
- `app/models/house.py`: remove `letterhead_image_path`, `letterhead_layout`,
  `letterhead_updated_by`, `letterhead_updated_at`. Keep
  `proprietor_signature_path`.
- `app/models/employee_document.py`: remove `generated_document_id`,
  `input_key`, `ix_employee_documents_generated_input`, and
  `ck_employee_document_owner`; `employee_id` becomes required again.
- `app/services/employee_documents.py`: remove resignation helpers
  (`latest_document`, `latest_nid_documents`) and `store_image_document`
  (its only caller was the removed resignation upload).
- `app/routers/employees.py`: remove `resignation-overview`,
  `{emp_id}/resignation-documents` GET/POST/DELETE and the legacy resignation
  package PDF endpoint; remove `store_image_document`/`latest_document`/
  `latest_nid_documents` imports and the resignation constants/helpers.
  `stream_employee_document` now simply requires `employees.document_view`.
- `app/routers/houses.py`: remove the `/{house_id}/letterhead*` endpoints,
  `LetterheadLayoutIn`, `LetterheadPreviewIn`, the `now_naive` import and the
  letterhead imports. Rename `_load_letterhead_house` to a plain `_load_house`
  used by the kept signature/document endpoints. Remove every
  `_touch_letterhead` call (it writes dropped columns). `GET
  /{house_id}/documents` no longer returns the `letterhead` object.
- `app/services/db_service.py`: remove `import app.models.documents`, the
  `LETTERHEAD_MODES` usage, every document/letterhead migration
  (`_migrate_document_page_builder`, `_migrate_house_letterhead`,
  `_migrate_document_type_scope`, `_migrate_document_fields`,
  `_migrate_template_letterhead_mode`, `_migrate_employee_document_generation_inputs`,
  `_migrate_documents_module`, `_migrate_resignation_upload_page`, and their
  helpers) and the seed call; add one destructive cleanup migration (below).
- `config/modules.py`: remove the `documents` base module, leaf routes, API
  prefixes and shared prefixes.
- `config/permissions.json`: remove the `documents` group (17 keys), the four
  `employees.resignation_*` keys, and `houses.letterhead_view` /
  `houses.letterhead_edit` from the group and every role list.
- Stale docstrings in `app/models/house_document.py` and
  `app/services/house_documents.py` that point at `house_letterhead.py`.

### Tests removed

`test_document_ast_blocks`, `test_document_ast_image_block`,
`test_document_field_registry`, `test_document_generation_inputs`,
`test_document_images`, `test_document_letterhead_image`,
`test_document_letterhead_mode`, `test_document_pages`,
`test_document_render_image`, `test_document_types_management`,
`test_documents_foundation`, `test_documents_preview_ast`,
`test_documents_resignation_images`, `test_documents_templates`,
`test_house_letterhead`, `test_letterhead_bangla_values`,
`test_resignation_bangla_parity`, `test_resignation_documents`,
`test_resignation_template_seed`, `test_template_assets`.

### Tests modified

- `test_house_documents.py`: signature assertion moves from
  `/letterhead` to `/documents` (`signature.has_signature`).
- `test_plan_modules_parity.py`: remove the documents leaf test.
- `test_module_coverage.py`: remove the documents API-prefix assertion.
- New boot test for the destructive migration.

## Database cleanup (destructive, one-shot)

A startup migration `_migrate_drop_document_automation()` runs after
`create_all`:

1. Drop the 12 tables (children first):
   `document_versions`, `generated_document_pages`, `generated_documents`,
   `document_number_sequences`, `document_template_assets`,
   `document_template_versions`, `template_pages`, `document_fields`,
   `document_letterheads`, `document_signatories`, `document_templates`,
   `document_types`.
   - PostgreSQL: `DROP TABLE IF EXISTS ... CASCADE`.
   - SQLite: `PRAGMA foreign_keys=OFF`, drop, `PRAGMA foreign_keys=ON`.
2. Remove `employee_documents.generated_document_id` and `.input_key`,
   dropping the related FK, index and check constraint first.
   - PostgreSQL: introspect and drop the FK/check, then drop columns.
   - SQLite: rebuild the table from the updated model, copying only common
     columns, then recreate indexes.
3. Drop `houses.letterhead_image_path`, `letterhead_layout`,
   `letterhead_updated_by`, `letterhead_updated_at` (`DROP COLUMN IF EXISTS`).
4. Delete the removed permission rows and their `roles_permissions` links.
5. Guard every step with existence checks so replay is a no-op.

Physical files under `private_uploads/letterheads/`, template assets and
generated PDFs are **not** deleted automatically; removing them is a separate
operator decision because they are data, not code.

No rollback path is provided (user approved data loss for these tables).

## Verification

- `cd backend && python -m pytest -q` — full suite.
- `cd backend && python -m pytest -q tests/test_house_documents.py tests/test_employee_document_storage.py tests/test_plan_modules_parity.py tests/test_module_coverage.py`.
- `cd backend && python -m alembic heads` — exactly one head after the chain
  rewire.
- `cd frontend && npx tsc --noEmit`.
- `cd frontend && npm run lint` (0 errors).
- `grep -rn "api/v1/documents\|/documents/\|resignation-documents\|houses/letterhead\|document_template_editor\|document_detail\|document_pages_editor\|document_pages_create\|document_studio" frontend/src backend/app backend/config backend/alembic backend/tests` returns no hit for the removed feature (stock/house/employee document hits are expected and allowed).
- Responsive check not applicable (only removals and one modal edit).
