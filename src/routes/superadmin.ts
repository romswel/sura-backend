import { Hono } from 'hono'
import type { Context } from 'hono'
import type { AppEnv, User } from '../types.ts'
import { all, one, run, now } from '../lib/db.ts'
import { readBody, notFound, badRequest } from '../lib/http.ts'
import { oneOf } from '../lib/validate.ts'
import { needRole } from '../lib/session.ts'
import { audit } from '../lib/guard.ts'
import { parseJson } from '../lib/db.ts'

// The owner's view of the whole of Sura. Superadmin only.
export const superadmin = new Hono<AppEnv>()

superadmin.use('*', async (c, next) => {
  needRole(c, 'superadmin')
  await next()
})

const WEEK = 7 * 86_400_000

superadmin.get('/stats', async (c) => {
  const db = c.get('db')
  const t = now()
  const since = t - 12 * WEEK
  const [users, inquiries, projects, totals, quotes, signups, inquiryWeeks, messageWeeks, top] =
    await Promise.all([
      all<{ role: string; n: number }>(db, 'SELECT role, COUNT(*) AS n FROM users GROUP BY role'),
      all<{ status: string; n: number }>(
        db,
        'SELECT status, COUNT(*) AS n FROM inquiries GROUP BY status',
      ),
      all<{ status: string; n: number }>(
        db,
        'SELECT status, COUNT(*) AS n FROM projects GROUP BY status',
      ),
      one<Record<string, number>>(
        db,
        `SELECT
        (SELECT COUNT(*) FROM messages WHERE kind = 'text' AND created_at > ?1) AS messages_7d,
        (SELECT COUNT(*) FROM users WHERE created_at > ?2) AS signups_30d,
        (SELECT COUNT(*) FROM inquiries WHERE created_at > ?2) AS inquiries_30d,
        (SELECT COUNT(DISTINCT user_id) FROM sessions WHERE last_used_at > ?1) AS active_7d,
        (SELECT COUNT(*) FROM tasks WHERE status = 'done' AND completed_at > ?2) AS tasks_done_30d,
        (SELECT COUNT(*) FROM tasks WHERE status != 'done') AS tasks_open,
        (SELECT COUNT(*) FROM reviews WHERE status = 'pending') AS reviews_pending,
        (SELECT ROUND(AVG(rating)::numeric, 2)::float8 FROM reviews WHERE status = 'approved') AS rating_avg,
        (SELECT COUNT(*) FROM template_saves) AS template_saves`,
        t - WEEK,
        t - 30 * 86_400_000,
      ),
      all<{ status: string; currency: string; items: string }>(
        db,
        "SELECT status, currency, items FROM quotes WHERE status != 'void'",
      ),
      all<{ wk: number; n: number }>(
        db,
        'SELECT (created_at - ?1::bigint) / ?2::bigint AS wk, COUNT(*) AS n FROM users WHERE created_at > ?1::bigint GROUP BY wk',
        since,
        WEEK,
      ),
      all<{ wk: number; n: number }>(
        db,
        'SELECT (created_at - ?1::bigint) / ?2::bigint AS wk, COUNT(*) AS n FROM inquiries WHERE created_at > ?1::bigint GROUP BY wk',
        since,
        WEEK,
      ),
      all<{ wk: number; n: number }>(
        db,
        "SELECT (created_at - ?1::bigint) / ?2::bigint AS wk, COUNT(*) AS n FROM messages WHERE kind = 'text' AND created_at > ?1::bigint GROUP BY wk",
        since,
        WEEK,
      ),
      all<{ name: string; saves: number }>(
        db,
        'SELECT t.name, COUNT(s.user_id) AS saves FROM templates t LEFT JOIN template_saves s ON s.template_id = t.id GROUP BY t.id ORDER BY saves DESC, t.name LIMIT 5',
      ),
    ])

  const money: Record<string, { quoted: number; accepted: number; paid: number }> = {}
  for (const q of quotes) {
    const total = parseJson<{ qty: number; amount: number }[]>(q.items, []).reduce(
      (s, i) => s + i.qty * i.amount,
      0,
    )
    const m = (money[q.currency] ??= { quoted: 0, accepted: 0, paid: 0 })
    if (q.status !== 'draft') m.quoted += total
    if (q.status === 'accepted' || q.status === 'paid') m.accepted += total
    if (q.status === 'paid') m.paid += total
  }
  const weeks = (rows: { wk: number; n: number }[]) => {
    const out = Array<number>(12).fill(0)
    for (const r of rows) {
      const i = Math.floor(Number(r.wk))
      if (i >= 0 && i < 12) out[i]! += r.n
    }
    return out
  }
  const won = inquiries.find((i) => i.status === 'won')?.n ?? 0
  const decided = won + (inquiries.find((i) => i.status === 'lost')?.n ?? 0)

  return c.json({
    users: Object.fromEntries(users.map((u) => [u.role, u.n])),
    inquiries: Object.fromEntries(inquiries.map((i) => [i.status, i.n])),
    projects: Object.fromEntries(projects.map((p) => [p.status, p.n])),
    totals,
    winRate: decided ? Math.round((won / decided) * 100) : null,
    money,
    weekly: {
      start: since,
      signups: weeks(signups),
      inquiries: weeks(inquiryWeeks),
      messages: weeks(messageWeeks),
    },
    topTemplates: top,
  })
})

superadmin.get('/accounts', async (c) => {
  const q = (c.req.query('q') ?? '').trim().slice(0, 80)
  const role = c.req.query('role')
  const rows = await all(
    c.get('db'),
    `SELECT id, name, email, username, role, status, company, tone, created_at, last_seen_at,
       (SELECT COUNT(*) FROM sessions s WHERE s.user_id = users.id AND s.expires_at > ?4) AS sessions
     FROM users WHERE (?1::text = '' OR name ILIKE ?2 OR email ILIKE ?2 OR username ILIKE ?2 OR company ILIKE ?2)
       AND (?3::text IS NULL OR role = ?3::text)
     ORDER BY created_at DESC LIMIT 500`,
    q,
    `%${q}%`,
    role && ['superadmin', 'admin', 'employee', 'client'].includes(role) ? role : null,
    now(),
  )
  return c.json({
    accounts: rows.map((u) => ({
      id: u.id,
      name: u.name,
      email: u.email,
      username: u.username,
      role: u.role,
      status: u.status,
      company: u.company,
      tone: u.tone,
      createdAt: u.created_at,
      lastSeenAt: u.last_seen_at,
      sessions: u.sessions,
    })),
  })
})

async function target(c: Context<AppEnv>) {
  const user = await one<User>(
    c.get('db'),
    'SELECT * FROM users WHERE id = ?',
    c.req.param('id') ?? '',
  )
  if (!user) throw notFound('Account')
  if (user.id === c.get('user')!.id)
    throw badRequest('You can’t change your own role or status here.')
  return user
}

superadmin.patch('/accounts/:id', async (c) => {
  const db = c.get('db')
  const user = await target(c)
  const body = await readBody(c)
  const role =
    body.role === undefined
      ? user.role
      : oneOf(body.role, 'role', ['superadmin', 'admin', 'employee', 'client'] as const)
  const status =
    body.status === undefined
      ? user.status
      : oneOf(body.status, 'status', ['active', 'suspended'] as const)
  await run(
    db,
    'UPDATE users SET role = ?, status = ?, updated_at = ? WHERE id = ?',
    role,
    status,
    now(),
    user.id,
  )
  if (status === 'suspended') await run(db, 'DELETE FROM sessions WHERE user_id = ?', user.id)
  // Someone who stops being staff leaves their team chats and projects.
  if (user.role !== 'client' && role === 'client') {
    await run(db, "DELETE FROM project_members WHERE user_id = ? AND role != 'client'", user.id)
    await run(
      db,
      "DELETE FROM conversation_members WHERE user_id = ? AND conversation_id IN (SELECT id FROM conversations WHERE kind IN ('direct', 'group'))",
      user.id,
    )
  }
  await audit(
    c,
    'account.updated',
    { type: 'user', id: user.id },
    { role: [user.role, role], status: [user.status, status] },
  )
  return c.json({ ok: true })
})

superadmin.post('/accounts/:id/sign-out', async (c) => {
  const user = await target(c)
  await run(c.get('db'), 'DELETE FROM sessions WHERE user_id = ?', user.id)
  await audit(c, 'account.signed_out', { type: 'user', id: user.id })
  return c.json({ ok: true })
})

superadmin.delete('/accounts/:id', async (c) => {
  const db = c.get('db')
  const user = await target(c)
  await run(db, "DELETE FROM conversations WHERE owner_id = ? AND kind = 'support'", user.id)
  await run(db, 'DELETE FROM users WHERE id = ?', user.id)
  await audit(
    c,
    'account.deleted',
    { type: 'user', id: user.id },
    { name: user.name, email: user.email, role: user.role },
  )
  return c.json({ ok: true })
})

superadmin.get('/audit', async (c) => {
  const before = Number(c.req.query('before')) || Number.MAX_SAFE_INTEGER
  const action = (c.req.query('action') ?? '').slice(0, 40)
  const rows = await all(
    c.get('db'),
    `SELECT a.*, u.name AS actor_name FROM audit_log a LEFT JOIN users u ON u.id = a.actor_id
     WHERE a.id < ? AND (?::text = '' OR a.action LIKE ?) ORDER BY a.id DESC LIMIT 100`,
    before,
    action,
    `${action}%`,
  )
  return c.json({
    entries: rows.map((r) => ({
      id: r.id,
      action: r.action,
      actorName: r.actor_name,
      targetType: r.target_type,
      targetId: r.target_id,
      detail: parseJson(r.detail, null),
      ip: r.ip,
      createdAt: r.created_at,
    })),
  })
})
