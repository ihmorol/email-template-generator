# Store the Owner's Google grant, encrypted, so sign-in lasts months

V2 has exactly one user, who wants to sign in once and stay signed in for weeks or months, across server restarts. Google access tokens last one hour, so V2 requests offline access and stores the Google refresh token in SQLite, encrypted with AES-256-GCM under a key (`TOKEN_KEY`) that lives only in the server's secret settings, never in the database or its backups. Browser sessions are stored as SHA-256 hashes of random IDs, so a copied database alone can neither act as the Owner nor reveal a usable cookie. This reverses the earlier rule that no Google credential belongs in the database.

## Considered options

- Refresh token in process memory only: no secret on disk, but every restart or deploy signs the Owner out. Rejected because the Owner asked for months-long sign-in.
- Access token only (the original design): hourly sign-out. Rejected for the same reason.

## Consequences

- Anyone holding both the database and `TOKEN_KEY` can create Gmail drafts as the Owner until the grant is revoked. Keep them in different places, and use "Disconnect Google" (or Google Account → Security → Third-party access) after a suspected leak.
- The Google OAuth app must be published "In production"; in Testing mode Google expires refresh tokens after 7 days.
- Google still ends the grant after a password change, a revoke or 6 months unused; V2 then asks for sign-in again.
