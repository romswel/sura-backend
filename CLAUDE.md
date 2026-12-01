# Sura API: brain

The shared project brain is `../sura-frontend/CLAUDE.md` (house rules, roles, skills). Read it
first. This file is the API-specific part.

## What it is

Hono app (`src/app.ts`) running on Cloudflare Workers (`src/worker.ts`). Database is Supabase
Postgres reached with postgres.js through a connection string (`DATABASE_URL`, Transaction
pooler). Locally and in tests the same code runs on PGlite (Postgres in WebAssembly).

| Path | What |
| --- | --- |
| `src/routes/` | `auth` (sign up/in, invites, reset, sessions, /setup), `public` (site data, templates, FAQ, reviews, posts, quick question), `inquiries` (+ team notes), `projects` (scope, milestones, tasks, approvals, links, vault, quotes, members, my tasks, people), `chats` (+ notifications, pulse), `staff` (home, saved templates, reviews, clients), `admin`, `superadmin` |
| `src/lib/` | `db.ts` (query helpers, `?`→`$n`), `guard.ts` (project/chat access, notify, audit, activity, rate limit), `session.ts` (cookie sessions, `needUser`/`needRole`, origin check), `validate.ts`, `crypto.ts` (PBKDF2, tokens, vault AES-GCM), `shape.ts` (row → JSON) |
| `src/db/` | `postgres.ts` (Supabase/Workers), `pglite.ts`, `migrate.ts`, `local.ts` (picks one for Node) |
| `migrations/` | Plain SQL, applied in name order, tracked in `_migrations` |
| `test/` | `node:test` against a fresh in-memory Postgres per test |
| `scripts/` | `migrate.ts`, `demo.ts` (practice data, refuses live DB), `account.ts` |

Route and permission map: `docs/API.md`. Tables and migration rules: `docs/DATABASE.md`.

## Commands

```
npm run dev          # local API on :8787 (PGlite in .data/ unless DATABASE_URL is set)
npm run check        # Node + Workers type checks, 30 API tests
npm run demo         # practice accounts + sample project (local DB only)
npm run db:migrate   # apply migrations to DATABASE_URL (LIVE when it points at Supabase)
npm run deploy       # wrangler deploy (needs wrangler login + secrets)
npm run post-update -- updates/<file>.json [--yes]   # publish an Updates post (live DB with --yes)
```

## Rules for this repo

- Every private route: `needUser`/`needRole`, then `projectAccess`/`conversationAccess` for
  scoped data. Not yours = 404.
- Validate every input with `lib/validate.ts`; errors name the field.
- Never log request bodies, cookies, tokens or vault secrets.
- New tables get RLS on + no grants for `anon`/`authenticated` (see `sura-feature` skill).
- Secrets only in `.env` (ignored) and `wrangler secret`. `.env.example` stays blank.

## Things that bite

- **Supabase pooler stalls:** a query without parameters that waits behind another query on the
  same connection never returns (transaction pooler, port 6543). `src/db/postgres.ts` runs one
  query at a time per Db for this reason. Don't remove that queue or raise concurrency without
  re-testing against the real pooler.
- **Lists as parameters:** always `IN ${IN_LIST}` / `IN ${IN_IDS}` (they cast the value to text
  first). A parameter cast straight to `::jsonb` gets JSON-encoded twice by postgres.js and
  fails only on the real database ("cannot extract elements from a scalar").
- `test/driver.test.ts` runs the API through postgres.js against PGlite over a socket, like
  production. The other tests call PGlite directly and can't see driver bugs. When a route uses
  a new kind of SQL or parameter, add a call to the driver test.
- `createApp` closes the Db after every request (Workers needs that). A script that reuses one
  `openPostgres()` Db across requests must pass `() => openPostgres(url)` (fresh per request) or
  strip `close`, like `src/db/local.ts` does.
- `npm run db:migrate` and `npm run account` hit the LIVE database when `DATABASE_URL` is set.
  `npm run demo` refuses to.
- Checking the live DB with throwaway data: use emails/names starting `live-check-` and delete
  them after (users, inquiries, conversations, projects, audit_log rows, rate_limits).
