import { Hono } from 'hono'
import type { AppEnv } from '../types.ts'
import { all, one, run, now, newId, parseJson } from '../lib/db.ts'
import { readBody, notFound } from '../lib/http.ts'
import { email, req, opt } from '../lib/validate.ts'
import { limit, notify, staffIds } from '../lib/guard.ts'
import * as shape from '../lib/shape.ts'

// Everything here is readable without an account.
export const publicRoutes = new Hono<AppEnv>()

export async function readSettings(db: AppEnv['Variables']['db']) {
  const rows = await all<{ key: string; value: string }>(db, 'SELECT key, value FROM settings')
  const map = Object.fromEntries(
    rows.map((r) => [r.key, parseJson<Record<string, unknown>>(r.value, {})]),
  )
  return {
    contact: (map.contact ?? {}) as Record<string, string>,
    site: (map.site ?? {}) as Record<string, unknown>,
    inquiry: (map.inquiry ?? { budgets: [], timelines: [] }) as {
      budgets: string[]
      timelines: string[]
    },
  }
}

const teamQuery = `SELECT id, name, title, bio, tone FROM users
  WHERE show_on_site = 1 AND status = 'active' AND role != 'client' ORDER BY site_order, created_at`

publicRoutes.get('/site', async (c) => c.json(await readSettings(c.get('db'))))

publicRoutes.get('/home', async (c) => {
  const db = c.get('db')
  const [settings, templates, posts, testimonials, team, stats] = await Promise.all([
    readSettings(db),
    all(
      db,
      "SELECT * FROM templates WHERE status = 'published' ORDER BY featured DESC, sort, name LIMIT 6",
    ),
    all(
      db,
      "SELECT * FROM posts WHERE status = 'published' ORDER BY pinned DESC, published_at DESC LIMIT 3",
    ),
    all(
      db,
      "SELECT * FROM reviews WHERE status = 'approved' AND featured = 1 ORDER BY created_at DESC LIMIT 6",
    ),
    all(db, teamQuery),
    one<{ templates: number; categories: number }>(
      db,
      "SELECT COUNT(*) AS templates, COUNT(DISTINCT category) AS categories FROM templates WHERE status = 'published'",
    ),
  ])
  return c.json({
    settings,
    templates: templates.map(shape.template),
    posts: posts.map((p) => shape.post(p, false)),
    testimonials: testimonials.map(shape.review),
    team: team.map(shape.teamMember),
    stats,
  })
})

publicRoutes.get('/templates', async (c) => {
  const db = c.get('db')
  const rows = await all(
    db,
    "SELECT * FROM templates WHERE status = 'published' ORDER BY featured DESC, sort, name",
  )
  const user = c.get('user')
  const saved = user
    ? (
        await all<{ template_id: string }>(
          db,
          'SELECT template_id FROM template_saves WHERE user_id = ?',
          user.id,
        )
      ).map((r) => r.template_id)
    : []
  return c.json({ templates: rows.map(shape.template), saved })
})

publicRoutes.get('/templates/:slug', async (c) => {
  const db = c.get('db')
  const row = await one(
    db,
    "SELECT * FROM templates WHERE slug = ? AND status = 'published'",
    c.req.param('slug'),
  )
  if (!row) throw notFound('Template')
  const related = await all(
    db,
    "SELECT * FROM templates WHERE status = 'published' AND id != ? AND (category = ? OR layout = ?) ORDER BY featured DESC, sort LIMIT 3",
    row.id,
    row.category,
    row.layout,
  )
  const user = c.get('user')
  const saved = user
    ? Boolean(
        await one(
          db,
          'SELECT 1 FROM template_saves WHERE user_id = ? AND template_id = ?',
          user.id,
          row.id,
        ),
      )
    : false
  return c.json({ template: shape.template(row), related: related.map(shape.template), saved })
})

publicRoutes.get('/faqs', async (c) => {
  const rows = await all(
    c.get('db'),
    'SELECT * FROM faqs WHERE published = 1 ORDER BY sort, created_at',
  )
  return c.json({ faqs: rows.map(shape.faq) })
})

publicRoutes.get('/reviews', async (c) => {
  const db = c.get('db')
  const rows = await all(
    db,
    "SELECT * FROM reviews WHERE status = 'approved' ORDER BY featured DESC, created_at DESC",
  )
  const reviews = rows.map(shape.review)
  const average = reviews.length
    ? reviews.reduce((s, r) => s + Number(r.rating), 0) / reviews.length
    : null
  return c.json({ reviews, average, count: reviews.length })
})

publicRoutes.get('/team', async (c) => {
  const db = c.get('db')
  const [team, settings] = await Promise.all([all(db, teamQuery), readSettings(db)])
  return c.json({ team: team.map(shape.teamMember), story: settings.site.aboutStory ?? '' })
})

publicRoutes.get('/posts', async (c) => {
  const kind = c.req.query('kind')
  const rows = await all(
    c.get('db'),
    `SELECT p.*, u.name AS author_name FROM posts p LEFT JOIN users u ON u.id = p.author_id
     WHERE p.status = 'published' AND (?1::text IS NULL OR p.kind = ?1::text)
     ORDER BY p.pinned DESC, p.published_at DESC LIMIT 100`,
    kind && ['update', 'announcement', 'news'].includes(kind) ? kind : null,
  )
  return c.json({ posts: rows.map((p) => shape.post(p)) })
})

publicRoutes.get('/posts/:slug', async (c) => {
  const row = await one(
    c.get('db'),
    `SELECT p.*, u.name AS author_name FROM posts p LEFT JOIN users u ON u.id = p.author_id
     WHERE p.slug = ? AND p.status = 'published'`,
    c.req.param('slug'),
  )
  if (!row) throw notFound('Post')
  return c.json({ post: shape.post(row) })
})

/** A quick question from someone without an account. Lands in the team's inquiry inbox. */
publicRoutes.post('/question', async (c) => {
  const body = await readBody(c)
  // Bots fill every field; people never see this one.
  if (typeof body.website === 'string' && body.website) return c.json({ ok: true }, 201)
  await limit(c, 'question', 4, 60 * 60_000)
  const db = c.get('db')
  const settings = await readSettings(db)
  if (settings.site.inquiriesOpen === false)
    return c.json(
      { error: 'We’re not taking new questions right now. Please check back soon.' },
      503,
    )

  const name = req(body.name, 'name', 'Name', { max: 80, min: 2 })
  const mail = email(body.email) as string
  const phone = opt(body.phone, 'phone', 'Phone', { max: 40 })
  const message = req(body.message, 'message', 'Message', { max: 2000, min: 5, multiline: true })
  const id = newId()
  const ref = `SR-${newId(5).toUpperCase()}`
  const t = now()
  await run(
    db,
    `INSERT INTO inquiries (id, ref, source, name, email, phone, details, created_at, updated_at)
     VALUES (?, ?, 'question', ?, ?, ?, ?, ?, ?)`,
    id,
    ref,
    name,
    mail,
    phone,
    message,
    t,
    t,
  )
  await notify(db, await staffIds(db), {
    kind: 'inquiry',
    title: `New question from ${name}`,
    body: message.slice(0, 140),
    link: `/app/inquiries/${id}`,
  })
  return c.json({ ok: true, ref }, 201)
})
