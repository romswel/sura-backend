# Database

Supabase Postgres. Schema in `migrations/`, applied by `npm run db:migrate` (live, when
`DATABASE_URL` points at Supabase) and automatically on local start (PGlite).

## Rules

- New change = new file (`0003_….sql`). Never edit a file that already ran on the live database.
- Ship migrations that work with the code currently live (add first, remove later).
- Ids are `TEXT` (`newId()`), times `BIGINT` unix ms, JSON as `TEXT`, flags `INTEGER 0/1`.
- RLS on for every table with no policies, and no grants for `anon`/`authenticated`. Only the API
  (database owner through the pooler) reads and writes. The publishable key can't see anything.
- Back up before risky changes: Supabase → Database → Backups (daily on free tier), or
  `pg_dump` with the connection string.

## Tables

| Table | What |
| --- | --- |
| users | accounts; role superadmin/admin/employee/client; status active/suspended; `password_hash` = `pbkdf2$rounds$salt$hash` |
| sessions | sha-256 of the cookie token, expiry, device, ip |
| invites, password_resets | one-time links (hashed tokens) |
| rate_limits, audit_log | abuse limits; security log (sign-ins, vault reveals, role changes…) |
| settings | `contact`, `site`, `inquiry` JSON blobs |
| templates, template_saves | the store and who saved what |
| inquiries, notes | CRM pipeline; team-only notes on inquiries/clients/projects |
| projects, project_members | projects; who's on them (client / lead / member) |
| scope_items, milestones, tasks, task_comments, approvals, project_links, vault_items, quotes, activity | the parts of a project |
| conversations, conversation_members, conversation_reads, messages, message_reactions | chat; `message_rev` sequence drives polling |
| notifications | bell |
| posts, faqs, reviews | public content |

`0002_starting_content.sql` seeds nine templates, eight FAQs, blank contacts and the first
Updates post. All editable from the admin pages.
