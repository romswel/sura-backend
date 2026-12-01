import { Hono } from 'hono'
import type { AppEnv } from '../types.ts'
import { isAdmin, isStaff } from '../types.ts'
import { all, one, run, now, newId } from '../lib/db.ts'
import { readBody, notFound, forbidden } from '../lib/http.ts'
import { req, int } from '../lib/validate.ts'
import { needUser, needRole } from '../lib/session.ts'
import { createConversation, notify, staffIds } from '../lib/guard.ts'
import * as shape from '../lib/shape.ts'

// ---- Things any signed-in person can do ------------------------------------------------

export const me = new Hono<AppEnv>()

/** Home screen for the signed-in person. Different content for clients and the team. */
me.get('/home', async (c) => {
  const user = needUser(c)
  const db = c.get('db')
  if (!isStaff(user)) {
    const [projects, inquiries, saved, approvals, support] = await Promise.all([
      all(
        db,
        `SELECT p.* FROM projects p JOIN project_members pm ON pm.project_id = p.id WHERE pm.user_id = ? ORDER BY p.updated_at DESC`,
        user.id,
      ),
      all(
        db,
        `SELECT i.*, t.name AS template_name FROM inquiries i LEFT JOIN templates t ON t.id = i.template_id WHERE i.user_id = ? ORDER BY i.created_at DESC LIMIT 10`,
        user.id,
      ),
      all(
        db,
        `SELECT t.* FROM template_saves s JOIN templates t ON t.id = s.template_id WHERE s.user_id = ? AND t.status = 'published' ORDER BY s.created_at DESC`,
        user.id,
      ),
      all(
        db,
        `SELECT a.id, a.title, a.project_id, p.name AS project_name FROM approvals a JOIN projects p ON p.id = a.project_id
               JOIN project_members pm ON pm.project_id = p.id AND pm.user_id = ? WHERE a.status = 'pending' ORDER BY a.created_at DESC`,
        user.id,
      ),
      one<{ id: string }>(
        db,
        "SELECT id FROM conversations WHERE kind = 'support' AND owner_id = ?",
        user.id,
      ),
    ])
    return c.json({
      kind: 'client',
      projects: projects.map((p) => ({ ...shape.project(p), teamChannelId: null })),
      inquiries: inquiries.map(shape.inquiry),
      saved: saved.map(shape.template),
      approvals: approvals.map((a) => ({
        id: a.id,
        title: a.title,
        projectId: a.project_id,
        projectName: a.project_name,
      })),
      supportChatId: support?.id ?? null,
    })
  }
  const t = now()
  // ?1 = me, ?2 = 1 when I can see every project.
  const projectFilter =
    'AND (?2::int = 1 OR p.id IN (SELECT project_id FROM project_members WHERE user_id = ?1))'
  const seeAll = isAdmin(user) ? 1 : 0
  const [counts, myTasks, followUps, newInquiries, projects, activity] = await Promise.all([
    one<Record<string, number>>(
      db,
      `SELECT
        (SELECT COUNT(*) FROM inquiries WHERE status = 'new') AS new_inquiries,
        (SELECT COUNT(*) FROM inquiries WHERE status IN ('talking', 'proposal')) AS open_inquiries,
        (SELECT COUNT(*) FROM projects p WHERE status NOT IN ('launched', 'cancelled') ${projectFilter}) AS active_projects,
        (SELECT COUNT(*) FROM tasks WHERE assignee_id = ?1 AND status != 'done') AS my_open_tasks,
        (SELECT COUNT(*) FROM tasks WHERE assignee_id = ?1 AND status != 'done' AND due_date IS NOT NULL AND due_date < to_char(current_date, 'YYYY-MM-DD')) AS my_overdue,
        (SELECT COUNT(*) FROM users WHERE role = 'client') AS clients`,
      user.id,
      seeAll,
    ),
    all(
      db,
      `SELECT t.*, p.name AS project_name FROM tasks t JOIN projects p ON p.id = t.project_id WHERE t.assignee_id = ? AND t.status != 'done' ORDER BY t.due_date IS NULL, t.due_date, t.created_at LIMIT 8`,
      user.id,
    ),
    all(
      db,
      `SELECT * FROM inquiries WHERE follow_up_at IS NOT NULL AND follow_up_at < ? AND status IN ('new', 'talking', 'proposal') ORDER BY follow_up_at LIMIT 8`,
      t + 86_400_000,
    ),
    all(db, `SELECT * FROM inquiries WHERE status = 'new' ORDER BY created_at DESC LIMIT 6`),
    all(
      db,
      `SELECT p.*, u.name AS client_name, u.company AS client_company, (SELECT COUNT(*) FROM tasks t WHERE t.project_id = p.id AND t.status != 'done') AS open_tasks FROM projects p LEFT JOIN users u ON u.id = p.client_id WHERE p.status NOT IN ('launched', 'cancelled') ${projectFilter} ORDER BY p.due_date IS NULL, p.due_date LIMIT 8`,
      user.id,
      seeAll,
    ),
    all(
      db,
      `SELECT a.*, u.name AS actor_name, p.name AS project_name FROM activity a JOIN projects p ON p.id = a.project_id LEFT JOIN users u ON u.id = a.actor_id WHERE 1 = 1 ${projectFilter} ORDER BY a.id DESC LIMIT 12`,
      user.id,
      seeAll,
    ),
  ])
  return c.json({
    kind: 'team',
    counts,
    myTasks: myTasks.map(shape.task),
    followUps: followUps.map(shape.inquiry),
    newInquiries: newInquiries.map(shape.inquiry),
    projects: projects.map(shape.project),
    activity: activity.map((a) => ({
      id: a.id,
      text: a.text,
      kind: a.kind,
      actorName: a.actor_name,
      projectId: a.project_id,
      projectName: a.project_name,
      createdAt: a.created_at,
    })),
  })
})

me.get('/saved', async (c) => {
  const user = needUser(c)
  const rows = await all(
    c.get('db'),
    `SELECT t.* FROM template_saves s JOIN templates t ON t.id = s.template_id WHERE s.user_id = ? AND t.status = 'published' ORDER BY s.created_at DESC`,
    user.id,
  )
  return c.json({ templates: rows.map(shape.template) })
})

me.put('/saved/:templateId', async (c) => {
  const user = needUser(c)
  const db = c.get('db')
  const id = c.req.param('templateId')
  if (!(await one(db, "SELECT id FROM templates WHERE id = ? AND status = 'published'", id)))
    throw notFound('Template')
  await run(
    db,
    'INSERT INTO template_saves (user_id, template_id, created_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING',
    user.id,
    id,
    now(),
  )
  return c.json({ saved: true })
})

me.delete('/saved/:templateId', async (c) => {
  const user = needUser(c)
  await run(
    c.get('db'),
    'DELETE FROM template_saves WHERE user_id = ? AND template_id = ?',
    user.id,
    c.req.param('templateId'),
  )
  return c.json({ saved: false })
})

/** Clients can review a project they're on. The team approves it before it's public. */
me.post('/reviews', async (c) => {
  const user = needUser(c)
  if (isStaff(user)) throw forbidden('Reviews come from clients.')
  const db = c.get('db')
  const body = await readBody(c)
  const projectId = String(body.projectId ?? '')
  const member = await one<{ status: string }>(
    db,
    `SELECT p.status FROM project_members pm JOIN projects p ON p.id = pm.project_id
     WHERE pm.project_id = ? AND pm.user_id = ? AND pm.role = 'client'`,
    projectId,
    user.id,
  )
  if (!member) throw notFound('Project')
  if (member.status !== 'launched')
    throw forbidden('You can leave a review once your site is live.')
  const rating = int(body.rating, 'rating', 'Rating', 1, 5)
  const text = req(body.body, 'body', 'Review', { max: 1500, min: 10, multiline: true })
  const t = now()
  const existing = await one<{ id: string }>(
    db,
    'SELECT id FROM reviews WHERE user_id = ? AND project_id = ?',
    user.id,
    projectId,
  )
  if (existing) {
    await run(
      db,
      "UPDATE reviews SET rating = ?, body = ?, status = 'pending', updated_at = ? WHERE id = ?",
      rating,
      text,
      t,
      existing.id,
    )
  } else {
    await run(
      db,
      'INSERT INTO reviews (id, user_id, project_id, name, business, rating, body, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      newId(),
      user.id,
      projectId,
      user.name,
      user.company,
      rating,
      text,
      t,
      t,
    )
  }
  await notify(db, await staffIds(db, true), {
    kind: 'review',
    title: `${user.name} left a ${rating}-star review`,
    body: text.slice(0, 140),
    link: '/app/content?tab=reviews',
  })
  return c.json({ ok: true }, 201)
})

// ---- Clients (CRM) ----------------------------------------------------------------------

export const clients = new Hono<AppEnv>()

clients.get('/', async (c) => {
  needRole(c, 'employee')
  const q = (c.req.query('q') ?? '').trim().slice(0, 80)
  const rows = await all(
    c.get('db'),
    `SELECT u.id, u.name, u.email, u.phone, u.company, u.tone, u.status, u.created_at, u.last_seen_at,
       (SELECT COUNT(*) FROM projects p WHERE p.client_id = u.id) AS projects,
       (SELECT COUNT(*) FROM inquiries i WHERE i.user_id = u.id) AS inquiries
     FROM users u WHERE u.role = 'client' AND (?1::text = '' OR u.name ILIKE ?2 OR u.email ILIKE ?2 OR u.company ILIKE ?2)
     ORDER BY u.created_at DESC LIMIT 500`,
    q,
    `%${q}%`,
  )
  return c.json({
    clients: rows.map((r) => ({
      id: r.id,
      name: r.name,
      email: r.email,
      phone: r.phone,
      company: r.company,
      tone: r.tone,
      status: r.status,
      projects: r.projects,
      inquiries: r.inquiries,
      createdAt: r.created_at,
      lastSeenAt: r.last_seen_at,
    })),
  })
})

clients.get('/:id', async (c) => {
  needRole(c, 'employee')
  const db = c.get('db')
  const id = c.req.param('id')
  const client = await one(
    db,
    "SELECT id, name, email, phone, company, tone, status, created_at, last_seen_at FROM users WHERE id = ? AND role = 'client'",
    id,
  )
  if (!client) throw notFound('Client')
  const [projects, inquiries, support, reviews] = await Promise.all([
    all(
      db,
      `SELECT p.* FROM projects p JOIN project_members pm ON pm.project_id = p.id WHERE pm.user_id = ? ORDER BY p.updated_at DESC`,
      id,
    ),
    all(
      db,
      `SELECT i.*, t.name AS template_name FROM inquiries i LEFT JOIN templates t ON t.id = i.template_id WHERE i.user_id = ? ORDER BY i.created_at DESC`,
      id,
    ),
    one<{ id: string }>(
      db,
      "SELECT id FROM conversations WHERE kind = 'support' AND owner_id = ?",
      id,
    ),
    all(db, 'SELECT * FROM reviews WHERE user_id = ? ORDER BY created_at DESC', id),
  ])
  return c.json({
    client: {
      id: client.id,
      name: client.name,
      email: client.email,
      phone: client.phone,
      company: client.company,
      tone: client.tone,
      status: client.status,
      createdAt: client.created_at,
      lastSeenAt: client.last_seen_at,
    },
    projects: projects.map(shape.project),
    inquiries: inquiries.map(shape.inquiry),
    supportChatId: support?.id ?? null,
    reviews: reviews.map(shape.review),
  })
})

/** Open (or create) the client's general chat from the team side. */
clients.post('/:id/chat', async (c) => {
  needRole(c, 'employee')
  const db = c.get('db')
  const id = c.req.param('id')
  if (!(await one(db, "SELECT id FROM users WHERE id = ? AND role = 'client'", id)))
    throw notFound('Client')
  const existing = await one<{ id: string }>(
    db,
    "SELECT id FROM conversations WHERE kind = 'support' AND owner_id = ?",
    id,
  )
  if (existing) return c.json({ id: existing.id })
  const chatId = await createConversation(db, 'support', {
    ownerId: id,
    createdBy: c.get('user')!.id,
  })
  return c.json({ id: chatId }, 201)
})
