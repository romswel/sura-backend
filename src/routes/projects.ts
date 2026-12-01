import { Hono } from 'hono'
import type { Context } from 'hono'
import type { AppEnv, User } from '../types.ts'
import { isAdmin, isStaff, personCols } from '../types.ts'
import type { Db, Row } from '../lib/db.ts'
import { all, one, run, now, newId, parseJson } from '../lib/db.ts'
import { HttpError, readBody, notFound, badRequest, forbidden } from '../lib/http.ts'
import { req, opt, oneOf, int, url, date, list } from '../lib/validate.ts'
import { needUser, needRole } from '../lib/session.ts'
import {
  audit,
  createConversation,
  logActivity,
  notify,
  projectAccess,
  projectStaffAccess,
  systemMessage,
} from '../lib/guard.ts'
import { seal, open } from '../lib/crypto.ts'
import { readSettings } from './public.ts'
import * as shape from '../lib/shape.ts'

export const projects = new Hono<AppEnv>()

const STATUSES = [
  'planning',
  'design',
  'building',
  'review',
  'launched',
  'on_hold',
  'cancelled',
] as const
const STATUS_LABEL: Record<string, string> = {
  planning: 'Planning',
  design: 'Design',
  building: 'Building',
  review: 'Review',
  launched: 'Launched',
  on_hold: 'On hold',
  cancelled: 'Cancelled',
}

const clientIds = async (db: Db, projectId: string) =>
  (
    await all<{ user_id: string }>(
      db,
      "SELECT user_id FROM project_members WHERE project_id = ? AND role = 'client'",
      projectId,
    )
  ).map((r) => r.user_id)
const teamIds = async (db: Db, projectId: string) =>
  (
    await all<{ user_id: string }>(
      db,
      "SELECT user_id FROM project_members WHERE project_id = ? AND role != 'client'",
      projectId,
    )
  ).map((r) => r.user_id)

// ---- Create -----------------------------------------------------------------------------

export async function createProject(
  db: Db,
  creator: User,
  p: {
    name: string
    clientId: string | null
    inquiryId?: string | null
    templateId?: string | null
    summary?: string
    dueDate?: string | null
    design?: Record<string, unknown>
    extraMembers?: string[]
    scope?: { title: string; area: 'page' | 'feature' }[]
  },
) {
  const id = newId()
  const t = now()
  const clientChannel = await createConversation(db, 'project_client', {
    projectId: id,
    createdBy: creator.id,
  })
  const teamChannel = await createConversation(db, 'project_team', {
    projectId: id,
    createdBy: creator.id,
  })
  await run(
    db,
    `INSERT INTO projects (id, name, client_id, inquiry_id, template_id, summary, design, due_date,
       client_channel_id, team_channel_id, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    p.name,
    p.clientId,
    p.inquiryId ?? null,
    p.templateId ?? null,
    p.summary ?? '',
    JSON.stringify(p.design ?? {}),
    p.dueDate ?? null,
    clientChannel,
    teamChannel,
    creator.id,
    t,
    t,
  )
  const members: [string, string][] = [[creator.id, 'lead']]
  if (p.clientId) members.push([p.clientId, 'client'])
  for (const m of p.extraMembers ?? []) members.push([m, 'member'])
  await db.batch(
    members.map(([user, role]) =>
      db
        .prepare(
          'INSERT INTO project_members (project_id, user_id, role, added_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING',
        )
        .bind(id, user, role, t),
    ),
  )
  if (p.scope?.length)
    await db.batch(
      p.scope
        .slice(0, 50)
        .map((s, i) =>
          db
            .prepare(
              "INSERT INTO scope_items (id, project_id, title, area, status, sort, created_at, updated_at) VALUES (?, ?, ?, ?, 'agreed', ?, ?, ?)",
            )
            .bind(newId(), id, s.title, s.area, i, t, t),
        ),
    )
  const defaults = ['Plan and scope', 'Design', 'Build', 'Review with you', 'Launch']
  await db.batch(
    defaults.map((title, i) =>
      db
        .prepare(
          'INSERT INTO milestones (id, project_id, title, status, sort, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        )
        .bind(newId(), id, title, i === 0 ? 'current' : 'upcoming', i, t),
    ),
  )
  await logActivity(db, id, creator.id, 'created', `${creator.name} started the project.`)
  await systemMessage(db, clientChannel, 'This is your project chat with the Sura team.')
  await systemMessage(db, teamChannel, 'Team-only chat. Clients can’t see this one.')
  return id
}

projects.post('/', async (c) => {
  const user = needRole(c, 'employee')
  const body = await readBody(c)
  const db = c.get('db')
  const clientId = typeof body.clientId === 'string' && body.clientId ? body.clientId : null
  if (
    clientId &&
    !(await one(db, "SELECT id FROM users WHERE id = ? AND role = 'client'", clientId))
  )
    throw badRequest('Pick a client account.', 'clientId')
  const templateId = typeof body.templateId === 'string' && body.templateId ? body.templateId : null
  if (templateId && !(await one(db, 'SELECT id FROM templates WHERE id = ?', templateId)))
    throw badRequest('That template doesn’t exist.', 'templateId')
  const id = await createProject(db, user, {
    name: req(body.name, 'name', 'Project name', { max: 120 }),
    clientId,
    templateId,
    summary: opt(body.summary, 'summary', 'Summary', { max: 2000, multiline: true }) ?? '',
    dueDate: date(body.dueDate, 'dueDate', 'Due date'),
  })
  if (clientId)
    await notify(db, [clientId], {
      kind: 'project',
      title: `A new project was made for you`,
      link: `/app/projects/${id}`,
    })
  await audit(c, 'project.created', { type: 'project', id })
  return c.json({ id }, 201)
})

// ---- List / read ------------------------------------------------------------------------

const LIST = `SELECT p.*, u.name AS client_name, u.company AS client_company,
  (SELECT COUNT(*) FROM tasks t WHERE t.project_id = p.id AND t.status != 'done') AS open_tasks
  FROM projects p LEFT JOIN users u ON u.id = p.client_id`

projects.get('/', async (c) => {
  const user = needUser(c)
  const db = c.get('db')
  const rows = isAdmin(user)
    ? await all(db, `${LIST} ORDER BY p.updated_at DESC`)
    : await all(
        db,
        `${LIST} WHERE p.id IN (SELECT project_id FROM project_members WHERE user_id = ?) ORDER BY p.updated_at DESC`,
        user.id,
      )
  return c.json({
    projects: rows.map((r) => {
      const p = shape.project(r)
      return isStaff(user) ? p : { ...p, teamChannelId: null, openTasks: undefined }
    }),
  })
})

projects.get('/:id', async (c) => {
  const user = needUser(c)
  const db = c.get('db')
  const { project, staff } = await projectAccess(db, user, c.req.param('id'))
  const id = project.id
  const vis = staff ? ['team', 'client'] : ['client']
  const visSql = `visibility IN (${vis.map((v) => `'${v}'`).join(',')})`

  const [
    members,
    scope,
    milestones,
    approvals,
    links,
    vault,
    quotes,
    activity,
    template,
    review,
    tasks,
  ] = await Promise.all([
    all(
      db,
      `SELECT u.id, u.name, u.role, u.title, u.company, u.tone, u.email, pm.role AS project_role FROM project_members pm JOIN users u ON u.id = pm.user_id WHERE pm.project_id = ? ORDER BY pm.role = 'client' DESC, pm.added_at`,
      id,
    ),
    all(
      db,
      `SELECT s.*, u.name AS requested_by_name FROM scope_items s LEFT JOIN users u ON u.id = s.requested_by WHERE s.project_id = ? ORDER BY s.sort, s.created_at`,
      id,
    ),
    all(db, 'SELECT * FROM milestones WHERE project_id = ? ORDER BY sort, created_at', id),
    all(
      db,
      `SELECT a.*, r.name AS requested_by_name, s.name AS responded_by_name FROM approvals a LEFT JOIN users r ON r.id = a.requested_by LEFT JOIN users s ON s.id = a.responded_by WHERE a.project_id = ? ORDER BY a.created_at DESC`,
      id,
    ),
    all(
      db,
      `SELECT l.*, u.name AS added_by_name FROM project_links l LEFT JOIN users u ON u.id = l.added_by WHERE l.project_id = ? AND ${visSql} ORDER BY l.created_at DESC`,
      id,
    ),
    all(
      db,
      `SELECT v.id, v.label, v.url, v.username, v.visibility, v.created_by, v.secret IS NOT NULL AS has_secret, v.notes IS NOT NULL AS has_notes, v.created_at, v.updated_at, u.name AS created_by_name FROM vault_items v LEFT JOIN users u ON u.id = v.created_by WHERE v.project_id = ? AND ${visSql} ORDER BY v.label`,
      id,
    ),
    all(
      db,
      `SELECT * FROM quotes WHERE project_id = ? ${staff ? '' : "AND status != 'draft'"} ORDER BY created_at DESC`,
      id,
    ),
    all(
      db,
      `SELECT a.*, u.name AS actor_name FROM activity a LEFT JOIN users u ON u.id = a.actor_id WHERE a.project_id = ? AND ${visSql} ORDER BY a.id DESC LIMIT 60`,
      id,
    ),
    project.template_id
      ? one(db, 'SELECT * FROM templates WHERE id = ?', project.template_id)
      : null,
    one(db, 'SELECT * FROM reviews WHERE project_id = ? AND user_id = ?', id, user.id),
    staff
      ? all(
          db,
          `SELECT t.*, u.name AS assignee_name, (SELECT COUNT(*) FROM task_comments tc WHERE tc.task_id = t.id) AS comments FROM tasks t LEFT JOIN users u ON u.id = t.assignee_id WHERE t.project_id = ? ORDER BY t.sort, t.created_at`,
          id,
        )
      : Promise.resolve([]),
  ])
  const client = project.client_id
    ? await one(db, 'SELECT name, company FROM users WHERE id = ?', project.client_id)
    : null

  return c.json({
    project: {
      ...shape.project({ ...project, client_name: client?.name, client_company: client?.company }),
      teamChannelId: staff ? project.team_channel_id : null,
    },
    viewer: { staff, canManage: staff },
    members: members.map((m) => ({
      ...shape.person(m),
      // Clients see who's on the project, not the team's email addresses.
      email: staff || m.id === user.id ? m.email : null,
      projectRole: m.project_role,
    })),
    scope: scope.map((s) => ({
      id: s.id,
      title: s.title,
      detail: s.detail,
      area: s.area,
      status: s.status,
      requestedBy: s.requested_by,
      requestedByName: s.requested_by_name,
      createdAt: s.created_at,
    })),
    milestones: milestones.map((m) => ({
      id: m.id,
      title: m.title,
      dueDate: m.due_date,
      status: m.status,
      sort: m.sort,
    })),
    approvals: approvals.map((a) => ({
      id: a.id,
      title: a.title,
      detail: a.detail,
      link: a.link,
      status: a.status,
      response: a.response,
      requestedByName: a.requested_by_name,
      respondedByName: a.responded_by_name,
      createdAt: a.created_at,
      respondedAt: a.responded_at,
    })),
    links: links.map((l) => ({
      id: l.id,
      title: l.title,
      url: l.url,
      kind: l.kind,
      visibility: l.visibility,
      addedBy: l.added_by,
      addedByName: l.added_by_name,
      createdAt: l.created_at,
    })),
    vault: vault.map((v) => ({
      id: v.id,
      label: v.label,
      url: v.url,
      username: v.username,
      visibility: v.visibility,
      hasSecret: Boolean(v.has_secret),
      hasNotes: Boolean(v.has_notes),
      createdBy: v.created_by,
      createdByName: v.created_by_name,
      updatedAt: v.updated_at,
    })),
    vaultReady: Boolean(c.env?.VAULT_KEY),
    quotes: quotes.map(shape.quote),
    activity: activity.map((a) => ({
      id: a.id,
      kind: a.kind,
      text: a.text,
      visibility: a.visibility,
      actorName: a.actor_name,
      createdAt: a.created_at,
    })),
    template: template ? shape.template(template) : null,
    review: review ? shape.review(review) : null,
    tasks: tasks.map(shape.task),
  })
})

// ---- Update / delete --------------------------------------------------------------------

function designFrom(value: unknown, old: Record<string, unknown>) {
  const d = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>
  return {
    palette:
      d.palette === undefined
        ? (old.palette ?? [])
        : list(d.palette, 'design.palette', 'Colors', 8, 7).filter((x) =>
            /^#[0-9a-fA-F]{6}$/.test(x),
          ),
    fonts:
      d.fonts === undefined
        ? (old.fonts ?? '')
        : (opt(d.fonts, 'design.fonts', 'Fonts', { max: 120 }) ?? ''),
    style:
      d.style === undefined
        ? (old.style ?? '')
        : (opt(d.style, 'design.style', 'Style', { max: 120 }) ?? ''),
    notes:
      d.notes === undefined
        ? (old.notes ?? '')
        : (opt(d.notes, 'design.notes', 'Design notes', { max: 3000, multiline: true }) ?? ''),
    references:
      d.references === undefined
        ? (old.references ?? [])
        : list(d.references, 'design.references', 'References', 10, 300),
    clientNotes:
      d.clientNotes === undefined
        ? (old.clientNotes ?? '')
        : (opt(d.clientNotes, 'design.clientNotes', 'Your notes', { max: 2000, multiline: true }) ??
          ''),
  }
}

projects.patch('/:id', async (c) => {
  const user = needUser(c)
  const db = c.get('db')
  const { project, staff } = await projectAccess(db, user, c.req.param('id'))
  const body = await readBody(c)
  const oldDesign = parseJson<Record<string, unknown>>(project.design, {})
  const t = now()

  if (!staff) {
    // Clients can only write their own notes on the design.
    const d = (body.design ?? {}) as Record<string, unknown>
    const design = {
      ...oldDesign,
      clientNotes:
        opt(d.clientNotes, 'design.clientNotes', 'Your notes', { max: 2000, multiline: true }) ??
        '',
    }
    await run(
      db,
      'UPDATE projects SET design = ?, updated_at = ? WHERE id = ?',
      JSON.stringify(design),
      t,
      project.id,
    )
    await logActivity(db, project.id, user.id, 'design', `${user.name} updated their design notes.`)
    await notify(
      db,
      await teamIds(db, project.id),
      {
        kind: 'project',
        title: `${user.name} added design notes`,
        body: project.name,
        link: `/app/projects/${project.id}?tab=design`,
      },
      user.id,
    )
    return c.json({ ok: true })
  }

  const status =
    body.status === undefined ? (project.status as string) : oneOf(body.status, 'status', STATUSES)
  const progress =
    body.progress === undefined
      ? (project.progress as number)
      : int(body.progress, 'progress', 'Progress', 0, 100)
  const preview =
    body.previewUrl === undefined
      ? project.preview_url
      : url(body.previewUrl, 'previewUrl', 'Preview link')
  let clientId = project.client_id as string | null
  if (body.clientId !== undefined && body.clientId !== clientId) {
    clientId = body.clientId ? String(body.clientId) : null
    if (clientId) {
      if (!(await one(db, "SELECT id FROM users WHERE id = ? AND role = 'client'", clientId)))
        throw badRequest('Pick a client account.', 'clientId')
      await run(
        db,
        "INSERT INTO project_members (project_id, user_id, role, added_at) VALUES (?, ?, 'client', ?) ON CONFLICT DO NOTHING",
        project.id,
        clientId,
        t,
      )
    }
  }
  await run(
    db,
    `UPDATE projects SET name = ?, status = ?, progress = ?, summary = ?, preview_url = ?, live_url = ?,
       start_date = ?, due_date = ?, design = ?, client_id = ?, updated_at = ? WHERE id = ?`,
    body.name === undefined ? project.name : req(body.name, 'name', 'Project name', { max: 120 }),
    status,
    progress,
    body.summary === undefined
      ? project.summary
      : (opt(body.summary, 'summary', 'Summary', { max: 2000, multiline: true }) ?? ''),
    preview,
    body.liveUrl === undefined ? project.live_url : url(body.liveUrl, 'liveUrl', 'Live link'),
    body.startDate === undefined
      ? project.start_date
      : date(body.startDate, 'startDate', 'Start date'),
    body.dueDate === undefined ? project.due_date : date(body.dueDate, 'dueDate', 'Due date'),
    body.design === undefined
      ? JSON.stringify(oldDesign)
      : JSON.stringify(designFrom(body.design, oldDesign)),
    clientId,
    t,
    project.id,
  )
  const clients = await clientIds(db, project.id)
  if (status !== project.status) {
    const line = `Project moved to ${STATUS_LABEL[status]}.`
    await logActivity(db, project.id, user.id, 'status', line)
    await systemMessage(db, project.client_channel_id, line)
    await notify(
      db,
      clients,
      {
        kind: 'project',
        title: `${project.name}: ${STATUS_LABEL[status]}`,
        link: `/app/projects/${project.id}`,
      },
      user.id,
    )
  }
  if (progress !== project.progress)
    await logActivity(db, project.id, user.id, 'progress', `Progress set to ${progress}%.`)
  if (preview && preview !== project.preview_url) {
    await logActivity(db, project.id, user.id, 'preview', 'A new preview is ready.')
    await notify(
      db,
      clients,
      {
        kind: 'project',
        title: `New preview for ${project.name}`,
        link: `/app/projects/${project.id}?tab=preview`,
      },
      user.id,
    )
  }
  if (body.design !== undefined)
    await logActivity(
      db,
      project.id,
      user.id,
      'design',
      `${user.name} updated the design direction.`,
    )
  return c.json({ ok: true })
})

projects.delete('/:id', async (c) => {
  const user = needRole(c, 'admin')
  const db = c.get('db')
  const { project } = await projectAccess(db, user, c.req.param('id'))
  await run(db, 'DELETE FROM conversations WHERE project_id = ?', project.id)
  await run(db, "DELETE FROM notes WHERE subject_type = 'project' AND subject_id = ?", project.id)
  await run(db, 'UPDATE inquiries SET project_id = NULL WHERE project_id = ?', project.id)
  await run(db, 'DELETE FROM projects WHERE id = ?', project.id)
  await audit(c, 'project.deleted', { type: 'project', id: project.id }, { name: project.name })
  return c.json({ ok: true })
})

/** A progress update written for the client. Shows in the timeline and their notifications. */
projects.post('/:id/updates', async (c) => {
  const user = needUser(c)
  const db = c.get('db')
  const { project } = await projectStaffAccess(db, user, c.req.param('id'))
  const body = await readBody(c)
  const text = req(body.text, 'text', 'Update', { max: 300, multiline: true })
  await logActivity(db, project.id, user.id, 'post', text)
  await notify(
    db,
    await clientIds(db, project.id),
    {
      kind: 'project',
      title: `Update on ${project.name}`,
      body: text,
      link: `/app/projects/${project.id}`,
    },
    user.id,
  )
  return c.json({ ok: true }, 201)
})

// ---- Members ----------------------------------------------------------------------------

projects.post('/:id/members', async (c) => {
  const user = needUser(c)
  const db = c.get('db')
  const { project, memberRole } = await projectStaffAccess(db, user, c.req.param('id'))
  if (!isAdmin(user) && memberRole !== 'lead')
    throw forbidden('Only the project lead or an admin can add people.')
  const body = await readBody(c)
  const target = await one<User>(
    db,
    'SELECT * FROM users WHERE id = ? AND status = ?',
    String(body.userId ?? ''),
    'active',
  )
  if (!target) throw badRequest('Pick someone to add.', 'userId')
  const role =
    target.role === 'client'
      ? 'client'
      : oneOf(body.role, 'role', ['lead', 'member'] as const, 'member')
  await run(
    db,
    'INSERT INTO project_members (project_id, user_id, role, added_at) VALUES (?, ?, ?, ?) ON CONFLICT (project_id, user_id) DO UPDATE SET role = excluded.role',
    project.id,
    target.id,
    role,
    now(),
  )
  await logActivity(
    db,
    project.id,
    user.id,
    'member',
    `${target.name} was added to the project.`,
    role === 'client' ? 'client' : 'team',
  )
  await notify(db, [target.id], {
    kind: 'project',
    title: `You were added to ${project.name}`,
    link: `/app/projects/${project.id}`,
  })
  return c.json({ ok: true }, 201)
})

projects.delete('/:id/members/:userId', async (c) => {
  const user = needUser(c)
  const db = c.get('db')
  const { project, memberRole } = await projectStaffAccess(db, user, c.req.param('id'))
  if (!isAdmin(user) && memberRole !== 'lead')
    throw forbidden('Only the project lead or an admin can remove people.')
  const target = c.req.param('userId')
  const row = await one<{ role: string; name: string }>(
    db,
    'SELECT pm.role, u.name FROM project_members pm JOIN users u ON u.id = pm.user_id WHERE pm.project_id = ? AND pm.user_id = ?',
    project.id,
    target,
  )
  if (!row) throw notFound('Member')
  await run(
    db,
    'DELETE FROM project_members WHERE project_id = ? AND user_id = ?',
    project.id,
    target,
  )
  if (project.client_id === target)
    await run(db, 'UPDATE projects SET client_id = NULL WHERE id = ?', project.id)
  await logActivity(
    db,
    project.id,
    user.id,
    'member',
    `${row.name} was removed from the project.`,
    'team',
  )
  return c.json({ ok: true })
})

// ---- Scope ------------------------------------------------------------------------------

const SCOPE_STATUS = ['requested', 'agreed', 'in_progress', 'done', 'declined'] as const
const AREAS = ['page', 'feature', 'design', 'content', 'other'] as const

projects.post('/:id/scope', async (c) => {
  const user = needUser(c)
  const db = c.get('db')
  const { project, staff } = await projectAccess(db, user, c.req.param('id'))
  const body = await readBody(c)
  const t = now()
  const title = req(body.title, 'title', 'Title', { max: 120 })
  const status = staff ? oneOf(body.status, 'status', SCOPE_STATUS, 'agreed') : 'requested'
  await run(
    db,
    'INSERT INTO scope_items (id, project_id, title, detail, area, status, requested_by, sort, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    newId(),
    project.id,
    title,
    opt(body.detail, 'detail', 'Details', { max: 1500, multiline: true }) ?? '',
    oneOf(body.area, 'area', AREAS, 'feature'),
    status,
    user.id,
    t % 1_000_000,
    t,
    t,
  )
  if (!staff) {
    await logActivity(db, project.id, user.id, 'scope', `${user.name} asked for: ${title}`)
    await notify(db, await teamIds(db, project.id), {
      kind: 'scope',
      title: `New request on ${project.name}`,
      body: title,
      link: `/app/projects/${project.id}?tab=scope`,
    })
  } else await logActivity(db, project.id, user.id, 'scope', `Added to the scope: ${title}`)
  return c.json({ ok: true }, 201)
})

projects.patch('/:id/scope/:itemId', async (c) => {
  const user = needUser(c)
  const db = c.get('db')
  const { project, staff } = await projectAccess(db, user, c.req.param('id'))
  const item = await one<Row & { id: string; title: string }>(
    db,
    'SELECT * FROM scope_items WHERE id = ? AND project_id = ?',
    c.req.param('itemId'),
    project.id,
  )
  if (!item) throw notFound('Item')
  if (!staff && (item.requested_by !== user.id || item.status !== 'requested'))
    throw forbidden('You can only edit your own requests before the team answers.')
  const body = await readBody(c)
  const status =
    staff && body.status !== undefined
      ? oneOf(body.status, 'status', SCOPE_STATUS)
      : (item.status as string)
  await run(
    db,
    'UPDATE scope_items SET title = ?, detail = ?, area = ?, status = ?, updated_at = ? WHERE id = ?',
    body.title === undefined ? item.title : req(body.title, 'title', 'Title', { max: 120 }),
    body.detail === undefined
      ? item.detail
      : (opt(body.detail, 'detail', 'Details', { max: 1500, multiline: true }) ?? ''),
    body.area === undefined ? item.area : oneOf(body.area, 'area', AREAS),
    status,
    now(),
    item.id,
  )
  if (status !== item.status) {
    const words: Record<string, string> = {
      agreed: 'agreed to',
      in_progress: 'started on',
      done: 'finished',
      declined: 'declined',
      requested: 'reopened',
    }
    await logActivity(
      db,
      project.id,
      user.id,
      'scope',
      `The team ${words[status]} “${item.title}”.`,
    )
    if (item.requested_by && item.requested_by !== user.id)
      await notify(db, [item.requested_by as string], {
        kind: 'scope',
        title: `“${item.title}” was ${words[status]}`,
        link: `/app/projects/${project.id}?tab=scope`,
      })
  }
  return c.json({ ok: true })
})

projects.delete('/:id/scope/:itemId', async (c) => {
  const user = needUser(c)
  const db = c.get('db')
  const { project, staff } = await projectAccess(db, user, c.req.param('id'))
  const item = await one(
    db,
    'SELECT * FROM scope_items WHERE id = ? AND project_id = ?',
    c.req.param('itemId'),
    project.id,
  )
  if (!item) throw notFound('Item')
  if (!staff && (item.requested_by !== user.id || item.status !== 'requested')) throw forbidden()
  await run(db, 'DELETE FROM scope_items WHERE id = ?', item.id)
  return c.json({ ok: true })
})

// ---- Milestones (team edits, everyone sees) ---------------------------------------------

projects.post('/:id/milestones', async (c) => {
  const user = needUser(c)
  const db = c.get('db')
  const { project } = await projectStaffAccess(db, user, c.req.param('id'))
  const body = await readBody(c)
  const max = await one<{ s: number }>(
    db,
    'SELECT COALESCE(MAX(sort), -1) AS s FROM milestones WHERE project_id = ?',
    project.id,
  )
  await run(
    db,
    'INSERT INTO milestones (id, project_id, title, due_date, status, sort, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    newId(),
    project.id,
    req(body.title, 'title', 'Milestone', { max: 100 }),
    date(body.dueDate, 'dueDate', 'Due date'),
    oneOf(body.status, 'status', ['upcoming', 'current', 'done'] as const, 'upcoming'),
    (max?.s ?? -1) + 1,
    now(),
  )
  return c.json({ ok: true }, 201)
})

projects.patch('/:id/milestones/:mid', async (c) => {
  const user = needUser(c)
  const db = c.get('db')
  const { project } = await projectStaffAccess(db, user, c.req.param('id'))
  const m = await one<Row & { title: string; status: string }>(
    db,
    'SELECT * FROM milestones WHERE id = ? AND project_id = ?',
    c.req.param('mid'),
    project.id,
  )
  if (!m) throw notFound('Milestone')
  const body = await readBody(c)
  const status =
    body.status === undefined
      ? m.status
      : oneOf(body.status, 'status', ['upcoming', 'current', 'done'] as const)
  await run(
    db,
    'UPDATE milestones SET title = ?, due_date = ?, status = ?, sort = ? WHERE id = ?',
    body.title === undefined ? m.title : req(body.title, 'title', 'Milestone', { max: 100 }),
    body.dueDate === undefined ? m.due_date : date(body.dueDate, 'dueDate', 'Due date'),
    status,
    body.sort === undefined ? m.sort : int(body.sort, 'sort', 'Order', 0, 999),
    m.id,
  )
  if (status === 'done' && m.status !== 'done') {
    await logActivity(db, project.id, user.id, 'milestone', `Milestone done: ${m.title}`)
    await notify(db, await clientIds(db, project.id), {
      kind: 'project',
      title: `${project.name}: “${m.title}” is done`,
      link: `/app/projects/${project.id}`,
    })
  }
  return c.json({ ok: true })
})

projects.delete('/:id/milestones/:mid', async (c) => {
  const user = needUser(c)
  const db = c.get('db')
  const { project } = await projectStaffAccess(db, user, c.req.param('id'))
  await run(
    db,
    'DELETE FROM milestones WHERE id = ? AND project_id = ?',
    c.req.param('mid'),
    project.id,
  )
  return c.json({ ok: true })
})

// ---- Tasks (team only) ------------------------------------------------------------------

const TASK_STATUS = ['todo', 'doing', 'review', 'done'] as const
const PRIORITY = ['low', 'normal', 'high', 'urgent'] as const

async function checkAssignee(db: Db, projectId: string, assigneeId: unknown) {
  if (!assigneeId) return null
  const id = String(assigneeId)
  const ok = await one(
    db,
    `SELECT u.id FROM users u WHERE u.id = ? AND u.role != 'client' AND u.status = 'active'
       AND (u.role IN ('admin', 'superadmin') OR EXISTS (SELECT 1 FROM project_members pm WHERE pm.project_id = ? AND pm.user_id = u.id))`,
    id,
    projectId,
  )
  if (!ok) throw badRequest('Pick someone on this project.', 'assigneeId')
  return id
}

projects.post('/:id/tasks', async (c) => {
  const user = needUser(c)
  const db = c.get('db')
  const { project } = await projectStaffAccess(db, user, c.req.param('id'))
  const body = await readBody(c)
  const id = newId()
  const t = now()
  const assignee = await checkAssignee(db, project.id, body.assigneeId)
  const title = req(body.title, 'title', 'Task', { max: 160 })
  await run(
    db,
    `INSERT INTO tasks (id, project_id, title, description, status, priority, assignee_id, due_date, sort, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    project.id,
    title,
    opt(body.description, 'description', 'Description', { max: 4000, multiline: true }) ?? '',
    oneOf(body.status, 'status', TASK_STATUS, 'todo'),
    oneOf(body.priority, 'priority', PRIORITY, 'normal'),
    assignee,
    date(body.dueDate, 'dueDate', 'Due date'),
    t % 1_000_000_000,
    user.id,
    t,
    t,
  )
  if (assignee)
    await notify(
      db,
      [assignee],
      {
        kind: 'task',
        title: `New task: ${title}`,
        body: project.name,
        link: `/app/projects/${project.id}?tab=tasks&task=${id}`,
      },
      user.id,
    )
  return c.json({ id }, 201)
})

async function loadTask(c: Context<AppEnv>) {
  const user = needUser(c)
  const db = c.get('db')
  const { project } = await projectStaffAccess(db, user, c.req.param('id')!)
  const task = await one<
    Row & { id: string; title: string; status: string; assignee_id: string | null }
  >(db, 'SELECT * FROM tasks WHERE id = ? AND project_id = ?', c.req.param('taskId'), project.id)
  if (!task) throw notFound('Task')
  return { user, db, project, task }
}

projects.patch('/:id/tasks/:taskId', async (c) => {
  const { user, db, project, task } = await loadTask(c)
  const body = await readBody(c)
  const status = body.status === undefined ? task.status : oneOf(body.status, 'status', TASK_STATUS)
  const assignee =
    body.assigneeId === undefined
      ? task.assignee_id
      : await checkAssignee(db, project.id, body.assigneeId)
  const t = now()
  await run(
    db,
    `UPDATE tasks SET title = ?, description = ?, status = ?, priority = ?, assignee_id = ?, due_date = ?, sort = ?,
       updated_at = ?, completed_at = ? WHERE id = ?`,
    body.title === undefined ? task.title : req(body.title, 'title', 'Task', { max: 160 }),
    body.description === undefined
      ? task.description
      : (opt(body.description, 'description', 'Description', { max: 4000, multiline: true }) ?? ''),
    status,
    body.priority === undefined ? task.priority : oneOf(body.priority, 'priority', PRIORITY),
    assignee,
    body.dueDate === undefined ? task.due_date : date(body.dueDate, 'dueDate', 'Due date'),
    body.sort === undefined ? task.sort : int(body.sort, 'sort', 'Order', 0, 2_000_000_000),
    t,
    status === 'done' ? (task.completed_at ?? t) : null,
    task.id,
  )
  if (assignee && assignee !== task.assignee_id)
    await notify(
      db,
      [assignee],
      {
        kind: 'task',
        title: `Assigned to you: ${task.title}`,
        body: project.name,
        link: `/app/projects/${project.id}?tab=tasks&task=${task.id}`,
      },
      user.id,
    )
  if (status === 'done' && task.status !== 'done')
    await logActivity(
      db,
      project.id,
      user.id,
      'task',
      `${user.name} finished “${task.title}”.`,
      'team',
    )
  return c.json({ ok: true })
})

projects.delete('/:id/tasks/:taskId', async (c) => {
  const { db, task } = await loadTask(c)
  await run(db, 'DELETE FROM tasks WHERE id = ?', task.id)
  return c.json({ ok: true })
})

projects.get('/:id/tasks/:taskId/comments', async (c) => {
  const { db, task } = await loadTask(c)
  const rows = await all(
    db,
    `SELECT tc.*, u.name AS author_name, u.tone FROM task_comments tc LEFT JOIN users u ON u.id = tc.author_id WHERE tc.task_id = ? ORDER BY tc.created_at`,
    task.id,
  )
  return c.json({
    comments: rows.map((r) => ({
      id: r.id,
      body: r.body,
      authorId: r.author_id,
      authorName: r.author_name,
      tone: r.tone,
      createdAt: r.created_at,
    })),
  })
})

projects.post('/:id/tasks/:taskId/comments', async (c) => {
  const { user, db, project, task } = await loadTask(c)
  const body = await readBody(c)
  const text = req(body.body, 'body', 'Comment', { max: 2000, multiline: true })
  await run(
    db,
    'INSERT INTO task_comments (id, task_id, author_id, body, created_at) VALUES (?, ?, ?, ?, ?)',
    newId(),
    task.id,
    user.id,
    text,
    now(),
  )
  if (task.assignee_id)
    await notify(
      db,
      [task.assignee_id],
      {
        kind: 'task',
        title: `${user.name} commented on “${task.title}”`,
        body: text,
        link: `/app/projects/${project.id}?tab=tasks&task=${task.id}`,
      },
      user.id,
    )
  return c.json({ ok: true }, 201)
})

// ---- Approvals: the team asks, the client answers --------------------------------------

projects.post('/:id/approvals', async (c) => {
  const user = needUser(c)
  const db = c.get('db')
  const { project } = await projectStaffAccess(db, user, c.req.param('id'))
  const body = await readBody(c)
  const title = req(body.title, 'title', 'What needs approval', { max: 120 })
  await run(
    db,
    'INSERT INTO approvals (id, project_id, title, detail, link, requested_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    newId(),
    project.id,
    title,
    opt(body.detail, 'detail', 'Details', { max: 2000, multiline: true }) ?? '',
    url(body.link, 'link', 'Link'),
    user.id,
    now(),
  )
  await logActivity(db, project.id, user.id, 'approval', `Waiting for your OK: ${title}`)
  await notify(db, await clientIds(db, project.id), {
    kind: 'approval',
    title: `Please review: ${title}`,
    body: project.name,
    link: `/app/projects/${project.id}?tab=approvals`,
  })
  return c.json({ ok: true }, 201)
})

projects.patch('/:id/approvals/:aid', async (c) => {
  const user = needUser(c)
  const db = c.get('db')
  const { project, staff, memberRole } = await projectAccess(db, user, c.req.param('id'))
  const a = await one<Row & { title: string; status: string; requested_by: string }>(
    db,
    'SELECT * FROM approvals WHERE id = ? AND project_id = ?',
    c.req.param('aid'),
    project.id,
  )
  if (!a) throw notFound('Approval')
  if (staff && memberRole !== 'client') {
    // The team can reopen a request.
    await run(
      db,
      "UPDATE approvals SET status = 'pending', response = NULL, responded_by = NULL, responded_at = NULL WHERE id = ?",
      a.id,
    )
    return c.json({ ok: true })
  }
  if (a.status !== 'pending') throw badRequest('You already answered this one.')
  const body = await readBody(c)
  const status = oneOf(body.status, 'status', ['approved', 'changes'] as const)
  const response = opt(body.response, 'response', 'Comment', { max: 2000, multiline: true })
  if (status === 'changes' && !response)
    throw badRequest('Tell the team what to change.', 'response')
  await run(
    db,
    'UPDATE approvals SET status = ?, response = ?, responded_by = ?, responded_at = ? WHERE id = ?',
    status,
    response,
    user.id,
    now(),
    a.id,
  )
  const line =
    status === 'approved'
      ? `${user.name} approved “${a.title}”.`
      : `${user.name} asked for changes on “${a.title}”.`
  await logActivity(db, project.id, user.id, 'approval', line)
  await notify(db, await teamIds(db, project.id), {
    kind: 'approval',
    title: line,
    body: response ?? undefined,
    link: `/app/projects/${project.id}?tab=approvals`,
  })
  return c.json({ ok: true })
})

projects.delete('/:id/approvals/:aid', async (c) => {
  const user = needUser(c)
  const db = c.get('db')
  const { project } = await projectStaffAccess(db, user, c.req.param('id'))
  await run(
    db,
    'DELETE FROM approvals WHERE id = ? AND project_id = ?',
    c.req.param('aid'),
    project.id,
  )
  return c.json({ ok: true })
})

// ---- Files & links ----------------------------------------------------------------------

projects.post('/:id/links', async (c) => {
  const user = needUser(c)
  const db = c.get('db')
  const { project, staff } = await projectAccess(db, user, c.req.param('id'))
  const body = await readBody(c)
  const title = req(body.title, 'title', 'Name', { max: 120 })
  const visibility = staff
    ? oneOf(body.visibility, 'visibility', ['team', 'client'] as const, 'client')
    : 'client'
  await run(
    db,
    'INSERT INTO project_links (id, project_id, title, url, kind, visibility, added_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    newId(),
    project.id,
    title,
    url(body.url, 'url', 'Link', false),
    oneOf(body.kind, 'kind', ['design', 'document', 'asset', 'preview', 'other'] as const, 'other'),
    visibility,
    user.id,
    now(),
  )
  await logActivity(
    db,
    project.id,
    user.id,
    'link',
    `${user.name} added a link: ${title}`,
    visibility,
  )
  if (!staff)
    await notify(db, await teamIds(db, project.id), {
      kind: 'project',
      title: `${user.name} shared a link`,
      body: title,
      link: `/app/projects/${project.id}?tab=files`,
    })
  return c.json({ ok: true }, 201)
})

projects.delete('/:id/links/:lid', async (c) => {
  const user = needUser(c)
  const db = c.get('db')
  const { project, staff } = await projectAccess(db, user, c.req.param('id'))
  const link = await one(
    db,
    'SELECT * FROM project_links WHERE id = ? AND project_id = ?',
    c.req.param('lid'),
    project.id,
  )
  if (!link || (!staff && link.visibility !== 'client')) throw notFound('Link')
  if (!staff && link.added_by !== user.id) throw forbidden('You can only remove links you added.')
  await run(db, 'DELETE FROM project_links WHERE id = ?', link.id)
  return c.json({ ok: true })
})

// ---- Vault: logins and accounts for the website -----------------------------------------

function vaultSecret(c: Context<AppEnv>) {
  const key = c.env?.VAULT_KEY
  if (!key)
    throw new HttpError(
      503,
      'The vault isn’t set up yet. An owner needs to add VAULT_KEY on the server.',
    )
  return key
}

async function loadVault(c: Context<AppEnv>) {
  const user = needUser(c)
  const db = c.get('db')
  const { project, staff } = await projectAccess(db, user, c.req.param('id')!)
  const item = await one<
    Row & {
      id: string
      label: string
      secret: string | null
      notes: string | null
      visibility: string
      created_by: string
    }
  >(db, 'SELECT * FROM vault_items WHERE id = ? AND project_id = ?', c.req.param('vid'), project.id)
  if (!item || (!staff && item.visibility !== 'client')) throw notFound('Login')
  return { user, db, project, staff, item }
}

projects.post('/:id/vault', async (c) => {
  const user = needUser(c)
  const db = c.get('db')
  const { project, staff } = await projectAccess(db, user, c.req.param('id'))
  const key = vaultSecret(c)
  const body = await readBody(c)
  const secret = typeof body.secret === 'string' && body.secret ? body.secret.slice(0, 500) : null
  const notesText = opt(body.notes, 'notes', 'Notes', { max: 2000, multiline: true })
  const id = newId()
  const t = now()
  const label = req(body.label, 'label', 'Name', { max: 80 })
  await run(
    db,
    `INSERT INTO vault_items (id, project_id, label, url, username, secret, notes, visibility, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    project.id,
    label,
    url(body.url, 'url', 'Link'),
    opt(body.username, 'username', 'Username', { max: 160 }),
    secret ? await seal(key, secret) : null,
    notesText ? await seal(key, notesText) : null,
    staff ? oneOf(body.visibility, 'visibility', ['team', 'client'] as const, 'team') : 'client',
    user.id,
    t,
    t,
  )
  await audit(c, 'vault.created', { type: 'vault', id }, { project: project.id, label })
  if (!staff)
    await notify(db, await teamIds(db, project.id), {
      kind: 'vault',
      title: `${user.name} shared a login: ${label}`,
      link: `/app/projects/${project.id}?tab=vault`,
    })
  return c.json({ id }, 201)
})

projects.post('/:id/vault/:vid/reveal', async (c) => {
  const { item } = await loadVault(c)
  const key = vaultSecret(c)
  let secret: string | null = null
  let notesText: string | null = null
  try {
    secret = item.secret ? await open(key, item.secret) : null
    notesText = item.notes ? await open(key, item.notes) : null
  } catch {
    throw new HttpError(500, 'This login can’t be opened. The vault key may have changed.')
  }
  await audit(c, 'vault.revealed', { type: 'vault', id: item.id }, { label: item.label })
  return c.json({ secret, notes: notesText })
})

projects.patch('/:id/vault/:vid', async (c) => {
  const { user, db, staff, item } = await loadVault(c)
  if (!staff && item.created_by !== user.id) throw forbidden('You can only edit logins you added.')
  const key = vaultSecret(c)
  const body = await readBody(c)
  const secret =
    body.secret === undefined
      ? item.secret
      : typeof body.secret === 'string' && body.secret
        ? await seal(key, body.secret.slice(0, 500))
        : null
  const notesText =
    body.notes === undefined
      ? item.notes
      : await (async () => {
          const v = opt(body.notes, 'notes', 'Notes', { max: 2000, multiline: true })
          return v ? seal(key, v) : null
        })()
  await run(
    db,
    'UPDATE vault_items SET label = ?, url = ?, username = ?, secret = ?, notes = ?, visibility = ?, updated_at = ? WHERE id = ?',
    body.label === undefined ? item.label : req(body.label, 'label', 'Name', { max: 80 }),
    body.url === undefined ? item.url : url(body.url, 'url', 'Link'),
    body.username === undefined
      ? item.username
      : opt(body.username, 'username', 'Username', { max: 160 }),
    secret,
    notesText,
    staff && body.visibility !== undefined
      ? oneOf(body.visibility, 'visibility', ['team', 'client'] as const)
      : item.visibility,
    now(),
    item.id,
  )
  await audit(c, 'vault.updated', { type: 'vault', id: item.id }, { label: item.label })
  return c.json({ ok: true })
})

projects.delete('/:id/vault/:vid', async (c) => {
  const { user, db, staff, item } = await loadVault(c)
  if (!staff && item.created_by !== user.id)
    throw forbidden('You can only remove logins you added.')
  await run(db, 'DELETE FROM vault_items WHERE id = ?', item.id)
  await audit(c, 'vault.deleted', { type: 'vault', id: item.id }, { label: item.label })
  return c.json({ ok: true })
})

// ---- Quotes & payments (records only; no card processing) -------------------------------

const QUOTE_STATUS = ['draft', 'sent', 'accepted', 'paid', 'void'] as const

function quoteItems(value: unknown) {
  if (!Array.isArray(value) || !value.length) throw badRequest('Add at least one line.', 'items')
  if (value.length > 40) throw badRequest('Up to 40 lines.', 'items')
  return value.map((raw, i) => {
    const r = (raw ?? {}) as Record<string, unknown>
    const amount = Number(r.amount)
    const qty = Number(r.qty ?? 1)
    if (!Number.isFinite(amount) || amount < 0 || amount > 100_000_000)
      throw badRequest(`Line ${i + 1}: check the amount.`, 'items')
    if (!Number.isInteger(qty) || qty < 1 || qty > 1000)
      throw badRequest(`Line ${i + 1}: check the quantity.`, 'items')
    return {
      label: req(r.label, 'items', `Line ${i + 1}`, { max: 120 }),
      qty,
      amount: Math.round(amount * 100) / 100,
    }
  })
}

projects.post('/:id/quotes', async (c) => {
  const user = needUser(c)
  const db = c.get('db')
  const { project } = await projectStaffAccess(db, user, c.req.param('id'))
  const body = await readBody(c)
  const t = now()
  const settings = await readSettings(db)
  await run(
    db,
    'INSERT INTO quotes (id, project_id, title, items, currency, status, due_date, note, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    newId(),
    project.id,
    req(body.title, 'title', 'Title', { max: 120 }),
    JSON.stringify(quoteItems(body.items)),
    opt(body.currency, 'currency', 'Currency', { max: 3, min: 3 })?.toUpperCase() ??
      String(settings.site.currency ?? 'PHP'),
    'draft',
    date(body.dueDate, 'dueDate', 'Due date'),
    opt(body.note, 'note', 'Note', { max: 2000, multiline: true }) ?? '',
    user.id,
    t,
    t,
  )
  return c.json({ ok: true }, 201)
})

projects.patch('/:id/quotes/:qid', async (c) => {
  const user = needUser(c)
  const db = c.get('db')
  const { project, staff } = await projectAccess(db, user, c.req.param('id'))
  const q = await one<Row & { title: string; status: string }>(
    db,
    'SELECT * FROM quotes WHERE id = ? AND project_id = ?',
    c.req.param('qid'),
    project.id,
  )
  if (!q || (!staff && q.status === 'draft')) throw notFound('Quote')
  const body = await readBody(c)
  if (!staff) {
    if (q.status !== 'sent' || body.status !== 'accepted')
      throw forbidden('You can accept a quote once it’s sent.')
    await run(db, "UPDATE quotes SET status = 'accepted', updated_at = ? WHERE id = ?", now(), q.id)
    await logActivity(
      db,
      project.id,
      user.id,
      'quote',
      `${user.name} accepted the quote “${q.title}”.`,
    )
    await notify(db, await teamIds(db, project.id), {
      kind: 'quote',
      title: `${user.name} accepted “${q.title}”`,
      link: `/app/projects/${project.id}?tab=billing`,
    })
    return c.json({ ok: true })
  }
  const status = body.status === undefined ? q.status : oneOf(body.status, 'status', QUOTE_STATUS)
  await run(
    db,
    'UPDATE quotes SET title = ?, items = ?, status = ?, due_date = ?, note = ?, updated_at = ? WHERE id = ?',
    body.title === undefined ? q.title : req(body.title, 'title', 'Title', { max: 120 }),
    body.items === undefined ? q.items : JSON.stringify(quoteItems(body.items)),
    status,
    body.dueDate === undefined ? q.due_date : date(body.dueDate, 'dueDate', 'Due date'),
    body.note === undefined
      ? q.note
      : (opt(body.note, 'note', 'Note', { max: 2000, multiline: true }) ?? ''),
    now(),
    q.id,
  )
  if (status !== q.status) {
    const line =
      status === 'sent'
        ? `New quote: ${q.title}`
        : status === 'paid'
          ? `Payment received for “${q.title}”. Thank you!`
          : null
    if (line) {
      await logActivity(db, project.id, user.id, 'quote', line)
      await notify(db, await clientIds(db, project.id), {
        kind: 'quote',
        title: line,
        link: `/app/projects/${project.id}?tab=billing`,
      })
    }
    await audit(
      c,
      'quote.status',
      { type: 'quote', id: q.id as string },
      { from: q.status, to: status },
    )
  }
  return c.json({ ok: true })
})

projects.delete('/:id/quotes/:qid', async (c) => {
  const user = needUser(c)
  const db = c.get('db')
  const { project } = await projectStaffAccess(db, user, c.req.param('id'))
  await run(
    db,
    "DELETE FROM quotes WHERE id = ? AND project_id = ? AND status IN ('draft', 'void')",
    c.req.param('qid'),
    project.id,
  )
  return c.json({ ok: true })
})

// ---- My tasks across projects -----------------------------------------------------------

export const tasks = new Hono<AppEnv>()

tasks.get('/mine', async (c) => {
  const user = needRole(c, 'employee')
  const rows = await all(
    c.get('db'),
    `SELECT t.*, p.name AS project_name, u.name AS assignee_name,
       (SELECT COUNT(*) FROM task_comments tc WHERE tc.task_id = t.id) AS comments
     FROM tasks t JOIN projects p ON p.id = t.project_id LEFT JOIN users u ON u.id = t.assignee_id
     WHERE t.assignee_id = ? AND (t.status != 'done' OR t.completed_at > ?)
     ORDER BY t.status = 'done', t.due_date IS NULL, t.due_date, t.priority = 'urgent' DESC, t.priority = 'high' DESC`,
    user.id,
    now() - 7 * 86_400_000,
  )
  return c.json({ tasks: rows.map(shape.task) })
})

export const people = new Hono<AppEnv>()

/** People pickers for the team: assignees, chat members, project members. */
people.get('/', async (c) => {
  needRole(c, 'employee')
  const role = c.req.query('role')
  const rows = await all(
    c.get('db'),
    `SELECT ${personCols}, email, last_seen_at FROM users WHERE status = 'active'
     AND (?1::text IS NULL OR (?1::text = 'staff' AND role != 'client') OR role = ?1::text) ORDER BY role = 'client', name LIMIT 500`,
    role ?? null,
  )
  return c.json({
    people: rows.map((r) => ({ ...shape.person(r), email: r.email, lastSeenAt: r.last_seen_at })),
  })
})
