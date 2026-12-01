import { Hono } from 'hono'
import type { AppEnv, User } from '../types.ts'
import { isStaff, isAdmin } from '../types.ts'
import type { Db } from '../lib/db.ts'
import { all, one, run, now, newId, parseJson } from '../lib/db.ts'
import { readBody, notFound, badRequest, forbidden } from '../lib/http.ts'
import { req, opt, list, oneOf } from '../lib/validate.ts'
import { needUser, needRole } from '../lib/session.ts'
import {
  audit,
  createConversation,
  limit,
  notify,
  projectStaffAccess,
  staffIds,
  systemMessage,
} from '../lib/guard.ts'
import { readSettings } from './public.ts'
import { createProject } from './projects.ts'
import * as shape from '../lib/shape.ts'

export const inquiries = new Hono<AppEnv>()

const STATUSES = ['new', 'talking', 'proposal', 'won', 'lost', 'archived'] as const
const STATUS_LABEL: Record<string, string> = {
  new: 'New',
  talking: 'Talking',
  proposal: 'Proposal sent',
  won: 'Won',
  lost: 'Lost',
  archived: 'Archived',
}

const SELECT = `SELECT i.*, t.name AS template_name, a.name AS assignee_name
  FROM inquiries i LEFT JOIN templates t ON t.id = i.template_id LEFT JOIN users a ON a.id = i.assignee_id`

async function load(db: Db, user: User, id: string) {
  const row = await one(db, `${SELECT} WHERE i.id = ?`, id)
  if (!row || (!isStaff(user) && row.user_id !== user.id)) throw notFound('Inquiry')
  return row
}

function designFrom(value: unknown) {
  const d = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>
  return {
    style: opt(d.style, 'design.style', 'Style', { max: 60 }),
    colors: list(d.colors, 'design.colors', 'Colors', 6, 20).filter((c) =>
      /^#[0-9a-fA-F]{6}$/.test(c),
    ),
    references: list(d.references, 'design.references', 'Example websites', 5, 300),
    notes: opt(d.notes, 'design.notes', 'Design notes', { max: 1000, multiline: true }),
  }
}

inquiries.get('/', async (c) => {
  const user = needUser(c)
  const db = c.get('db')
  if (!isStaff(user)) {
    const rows = await all(db, `${SELECT} WHERE i.user_id = ? ORDER BY i.created_at DESC`, user.id)
    return c.json({ inquiries: rows.map(shape.inquiry) })
  }
  const status = c.req.query('status')
  const mine = c.req.query('mine') === '1'
  const q = (c.req.query('q') ?? '').trim().slice(0, 80)
  const rows = await all(
    db,
    `${SELECT} WHERE (?1::text IS NULL OR i.status = ?1::text) AND (?2::int = 0 OR i.assignee_id = ?3::text)
       AND (?4::text = '' OR i.name ILIKE ?5 OR i.email ILIKE ?5 OR i.business_name ILIKE ?5 OR i.ref ILIKE ?5)
     ORDER BY CASE i.status WHEN 'new' THEN 0 ELSE 1 END, i.updated_at DESC LIMIT 300`,
    status && (STATUSES as readonly string[]).includes(status) ? status : null,
    mine ? 1 : 0,
    user.id,
    q,
    `%${q}%`,
  )
  const counts = await all<{ status: string; n: number }>(
    db,
    'SELECT status, COUNT(*) AS n FROM inquiries GROUP BY status',
  )
  return c.json({
    inquiries: rows.map(shape.inquiry),
    counts: Object.fromEntries(counts.map((r) => [r.status, r.n])),
  })
})

inquiries.post('/', async (c) => {
  const user = needUser(c)
  const body = await readBody(c)
  const db = c.get('db')
  await limit(c, 'inquiry', 10, 24 * 3600_000, user.id)
  const settings = await readSettings(db)
  if (settings.site.inquiriesOpen === false && !isStaff(user))
    return c.json(
      { error: 'We’re not taking new projects right now. You can still message the team.' },
      503,
    )

  const templateId = typeof body.templateId === 'string' && body.templateId ? body.templateId : null
  if (
    templateId &&
    !(await one(db, "SELECT id FROM templates WHERE id = ? AND status = 'published'", templateId))
  )
    throw badRequest('That template isn’t available.', 'templateId')

  const id = newId()
  const ref = `SR-${newId(5).toUpperCase()}`
  const t = now()
  const businessName = req(body.businessName, 'businessName', 'Business name', { max: 120 })
  const conversationId = await createConversation(db, 'inquiry', {
    title: businessName,
    ownerId: user.id,
    inquiryId: id,
    createdBy: user.id,
  })
  await run(
    db,
    `INSERT INTO inquiries (id, ref, user_id, source, name, email, phone, business_name, business_type, website_kind,
       template_id, pages, features, design, budget, timeline, details, conversation_id, created_at, updated_at)
     VALUES (?, ?, ?, 'project', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    ref,
    user.id,
    user.name,
    user.email ?? '',
    opt(body.phone, 'phone', 'Phone', { max: 40 }) ?? user.phone,
    businessName,
    opt(body.businessType, 'businessType', 'Type of business', { max: 60 }),
    opt(body.websiteKind, 'websiteKind', 'Kind of website', { max: 60 }),
    templateId,
    JSON.stringify(list(body.pages, 'pages', 'Pages', 20, 60)),
    JSON.stringify(list(body.features, 'features', 'Features', 30, 80)),
    JSON.stringify(designFrom(body.design)),
    opt(body.budget, 'budget', 'Budget', { max: 60 }),
    opt(body.timeline, 'timeline', 'Timeline', { max: 60 }),
    req(body.details, 'details', 'About your project', { max: 4000, min: 10, multiline: true }),
    conversationId,
    t,
    t,
  )
  if (!user.company)
    await run(db, 'UPDATE users SET company = ? WHERE id = ?', businessName, user.id)
  await systemMessage(db, conversationId, `Inquiry ${ref} sent. The team will reply in this chat.`)
  await notify(
    db,
    await staffIds(db),
    {
      kind: 'inquiry',
      title: `New inquiry: ${businessName}`,
      body: `${user.name} · ${ref}`,
      link: `/app/inquiries/${id}`,
    },
    user.id,
  )
  const row = await one(db, `${SELECT} WHERE i.id = ?`, id)
  return c.json({ inquiry: shape.inquiry(row!) }, 201)
})

inquiries.get('/:id', async (c) => {
  const user = needUser(c)
  const db = c.get('db')
  const row = await load(db, user, c.req.param('id'))
  const template = row.template_id
    ? await one(db, 'SELECT * FROM templates WHERE id = ?', row.template_id)
    : null
  const client =
    isStaff(user) && row.user_id
      ? await one(
          db,
          'SELECT id, name, email, phone, company, created_at, last_seen_at FROM users WHERE id = ?',
          row.user_id,
        )
      : null
  return c.json({
    inquiry: shape.inquiry(row),
    template: template ? shape.template(template) : null,
    client,
  })
})

inquiries.patch('/:id', async (c) => {
  const user = needUser(c)
  const db = c.get('db')
  const row = await load(db, user, c.req.param('id'))
  const body = await readBody(c)
  const t = now()

  if (isStaff(user)) {
    const status =
      body.status === undefined ? (row.status as string) : oneOf(body.status, 'status', STATUSES)
    let assignee = row.assignee_id as string | null
    if (body.assigneeId !== undefined) {
      assignee = body.assigneeId ? String(body.assigneeId) : null
      if (
        assignee &&
        !(await one(db, "SELECT id FROM users WHERE id = ? AND role != 'client'", assignee))
      )
        throw badRequest('Pick someone from the team.', 'assigneeId')
    }
    const followUp =
      body.followUpAt === undefined
        ? row.follow_up_at
        : body.followUpAt === null
          ? null
          : Number(body.followUpAt)
    await run(
      db,
      'UPDATE inquiries SET status = ?, assignee_id = ?, follow_up_at = ?, updated_at = ? WHERE id = ?',
      status,
      assignee,
      Number.isFinite(followUp) ? followUp : null,
      t,
      row.id,
    )
    if (status !== row.status) {
      await systemMessage(
        db,
        row.conversation_id as string,
        `${user.name} moved this inquiry to “${STATUS_LABEL[status]}”.`,
      )
      if (row.user_id)
        await notify(db, [row.user_id as string], {
          kind: 'inquiry',
          title: `Your inquiry ${row.ref} is now “${STATUS_LABEL[status]}”`,
          link: `/app/inquiries/${row.id}`,
        })
    }
    if (assignee && assignee !== row.assignee_id)
      await notify(
        db,
        [assignee],
        {
          kind: 'inquiry',
          title: `You were assigned ${row.ref}`,
          body: String(row.business_name ?? row.name),
          link: `/app/inquiries/${row.id}`,
        },
        user.id,
      )
  } else {
    if (['won', 'lost', 'archived'].includes(row.status as string))
      throw forbidden('This inquiry is closed. Message the team if something changed.')
    const old = parseJson<Record<string, unknown>>(row.design, {})
    await run(
      db,
      `UPDATE inquiries SET business_name = ?, business_type = ?, website_kind = ?, pages = ?, features = ?, design = ?,
         budget = ?, timeline = ?, details = ?, updated_at = ? WHERE id = ?`,
      body.businessName === undefined
        ? row.business_name
        : req(body.businessName, 'businessName', 'Business name', { max: 120 }),
      body.businessType === undefined
        ? row.business_type
        : opt(body.businessType, 'businessType', 'Type of business', { max: 60 }),
      body.websiteKind === undefined
        ? row.website_kind
        : opt(body.websiteKind, 'websiteKind', 'Kind of website', { max: 60 }),
      body.pages === undefined
        ? row.pages
        : JSON.stringify(list(body.pages, 'pages', 'Pages', 20, 60)),
      body.features === undefined
        ? row.features
        : JSON.stringify(list(body.features, 'features', 'Features', 30, 80)),
      body.design === undefined ? JSON.stringify(old) : JSON.stringify(designFrom(body.design)),
      body.budget === undefined ? row.budget : opt(body.budget, 'budget', 'Budget', { max: 60 }),
      body.timeline === undefined
        ? row.timeline
        : opt(body.timeline, 'timeline', 'Timeline', { max: 60 }),
      body.details === undefined
        ? row.details
        : req(body.details, 'details', 'About your project', {
            max: 4000,
            min: 10,
            multiline: true,
          }),
      t,
      row.id,
    )
    await systemMessage(
      db,
      row.conversation_id as string,
      `${user.name} updated the inquiry details.`,
    )
  }
  const fresh = await one(db, `${SELECT} WHERE i.id = ?`, row.id)
  return c.json({ inquiry: shape.inquiry(fresh!) })
})

/** Turn a won inquiry into a project with both chats, scope and the client as a member. */
inquiries.post('/:id/convert', async (c) => {
  const user = needRole(c, 'employee')
  const db = c.get('db')
  const row = await load(db, user, c.req.param('id'))
  if (row.project_id) throw badRequest('This inquiry already has a project.')
  if (!row.user_id)
    throw badRequest(
      'This person doesn’t have an account yet. Send them a client invite first, then make the project.',
    )
  const body = await readBody(c)
  const name = req(body.name ?? row.business_name ?? row.name, 'name', 'Project name', { max: 120 })
  const design = parseJson<Record<string, unknown>>(row.design, {})
  const projectId = await createProject(db, user, {
    name,
    clientId: row.user_id as string,
    inquiryId: row.id as string,
    templateId: (row.template_id as string) ?? null,
    summary: String(row.details ?? '').slice(0, 1000),
    design: {
      palette: Array.isArray(design.colors) ? design.colors : [],
      style: design.style ?? '',
      references: Array.isArray(design.references) ? design.references : [],
      notes: design.notes ?? '',
      fonts: '',
      clientNotes: '',
    },
    extraMembers: row.assignee_id && row.assignee_id !== user.id ? [row.assignee_id as string] : [],
    scope: [
      ...parseJson<string[]>(row.pages, []).map((title) => ({ title, area: 'page' as const })),
      ...parseJson<string[]>(row.features, []).map((title) => ({
        title,
        area: 'feature' as const,
      })),
    ],
  })
  await run(
    db,
    "UPDATE inquiries SET status = 'won', project_id = ?, updated_at = ? WHERE id = ?",
    projectId,
    now(),
    row.id,
  )
  await systemMessage(
    db,
    row.conversation_id as string,
    `Good news: this inquiry is now a project. Open it from Projects.`,
  )
  await notify(db, [row.user_id as string], {
    kind: 'project',
    title: `Your project “${name}” has started`,
    body: 'You can follow progress, chat and see your preview there.',
    link: `/app/projects/${projectId}`,
  })
  await audit(c, 'inquiry.converted', { type: 'inquiry', id: row.id as string }, { projectId })
  return c.json({ projectId }, 201)
})

inquiries.delete('/:id', async (c) => {
  const user = needRole(c, 'admin')
  const db = c.get('db')
  const row = await load(db, user, c.req.param('id'))
  if (row.conversation_id)
    await run(db, 'DELETE FROM conversations WHERE id = ?', row.conversation_id)
  await run(db, "DELETE FROM notes WHERE subject_type = 'inquiry' AND subject_id = ?", row.id)
  await run(db, 'DELETE FROM inquiries WHERE id = ?', row.id)
  await audit(c, 'inquiry.deleted', { type: 'inquiry', id: row.id as string }, { ref: row.ref })
  return c.json({ ok: true })
})

// ---- Team-only notes on inquiries, clients and projects --------------------------------

export const notes = new Hono<AppEnv>()

async function checkSubject(db: Db, user: User, type: string, id: string) {
  if (!isStaff(user)) throw notFound()
  if (type === 'inquiry') return void (await load(db, user, id))
  if (type === 'client') {
    if (!(await one(db, "SELECT id FROM users WHERE id = ? AND role = 'client'", id)))
      throw notFound('Client')
    return
  }
  if (type === 'project') return void (await projectStaffAccess(db, user, id))
  throw badRequest('Unknown note type.')
}

notes.get('/', async (c) => {
  const user = needRole(c, 'employee')
  const type = c.req.query('type') ?? ''
  const id = c.req.query('id') ?? ''
  const db = c.get('db')
  await checkSubject(db, user, type, id)
  const rows = await all(
    db,
    `SELECT n.*, u.name AS author_name FROM notes n LEFT JOIN users u ON u.id = n.author_id
     WHERE n.subject_type = ? AND n.subject_id = ? ORDER BY n.pinned DESC, n.created_at DESC`,
    type,
    id,
  )
  return c.json({
    notes: rows.map((n) => ({
      id: n.id,
      body: n.body,
      pinned: Boolean(n.pinned),
      authorId: n.author_id,
      authorName: n.author_name,
      createdAt: n.created_at,
    })),
  })
})

notes.post('/', async (c) => {
  const user = needRole(c, 'employee')
  const body = await readBody(c)
  const db = c.get('db')
  const type = oneOf(body.type, 'type', ['inquiry', 'client', 'project'] as const)
  const subject = String(body.id ?? '')
  await checkSubject(db, user, type, subject)
  const id = newId()
  await run(
    db,
    'INSERT INTO notes (id, subject_type, subject_id, author_id, body, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    id,
    type,
    subject,
    user.id,
    req(body.body, 'body', 'Note', { max: 3000, multiline: true }),
    now(),
  )
  return c.json({ id }, 201)
})

notes.patch('/:id', async (c) => {
  const user = needRole(c, 'employee')
  const db = c.get('db')
  const note = await one<{
    id: string
    author_id: string
    subject_type: string
    subject_id: string
  }>(db, 'SELECT * FROM notes WHERE id = ?', c.req.param('id'))
  if (!note) throw notFound('Note')
  await checkSubject(db, user, note.subject_type, note.subject_id)
  const body = await readBody(c)
  await run(db, 'UPDATE notes SET pinned = ? WHERE id = ?', body.pinned ? 1 : 0, note.id)
  return c.json({ ok: true })
})

notes.delete('/:id', async (c) => {
  const user = needRole(c, 'employee')
  const db = c.get('db')
  const note = await one<{ id: string; author_id: string }>(
    db,
    'SELECT * FROM notes WHERE id = ?',
    c.req.param('id'),
  )
  if (!note) throw notFound('Note')
  if (note.author_id !== user.id && !isAdmin(user))
    throw forbidden('Only the writer or an admin can delete this note.')
  await run(db, 'DELETE FROM notes WHERE id = ?', note.id)
  return c.json({ ok: true })
})
