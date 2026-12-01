# API map

Everything is under `/api`. JSON in, JSON out. Errors are `{ "error": "...", "field"?: "..." }`.
Writes must send `content-type: application/json`; requests from other websites are refused.
Signed in = `sura_session` HttpOnly cookie.

Who: **P** public, **C** any signed-in account, **E** employee+, **A** admin+, **S** superadmin.
"member" = on that project (admins count as on every project).

## Auth `/auth`

| Method | Path | Who | Notes |
| --- | --- | --- | --- |
| GET | /me | P | `{ user | null }` |
| POST | /login | P | `login` = email or username; rate limited |
| POST | /logout | C | |
| POST | /register | P | optional `invite` token sets the role |
| PATCH | /me | C | profile; email change needs `currentPassword` |
| POST | /password | C | signs out other devices |
| GET / DELETE | /sessions, /sessions/:id | C | own devices |
| POST | /sessions/sign-out-others | C | |
| GET | /invite/:token | P | preview an invite |
| POST | /reset | P | one-time reset link token |
| GET / POST | /setup | P | create the superadmin once, needs `SETUP_TOKEN` |

## Public `/public`

`GET /site`, `/home`, `/templates`, `/templates/:slug`, `/faqs`, `/reviews`, `/team`, `/posts`,
`/posts/:slug` (P). `POST /question` (P, rate limited, honeypot `website`).

## Signed in

| Area | Routes | Who |
| --- | --- | --- |
| Me | `GET /me/home`, `GET/PUT/DELETE /me/saved/:templateId`, `POST /me/reviews` | C (reviews: client on that project) |
| Inquiries | `GET /inquiries`, `POST /inquiries`, `GET/PATCH /inquiries/:id`, `POST /:id/convert`, `DELETE /:id` | C own / E all / convert E / delete A |
| Notes | `GET/POST /notes`, `PATCH/DELETE /notes/:id` | E (team only) |
| Projects | `GET/POST /projects`, `GET/PATCH/DELETE /projects/:id` | member / create E / delete A; clients PATCH only `design.clientNotes` |
| Project parts | `/projects/:id/{members,scope,milestones,tasks,approvals,links,vault,quotes,updates}` | see below |
| Tasks | `GET /tasks/mine` | E |
| People | `GET /people?role=staff|client` | E |
| Clients | `GET /clients`, `GET /clients/:id`, `POST /clients/:id/chat` | E |
| Chats | `GET /chats`, `GET /chats/unread`, `POST /chats` (team DM/group), `POST /chats/support` (client), `GET/PATCH /chats/:id`, `GET/POST /chats/:id/messages`, `PATCH/DELETE /chats/:id/messages/:mid`, `POST .../react`, `POST /chats/:id/read`, `POST/DELETE /chats/:id/members` | anyone who can read that chat |
| Notifications | `GET /notifications`, `POST /notifications/read`, `DELETE /notifications` | C |
| Pulse | `GET /pulse` | P (empty when signed out) |
| Admin | `/admin/templates`, `/admin/posts`, `/admin/faqs`, `/admin/reviews`, `/admin/settings/:key`, `/admin/team`, `/admin/invites`, `/admin/users/:id/reset-link` | A (admin invites: S) |
| Owner | `/super/stats`, `/super/accounts`, `/super/accounts/:id` (PATCH/DELETE), `/super/accounts/:id/sign-out`, `/super/audit` | S |

### Project parts

| Part | Clients (member) | Team (member) |
| --- | --- | --- |
| members | see | lead/admin add & remove |
| scope | add as "requested", edit/delete own until answered | everything, set status |
| milestones | see | add, edit, delete |
| tasks + comments | never | everything |
| approvals | approve / ask for changes once | ask, reopen, delete |
| links | see `client` ones, add, delete own | everything, `team`-only links |
| vault | see/reveal `client` ones, add (always shared), edit/delete own | everything; every reveal is audited |
| quotes | see non-draft, accept when sent | create, edit, send, mark paid, void, delete draft |
| updates (posts) | read in timeline | post |

## Chat polling

`GET /chats/:id/messages?since=<rev>` returns messages that changed after that rev (new, edited,
deleted, reacted). The server looks back 20 revs so near-simultaneous sends are never missed;
clients merge by id. `?before=<id>` pages older messages. `POST` takes an optional `clientKey`
so retries never double-send.
