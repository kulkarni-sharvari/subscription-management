---
name: docs-sync
description: Story-end docs sync for Subscription Manager. Use when the user says a story or feature is tested locally and asks to sync the docs (for example "tested story 10, sync the docs", "/docs-sync 10"). Runs the story-end security check, then updates every project doc to match what was built.
---

# Docs sync (story end)

Run this only after the user says they have tested the story locally. If they have not, ask them to test first and stop.

`$ARGUMENTS` may name the story (for example `10`). If it is missing, take the story from the conversation, or ask.

## Rules
- Reuse the existing docs and sections. Do not create new doc files.
- Write in plain, easy words. Only describe industry best practice and what was actually built.
- Never print `.env` contents. Check keys by name only.
- Do not commit. The user commits.
- `docs/security/threat-model.md` is owned by the user: add only a short revision note for the story and update mitigation statuses that the story built. rescore or rewrite threats.
- Every claim in the docs must be backed by the code or a test you have seen. If a test does not exist for something, do not say it is tested.

## Workflow

### 1. Collect what changed
- `git status` and `git diff` in `app/api` and `app/web` (include untracked files: migrations, new pages, new tests).
- Read the story in `docs/product/prd.md` and the decisions the user made in this conversation.
- List the new or changed: endpoints, request/response shapes, validation limits, rate limits, migrations (columns, constraints, grants, policies, triggers), jobs, emails, env variables, pages and dependencies.

### 2. Security check
1. Launch the `security-reviewer` agent on the current changes and wait for its report. Fix nothing yourself without telling the user; report any finding to the user and ask before changing code.
2. Run the checks and record the real results (counts, pass/fail):
   - API: `cd app/api && npx tsc --noEmit && npx vitest run`
   - Web: `cd app/web && npx tsc -b && npm run lint && npx vitest run`
   - Dependencies: `npm audit --omit=dev` in `app/api` and `app/web`
   - If the web test runner times out before any test runs, retry once; if it still fails, say so plainly and ask the user to run it.
3. Mutation checks: break the key security rules of the story one at a time (restore each file after), run that story's test file, and record which were caught and why any were not.

### 3. Update the docs
Update only what the story changed, in these places:

| File | What to update |
| --- | --- |
| `docs/security/security-testing.md` | New numbered section "N. Story X status (...), date": requirement → test file table, mutation results, dependency audit, and a **Manual** line marked done by the author (the user said they tested). |
| `docs/architecture/decisions.md` | New "Story X decisions (date)" section: each decision, the reason, and options rejected. |
| `docs/product/prd.md` | Change-log row (next version, date, summary) in order; an "As built" note under the story if behaviour differs from or refines the PRD; amend FR/BR text if the user changed a rule. |
| `docs/architecture/api-design.md` | Endpoint contract: query/body, limits, response example, errors, rate limit; jobs section for new jobs. |
| `docs/architecture/low-level-design.md` | Validation table rows; file layout notes (built or not built). |
| `docs/architecture/database-design.md` | Columns, constraints, indexes, grants, policies, triggers from the new migration. |
| `docs/architecture/data-model.md` | Entity properties and functions that changed. |
| `docs/security/threat-model.md` | Revision note (vX.Y, date, story) and mitigation status rows that are now built. |

Use exact-match edits. Check each old text occurs once before replacing.

### 4. Report to the user
In easy words:
- Security check: what was checked, the results, the reviewer's findings, and anything not caught or not run.
- Docs: one line per file saying what changed.
- Anything still open (deferred to deploy, manual steps, failures).
- Remind them nothing is committed.
