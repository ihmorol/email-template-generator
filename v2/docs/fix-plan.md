# V2 fix plan

Covers every issue in the V2 review: four production blockers (P0), five data bugs (P1), production setup, UX and the visual polish. Each fix is a test-first vertical slice: one failing behaviour test at an agreed seam, the smallest change that passes, then the next slice. Nothing here is implemented yet.

## 1. Principles that keep the fixes from creating new bugs

1. **One source of truth per fact.** Dhaka wall time, the email-address rules and the limits each live in one module that both server and browser import (the way `public/mime.mjs` already is). No second copy can drift.
2. **Every external write is idempotent and reconcilable.** A Zoom meeting or Gmail draft created by an operation carries the operation's ID. When a reply is lost, the app first *looks* for that ID before it ever creates again. An "unknown" result becomes a lookup, not a dead end.
3. **State changes go through one explicit state machine.** Operations and mailings have named states and a table of allowed transitions. Any other transition throws. Tests drive each transition once.
4. **The clock is injected.** `createStore`, `createWorkflow`, `createAuth` and `buildMail` take `now` (default `Date.now`). 19 places read the real clock today, which makes time edge cases untestable.
5. **Errors have two kinds only.** `UserError` (shown as written, HTTP 400) and everything else (logged with a reference, generic message, HTTP 500). This replaces the guess in `server.mjs:93`.
6. **Schema changes are migrations.** `PRAGMA user_version` with numbered steps run in one transaction at start-up. A database from today's code upgrades without loss. A test opens a v0 database and checks the result.
7. **Nothing private reaches logs.** Logs carry route name, reference ID, error class and stack, never request arguments (student emails), tokens or upload URLs. A test asserts this.

## 2. Proposed domain language (confirm before CONTEXT.md is written)

The code calls every prepared email a "class" (`classes` table), which is why notices inflate class counts and discarded drafts look like taught classes.

| Term | Meaning |
|---|---|
| **Owner** | The one Google account allowed to sign in and own the drafts |
| **Host** | The Zoom user whose account holds the meetings; may differ from the Owner |
| **Batch** | A named group of students; has a Roster and a Version |
| **Roster** | The Batch's current list of student email addresses |
| **Mailing** | One email prepared for one Batch, of one Kind. Replaces "class" as the record name |
| **Kind** | live, recorded, reminder, test, resources, noclass, message |
| **Class** | A Mailing of Kind live or recorded that has a Start. Only Classes count in class stats |
| **Mailing status** | `drafted` → `sent` / `discarded` (see section 4) |
| **Operation** | The server's retry journal for preparing one Mailing (meeting, draft, attachments) |

The existing `classes` table keeps its name (migration cost, no user-visible gain). The code and UI use the new terms.

## 3. Test seams (decided D4: real Gmail and Zoom, no fake services for new tests)

New tests that involve Gmail or Zoom run against **the developer's own Google account and own Zoom account**, standing in for the Owner. Code with no external service (mail builder, store, time, migrations) needs no fakes at all.

| Seam | Public interface | What is real |
|---|---|---|
| L1 Live workflow | `createWorkflow` / `createApp` with the real `createGmail`, `createZoom`, `createAuth` | everything: Gmail drafts, Zoom meetings, Google sign-in grant, SQLite |
| S1 HTTP | `createApp(deps)` over a real local HTTP port | routing, headers, error mapping, logging |
| S3 Store | `createStore(path, {now})` | SQLite file, migrations |
| S4 Mail and time | `buildMail`, `checkEmails`, `parseInvite`, `dhaka.mjs` | all |
| S6 Browser logic | `draftRequests`, operation persistence, time helpers | all; `sessionStorage` is the real one in the browser run |
| Manual | UI layout, copy, keyboard, screen reader | real browser on the dev server, signed in with the developer's real accounts |

**How lost replies are tested without fakes.** Reconciliation (Phase 2) must be tested when Gmail or Zoom *did* create something but the reply was lost. A small `faulty(fetch, rule)` wrapper calls the **real** API and then throws away the response for the chosen request ("drop the reply to the first `POST /drafts`"). Real Gmail holds a real draft that the app never heard about, which is exactly the production failure.

**Safety rails for live tests** (they use real accounts):
- Credentials go in `v2/.env.local` (git-ignored), loaded with `node --env-file=v2/.env.local`. They are never pasted into chat, code or test output.
- Every recipient must be the developer's own address or a `+tag` alias of it (`LIVE_TEST_EMAIL`). The live runner refuses to start if any batch it uses has another address. V2 has no send route, so nothing reaches anyone; drafts stay in the developer's Drafts.
- Live test meetings use the topic prefix `[v2-test]`. Drafts carry the `X-Class-Mail-Op` header.
- Every test deletes what it created: drafts with `drafts.delete` and meetings with Zoom delete. A sweeper run at the start and end removes any `[v2-test]` meeting and any draft whose operation ID belongs to a test, so a crashed run leaves nothing behind.
- The live suite is a separate command (`npm run test:live`). It runs one test at a time and stops on the first failure.
- It needs the Google grant from Phase 3: sign in once on the local dev server, and the stored grant is reused by the live runner.

**Existing offline tests.** The 74 current tests use fakes for Gmail and Zoom. They stay as a regression net (they cost nothing and run in under a second) until each one has a live equivalent. Then the fake-based copy is deleted.

**Development credentials needed** (put in `v2/.env.local`, not in chat):
- `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, with the redirect `http://localhost:3000/v2/auth/callback` registered.
- `LIVE_TEST_EMAIL`: the developer's Gmail. It is the only address live tests may put in a Roster. (`OWNER_EMAIL` is no longer used: the first sign-in chooses the Owner, see Phase 3.)
- `SETUP_CODE`: any long random phrase, used once to claim a fresh V2.
- `ZOOM_ACCOUNT_ID`, `ZOOM_CLIENT_ID`, `ZOOM_CLIENT_SECRET`, `ZOOM_HOST_EMAIL`: a Server-to-Server OAuth app in the developer's Zoom account. Scopes are the three in the README plus `meeting:read:list_meetings:admin` and `meeting:delete:meeting:admin`.
- `TOKEN_KEY`: 32 random bytes, base64 (`node -e "console.log(crypto.randomBytes(32).toString('base64'))"`).
- `DATABASE_PATH`: an absolute path outside the repo.

## 4. Fix strategies, by issue

Each item: the strategy, the edge cases it must handle, and the behaviour tests in the order they are written. **[verify]** marks an external-API assumption that a live probe must confirm before its slice starts.

### Phase 0: safety net and quick fixes

**P0-1: errors never logged** (`server.mjs:91-95`)
- Strategy: add a `UserError` class. Validation in `mail.cjs`, `store.mjs` and `workflow.mjs` throws it. In `server.mjs` the catch logs `{ref, route, name, stack}` with a short random `ref` and returns `{error, ref}`. The UI shows "Something went wrong. Reference abc123".
- Edge cases: errors thrown after headers were sent; errors whose message contains an email address or URL (stack only, never `message` of non-UserErrors with arguments); `TypeError` from `mime.mjs` caused by bad *user* input (wrap at the call site in `gmail.draft` as `UserError`).
- Tests (S1): a `UserError` returns 400 with its message and logs nothing; any other error returns 500 with a `ref` and logs that `ref`; a logged entry for a failed `saveBatch` never contains the student addresses that were sent.

**P0-4: preview banner blocked by CSP** (`server.mjs:58`)
- Strategy: `img-src 'self' data: ${origin}/v2/assets/`. The sandboxed `srcdoc` iframe inherits the page policy and its opaque origin never matches `'self'`.
- Tests (S1): the CSP header's `img-src` contains the assets URL. Manual: banner visible in the preview on phone and desktop.

**Repo hygiene**
- `.gitignore` with `.gstack/`, `.mimosa/`, `*.sqlite*`, `.env*` (keeping `.env.example`, which lists the variable names with no values). `v2/package.json` with `"type"`, `"engines": {"node": ">=24"}`, `start` and `test` scripts. No dependencies.

### Phase 1: data model and migrations

**Migration framework** (S3)
- `user_version` 0 → 1 adds: `batches.version INTEGER NOT NULL DEFAULT 1`, `batches.deleted_at TEXT`, `classes.status TEXT NOT NULL DEFAULT 'sent'`, `classes.draft_id TEXT`, `classes.hidden INTEGER NOT NULL DEFAULT 0`, `classes.stats_checked_at TEXT`, `classes.stats_attempts INTEGER NOT NULL DEFAULT 0`.
- Existing rows become `status='sent'`. They were drafted under the old meaning, but `sent` keeps today's stats unchanged.
- Tests: a v0 file created by today's schema opens, upgrades, keeps every row; opening twice is a no-op; a failing step rolls back and leaves `user_version` unchanged.

**P1-6: history records drafts, not sent emails**
- Strategy: a new Mailing starts as `drafted` with its Gmail `draft_id`. On `pageData` and `batchDetail` the server checks up to 10 recent `drafted` Mailings with `drafts.get`. A 404 means the draft left Drafts: it was sent or deleted.
  - Gmail's `gmail.compose` scope cannot read the Sent folder **[verify]**, so the app cannot tell sent from deleted. Default (decision D2): a vanished draft becomes `sent`, and history shows a one-tap "Not sent" that marks it `discarded`.
- Class stats, class numbers and Reminder lists count only `sent` (plus `drafted` for reminders, since the draft is about to be sent). `discarded` and `hidden` rows are excluded everywhere.
- "Remove from history" sets `hidden=1` (soft, undoable for 10 s).
- Edge cases: the Gmail check fails or times out (status unchanged, no error shown); the draft still exists after 7 days (show "Draft still waiting in Gmail"); a live Mailing marked `discarded` still has a Zoom meeting (offer "Also cancel the Zoom meeting", needs a delete scope **[verify]**; without it, show a link to Zoom).
- Tests (L1 with real Gmail, S3 for the counting rules): a prepared Mailing is `drafted` and not counted; after the test deletes the real draft, the next page load marks it `sent` and counts it; "Not sent" excludes it from stats and from the next class number; a hidden row is excluded and comes back on undo; a Gmail check that `faulty` makes fail leaves the status unchanged.

**Batch edits from two devices** (new edge case)
- Strategy: optimistic concurrency. `batchDetail` returns `version`; `saveBatch(oldName, version, name, text)` updates only `WHERE version = ?` and increments it. A mismatch throws `UserError('This batch changed on another device. Reload it to see the latest list.')`.
- Tests (S3): a save with a stale version is refused and changes nothing; renaming to a name another live batch uses is refused (exists today, kept).

**Batch delete and undo**
- Strategy: delete sets `deleted_at` and frees the name (as today), keeping the roster for 30 days. The UI shows "Deleted Batch 82. Undo" for 10 s, and Batches gets a "Recently deleted" list. Restoring when the name is taken restores as "Batch 82 (restored)".
- Tests (S3): delete then restore returns the same roster and history; restore with a taken name adds the suffix; rosters older than 30 days are purged at start-up.

### Phase 2: operations that never get stuck

**P0-3: stuck operations**

The state machine (allowed transitions only):

```
new → creatingMeeting → meetingReady → built → creatingDraft → draftReady → (awaitingFiles →) complete
                ↘ unknownMeeting ↗ (reconciled)          ↘ unknownDraft ↗ (reconciled)
any non-complete state → abandoned (owner says "start fresh")
```

- **Gmail reconciliation:** every draft gets a header `X-Class-Mail-Op: <operation id>`. On `unknownDraft`, list the 25 newest drafts and read each one's headers (`drafts.get` with `format=metadata` is allowed with `gmail.compose` **[verify]**). If exactly one carries the ID, adopt it. If none, the create never happened, so it is safe to create again. On `awaitingFiles` with a changed message ID, read the draft's parts. If it carries our header and the expected file names and sizes, complete it; otherwise say what is missing.
- **Zoom reconciliation:** on `unknownMeeting`, list the Host's upcoming meetings (needs `meeting:read:list_meetings:admin` **[verify]**) and adopt the one whose topic and start time match exactly. Without that scope, fall back to "Check Zoom, then choose Start fresh".
- **Start fresh:** a new `abandonOperation(id)` RPC moves the operation to `abandoned`, records any known meeting and draft, and the browser forgets its pending ID. The next click starts a new operation. A known meeting is offered for reuse rather than recreated.
- Edge cases: two matching drafts (do not guess; show both subjects and ask); reconciliation itself fails (stay `unknown*`, show the "check" message once, keep "Start fresh"); the owner abandons and the lost draft appears later (it stays in Gmail; history shows only the new one).
- Tests (L1, real Gmail and Zoom with `faulty` dropping replies):
  - A dropped reply to `POST /drafts` followed by a retry adopts the real draft; the Drafts folder holds exactly one draft with that operation ID.
  - A request `faulty` blocks *before* it reaches Gmail, then a retry, creates exactly one draft.
  - Two real drafts carrying the same operation ID (planted by the test) stop and ask.
  - A dropped reply to the Zoom meeting create, then a retry, adopts the real meeting; the Host has exactly one `[v2-test]` meeting at that time.
  - A dropped attachment-upload reply, then a retry, completes from the real draft's parts without uploading again.
- Tests (S3, no services): `abandoned` operations cannot be resumed; every transition not in the table throws; the MIME carries the `X-Class-Mail-Op` header.

**Lost files and duplicate meetings after a reload or sign-in**
- Strategy: the browser keeps `{operationId, formKey}` in `sessionStorage`. It survives a reload and the Google sign-in round trip in the same tab. Re-selecting the same files gives the same form key (name, size, type), so the server resumes the same operation and reuses its meeting and draft.
- `beforeunload` warns while files are selected or a draft is in progress.
- Edge cases: different files after reload (new key, new operation, old one shown as "unfinished draft" with Start fresh); the stored entry is older than 24 h (dropped); `sessionStorage` unavailable (works as today).
- Tests (S6): a reload with the same form reuses the stored operation ID; a changed file list does not; an entry older than 24 h is ignored.

### Phase 3: sign in once, stay signed in for months

**P0-2: sign-out every hour** (decided D1: one Owner stays signed in for days, weeks or months, across server restarts)

Two separate things must last: the browser's session with V2, and V2's grant from Google. See [ADR 0001](adr/0001-stored-google-grant.md).

- **Google grant.** Sign-in requests `access_type=offline&prompt=consent`. The refresh token is stored in SQLite **encrypted** with AES-256-GCM (`node:crypto`). The 32-byte key comes from a new server secret `TOKEN_KEY` and is never in the database or backups. There is one grant row, because there is one Owner. Access tokens stay in memory only and are refreshed 5 minutes before expiry, with one shared in-flight refresh.
- **Browser sessions.** The cookie holds a random ID. The database stores only its SHA-256 hash, with `created` and `last_seen`, so sessions survive restarts. The `__Host-` cookie, HttpOnly, Secure and SameSite=Lax stay. Max-Age is 400 days (the browser maximum), renewed at most once a day on use. A session unused for 180 days ends.
- **Ending access.** "Sign out" ends this device. "Sign out other devices" ends all the others. "Disconnect Google" revokes the grant at Google and ends every session.
- **When Google ends the grant:** this happens after a password change (Gmail scopes), a revoke, 6 months unused, or an app left in Testing mode (7-day expiry **[verify]**). A refresh that returns `invalid_grant` deletes the grant and every session. The next page shows "Google ended V2's access. Sign in again." The operation journal means a retry after sign-in creates nothing twice.
- **Google Cloud setting:** the OAuth app must be published as "In production" (it can stay unverified for one personal user; the Owner clicks through Google's warning once). Otherwise refresh tokens expire every 7 days **[verify]**.
**The teacher chooses the Gmail account** (decided D8: no `OWNER_EMAIL` setting; the teacher signs in with whichever Gmail they want)
- **First sign-in claims V2.** A fresh V2 is "unclaimed". Its first page asks for a one-time **setup code** and then "Sign in with Google". The Gmail that signs in becomes the Owner, stored in the database by Google's permanent account ID (`sub`), with the email kept for display and Gmail links. The setup code stops a stranger who finds the site first from claiming it. It comes from the server secret `SETUP_CODE`, or, if that is unset, a random code printed once in the server log. The person running the server gives it to the teacher once.
- **After that,** only the Owner's Google account can sign in. Any other account sees "This V2 belongs to another Gmail account".
- **Changing Gmail later:** the account menu has "Use a different Gmail". The teacher must already be signed in. After they sign in with the new account, it becomes the Owner, the old grant is revoked, and every other session ends.
- **Lost access to the old Gmail:** the person running the server runs `node v2/scripts/reset-owner.mjs`. V2 becomes unclaimed again with a new setup code. Batches and history are kept.
- **Batches belong to V2, not to a Gmail account.** Switching accounts keeps every Batch and all history. Each Mailing records which Gmail account holds its draft. The sent check (Phase 1) only checks drafts in the current account. Mailings drafted in the previous account show "Drafted in your previous Gmail" and are not marked sent automatically.
- Edge cases:
  - The same person signs in with a dotted or capitalised spelling of the address: identity is `sub`, so it is the same Owner.
  - The Owner renames their Google email: `sub` is unchanged, and the shown email updates at the next sign-in.
  - A wrong setup code: refused, with a 1-second delay per try, and the code never appears in a response.
  - Two people try to claim at once: one transaction, first wins, the second sees "already set up".
  - An operation in progress during an account change: it is abandoned, since its draft lives in the old account.
- Tests:
  - S1/S3: an unclaimed V2 refuses sign-in without the code; the right code plus sign-in claims it; a second Google account is refused afterwards.
  - S3: "Use a different Gmail" ends all other sessions and keeps every Batch; the reset script returns V2 to unclaimed with Batches intact; the sent check skips Mailings drafted in the previous account.
  - L1: the developer's real Gmail claims a fresh local V2 with the code.

- Edge cases:
  - `TOKEN_KEY` missing or changed: the grant can't be decrypted. Start-up fails with a clear message if the key is missing. A wrong key deletes the grant and asks for sign-in; it never crashes the page.
  - Google returns no refresh token: refuse the sign-in with an explanation instead of creating a 1-hour session.
  - A different Google account signs in: refused, as today.
  - The clock jumps backwards.
  - Two tabs refresh at once.
- Tests (S3 for storage and sessions, L1 against real Google for the exchange and refresh):
  - The stored grant is unreadable without the key, and the database file never contains the token text.
  - A session survives `createAuth` being rebuilt on the same database (a restart).
  - A stale session (181 days) is refused.
  - Two concurrent requests trigger one refresh.
  - `invalid_grant` clears the grant and all sessions.
  - "Sign out other devices" keeps only the current session.
  - Live L1: a real refresh against Google succeeds after the access token is deliberately expired.

### Phase 4: time and pasted classes

**Device time vs Dhaka time**
- Strategy: one shared module `public/dhaka.mjs` with `nowLocal(now)`, `todayLocal(now)`, `toEpoch(local)`, `addDays`, `format`. It uses fixed UTC+6 (Bangladesh has no DST). The server and the browser import it, and every `new Date()` used for "today" or "has this passed" goes through it.
- Edge cases: phone on another time zone (the picker still shows Dhaka days and says "Bangladesh time"); 23:30 local vs Dhaka midnight; a start exactly now; dates like 30 Feb (already rejected).
- Tests (S4, S6): with the clock at 18:30 UTC (00:30 Dhaka next day), "today" is the Dhaka date; a start 1 minute ago is "passed"; formatting matches the email text.

**P1-5: pasted live classes have no start time**
- Strategy: for a pasted live class, show the same day and time picker, pre-filled from the invitation's `Time:` line when it parses. Require it before preview. The Mailing gets `Start` and `Planned min`, so stats and reminders work.
- Edge cases: invitations with "Asia/Dhaka", "Dhaka", another time zone (convert, show the converted time), recurring meetings ("Every week on…", take the first date and tell the owner), no `Time:` line (picker starts empty).
- Tests (S4): real Zoom invitation texts (desktop, web, mobile copies) parse to the right Dhaka start; another-zone invitation converts; a pasted live Mailing appears in Reminder and counts only after its end.

### Phase 5: fast batch details

**P1-7: slow Details and Edit**
- Strategy: `batchDetail` answers from the database immediately and starts a background refresh for at most 5 eligible meetings, 3 at a time, 8 s total budget. A meeting is eligible after its planned end, with at most 5 attempts spaced 15 min, 1 h, 6 h, 1 day, 3 days apart (`stats_attempts`, `stats_checked_at`). Edit never triggers it. The sheet re-fetches once after 8 s if a refresh was started.
- Tests (L1 with real Zoom; `faulty` adds a 5 s delay; injected clock for the schedule): Details returns before Zoom answers; a meeting is not re-queried before its next slot; it is never queried after 5 attempts; opening Edit makes no Zoom request. A real finished `[v2-test]` meeting gets its actual minutes within the background budget.

### Phase 6: roster rules and error messages

**P1-8: Gmail daily limit: dropped** (decided D3). V2 only prepares drafts and the Owner decides what to send, so V2 adds no daily counter or warning. If Gmail refuses a send over its limit, that happens in Gmail. One line in the README mentions it.

**P1-9: misleading errors**
- Covered by the `UserError` change. Extra test (L1): a Roster address the MIME builder rejects returns a `UserError` naming the address, not a 500, and no draft is created in the real Drafts folder.
- Shared rule: `checkEmails` and the MIME `email()` check use the same rule module, so an address accepted when saving can never fail at draft time. Test (S4): every address `checkEmails` accepts in a fuzz list of 200 messy inputs also passes the MIME check.

**Roster edge cases** (S4)
- The Owner's own address in the Roster is removed from BCC (already in To) and noted.
- Duplicate addresses differing only in case are kept once.
- A Roster over 499 cannot be saved; the message suggests splitting.

### Phase 7: production setup

- `SIGTERM`/`SIGINT`: stop accepting requests, wait up to 10 s for in-flight ones, close SQLite.
- `GET /v2/health`: 200 with `{ok: true}` after a `SELECT 1`; no session needed and nothing private.
- SQLite: `journal_mode=WAL`, `busy_timeout=5000`, `foreign_keys=ON` at open.
- `v2/scripts/backup.mjs`: `VACUUM INTO` a timestamped file next to the database, keep the newest 14.
- Security hardening: deploy V2 on its own subdomain so legacy pages share no origin. Add `Strict-Transport-Security` when `APP_ORIGIN` is HTTPS.
- Tests (S1): health answers 200 without a session; HSTS is present only for HTTPS. Manual: SIGTERM during a request lets it finish.

### Phase 8: UI and UX

Light-slop polish, keeping the layout, the blue accent, the kind dots and the line icons.

- **Background:** remove `.aurora`; flat `--page`.
- **Type:** drop the never-loaded "Plus Jakarta Sans" (or self-host it and add `font-src 'self'`); weights 400, 500 and 600 only; headings and stat numbers at 600.
- **Shape:** controls 10–12 px radius; pills only for batch and length chips; the primary button becomes a plain filled button with a text label and a small icon.
- **Stats:** fixed sizes with `tabular-nums`; delete `fitStats()` and the `cqi` clamps; delete the dead `.file.up` animation.
- **Copy, pattern "what happened. One action.":**
  - Drop-zone hint becomes "Up to 15 files, 18 MB in total. Keep this tab open until the draft is ready".
  - "Zoom may already have created this meeting…" becomes "Zoom didn't confirm the meeting. We're checking your Zoom account" (reconciliation), then "Couldn't find it. Check Zoom, then Start fresh".
  - Sizes in MB, not MiB.
- **Stuck draft UI:** the error state shows two buttons, "Try again" and "Start fresh", plus the Gmail Drafts link.
- **History rows:** a status label: "Draft waiting in Gmail", "Sent", "Not sent". Row actions: "Not sent", "Remove from history".
- **Batches list:** the row opens Details; keep only an "Edit" button.
- **Sheet:** closing with unsaved edits asks "Discard changes to Batch 82?" with Keep editing / Discard.
- **Delete:** an undo toast plus "Recently deleted".
- **Session:** no expiry banner (sign-in lasts months). A small "Signed in as owner@… · Sign out · Sign out other devices · Disconnect Google" menu replaces the bare Sign out link. When Google ends the grant, the page says so in one line with a Sign in button.
- **Sign-in page:** same tokens and card as the app, one button, one sentence.
- **Accessibility:**
  - Tie `Batch`, `Remind them about` and `Pick the recording` to their groups with `aria-labelledby` instead of `<label>`.
  - Add `aria-current="page"` on the active tab.
  - Make the delete confirmation an inline region with focus moved to its first button, not a nested `alertdialog`.
  - Make every interactive element keyboard reachable with a visible focus ring.
- **Checks (manual, local dev server signed in with the developer's real accounts):** 320, 375 and 1280 px widths; keyboard-only run through every kind; VoiceOver or NVDA on the send flow; reduced motion; the banner visible in the preview.

## 5. Order of work

| Order | Phase | Depends on | Size |
|---|---|---|---|
| 1 | 0 Safety net, logging, CSP, package.json, `.env.local` loading | none | small |
| 2 | 1 Migrations and data model | 0 | medium |
| 3 | 3 Stored sign-in (unlocks every live test) | 1 | medium |
| 4 | Live test runner, `faulty`, sweeper, safety rails | 3 | small |
| 5 | 2 Operation state machine and reconciliation | 1, live runner | large |
| 6 | 4 Dhaka time, pasted start | 1 | medium |
| 7 | 5 Background Zoom stats | 1, live runner | small |
| 8 | 6 Roster rules and error messages | 1 | small |
| 9 | 7 Production setup | 0 | small |
| 10 | 8 UI and UX | 1–6 for the new states | medium |

Phases 4, 6 and 7 touch different files from 2 and 3 and can be done in any order after Phase 1.

## 6. Live probes before the slices that need them

Run against a test Google account and the Zoom Host, using a batch that contains only the Owner's address:

1. `drafts.list` and `drafts.get?format=metadata` work with `gmail.compose`, and a custom `X-Class-Mail-Op` header survives in the stored draft.
2. `messages.get` is refused with `gmail.compose` (confirms why sent and deleted cannot be told apart).
3. Zoom `GET /users/{host}/meetings?type=upcoming` with `meeting:read:list_meetings:admin`, and whether `meeting:delete:meeting:admin` can be granted.
4. Google returns a refresh token with `access_type=offline&prompt=consent`. With the OAuth app "In production" (unverified), it still works after 8 days; in Testing mode it stops after 7.
5. The browser `PUT` to the Gmail upload session works cross-origin from the V2 origin (README check 3).
6. `drafts.delete` works with `gmail.compose`, so live tests can clean up.

## 7. Decisions

| | Decision | Status |
|---|---|---|
| D1 | One Owner stays signed in for days to months, across restarts: encrypted stored Google grant, 400-day sliding session | decided |
| D2 | A draft that leaves Gmail Drafts counts as sent; one tap marks it "Not sent" | decided |
| D3 | Personal Gmail; V2 adds no daily-limit warning or gate | decided |
| D4 | New Gmail/Zoom tests run against the developer's real accounts with safety rails; no new fakes | decided |
| D5 | A separate subdomain for V2, or keep `/v2` on the shared origin | open: recommend subdomain; no code depends on it |
| D6 | The domain terms in section 2 (Mailing, Class, Mailing status) | open: confirm, then they go into `CONTEXT.md` |
| D7 | Way A: V2 creates real Gmail drafts through Google sign-in; the person running the server does the Google Cloud and Zoom setup once; the teacher never sees it | decided |
| D8 | The teacher picks the Gmail account at first sign-in (setup code), can switch later; Batches stay with V2 | decided |
