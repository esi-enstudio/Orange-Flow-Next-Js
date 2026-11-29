# Dynamic Image Pages in Document Editor and Create Document Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let a template author add any number of pages, configure one page to take a user-uploaded image in Create Document and another to auto-fill the selected employee's NID scan. Create Document gets its own house dropdown; the selected house drives employee search, template options and all `X-House-ID` requests.

**Architecture:** AST image blocks gain an allow-listed per-page upload key `user_upload_N`. The editor assigns a fresh key to each new upload image block and declares a matching image field in `variables_schema`. Create Document renders that field as an upload control and sends the draft `document_id` to preview and validate so `document_images.resolve_image_sources()` can read the private generation input. NID keeps its existing `employee_nid` source and needs no new input. No new model, permission, module key or endpoint is introduced.

**Tech Stack:** Python/FastAPI + SQLAlchemy + Pydantic + pytest; Next.js App Router, TypeScript, `EntitySelector`, shadcn/Tailwind v4, `apiClient`, typed `en`/`bn` translations.

**Spec (confirmed by user):** Editor page 1 = image uploaded by the Create Document user at generation time. Editor page 2 = auto-filled NID image of the employee selected on Create Document. Users may add as many pages as they need. Create Document needs a dedicated house dropdown.

## Global Constraints

- House context comes only from `X-House-ID`. The page dropdown calls the existing `PUT auth/selected-house` so the global header and every request stay in sync. A caller may never send a house id in a document body.
- Only houses from `GET v1/houses/accessible` may be selected. Tenant isolation and the subscription gate stay enforced by the backend (`docs/agents/house-access-policy.md`).
- No URL, path, filename or data URI is accepted from a client for an image. Uploads go through `POST v1/documents/upload-input` into private storage.
- Upload source keys match `^user_upload_[1-9][0-9]{0,2}$` (`USER_UPLOAD_PREFIX = "user_upload_"`). `MAX_BLOCKS = 300` already bounds the count. Other dynamic keys remain `resignation_letter`, `employee_nid`, or active registry image keys.
- Generation inputs are document-scoped. Employee-document lookups must exclude rows with a `generated_document_id`, otherwise an uploaded page image can be misread as the employee's NID.
- Existing audit hooks cover template version save, draft create/generate and upload-input; extend their `new_values` where a new value is introduced. No unaudited mutation.
- Reuse `documents.create` / `documents.view` permissions and existing `navItems` / `module` wiring. No `permissions.json` change is expected; verify and record the check.
- All user-visible copy needs both `en` and `bn` keys in `frontend/src/i18n/translations.ts`, including guide text and errors.
- Mandated UI primitives win: `EntitySelector` for house/employee, native select only where the editor already uses `inputClass`, content-aware skeleton, no bespoke controls.
- Backend uses TDD (`python -m pytest -q`). The frontend has no test runner: verify with `npm run lint`, `npx tsc --noEmit`, and 375/768/1280 checks.
- Before writing frontend code, read the relevant guide under `frontend/node_modules/next/dist/docs/` per `frontend/AGENTS.md`.
- Do not stage or overwrite pre-existing uncommitted work (`OptionsPanel.tsx`, `templates/[id]/page.tsx`, `DashboardLayout.tsx`, `translations.ts` are already modified).

## Review Focus

| Input / condition | Expected behavior | Test that pins it |
|---|---|---|
| Two upload image blocks on two pages | Each gets its own `user_upload_N` key; uploading one does not replace the other | `test_two_upload_pages_keep_distinct_keys` (Tasks 1, 3) |
| Upload image present, employee has no NID | Upload page renders; NID page shows fallback and is reported missing | `test_upload_page_renders_without_nid` (Task 2) |
| Uploaded image with `doc_type = other` | Never selected by `latest_nid_documents()` | `test_generation_input_never_used_as_nid` (Task 2) |
| Preview/validate before upload | 422 `IMAGE_SOURCE_MISSING`, no number consumed, no PDF | `test_validate_upload_page_requires_input` (Task 3) |
| Preview/validate after upload | Uploaded image embedded in HTML, validate passes | `test_preview_uses_document_input` (Task 3) |
| Employee search on page dropdown house | Only that house's employees returned; other house 403 | `test_employee_search_uses_page_house` (Task 3) |
| Page house changed | Draft, uploads and preview reset; new `X-House-ID` on every request | `test_house_change_resets_draft` (Task 6) |

---

## File Structure

| File | Responsibility |
|---|---|
| `backend/app/services/document_ast.py` | Allow-list `user_upload_N`, collect image keys, build schema from AST |
| `backend/app/services/document_registry.py` | Synthesize image spec for upload keys |
| `backend/app/services/document_images.py` | Resolve upload keys from private generation inputs |
| `backend/app/services/employee_documents.py` | Exclude generation inputs from NID/scan lookups |
| `backend/app/services/document_seed.py` | Resignation seed: page 1 upload, page 2 NID |
| `backend/app/services/db_service.py` | One-time idempotent published version bump for existing installs |
| `backend/app/schemas/documents.py` | `document_id` on preview and a dedicated validate schema |
| `backend/app/routers/documents.py` | Pass `document_id` to resolver; accept upload keys; page-house checks |
| `backend/tests/test_document_ast_image_block.py`, `test_document_images.py`, `test_documents_resignation_images.py`, `test_documents_preview_ast.py` | Backend regression tests |
| `frontend/src/app/documents/templates/[id]/_components/editorTypes.ts` | `user_upload_*` constant, key allocator, image field type |
| `frontend/src/app/documents/templates/[id]/_components/ImageSourceControls.tsx` | "Upload at Create Document" source option |
| `frontend/src/app/documents/templates/[id]/_components/OptionsPanel.tsx` | Field sync for upload keys |
| `frontend/src/app/documents/templates/[id]/page.tsx` | Save/preview fields with upload keys |
| `frontend/src/app/documents/create/page.tsx` | House dropdown, upload controls, `document_id` in preview/validate |
| `frontend/src/i18n/translations.ts` | `en`/`bn` copy for all new strings |

---

### Task 1: AST allows per-page upload image keys

**Files:**
- Modify: `backend/app/services/document_ast.py`
- Test: `backend/tests/test_document_ast_image_block.py`

**Interfaces:**
- Produces:
  - `USER_UPLOAD_PREFIX = "user_upload_"`
  - `USER_UPLOAD_RE = re.compile(r"user_upload_[1-9][0-9]{0,2}")`
  - `is_user_upload_key(key: str) -> bool`
  - `schema_from_ast(ast: dict, registry: Optional[dict] = None) -> dict` — text variables plus every `collect_image_sources()` key, with image specs from the registry or `user_upload_spec(key)`.
- `validate_ast()` accepts an image `source` when it is in `IMAGE_SOURCES`, in the merged registry image keys, or passes `is_user_upload_key()`.
- `validate_variables_schema()` accepts a field key when it is in `specs` or passes `is_user_upload_key()`, synthesizing `type="image"`, `data_type="image"`, `source=None`, `readonly=False`.

- [ ] **Step 1: Write failing tests**

```python
def test_user_upload_source_is_valid():
    ast = {
        "schema_version": 2,
        "page": {"orientation": "portrait"},
        "blocks": [
            {"id": "b1", "type": "image", "source_kind": "dynamic",
             "source": "user_upload_1"},
            {"id": "b2", "type": "page_break"},
            {"id": "b3", "type": "image", "source_kind": "dynamic",
             "source": "user_upload_2"},
            {"id": "b4", "type": "image", "source_kind": "dynamic",
             "source": "employee_nid"},
        ],
    }
    clean = document_ast.validate_ast(ast)
    assert document_ast.collect_image_sources(clean) == {
        "user_upload_1", "user_upload_2", "employee_nid"
    }


def test_invalid_user_upload_source_is_rejected():
    ast = {"schema_version": 2, "page": {}, "blocks": [
        {"id": "b1", "type": "image", "source_kind": "dynamic",
         "source": "user_upload_x"}
    ]}
    with pytest.raises(document_ast.AstError):
        document_ast.validate_ast(ast)


def test_schema_from_ast_declares_upload_fields():
    ast = document_ast.validate_ast({
        "schema_version": 2, "page": {}, "blocks": [
            {"id": "b1", "type": "image", "source_kind": "dynamic",
             "source": "user_upload_1"}
        ],
    })
    schema = document_ast.validate_variables_schema(
        document_ast.schema_from_ast(ast), ast
    )
    field = next(f for f in schema["fields"] if f["key"] == "user_upload_1")
    assert field["type"] == "image" and field["source"] is None
```

- [ ] **Step 2: Run the tests to see them fail**

Run: `cd backend && python -m pytest -q tests/test_document_ast_image_block.py -k user_upload`
Expected: 3 failures (`AstError` / missing helper).

- [ ] **Step 3: Implement**

Add the prefix helpers next to `IMAGE_SOURCES`; extend the dynamic-source check at `document_ast.py:238-243`; extend field-key validation at `:463-469`; add `schema_from_ast()` beside `schema_from_keys()`. Do not weaken URL/path rejection or `MAX_BLOCKS`.

- [ ] **Step 4: Run the tests**

Run: `cd backend && python -m pytest -q tests/test_document_ast_image_block.py`
Expected: all pass, including existing v1 and v2 cases.

---

### Task 2: Resolve upload keys and keep generation inputs out of NID lookup

**Files:**
- Modify: `backend/app/services/document_registry.py`, `backend/app/services/document_images.py`, `backend/app/services/employee_documents.py`
- Tests: `backend/tests/test_document_images.py`, `backend/tests/test_documents_resignation_images.py`

**Interfaces:**
- Consumes: `document_ast.is_user_upload_key`, `USER_UPLOAD_PREFIX`.
- Produces: `document_registry.user_upload_spec(key) -> dict` (image spec, `source=None`, `is_built_in=True`); `resolve_image_sources()` uses it when `registry` has no entry and reads only `document_inputs.get_generation_input()` for that key.
- `latest_document()` and `latest_nid_documents()` add `EmployeeDocument.generated_document_id.is_(None)`.

- [ ] **Step 1: Write failing tests**

```python
def test_upload_key_uses_document_input(seed_document, seeded_input):
    images, missing = await document_images.resolve_image_sources(
        db, house_id=house_id, template_id=template.id, employee=employee,
        ast=ast_with("user_upload_1"), document_id=seed_document.id,
    )
    assert "user_upload_1" in images
    assert "user_upload_1" not in missing


def test_generation_input_never_used_as_nid(seed_document, uploaded_other_scan):
    docs = await employee_documents.latest_nid_documents(
        db, [employee.id], house_id=house_id
    )
    assert employee.id not in docs
```

Also add a test that an upload key with no `document_id` stays in `missing`, and a cross-house input test (another house's input never resolves).

- [ ] **Step 2: Run the tests to see them fail**

Run: `cd backend && python -m pytest -q tests/test_document_images.py tests/test_documents_resignation_images.py -k "upload or nid"` → failures expected.

- [ ] **Step 3: Implement**

In `document_images.resolve_image_sources()`, set `spec = registry.get(source) or document_registry.user_upload_spec(source)` before `is_image_field()`. The existing `document_id` branch already reads the exact key and house. Add the `generated_document_id IS NULL` filter to both employee-document helpers. Keep the NID heuristic for genuine employee scans unchanged.

- [ ] **Step 4: Run the full backend document suite**

Run: `cd backend && python -m pytest -q tests/test_document_images.py tests/test_documents_resignation_images.py tests/test_document_render_image.py tests/test_documents_preview_ast.py`
Expected: all pass; existing resignation image tests must not regress.

---

### Task 3: Upload endpoint and preview/validate carry the draft id

**Files:**
- Modify: `backend/app/schemas/documents.py`, `backend/app/routers/documents.py`
- Tests: `backend/tests/test_documents_preview_ast.py`, `backend/tests/test_documents_resignation_images.py`

**Interfaces:**
- `TemplatePreviewIn.document_id: Optional[int] = Field(default=None, ge=1)`.
- New `GenerationValidateIn` with `template_id`, `employee_id`, `document_data`, `document_id`, `document_title`; `/validate` uses it instead of `GeneratedDocumentCreateIn`.
- `render_preview()` and `validate_generation_payload()` validate `document_id` through `_document_for_house()` and pass it to `resolve_image_sources()`.
- `upload_generation_input()` accepts `input_key` when `is_user_upload_key(key)`, stores it with `doc_type="other"`, and keeps the existing employee requirement (the NID page needs an employee anyway).

- [ ] **Step 1: Write failing tests**

```python
def test_preview_uses_uploaded_document_input(draft_with_upload):
    response = client.post("/api/v1/documents/render/preview", json={
        "template_id": template.id, "document_id": draft.id,
        "employee_id": employee.id, "document_data": {},
    }, headers=house_headers)
    assert response.status_code == 200
    assert "data:image/" in response.json()["data"]["html"]


def test_validate_upload_page_requires_input(draft_without_upload):
    response = client.post("/api/v1/documents/validate", json={
        "template_id": template.id, "document_id": draft.id,
        "employee_id": employee.id, "document_data": {},
    }, headers=house_headers)
    assert response.status_code == 422
    assert response.json()["detail"]["code"] == "IMAGE_SOURCE_MISSING"


def test_upload_input_accepts_user_upload_key(draft, employee):
    response = client.post("/api/v1/documents/upload-input", data={
        "document_id": draft.id, "input_key": "user_upload_1",
    }, files={"upload": ("a.png", png_bytes, "image/png")}, headers=house_headers)
    assert response.status_code == 201
    assert response.json()["data"]["input_key"] == "user_upload_1"
```

Add a negative test: a `document_id` from another house returns 403/404 and resolves nothing.

- [ ] **Step 2: Run the tests to see them fail**

Run: `cd backend && python -m pytest -q tests/test_documents_preview_ast.py tests/test_documents_resignation_images.py -k "upload or validate"` → failures expected.

- [ ] **Step 3: Implement**

Add the schema fields; wire the resolver calls at `documents.py:2716` and `:3101`. In `upload_generation_input()` (`documents.py:3236-3251`), treat `is_user_upload_key(key)` as a valid image field and use `doc_type = "other"` for it. Extend the existing `log_activity()` `new_values` with `input_key` / `doc_type` (it is already at `:3283`). Return `422 INPUT_KEY_INVALID` for every other unregistered key.

- [ ] **Step 4: Run backend verification**

Run: `cd backend && python -m pytest -q`
Expected: all tests pass.

---

### Task 4: Resignation seed and one-time version bump

**Files:**
- Modify: `backend/app/services/document_seed.py`, `backend/app/services/db_service.py`
- Tests: `backend/tests/test_resignation_template_seed.py`

**Interfaces:**
- `build_resignation_ast()` page 1 uses `source="user_upload_1"` (fallback text localized en/bn in one string), page 2 keeps `employee_nid`, page 3 stays the Bangla letter.
- `resignation_template_payload()` uses `document_ast.schema_from_ast(ast)` instead of `schema_from_keys(collect_variables(ast))`.
- New idempotent `db_service._migrate_resignation_upload_page()` publishes a new version only when the latest global RESIGNATION version's first image block is still `resignation_letter`.

- [ ] **Step 1: Write failing tests**

```python
def test_resignation_seed_first_page_is_user_upload():
    ast, schema = resignation_template_payload()
    assert ast["blocks"][0]["source"] == "user_upload_1"
    assert any(f["key"] == "user_upload_1" for f in schema["fields"])


def test_resignation_seed_nid_is_second_page():
    ast, _ = resignation_template_payload()
    assert ast["blocks"][2]["source"] == "employee_nid"
```

Add a migration test with a legacy AST that asserts one new published version and no second write on a second call.

- [ ] **Step 2: Run the tests to see them fail**

Run: `cd backend && python -m pytest -q tests/test_resignation_template_seed.py` → failures expected.

- [ ] **Step 3: Implement**

Update the seed builder and payload. Register the migration in `init_db()` next to `_migrate_documents_module()` (`db_service.py:3750`) using `async_session()` and the seed payload builder. Preserve all old versions; publish the new one only once. Audit is not required for a deterministic startup migration, but log the version number at INFO.

- [ ] **Step 4: Run backend verification**

Run: `cd backend && python -m pytest -q tests/test_resignation_template_seed.py tests/test_documents_resignation_images.py`
Expected: all pass.

---

### Task 5: Editor – upload source option and arbitrary pages

**Files:**
- Read first: `frontend/node_modules/next/dist/docs/01-app` guides on client components and forms.
- Modify: `frontend/src/app/documents/templates/[id]/_components/editorTypes.ts`, `OptionsPanel.tsx`, `ImageSourceControls.tsx`, `frontend/src/i18n/translations.ts`

**Interfaces:**
- `editorTypes.ts`: export `USER_UPLOAD_PREFIX`, `isUserUploadKey(key)`, `nextUserUploadKey(ast, fields) -> string`, and add `data_type?: "text" | "image"` to `VariableField`.
- `ImageSourceControls` gains `onUserUploadSourceChange: (key: string | null) => void` and `existingUploadKeys: string[]`. The dynamic-source `<select>` includes one entry per existing user-upload key plus a "User upload at Create Document" action that allocates the next key.
- `OptionsPanel` implements `onUserUploadSourceChange` by adding/removing a field via its existing `onFieldsChange`; it must keep fields for keys still used by other blocks and remove the field for a key no block uses.

- [ ] **Step 1: Add i18n keys (en + bn)**

`document_template_editor.source_user_upload`, `source_user_upload_hint`, `source_kind_upload`, plus a guide note that the image is supplied on Create Document. Both `translations.en` and `translations.bn`, same shape.

- [ ] **Step 2: Add key helpers**

`nextUserUploadKey()` scans AST block sources and declared fields, returns the smallest unused `user_upload_N` (1..99). `isUserUploadKey()` mirrors the backend regex. No random values in saved AST.

- [ ] **Step 3: Wire the controls**

In `ImageSourceControls`, when the user picks the upload action call `onPatch({ source_kind: "dynamic", source: key, asset_id: null })` then `onUserUploadSourceChange(key)`. When switching away from an upload key, call `onUserUploadSourceChange(null)` with the outgoing key tracked in `OptionsPanel`. Show the resolved label from the field (`label` / `label_bn`) instead of a raw key where available. Keep all selects at `min-h-11`.

- [ ] **Step 4: Sync `variables_schema`**

Field shape: `{ key, label, label_bn, type: "image", data_type: "image", source: null, required: true, readonly: false, default: "", options: [] }`. No duplicate keys. Removing an image block removes its field only when no other block references it.

- [ ] **Step 5: Verify frontend**

Run: `cd frontend && npm run lint` and `cd frontend && npx tsc --noEmit`.
Expected: no new errors or warnings in touched files (277 pre-existing warnings elsewhere are acceptable). Then check 375 / 768 / 1280 layouts in the browser with a long page list.

---

### Task 6: Create Document – house dropdown, upload controls, house-scoped data

**Files:**
- Read first: `frontend/node_modules/next/dist/docs/01-app` guides on client components and forms.
- Modify: `frontend/src/app/documents/create/page.tsx`, `frontend/src/i18n/translations.ts`

**Interfaces:**
- New state `houses: { id: number; display_name: string }[]`, `houseLoading: boolean`.
- `changeHouse(houseId: number)` calls existing `setSelectedHouse(houseId)` from `useAuth()`, then `resetDraft()`, clears employee / search / preview / errors. The `headers` memo already follows `selectedHouseId`.
- Upload controls render for fields where `isImageField(field) && isUserUploadKey(field.key)`. `employee_nid` and `resignation_letter` stay read-only auto-filled.
- `requestPreview()` and `validateForGeneration()` include `document_id: draftIdRef.current` (validate first awaits `createDraftOnce()`).

- [ ] **Step 1: Add i18n keys (en + bn)**

`document_create.house`, `house_hint`, `house_change_hint`, `user_upload_label`, `user_upload_hint`, `user_upload_error`. Reuse existing `select_house`, `employee`, `field_error.image_required` where present.

- [ ] **Step 2: Load accessible houses**

`useEffect` calls `apiClient.get("v1/houses/accessible")` and maps `id` / `display_name`. Render `EntitySelector` (single, `portal`) above document type, disabled while `houseLoading` or `!canCreate`. Default to `selectedHouseId` and keep it in sync with the global header.

- [ ] **Step 3: Reset on house change**

`changeHouse` awaits `setSelectedHouse`, then runs `resetDraft()`, `setEmployee(null)`, `setEmployeeQuery("")`, `setEmployeeResults([])`, clears errors and preview. Existing effects refetch types, options and employees with the new header. The employee search effect already requires `selectedHouseId`.

- [ ] **Step 4: Render upload controls**

For each user-upload field show the existing `ImageUp` upload button, thumbnail (`uploadedImages[key].url`), file name and `Trash2` remove button; reuse `uploadImage(field, file)` and `removeUpload(field.key)` unchanged. Show field errors directly under the control. Show `employee_nid` as an informational read-only row with the localized hint that it fills automatically after employee selection.

- [ ] **Step 5: Pass the draft id**

`requestPreview()` adds `document_id: draftIdRef.current || undefined`; preview re-runs after a successful upload/removal. `validateForGeneration()` awaits `createDraftOnce()` and adds `document_id` to the payload. Keep the existing `reportApiError()` mapping for `IMAGE_SOURCE_MISSING`.

- [ ] **Step 6: Verify frontend**

Run: `cd frontend && npm run lint`, `cd frontend && npx tsc --noEmit`. Then browser-check 375 / 768 / 1280: no horizontal scroll, all controls >= 44x44, upload works after employee selection, NID appears automatically, changing house clears employee and uploads.

---

### Task 7: Permissions, audit, i18n and final verification

**Files:** all touched backend/frontend files plus `docs/agents/*` cross-check.

- [ ] **Step 1: Permission check**

Confirm `GET v1/houses/accessible`, `PUT auth/selected-house`, document preview/validate/upload endpoints and both pages are covered by existing permissions/module mappings. Run `cd backend && python -m pytest -q tests/test_plan_modules_parity.py tests/test_module_coverage.py`. No new permission key or route should be needed; if one is found, add it to `backend/config/permissions.json` and `config/modules.py` before proceeding.

- [ ] **Step 2: Tenancy and billing guard check**

Run `cd backend && python -m pytest -q tests/test_entitlement.py tests/test_house_access_guard.py tests/test_tenant_isolation.py`. Expected: all pass.

- [ ] **Step 3: Audit check**

Confirm `log_activity()` still records: template version save, draft create, draft generate, upload-input, input delete. For the new upload key path, `new_values.input_key` and `doc_type` must be present. No new mutation without a log entry.

- [ ] **Step 4: i18n and responsive checklist**

Both `en` and `bn` keys resolve for every new string; `html lang` still tracks the selected language; page header follows breadcrumb + icon/title + subtitle + `PageGuideModal`. Check 375 / 768 / 1280 on Template Editor and Create Document with two upload pages and one NID page.

- [ ] **Step 5: Full verification**

Run:
```
cd backend && python -m pytest -q
cd frontend && npm run lint
cd frontend && npx tsc --noEmit
```
Report actual output. Do not claim completion from reading code alone.

- [ ] **Step 6: Commit**

Commit only the files from this plan. Leave the pre-existing unrelated uncommitted changes untouched.
