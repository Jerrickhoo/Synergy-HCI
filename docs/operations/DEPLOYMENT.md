# Prototype deployment

The local demo runs without external API keys. Choose Founder or Mentor in Prototype role and use made-up credentials to enter the sample workspace.

## Local or built preview

Use Node.js 24+ and run `npm install` followed by `npm run dev`. For a built preview run `npm run build` and `npm start`. The local workspace API is part of the same server. `.env` is optional; `.env.example` contains only local application and storage settings.

`SYNERGY_DEMO_MODE=true` is the default. Each entry creates a separate sample account. A refresh keeps the current tab's session; sign-out opens the welcome screen again. Accounts remain in the database. `SYNERGY_DEMO_MODE=false` exposes local signup/password sign-in and does not restore external authentication.

## Render

1. Commit and push the reviewed source, including `render.yaml`, to the repository connected to Render.
2. Create or update a Blueprint using `render.yaml`. It configures one free Node service in Singapore, so no payment card is needed. The free plan has no persistent disk, and the service sleeps when idle (the first request after a quiet spell can time out at Netlify's proxy; retry once it wakes). To keep accounts and uploads across deploys and restarts at no cost, connect a free Supabase project as described under [Supabase (Free plan)](#supabase-free-plan); without it they reset every time.
3. The Blueprint runs real accounts (`SYNERGY_DEMO_MODE=false`) with Brevo email. When asked, enter `BREVO_API_KEY` and `EMAIL_FROM` (a verified Brevo sender); Render generates `BREVO_WEBHOOK_SECRET`. Then register the Brevo webhook described under Mentorship email at `https://synergy-prototype.netlify.app/api/email/brevo-webhook`, with that generated secret as the bearer token. `SYNERGY_ADMIN_EMAILS` is optional and lists local password accounts allowed to moderate. For a demo-only service, set `SYNERGY_DEMO_MODE=true` and remove the email variables.
4. The build runs `npm ci --include=dev && npm run build`; startup runs `npm start`. The server binds to `0.0.0.0:$PORT` in production and uses `/api/health` for readiness.
5. Check both roles, refresh, sign-out and the collaboration flows you will present on the resulting HTTPS URL.

Without Supabase, accounts and uploads live together beside the data file and need a persistent disk to last. Keep one server instance and one writer per database. Use persistent storage; a static deployment of `dist/` cannot run the local API or preserve work. Updating this repository does not automatically update an existing hosted service's environment settings.

## Netlify frontend

`https://synergy-prototype.netlify.app` serves the built frontend. `netlify.toml` proxies `/api/*` to the Render service at `https://synergy-prototype-api.onrender.com`, so the browser stays on one origin and the existing CSP and sessions work unchanged. The Render service must list the Netlify URL in `SYNERGY_ALLOWED_ORIGINS` (set in `render.yaml`) or every sign-in and change is rejected with 403.

1. Deploy the Render service first and confirm its URL matches the proxy target in `netlify.toml`. Render appends a suffix when a service name is taken; update `netlify.toml` if it did.
2. Run `netlify deploy --build --prod --site synergy-prototype`.
3. Open the Netlify URL and sign in as each role.

Keep the Render service on a paid instance: a free instance sleeps when idle, and its cold start exceeds Netlify's proxy timeout. Every visitor reaches Render through Netlify's proxy, which passes the visitor's address in `x-nf-client-connection-ip` (`SYNERGY_CLIENT_IP_HEADER`), so each visitor gets their own sign-in limit. Netlify signs each proxied request with `SYNERGY_PROXY_SECRET` (the `signed` setting in `netlify.toml`). Set the same random value in the Netlify site's environment variables and on the Render service; Render then trusts that header only on signed requests, so calling the Render address directly cannot fake it. Sign-in attempts are also limited per email address.

To work on the frontend against the hosted accounts, set `SYNERGY_API_TARGET=https://synergy-prototype-api.onrender.com` in a local `.env` and restart `npm run dev`. The dev server then proxies `/api` to Render instead of running the local API, so anything done on localhost changes the hosted data.

## Google Calendar and Tasks sync

**Sync to Google** in Home's Your tasks copies the task list to a "Synergy" list in Google Tasks, and every dated item on the Home calendar (sessions, meetings, milestone and task due dates) to the person's Google Calendar. It runs in the browser with Google Identity Services: each person signs in to Google in a pop-up, and the access token stays in that tab; Synergy's server never sees it. A repeat sync updates the same tasks and events instead of adding copies, ticks off tasks that are done and removes upcoming events that no longer exist.

1. In Google Cloud Console, create a project, enable the **Google Calendar API** and the **Google Tasks API**, and set up the OAuth consent screen (External, with the `calendar.events` and `tasks` scopes).
2. While the app is in Testing, add each tester's Google account (including evaluators) under Test users. Unlisted accounts are refused until the app is verified by Google.
3. Create an OAuth client ID of type **Web application** with these Authorized JavaScript origins: `https://synergy-prototype.netlify.app` and `http://localhost:5173`. No client secret is used.
4. Set `GOOGLE_CLIENT_ID` to that client ID on Render (and in a local `.env` when running the local API). Without it, the button explains that Google sync is not set up.

The Content-Security-Policy in `netlify.toml` and `server/start.js` allows Google's sign-in script (`accounts.google.com/gsi`) and API host (`www.googleapis.com`) for this.

## Supabase (Free plan)

Supabase keeps the permanent copy of the workspace records and uploaded files, so a host without a lasting disk, such as Render's free plan, keeps them across deploys, restarts and idle sleeps. Everything here stays on Supabase's Free plan: no payment card, no paid add-ons, and no npm packages (the server calls Supabase's REST and Storage APIs over HTTPS).

How it works: the server still works from its local SQLite file. At startup it downloads every record from Supabase into that file, replacing what was there (any different local data is first copied to `synergy.before-supabase-<time>.sqlite` beside it). If the Supabase project is empty, it is seeded from the local file instead. After that, each save is pushed to Supabase about 150 ms later as one atomic batch. Uploaded evidence and profile photos are stored in a private bucket before the upload is confirmed, and a server whose disk lost them fetches them back on first use. Sign-in sessions are still held in memory, so a restart signs everyone out.

Setup:

1. Create a free project at [supabase.com](https://supabase.com), in the region closest to the Render service (Singapore, Southeast Asia).
2. Open **SQL Editor**, paste [`supabase/schema.sql`](../../supabase/schema.sql) and run it. It creates the `synergy_records` table (row level security on, no browser access), the `synergy_commit` function and the private `synergy-uploads` bucket. Running it again is safe.
3. From **Project Settings > API Keys**, copy the project URL and a **secret** key (`sb_secret_...`; the legacy `service_role` key also works). Never use the publishable/anon key, and never put the secret key in the frontend or Netlify.
4. Set `SUPABASE_URL` and `SUPABASE_SECRET_KEY` on the Render service (or in `.env` locally) and redeploy. The log shows `supabase_seeded` or `supabase_restored`.

Rules and limits:

- Run one Synergy server per Supabase project. If another server saves to the same project, this one refuses further saves rather than overwrite them, and `/api/health` returns 503 with `supabase.error: "conflict"`; restart it to reload. For localhost against the hosted data, use `SYNERGY_API_TARGET` instead of a second server.
- Startup fails with a plain message if Supabase is unreachable, the key is refused, or the schema hasn't been run. It never starts from an empty database while the project holds data.
- If Supabase is briefly unreachable, saves keep working and are retried (1 s, doubling to 30 s). `/api/health` reports `supabase.pending` and `supabase.lastSyncAt`. Changes not yet pushed are lost if the server stops before Supabase returns; on shutdown the server waits up to 20 s for them.
- Free plan quotas: 500 MB database, 1 GB file storage, 5 GB egress per month, 50 MB per file, two active projects. Synergy's own limits (5 MB per file, 50 MB per account) stay well inside them. A startup reads the whole database once (about 0.5 MB with the showcase data), and saves are uploads, which don't count as egress. The Free plan has no payment method, so exceeding a quota restricts the project instead of billing it.
- Free projects pause after a week without activity. A paused project stops the server from starting: restore it from the Supabase dashboard, and check it before rehearsals and presentation day.
- `npm run backup` copies the local file and local uploads only. Don't rely on the Free plan's own backups: export the `synergy_records` table (Table Editor > Export to CSV, or `pg_dump`) before risky changes.

## Storage and operations

The default data file is `.data/synergy.sqlite`; explicit JSON paths are also supported. An empty default SQLite database imports a neighboring `synergy.json` without deleting the original. Preserve the database and uploads before changing data paths. Do not copy an active SQLite file alone: committed data may remain in WAL journals. Use the backup command for a consistent live snapshot.

`SYNERGY_BACKUP_DIR` enables scheduled checksummed backups to a separately mounted or synchronized directory outside the data directory. `SYNERGY_BACKUP_INTERVAL_HOURS` defaults to 24. Failures retry after 15 minutes. Configure the storage destination and retention yourself and perform a restore drill.

`/api/health` checks database integrity, a write probe and at least 20 MB of free disk; it returns 503 if unavailable. Readiness is cached for 30 seconds. Structured logs omit passwords, tokens and submitted text.

Files are limited to 5 MB each and 50 MB uploaded per account. Allowed formats are PDF, PNG, JPEG, WebP and UTF-8 text. Downloads require a session and room membership. Files are served as downloads. Uploads are not antivirus-scanned.

Moderation is granted only to local accounts explicitly listed in `SYNERGY_ADMIN_EMAILS`. Role-preview accounts receive no administrator privileges. Affiliation review, reports, vocabulary and matching settings remain available. Keep the moderator list empty in a public demo and use a separate controlled workspace for moderation walkthroughs.

`SYNERGY_REQUIRE_VERIFICATION` defaults to `false` locally and is `true` in `render.yaml`. With gating enabled, local password accounts need moderator-verified affiliation before sending or accepting introductions. Configure at least one reachable moderator before inviting real accounts. Accelerator, university, community or referral evidence is accepted through the existing request form; no business domain or email verification is claimed. Demo previews are exempt.

Moderation deadlines are three weekdays after submission, preserving the UTC submission time and skipping Saturday/Sunday; public holidays are not modeled. Both participants see the due date on escalated disputes. Queue entries flag overdue open work. Existing pending affiliation records without a submission timestamp get a persisted submission time on the first upgraded server start. New accounts default to weekly digests; existing explicit preferences are preserved and older accounts without preferences retain their prior Off default.

Password recovery remains unavailable, by owner decision on 7 November 2026. A founder who loses a local password cannot reset it in the app. Do not direct them to an email reset or promise a moderator reset: neither exists. Authenticated users can change their password in Settings. A future recovery flow needs a defined identity check, authorized moderator handling or actual email delivery, a single-use expiring token, session revocation and an audit trail. This gap is documented instead of introducing an unreviewed recovery bypass. Keep exports and tested backups, but a backup is not a password-reset procedure.

The local demo uses the email stub and sends no email. The workspace still keeps in-app Updates and records pending notices in the outbox. A separate staging workspace can use Brevo as described under Mentorship email.

## Acceptance checks

Run formatting, unit/backend, browser and build checks. Demonstrate a founder pair or mentor connection through introduction, shared terms, evidence and mutual milestone confirmation. Check stale-edit conflicts, private reviews, temporary connection recovery, visibility, blocking, export and deletion with disposable accounts. Restore a verified backup into a separate directory and inspect a room and uploaded file.

## Backup and recovery

Run `npm run backup -- /absolute/backup/directory` (PowerShell: `npm.cmd run backup -- C:\Backups\Synergy`). Keep the destination outside the workspace data directory. The command reads one atomic database snapshot, copies the immutable upload IDs referenced by that snapshot, writes SHA-256 checksums, and verifies the result. The server can remain running for snapshot creation because uploads are immutable. Each backup gets a separate timestamp/UUID directory. Missing upload bytes cause backup failure; never restore a partial directory without a valid manifest.

Verify a snapshot with `node server/backup.js --verify /absolute/backup/snapshot`. Copy verified snapshots to a separate storage location and apply a retention policy. This command does not configure off-site storage or a managed backup service.

To restore: stop the server; preserve the current database/uploads as a rollback copy; verify the selected backup; copy its `synergy.json` and `uploads` directory together into a new data directory; set `SYNERGY_DATA_FILE` to that copy; then start a single server and sign in to check profiles, rooms and evidence downloads. Restoring ends existing sessions. Regression tests open a copied backup as a workspace and detect modified evidence bytes.

## Mentorship email

Mentorship email defaults to the local stub. To validate transactional email on staging, use a staging workspace with demo mode disabled and a verified sender and sending domain. Configure the domain's SPF, DKIM and DMARC records in Brevo. Set `SYNERGY_DEMO_MODE=false`, `EMAIL_PROVIDER=brevo`, `BREVO_API_KEY`, `EMAIL_FROM`, `SYNERGY_PUBLIC_URL` and a random `BREVO_WEBHOOK_SECRET` of at least 32 characters in the staging secret store. Startup fails if Brevo is selected while demo mode is on, or if `SYNERGY_DEMO_MODE` is anything other than `true` or `false`. Use the public HTTPS frontend origin for links and ensure its `/api` requests reach the same workspace. [Brevo transactional email guide](https://developers.brevo.com/docs/send-a-transactional-email)

Register a transactional webhook at `/api/email/brevo-webhook` for `hardBounce`, `invalid`, `blocked`, `spam` and `unsubscribed`. Configure bearer authorization with the same webhook secret; Brevo's built-in token option and an explicit `Authorization: Bearer` header both work. The workspace checks it before applying suppression. It retries temporary send failures, including a rejected API key (HTTP 401/403), for up to five attempts over about an hour, logs each failure as `email_delivery_failed`, and stops sending to suppressed addresses. [Brevo secure webhook setup](https://developers.brevo.com/docs/secured-webhooks)

### Sign-in email

With Brevo enabled, the same configuration also sends three sign-in emails. They ignore mentorship email preferences and carry no unsubscribe link, but stop for bounced addresses; sign-in alerts also stop after a spam complaint or full unsubscribe.

- **Email verification.** Signup emails a link that works for 24 hours. Until it is opened, the account sees only a "Check your inbox" screen that offers a new link (at most one a minute, with a countdown) and a way to sign out. The server refuses every action, profile save and upload with reason `email-unverified`; reading the account state stays open, so the screen opens the workspace as soon as the link is opened, even on another device. Accounts that existed before Brevo was enabled are unverified and must verify on their next visit. Preview accounts are exempt, and with the stub nobody is asked to verify.
- **Password reset.** "Forgot password?" on the sign-in page emails a link that works once, for 1 hour. The response is the same whether or not the address has an account. Saving a new password signs out every session, signs in on the current one and marks the email as verified.
- **Sign-in alert.** Each successful password sign-in emails the time (UTC) and a coarse browser and platform, such as "Chrome on Windows", with a link to reset the password. Signup and password reset don't send one.

Links are signed with `BREVO_WEBHOOK_SECRET` and name a nonce stored on the account. Asking again while a link is live sends the same link with a fresh expiry, so every email in the inbox works; using a reset link, verifying, or letting the link expire ends it. Rotating the secret invalidates every outstanding link. Sign-in emails are sent right after the request and go ahead of mentorship emails in each delivery batch; failures retry like any other email. The `/api/auth/*` endpoints share the sign-in rate limit and return 404 without Brevo.

Use dedicated staging accounts to send and accept a mentorship request. Switch one mentor to instant email and verify the other receives a digest at the configured time in their time zone. Confirm the links open the right request or room and that the email contains only notice details. Verify a per-kind unsubscribe and a bounce suppression using the staging provider. Sign up a new account, open the verification link on another device, reset its password from the sign-in page and confirm the earlier session ends, then sign in again and check the alert. The regular server process runs the maintenance and delivery job every minute.

## v1.1 payment simulation

Set PAYMENTS_PROVIDER=simulated. Set a private PAYMENTS_WEBHOOK_SECRET to enable POST /api/payments/webhook. Callbacks carry x-payment-signature, the lowercase hexadecimal HMAC-SHA256 of the exact request body. Bodies contain a distinct id, a saved providerRef and a result of success, failure or expiry. Repeated event IDs are ignored.

Payment records and provider simulation state live in the workspace database and use the normal database backup. The simulation transfers no real funds. Configuration rejects live provider values. Complete the [P2 requirements](../product/V1.1-IMPLEMENTATION.md) before connecting a live marketplace provider.
