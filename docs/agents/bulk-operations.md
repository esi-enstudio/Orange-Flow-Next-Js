# Bulk Actions, Selection & Server-Side Work

> Detail spec referenced from [AGENTS.md](../../AGENTS.md). Rules here are binding; they are not optional guidance.

This document exists because a live "Select all matching → Delete" of 224,262 scratch card serials failed with a generic error: the browser uploaded a ~1.6 MB ID array, the proxy reset the request, and the backend's `WHERE id IN (...)` exceeded asyncpg's 32767 bind-parameter limit (`InterfaceError: the number of query arguments cannot exceed 32767`). The fix was to move the selection to the server. **Every module, old and new, follows the same contract.**

## Core rule

The browser sends **intent, not datasets**.

A bulk action (bulk delete, permanent delete, bulk update/status, bulk assign, export-by-selection) must be resolvable on the server from:

1. the **same filter snapshot** the list/select-all uses, plus optional deselects (`exclude_ids`), or
2. an **explicitly capped** ID list.

Never send or return an unbounded ID array between browser and server. Filtering, selection resolution, permission checks, house scoping and the mutation itself happen on the backend.

This applies to every endpoint that accepts an array of IDs or implements a "select all" / "bulk" action, including endpoints written before this rule existed.

## Why the limits are hard

| Limit | Consequence when ignored |
|---|---|
| asyncpg: max 32767 bind parameters per statement | `IN (...)` with >32767 ids throws, request returns `500` |
| Reverse-proxy body limit | Large JSON bodies are rejected/reset; the browser reports "Network error" while the backend may log a `500` |
| Per-row ORM loops (`await db.delete(rec)`) | N round trips; request timeouts on tens of thousands of rows |
| `selectedIds.includes(id)` in every rendered row | Main-thread stalls with 100k+ ids |
| Activity log storing every id | Oversized audit rows, slow reads |

## Required request contract

Bulk endpoints accept two shapes through a Pydantic union: a **filter selection** or a **capped explicit list**.

Filter selection (preferred for "select all matching"):

```json
{
  "filter": {
    "search": "111",
    "status": "used",
    "mrp": 29,
    "date_from": "2026-01-01",
    "date_to": "2026-01-31",
    "serial_from": "1000",
    "serial_to": "2000",
    "product_id": 4
  },
  "exclude_ids": [12, 13]
}
```

Explicit selection (small, hand-picked sets and legacy clients):

```json
{ "serial_ids": [1, 2, 3] }
```

Canonical schemas: `SerialSelection` and `SerialSelectionFilter` in `backend/app/schemas/scratch_card_serial.py`.

### Rules

1. **Filter fields mirror the list endpoint 1:1.** A filter the list cannot express must not exist in the bulk payload.
2. **One query builder per module.** The list, select-all, export and every bulk action resolve filters through the same helper (`_build_selection_query` in the reference). Never duplicate `WHERE` logic; duplicated filters drift and delete the wrong rows. Reproduce the list's exact-match-then-LIKE search fallback and its house-scoping rules.
3. **Server re-checks authority at action time.** Permission and house scope are validated on the resolved rows (`house_context` / `X-House-ID`, user houses). Explicit IDs are loaded in chunks and any row outside the user's houses is a `403` — never trust a client-supplied house id.
4. **`exclude_ids` only with filter selection.** Reject the combination with `serial_ids`.
5. **Caps are shared constants** (canonical values):
   - `MAX_EXPLICIT_BULK_IDS = 10_000` — larger explicit lists are rejected with `400` and an actionable message ("use filter selection instead").
   - `BULK_CHUNK_SIZE = 1_000` — every `IN (...)` is chunked well below 32767.
   - `ACTIVITY_LOG_ID_SAMPLE = 200` — ids kept in the audit entry.
   Exceeding a cap returns `400`, never `500`.
6. **Set-based, chunked SQL.** Use `delete()` / `update()` with chunked id lists. Never loop `await db.delete(record)` or `await db.get()` per id.
7. **One transaction per bulk action** so the result is atomic. If a module intentionally reports per-row `skipped` rows (e.g. rule-config today), state that contract in the response and document it.
8. **Return the actual affected count** in `data.count` and toast that value, not the pre-action selection count.
9. **Activity log is sampled.** Store the filter snapshot, `exclude_count`, the final `count`, the first `200` ids and `truncated: true`. Never the full array.
10. **Responses never carry unbounded ID lists.**

## `select-all` endpoint rules

- The UI needs a **count**, not the ids: `POST .../select-all?count_only=true` → `{"success": true, "data": {"total": n}}`.
- Returning `ids` is allowed only when the result is bounded by a documented cap (≤10k), and only as a convenience. A "select all matching" selection is represented by the filter snapshot, not by downloaded ids.
- The frontend must build filter params with **one shared function** so the list request, the count request and the bulk payload cannot diverge.

## Frontend requirements

- Selection state is a **discriminated mode**, not a single array:
  - `{ mode: "ids", ids: number[] }`
  - `{ mode: "filter", params, total, excludedIds: number[] }`
- Derive helpers `selectedCount` and `isRowSelected(id)`. Every checkbox (table header, row, mobile card), row highlight, action-bar count and confirm modal uses those helpers — never `selectedIds.includes(...)` or `selectedIds.length` directly.
- Send `{ filter, exclude_ids }` for filter mode and `{ serial_ids }` for id mode; give large actions a generous timeout (reference uses 300s) and display the server-returned count.
- **Clear the selection when the active house or the filter snapshot changes**; otherwise visible checkboxes disagree with what the bulk action targets.
- Do not download or store "all matching" ids.

## Long-running operations

Chunked set-based actions should stay synchronous for realistic volumes. If the workload is still long (millions of rows, external side effects, file generation), follow [background-jobs.md](background-jobs.md): enqueue, return a job id, expose authenticated status, and never report success before completion.

## Tests (required)

Backend regression tests must cover, per module (`backend/tests/test_sc_serial_bulk_selection.py` is the pattern):

- filter delete touches only rows inside the house scope / user houses
- `exclude_ids` are honoured
- search parity with `select-all` (exact match first, then LIKE)
- explicit ids are chunked (monkeypatch the chunk size)
- explicit ids above the cap → `400`
- explicit ids from a foreign house → `403` and nothing deleted
- status-restricted deletes (e.g. permanent delete of `used` only) reject invalid filters and never touch other statuses
- bulk update by filter only updates matching rows
- `select-all` count-only returns a total without ids

End-to-end check on the running stack: insert prefixed dummy rows (e.g. `E2E-*`), run count-only → filter mutation through the browser-facing proxy, assert `200` and a response under 1 KB, then delete the dummy rows and verify zero remain. Never benchmark by deleting real rows.

## Checklist: every new bulk action

- [ ] Pydantic selection schema (filter snapshot + `exclude_ids` + capped explicit ids)
- [ ] shared filter→query builder used by list, select-all, export and bulk
- [ ] permission + house scope re-checked on the resolved rows
- [ ] chunked set-based SQL inside one transaction
- [ ] caps return `400` with an actionable message
- [ ] actual count returned; activity log sampled with `truncated`
- [ ] frontend selection mode + `selectedCount` / `isRowSelected` helpers
- [ ] selection cleared on house/filter change
- [ ] tests above + dummy-row e2e payload-size check
- [ ] bilingual `en`/`bn` copy for any new message

## Retrofit backlog (existing modules)

These still accept raw ID arrays and/or loop per row; migrate them when touched, and treat them as tech debt. **A page with a bulk action is not compliant until migrated: touching such an endpoint or page includes migrating its selection contract in the same task.**

| Frontend | Backend | Current gap |
|---|---|---|
| `frontend/src/app/sim-replacement/page.tsx` | `backend/app/routers/sim_replacement.py` → `POST /sim-replacement/bulk-status` | id array, per-row loop |
| `frontend/src/app/documents/templates/page.tsx` | `backend/app/routers/documents.py` → `POST /templates/bulk-delete`, `POST /templates/select-all` | id array, per-row loop, select-all returns every id |
| `frontend/src/app/rule-config/page.tsx` | `backend/app/routers/rule_config.py` → `POST /bulk-delete` | id array, per-row loop |

Also audit any other endpoint that declares `ids: List[int]` / `serial_ids: List[int]` or loops `db.delete()`.

## Reference implementation

- `backend/app/routers/scratch_card_serials.py` — `_normalize_selection`, `_build_selection_query`, `_iter_chunks`, `_load_explicit_selection`, `_iter_filtered_id_batches`, `_delete_ids`, `bulk_delete_serials`, `bulk_permanent_delete`, `batch_update_serials`, `bulk_update_status`
- `backend/app/schemas/scratch_card_serial.py` — `SerialSelectionFilter`, `SerialSelection`, `BatchSerialUpdate`
- `frontend/src/app/import/sc-serials/page.tsx` — selection mode, `selectedCount` / `isRowSelected`, `selectionPayload`, `clearSelection`, count-only select-all
- `backend/tests/test_sc_serial_bulk_selection.py` — required test coverage
