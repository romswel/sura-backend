import { Hono } from 'hono'
import type { AppEnv, User } from '../types.ts'
import { ROLE_RANK, isSuper } from '../types.ts'
import { all, one, run, now, newId } from '../lib/db.ts'
import { readBody, notFound, badRequest, forbidden } from '../lib/http.ts'
import { req, opt, oneOf, int, bool, list, url, color, slugify, email } from '../lib/validate.ts'
import { needRole } from '../lib/session.ts'
import { randomToken, sha256 } from '../lib/crypto.ts'
import { audit, notify } from '../lib/guard.ts'
import { readSettings } from './public.ts'
import * as shape from '../lib/shape.ts'

// Admin tools: templates, the public content, the team and invites. Admin and superadmin only.
export const admin = new Hono<AppEnv>()

admin.use('*', async (c, next) => {
  needRole(c, 'admin')
  await next()
})

async function uniqueSlug(
  db: AppEnv['Variables']['db'],
  table: 'templates' | 'posts',
  base: string,
  exceptId?: string,
) {
  let slug = slugify(base)
  for (let i = 2; i < 50; i++) {
    const hit = await one(
      db,
      `SELECT id FROM ${table} WHERE slug = ? AND id != ?`,
      slug,
      exceptId ?? '',
    )
    if (!hit) return slug
    slug = `${slugify(base)}-${i}`
  }
  return `${slugify(base)}-${newId(4)}`
}

// ---- Templates --------------------------------------------------------------------------

const LAYOUTS = ['shop', 'menu', 'booking', 'service', 'portfolio', 'landing'] as const
const FONTS = ['sans', 'serif', 'mono'] as const

function templateFields(body: Record<string, unknown>) {
  const p = (body.palette ?? {}) as Record<string, unknown>
  return {
    name: req(body.name, 'name', 'Name', { max: 60 }),
    category: req(body.category, 'category', 'Category', { max: 40 }),
    summary: req(body.summary, 'summary', 'Short description', { max: 160 }),
    description:
      opt(body.description, 'description', 'Full description', { max: 3000, multiline: true }) ??
      '',
    layout: oneOf(body.layout, 'layout', LAYOUTS),
    palette: JSON.stringify({
      bg: color(p.bg, 'palette.bg'),
      surface: color(p.surface, 'palette.surface'),
      text: color(p.text, 'palette.text'),
      accent: color(p.accent, 'palette.accent'),
    }),
    font: oneOf(body.font, 'font', FONTS, 'sans'),
    features: JSON.stringify(list(body.features, 'features', 'Features', 20, 60)),
    pages: JSON.stringify(list(body.pages, 'pages', 'Pages', 15, 40)),
    tags: JSON.stringify(
      list(body.tags, 'tags', 'Search words', 20, 30).map((t) => t.toLowerCase()),
    ),
    price_note: opt(body.priceNote, 'priceNote', 'Price note', { max: 80 }),
    preview_url: url(body.previewUrl, 'previewUrl', 'Live demo link'),
    status: oneOf(body.status, 'status', ['draft', 'published'] as const, 'draft'),
    featured: bool(body.featured) ? 1 : 0,
    sort: int(body.sort, 'sort', 'Order', 0, 9999, 100),
  }
}

admin.get('/templates', async (c) => {
  const rows = await all(c.get('db'), 'SELECT * FROM templates ORDER BY sort, name')
  return c.json({ templates: rows.map(shape.template) })
})

admin.post('/templates', async (c) => {
  const db = c.get('db')
  const f = templateFields(await readBody(c))
  const id = newId()
  const t = now()
  await run(
    db,
    `INSERT INTO templates (id, slug, name, category, summary, description, layout, palette, font, features, pages, tags,
       price_note, preview_url, status, featured, sort, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    await uniqueSlug(db, 'templates', f.name),
    f.name,
    f.category,
    f.summary,
    f.description,
    f.layout,
    f.palette,
    f.font,
    f.features,
    f.pages,
    f.tags,
    f.price_note,
    f.preview_url,
    f.status,
    f.featured,
    f.sort,
    c.get('user')!.id,
    t,
    t,
  )
  await audit(c, 'template.created', { type: 'template', id }, { name: f.name })
  return c.json({ id }, 201)
})

admin.put('/templates/:id', async (c) => {
  const db = c.get('db')
  const id = c.req.param('id')
  const old = await one<{ name: string; slug: string }>(
    db,
    'SELECT name, slug FROM templates WHERE id = ?',
    id,
  )
  if (!old) throw notFound('Template')
  const f = templateFields(await readBody(c))
  const slug = f.name === old.name ? old.slug : await uniqueSlug(db, 'templates', f.name, id)
  await run(
    db,
    `UPDATE templates SET slug = ?, name = ?, category = ?, summary = ?, description = ?, layout = ?, palette = ?, font = ?,
       features = ?, pages = ?, tags = ?, price_note = ?, preview_url = ?, status = ?, featured = ?, sort = ?, updated_at = ? WHERE id = ?`,
    slug,
    f.name,
    f.category,
    f.summary,
    f.description,
    f.layout,
    f.palette,
    f.font,
    f.features,
    f.pages,
    f.tags,
    f.price_note,
    f.preview_url,
    f.status,
    f.featured,
    f.sort,
    now(),
    id,
  )
  await audit(c, 'template.updated', { type: 'template', id }, { name: f.name, status: f.status })
  return c.json({ ok: true, slug })
})

admin.delete('/templates/:id', async (c) => {
  const id = c.req.param('id')
  await run(c.get('db'), 'DELETE FROM templates WHERE id = ?', id)
  await audit(c, 'template.deleted', { type: 'template', id })
  return c.json({ ok: true })
})

// ---- Updates page posts -----------------------------------------------------------------

function postFields(body: Record<string, unknown>) {
  return {
    kind: oneOf(body.kind, 'kind', ['update', 'announcement', 'news'] as const, 'update'),
    title: req(body.title, 'title', 'Title', { max: 120 }),
    summary: opt(body.summary, 'summary', 'Summary', { max: 240 }) ?? '',
    body: opt(body.body, 'body', 'Post', { max: 20_000, multiline: true }) ?? '',
    version: opt(body.version, 'version', 'Version', { max: 20 }),
    pinned: bool(body.pinned) ? 1 : 0,
    status: oneOf(body.status, 'status', ['draft', 'published'] as const, 'draft'),
  }
}

admin.get('/posts', async (c) => {
  const rows = await all(
    c.get('db'),
    'SELECT p.*, u.name AS author_name FROM posts p LEFT JOIN users u ON u.id = p.author_id ORDER BY p.created_at DESC',
  )
  return c.json({ posts: rows.map((p) => shape.post(p)) })
})

admin.post('/posts', async (c) => {
  const db = c.get('db')
  const f = postFields(await readBody(c))
  const id = newId()
  const t = now()
  await run(
    db,
    `INSERT INTO posts (id, slug, kind, title, summary, body, version, pinned, status, author_id, published_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    await uniqueSlug(db, 'posts', f.title),
    f.kind,
    f.title,
    f.summary,
    f.body,
    f.version,
    f.pinned,
    f.status,
    c.get('user')!.id,
    f.status === 'published' ? t : null,
    t,
    t,
  )
  await audit(c, 'post.created', { type: 'post', id }, { title: f.title, status: f.status })
  return c.json({ id }, 201)
})

admin.put('/posts/:id', async (c) => {
  const db = c.get('db')
  const id = c.req.param('id')
  const old = await one<{ published_at: number | null; title: string; slug: string }>(
    db,
    'SELECT published_at, title, slug FROM posts WHERE id = ?',
    id,
  )
  if (!old) throw notFound('Post')
  const f = postFields(await readBody(c))
  const t = now()
  await run(
    db,
    'UPDATE posts SET slug = ?, kind = ?, title = ?, summary = ?, body = ?, version = ?, pinned = ?, status = ?, published_at = ?, updated_at = ? WHERE id = ?',
    f.title === old.title ? old.slug : await uniqueSlug(db, 'posts', f.title, id),
    f.kind,
    f.title,
    f.summary,
    f.body,
    f.version,
    f.pinned,
    f.status,
    f.status === 'published' ? (old.published_at ?? t) : old.published_at,
    t,
    id,
  )
  await audit(c, 'post.updated', { type: 'post', id }, { title: f.title, status: f.status })
  return c.json({ ok: true })
})

admin.delete('/posts/:id', async (c) => {
  const id = c.req.param('id')
  await run(c.get('db'), 'DELETE FROM posts WHERE id = ?', id)
  await audit(c, 'post.deleted', { type: 'post', id })
  return c.json({ ok: true })
})

// ---- FAQ --------------------------------------------------------------------------------

function faqFields(body: Record<string, unknown>) {
  return {
    question: req(body.question, 'question', 'Question', { max: 200 }),
    answer: req(body.answer, 'answer', 'Answer', { max: 3000, multiline: true }),
    category: opt(body.category, 'category', 'Group', { max: 40 }) ?? 'General',
    sort: int(body.sort, 'sort', 'Order', 0, 9999, 100),
    published: bool(body.published, true) ? 1 : 0,
  }
}

admin.get('/faqs', async (c) => {
  const rows = await all(c.get('db'), 'SELECT * FROM faqs ORDER BY sort, created_at')
  return c.json({ faqs: rows.map(shape.faq) })
})

admin.post('/faqs', async (c) => {
  const f = faqFields(await readBody(c))
  const t = now()
  await run(
    c.get('db'),
    'INSERT INTO faqs (id, question, answer, category, sort, published, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    newId(),
    f.question,
    f.answer,
    f.category,
    f.sort,
    f.published,
    t,
    t,
  )
  return c.json({ ok: true }, 201)
})

admin.put('/faqs/:id', async (c) => {
  const f = faqFields(await readBody(c))
  await run(
    c.get('db'),
    'UPDATE faqs SET question = ?, answer = ?, category = ?, sort = ?, published = ?, updated_at = ? WHERE id = ?',
    f.question,
    f.answer,
    f.category,
    f.sort,
    f.published,
    now(),
    c.req.param('id'),
  )
  return c.json({ ok: true })
})

admin.delete('/faqs/:id', async (c) => {
  await run(c.get('db'), 'DELETE FROM faqs WHERE id = ?', c.req.param('id'))
  return c.json({ ok: true })
})

// ---- Reviews ----------------------------------------------------------------------------

admin.get('/reviews', async (c) => {
  const rows = await all(
    c.get('db'),
    "SELECT * FROM reviews ORDER BY status = 'pending' DESC, created_at DESC",
  )
  return c.json({ reviews: rows.map(shape.review) })
})

admin.patch('/reviews/:id', async (c) => {
  const db = c.get('db')
  const id = c.req.param('id')
  const r = await one<{
    status: string
    featured: number
    reply: string | null
    user_id: string | null
  }>(db, 'SELECT * FROM reviews WHERE id = ?', id)
  if (!r) throw notFound('Review')
  const body = await readBody(c)
  const status =
    body.status === undefined
      ? r.status
      : oneOf(body.status, 'status', ['pending', 'approved', 'hidden'] as const)
  await run(
    db,
    'UPDATE reviews SET status = ?, featured = ?, reply = ?, updated_at = ? WHERE id = ?',
    status,
    body.featured === undefined ? r.featured : bool(body.featured) ? 1 : 0,
    body.reply === undefined
      ? r.reply
      : opt(body.reply, 'reply', 'Reply', { max: 1000, multiline: true }),
    now(),
    id,
  )
  if (status === 'approved' && r.status !== 'approved' && r.user_id)
    await notify(db, [r.user_id], {
      kind: 'review',
      title: 'Your review is now on our website. Thank you!',
      link: '/reviews',
    })
  await audit(c, 'review.moderated', { type: 'review', id }, { status })
  return c.json({ ok: true })
})

admin.delete('/reviews/:id', async (c) => {
  await run(c.get('db'), 'DELETE FROM reviews WHERE id = ?', c.req.param('id'))
  await audit(c, 'review.deleted', { type: 'review', id: c.req.param('id') })
  return c.json({ ok: true })
})

// ---- Site settings ----------------------------------------------------------------------

admin.get('/settings', async (c) => c.json(await readSettings(c.get('db'))))

admin.put('/settings/:key', async (c) => {
  const key = oneOf(c.req.param('key'), 'key', ['contact', 'site', 'inquiry'] as const)
  const body = await readBody(c)
  let value: Record<string, unknown>
  if (key === 'contact') {
    value = {
      email: email(body.email, 'email', true) ?? '',
      phone: opt(body.phone, 'phone', 'Phone', { max: 40 }) ?? '',
      facebook: url(body.facebook, 'facebook', 'Facebook') ?? '',
      instagram: url(body.instagram, 'instagram', 'Instagram') ?? '',
      tiktok: url(body.tiktok, 'tiktok', 'TikTok') ?? '',
      address: opt(body.address, 'address', 'Address', { max: 200 }) ?? '',
      hours: opt(body.hours, 'hours', 'Hours', { max: 120 }) ?? '',
    }
  } else if (key === 'site') {
    value = {
      announcement: opt(body.announcement, 'announcement', 'Announcement', { max: 160 }) ?? '',
      inquiriesOpen: bool(body.inquiriesOpen, true),
      currency: (
        opt(body.currency, 'currency', 'Currency', { max: 3, min: 3 }) ?? 'PHP'
      ).toUpperCase(),
      aboutStory:
        opt(body.aboutStory, 'aboutStory', 'Our story', { max: 3000, multiline: true }) ?? '',
    }
  } else {
    value = {
      budgets: list(body.budgets, 'budgets', 'Budget choices', 10, 40),
      timelines: list(body.timelines, 'timelines', 'Timeline choices', 10, 40),
    }
  }
  await run(
    c.get('db'),
    'INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
    key,
    JSON.stringify(value),
    now(),
  )
  await audit(c, 'settings.updated', { type: 'settings', id: key })
  return c.json({ ok: true })
})

// ---- Team, invites and reset links ------------------------------------------------------

admin.get('/team', async (c) => {
  const db = c.get('db')
  const [team, invites] = await Promise.all([
    all(
      db,
      `SELECT id, name, email, username, role, status, title, bio, tone, show_on_site, site_order, created_at, last_seen_at,
             (SELECT COUNT(*) FROM tasks t WHERE t.assignee_id = users.id AND t.status != 'done') AS open_tasks
             FROM users WHERE role != 'client' ORDER BY CASE role WHEN 'superadmin' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END, name`,
    ),
    all(
      db,
      `SELECT i.id, i.role, i.email, i.note, i.created_at, i.expires_at, i.used_at, u.name AS created_by_name, p.name AS project_name
             FROM invites i JOIN users u ON u.id = i.created_by LEFT JOIN projects p ON p.id = i.project_id
             WHERE i.used_at IS NULL AND i.expires_at > ? ORDER BY i.created_at DESC`,
      now(),
    ),
  ])
  return c.json({
    team: team.map((u) => ({
      id: u.id,
      name: u.name,
      email: u.email,
      username: u.username,
      role: u.role,
      status: u.status,
      title: u.title,
      bio: u.bio,
      tone: u.tone,
      showOnSite: Boolean(u.show_on_site),
      siteOrder: u.site_order,
      openTasks: u.open_tasks,
      createdAt: u.created_at,
      lastSeenAt: u.last_seen_at,
    })),
    invites: invites.map((i) => ({
      id: i.id,
      role: i.role,
      email: i.email,
      note: i.note,
      project: i.project_name,
      createdBy: i.created_by_name,
      createdAt: i.created_at,
      expiresAt: i.expires_at,
    })),
  })
})

/** Edit how a team member shows on the About page. Roles change only in the superadmin area. */
admin.patch('/team/:id', async (c) => {
  const actor = c.get('user')!
  const db = c.get('db')
  const target = await one<User>(
    db,
    "SELECT * FROM users WHERE id = ? AND role != 'client'",
    c.req.param('id'),
  )
  if (!target) throw notFound('Team member')
  if (target.id !== actor.id && ROLE_RANK[target.role] >= ROLE_RANK[actor.role] && !isSuper(actor))
    throw forbidden('You can’t edit someone with the same or higher role.')
  const body = await readBody(c)
  await run(
    db,
    'UPDATE users SET title = ?, bio = ?, show_on_site = ?, site_order = ?, updated_at = ? WHERE id = ?',
    body.title === undefined ? target.title : opt(body.title, 'title', 'Job title', { max: 60 }),
    body.bio === undefined
      ? target.bio
      : opt(body.bio, 'bio', 'Bio', { max: 400, multiline: true }),
    body.showOnSite === undefined ? target.show_on_site : bool(body.showOnSite) ? 1 : 0,
    body.siteOrder === undefined
      ? target.site_order
      : int(body.siteOrder, 'siteOrder', 'Order', 0, 999),
    now(),
    target.id,
  )
  return c.json({ ok: true })
})

admin.post('/invites', async (c) => {
  const actor = c.get('user')!
  const db = c.get('db')
  const body = await readBody(c)
  const role = oneOf(body.role, 'role', ['admin', 'employee', 'client'] as const)
  if (role === 'admin' && !isSuper(actor)) throw forbidden('Only the superadmin can invite admins.')
  const projectId = typeof body.projectId === 'string' && body.projectId ? body.projectId : null
  if (projectId && !(await one(db, 'SELECT id FROM projects WHERE id = ?', projectId)))
    throw badRequest('That project doesn’t exist.', 'projectId')
  const days = int(body.days, 'days', 'Days', 1, 30, 7)
  const token = randomToken(24)
  const id = newId()
  const t = now()
  await run(
    db,
    'INSERT INTO invites (id, token_hash, role, email, project_id, note, created_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    id,
    await sha256(token),
    role,
    email(body.email, 'email', true),
    projectId,
    opt(body.note, 'note', 'Note', { max: 120 }),
    actor.id,
    t,
    t + days * 86_400_000,
  )
  await audit(c, 'invite.created', { type: 'invite', id }, { role })
  // The token is only ever shown here, once.
  return c.json({ id, token, path: `/register?invite=${token}` }, 201)
})

admin.delete('/invites/:id', async (c) => {
  await run(c.get('db'), 'DELETE FROM invites WHERE id = ? AND used_at IS NULL', c.req.param('id'))
  await audit(c, 'invite.cancelled', { type: 'invite', id: c.req.param('id') })
  return c.json({ ok: true })
})

/** A one-time link to set a new password. There's no email service, so the team sends it by hand. */
admin.post('/users/:id/reset-link', async (c) => {
  const actor = c.get('user')!
  const db = c.get('db')
  const target = await one<User>(db, 'SELECT * FROM users WHERE id = ?', c.req.param('id'))
  if (!target) throw notFound('Account')
  if (target.id === actor.id) throw badRequest('Change your own password from Settings.')
  if (!isSuper(actor) && ROLE_RANK[target.role] >= ROLE_RANK[actor.role])
    throw forbidden('Only the superadmin can reset this account.')
  const token = randomToken(24)
  const t = now()
  await run(
    db,
    'INSERT INTO password_resets (token_hash, user_id, created_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?)',
    await sha256(token),
    target.id,
    actor.id,
    t,
    t + 2 * 86_400_000,
  )
  await audit(c, 'auth.reset_link_created', { type: 'user', id: target.id })
  return c.json({ token, path: `/reset?token=${token}`, expiresAt: t + 2 * 86_400_000 }, 201)
})
