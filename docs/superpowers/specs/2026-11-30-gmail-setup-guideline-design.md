# Gmail Setup Guideline on /connections — Design

Date: 2026-11-30
Status: proposed (awaiting approval)

## Intent and why

The `/connections` Gmail card already performs a real OAuth connection, but the
only setup help is a single sentence (`gmail.setup_hint`) inside the setup form.
An admin has to guess how to create the Google OAuth client, what callback URL
to register, and which Google account may sign in. We want one complete,
bilingual, step-by-step guideline visible where the work happens: the page
Guide modal and the Gmail setup dialog.

## Goals

- Full admin flow: Google Cloud project → Gmail API → consent screen → OAuth
  client → callback URL → save ID/secret in the app.
- Full user flow: pick the house → `gmail.connect` → sign in with the exact
  house email → grant read-only Gmail access → land back on `/connections`.
- Same key paths in `translations.en` and `translations.bn`; no raw English
  strings in the component.
- Reuse the existing `PageGuideModal` and `ConnectionManagementDialog`; no new
  component, no new dependency, no backend change.

## Non-goals

- No change to the OAuth endpoints, token storage, scheduler, permissions or
  audit log — the guideline only documents existing behaviour.
- No standalone help page, no new nav item, no new module registration.
- No report delivery over Gmail (still WhatsApp + Telegram only).
- No visual redesign of the Connections page.

## Anti-goals

- A guide that tells users to register a callback URL different from the one
  the app actually uses/saves.
- A guideline that is visible in English only, or that shows a dotted key path
  when a key is missing.
- A long block that breaks the 375px layout or the dialog focus trap.

## Constraints

- `AGENTS.md`: every user-visible string needs `en` + `bn`; permissions unchanged
  (`connections.view` to view, `app_settings.manage` to save OAuth settings,
  `gmail.connect` to connect/disconnect); house scope stays in `X-House-ID`.
- `docs/agents/ui-components.md`: Guide content lives only in
  `guide.title/overview/features.*/steps.*/notes.*` translations; the page
  already renders `<PageGuideModal pageKey="connectionsPage" />` after `<h1>`.
- `docs/agents/forms-validation.md` and `docs/agents/responsive.md`: existing
  inputs and validation stay untouched; new text blocks must stay one-column on
  mobile with no horizontal scroll.
- Callback rule enforced by the backend (`app_settings.py`):
  `http(s)` URL, `https` except localhost, no query/fragment, path ending in
  `/api/v1/live-c2c-automation/gmail/callback`.
- OAuth rule enforced by `live_c2c_gmail_service.py`: scope
  `https://www.googleapis.com/auth/gmail.readonly`; Google profile email must
  equal the house email; refresh token required; one-time state bound to user
  and house; client secret encrypted at rest and never returned to the UI.

## Approaches considered

| Approach | Trade-off | Verdict |
|---|---|---|
| **A. Author the guideline as translations; render a numbered list inside the existing setup dialog, and extend the page Guide steps/notes.** | Zero new components, no new permissions or API, guideline appears exactly at the decision points. | **Chosen** |
| B. New standalone `/help/gmail-setup` page. | More room, but a new route needs nav/module/title/guide wiring and users must leave the flow. | Rejected |
| C. Markdown doc under `docs/` only. | Cheap, but invisible to the operators who actually click Connect. | Rejected |

## Decisions (the how)

### 1. `frontend/src/i18n/translations.ts` — both `en` and `bn`

- Extend `connectionsPage.guide.steps` with Gmail-specific items **after** the
  existing `s1`–`s3` (keeps the generic page workflow intact): admin Google
  setup, callback registration, house-email check, connect, disconnect/reconnect.
- Extend `connectionsPage.guide.notes` with: required permissions, secret
  encryption, Live C2C source conflict (WhatsApp → Gmail).
- Add under `connectionsPage.gmail`:
  - `setup_guide_title` — section heading.
  - `setup_guide.s1.title` / `.desc` … `s6.title` / `.desc` — the exact steps:
    1. Google Cloud project + enable Gmail API.
    2. Consent screen, `gmail.readonly` scope, test user = house email if testing.
    3. Credentials → OAuth client ID → Web application.
    4. Copy the **displayed** callback URL into Authorized redirect URIs (HTTPS,
       correct path suffix).
    5. Paste client ID + secret here, leave secret blank to keep the saved one,
       Save setup.
    6. House needs a valid email; user with `gmail.connect` clicks Connect,
       signs in with that exact account, approves read-only access, returns to
       `/connections`; switch Live C2C source from WhatsApp to Gmail first if
       applicable.

Keep the existing `setup_hint` unchanged as the short inline hint.

### 2. `frontend/src/app/connections/_components/GmailCard.tsx`

- In the `!available` branch, when `oauthSettingsLoaded` is true, render the
  numbered list between the availability hint and the setup form, using the
  existing `ConnectionManagementDialog` body.
- Semantic `<ol>` / `<li>`, each item with a small numbered badge and
  `title` + `desc` from `t()`; reuse the page's existing gray/primary tokens and
  spacing utilities already present in this file. No new colours, no new
  interactive control, no new state.
- The list renders only where setup happens (not configured + `app_settings.manage`),
  matching the current permission/availability logic; the page Guide always
  carries the broader guideline.

### 3. Skill notes

- `frontend-design` / `web-design-guidelines` aesthetic suggestions are bounded
  by `AGENTS.md` rule precedence: no bespoke components, new colour scales or
  visual redesign.
- No shadcn component is installed or replaced; the mandated custom dialog stays.
- `tailwind-4-docs` snapshot is not initialized locally; no new Tailwind API is
  needed (existing utility classes only), so its guidance is skipped here.
- No code in a Server Component is added; the existing `"use client"` card is
  extended only.

## Files touched

- `frontend/src/i18n/translations.ts` (en + bn key blocks)
- `frontend/src/app/connections/_components/GmailCard.tsx`
- This design doc

## Verification

- `cd frontend && npm run lint`
- `cd frontend && npx tsc --noEmit`
- Manual at 375 / 768 / 1280px in both locales: page Guide opens with the new
  steps, Gmail setup dialog shows six steps above the form, no dotted key path,
  no horizontal scroll, focus trap and 44px touch targets unchanged.
- No backend change, so backend tests are not required for this change.
