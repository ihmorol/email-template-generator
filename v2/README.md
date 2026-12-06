# Class mail at `/v2`

V2 is the main site: `/` opens `/v2/`, and the old copy-and-paste generator (version 1) is at `/v1/`. V2 is a single-owner Node 24 service. It keeps its data in SQLite through libSQL: a Turso database in production on Vercel, or a local file. Run `npm install` once at the repository root (it adds `@libsql/client` and `ffmpeg-static` for recording thumbnails). There are no Google Sheets to maintain or Apps Script projects to deploy. It starts with an empty roster. Add a batch and paste its addresses once; sign in as the same owner on another device to see it there. There is no automatic import from the static demo or Sheets.

## One-time setup

1. **Host on Vercel (the live site):** `vercel.json` sends `/v2` and `/v2/*` to one function, `api/v2.js`, and `/` to `/v2/`; version 1 is the single static page `v1/index.html`, and its old addresses (`/live-form.html`, `/v1/record-mail.html` and so on) forward to it. In the Vercel project:
   - **Storage → Create Database → Turso**, connected to this project. It adds `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN`. V2 creates its tables on first use.
   - **Settings → Environment Variables (Production):** the settings in step 4, with `APP_ORIGIN=https://YOUR-DOMAIN` and `NODE_ENV=production`. Leave `DATABASE_PATH` unset.
   - Google sign-in works only on `APP_ORIGIN`, so preview deployments show the sign-in page but cannot finish it.

   **Or your own server:** use one running Node 24 instance with a private persistent disk and HTTPS in front of it. A static-only host cannot run the database or Zoom integration. If production is hosted elsewhere, leave its default route unchanged and forward **only `/v2` and `/v2/*`** to this service, without stripping the path. Preserve the public `Host` header. Disable caching and request/body logging for V2, including OAuth callback query strings; never log cookies, Google upload URLs, or API responses. Only the existing generic email banners are public.
2. **Google:** In Google Cloud, enable the Gmail API. Configure the OAuth consent screen for the sender (while it is in Testing, add every sender account as a test user). Create a **Web application** OAuth client. Register the exact redirect URI `https://YOUR-DOMAIN/v2/auth/callback`. The app requests identity/email and `gmail.compose`, the Gmail scope for creating drafts; it has no send route. Only the accounts in `OWNER_EMAIL` may sign in; each one gets drafts in its own Gmail, and all of them share the same batches and history. Use the email address Google reports for each account, not a forwarding alias.
3. **Zoom:** In the Zoom Marketplace create and activate a **Server-to-Server OAuth** app in the account hosting classes. Grant `meeting:write:meeting:admin` (schedule meetings), `cloud_recording:read:list_user_recordings:admin` (list cloud recordings), and `meeting:read:past_meeting:admin` (duration/attendance). Set `ZOOM_HOST_EMAIL` to the licensed/authorized Zoom host, not the student or necessarily the Gmail sender. Cloud recordings must be enabled and available on that host’s plan. Recording and live meeting settings follow the host account’s policies.
4. **Server configuration:** Put the following in the hosting provider’s server-only secrets/environment settings. Do not put credentials in the repository, HTML, or chat. Create a private data directory outside the checkout and web root; give only the service account access. Run a single process against this disk (not a cluster or ephemeral/serverless filesystem).

   | Setting | Value |
   |---|---|
   | `APP_ORIGIN` | Exact public origin, e.g. `https://mail.example.com` (no path or trailing slash) |
   | `OWNER_EMAIL` | The Google accounts allowed to sign in, separated by commas, e.g. `a@gmail.com, b@gmail.com`. Removing an address signs that account out at the next start. |
   | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | Google web client credentials |
   | `TOKEN_KEY` | 32 random bytes that encrypt the stored Google grant: run `openssl rand -base64 32`. Keep it out of the database and its backups. Changing it signs everyone out. |
   | `ZOOM_ACCOUNT_ID`, `ZOOM_CLIENT_ID`, `ZOOM_CLIENT_SECRET`, `ZOOM_HOST_EMAIL` | Zoom app credentials and host |
   | `EMAIL_ASSET_BASE` | Optional. Public HTTPS folder for the email banners (live.jpg, recorded.jpg, …). Default: this site's `/v2/assets/` when `APP_ORIGIN` is public HTTPS, otherwise the copies in the public GitHub repository. Recipients load the banner from here, so it must be reachable without signing in. |
   | `TURSO_DATABASE_URL`, `TURSO_AUTH_TOKEN` | The Turso database (Vercel adds both). Used instead of `DATABASE_PATH` when set. |
   | `DATABASE_PATH` | Own server only: absolute path to a database file on persistent storage, e.g. `/var/lib/class-mail/data.sqlite` |
   | `PORT`, `LISTEN_HOST` | Defaults to `3000` on `127.0.0.1`; bind a private container interface if your proxy requires it |

5. Start `node v2/server.mjs` from the checkout. Keep `apps-script/assets/` alongside `v2/` (only the JPEGs are reused). For local testing use `APP_ORIGIN=http://localhost:3000` and register `http://localhost:3000/v2/auth/callback` separately; use HTTPS and `NODE_ENV=production` for the live site. Open `/v2/` and sign in. Sign-in lasts until you sign out or leave V2 unused for 180 days, and it survives restarts. Google ends the grant after a password change, a revoke in your Google Account, or 6 months unused; V2 then asks you to sign in again. **Publish the OAuth app ("In production")**: in Testing mode Google expires the grant every 7 days.

## Data and backups

- **What is kept:** batches and their student emails, each class's history (title, time, length, Zoom meeting ID, join link and passcode, so reminders work), saved class times, and for 30 days a record of each draft so a retried request never makes a second meeting or draft.
- **Nothing is lost by deleting:** a deleted batch leaves your lists, but its student emails and class history stay in the database.
- **Google:** only the Gmail refresh token is stored, encrypted with `TOKEN_KEY`, which lives in the server settings and never in the database or its backups. Access tokens stay in memory. Sessions are stored as hashes, so a copy of the database holds no usable cookie.
- **Zoom:** no Zoom credentials are stored; they live only in the server settings. Files you attach go straight from your browser to Gmail.
- **Backups:** Turso keeps point-in-time copies of the database. To restore, use the Turso dashboard (Vercel → Storage → your database → Open in Turso). In Vercel, mark `TOKEN_KEY`, `GOOGLE_CLIENT_SECRET`, `ZOOM_CLIENT_SECRET` and `TURSO_AUTH_TOKEN` as **Sensitive**.

## What happens when you click Open in Gmail

- **Live class or Zoom test:** V2 creates a scheduled meeting with the host’s account, then puts the join URL, meeting ID and passcode into the draft. Previewing the email does **not** create a meeting. A reminder reuses the existing class link. For recorded classes, choose a recent cloud recording; after a live class, open batch details to refresh past-meeting statistics when Zoom has them.
- **Files:** Choosing a file keeps a browser `File` in that tab. The site never stores its bytes, a reusable device path, or a public Drive link. When you create the draft, V2 starts a Google upload session for **that draft only**. The browser sends the email and attachments directly to Gmail. Keep the tab open until it finishes. Up to **15 files, 18 MiB total**; after a reload, select files again. For larger files, paste an existing student-accessible link instead. Gmail’s own attachment rules still apply. File names, sizes, links and rendered mail may be present in the private database, but file contents are not.
- **Review and send:** The owner is in To; students are in BCC. The site opens an account-specific link to the prepared draft. In a browser or mobile app that does not open a particular draft, use **Drafts** in that same Gmail account and select the subject shown. You press **Send in Gmail**. V2 records confirmed draft preparation, not proof of delivery. If you discard the draft, a scheduled Zoom meeting is not automatically cancelled.
- **Interrupted operation:** Retry from the same form/tab. Confirmed meetings and drafts are reused rather than duplicated. If a service might have created something but did not acknowledge it, check Zoom or Gmail Drafts before restarting. An incomplete attachment draft can exist in Gmail: verify the actual attachments before sending it.

SQLite holds student email addresses, class records, meeting join details and draft preparation state. Restrict access to the database and its backups; use encrypted storage and periodic SQLite-consistent backups (or stop the service before backing up the database and its sidecar files). OAuth access tokens stay in process memory and expire; no Google or Zoom credentials belong in the database.

## Checks before using a student list

Run `node --test v2/tests/*.test.mjs` for offline checks. They do not access real accounts. For the first **live** check, use only a batch containing your own address:

1. Open `/` (it should land on `/v2/`) and `/v1/`. Verify the old generator works at `/v1/`, sign-in is required for V2, and the batch saved on one device appears on another.
2. Preview a live class. Check that **no** Zoom meeting exists yet. Click **Open in Gmail** once; verify **one** scheduled meeting in the host’s Zoom account and that the matching draft has the intended time, join URL, BCC and account. Check that nothing is in Sent.
3. Create a resource draft with one small PDF. Open the attachment **from that draft in Gmail**. Confirm it is the right file, not a link or placeholder. Check the fallback Drafts link on your phone as well. Do not use real recipients until both checks pass.
4. With a recent cloud recording or a finished test class, verify the recording picker and past-meeting stats against Zoom. Cloud recording, attendance availability and Gmail’s mobile navigation depend on the connected accounts and client. Clean up the test drafts and meeting in their respective accounts.
