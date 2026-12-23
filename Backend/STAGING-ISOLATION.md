# Staging isolation contract

This file documents the fail-closed application controls for the future staging service.
It does not create a Render service, apply migrations, or prove infrastructure-level network isolation.

## Required configuration

- Set `APP_ENV=staging` (and `STAGING_MODE=true`).
- Set both `DATABASE_URL` and `MIGRATION_DATABASE_URL` to the dedicated validation database.
- Set `STAGING_DATABASE_ALLOWED_HOSTS` to the exact hostname(s) of that validation database only.
- Set `STAGING_DATABASE_NAME` to its exact database name. Both URLs must resolve to that name and an allowlisted hostname.
- Set three independent, random values (at least 32 characters) in `STAGING_JWT_SECRET`, `STAGING_TOTP_ENCRYPTION_KEY`, and `STAGING_EMAIL_CREDENTIALS_ENCRYPTION_KEY`. Generic secret variables are rejected if already present, then populated only from these staging-prefixed values.
- Keep `STORAGE_DRIVER=local`, `EMAIL_SENDING_ENABLED=false`, and `GMAIL_SENDING_ENABLED=false`.
- Do not configure Cloudinary, Google/Microsoft OAuth, SMTP credentials, Sentry, AWS, Neon API/database credentials, Supabase credentials, or backup credentials.

## Application-level guarantees

- Startup and migration entry points validate both PostgreSQL URLs before creating a pool or opening a connection, then query the connected database identity before serving traffic or executing DDL.
- Database URLs must use PostgreSQL, their hostnames must exactly match the staging allowlist, and both must use the same host, port, and configured validation database. Legacy `DB_*` connection fallbacks are rejected.
- Email sends and SMTP connection setup/testing are blocked unconditionally in staging.
- Google and Microsoft OAuth configuration and token use are disabled in staging.
- Cloudinary is rejected; local file storage is selected. Files under `/tmp/intervium-staging-uploads` are ephemeral and may disappear after restart/redeploy.
- Sentry and backup scripts are disabled in staging.
- The global HTTP `fetch` guard permits only Gemini's API host and the local loopback API, and disables automatic redirects.

## Important limits — not proof of network isolation

The JavaScript guard does not intercept every possible outbound connection. It does not constrain raw TCP/UDP sockets, PostgreSQL driver's own sockets, native modules, child processes, DNS, or arbitrary binaries. A dependency could bypass global `fetch`.

Before the first staging service is created or any migration/test is run, the hosting/network layer must enforce outbound deny-by-default egress. Permit only the validation PostgreSQL host/port and the Gemini API host/HTTPS when Gemini testing is explicitly enabled. Deny the production Render API, production Neon, production Cloudinary, OAuth providers, SMTP relays, Sentry, AWS/S3, and all other destinations. If Render cannot provide an enforceable egress firewall for this service, use a network-isolated environment that can; do not treat these code controls as equivalent.

No staging service has been created and no migration has been run as part of this code preparation.
