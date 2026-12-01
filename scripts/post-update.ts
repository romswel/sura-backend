// Publish (or update) a post on the website's Updates page from a JSON file.
//   npm run post-update -- updates/2026-12-01-v1.0.json         dry run: shows what would happen
//   npm run post-update -- updates/2026-12-01-v1.0.json --yes   writes it (LIVE if DATABASE_URL is set)
// Same slug = the existing post is updated, so it's safe to run again after fixing a typo.
// File fields: slug, kind (update | announcement | news), version, title, summary, body, pinned.

import { readFileSync } from 'node:fs'
import { openLocal } from '../src/db/local.ts'
import { one, run, newId } from '../src/lib/db.ts'

const file = process.argv.find((a) => a.endsWith('.json'))
const write = process.argv.includes('--yes')
if (!file) throw new Error('Give the post file, e.g. npm run post-update -- updates/my-post.json')
const p = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
for (const k of ['slug', 'title', 'body'])
  if (typeof p[k] !== 'string' || !p[k]) throw new Error(`"${k}" is missing`)
const kind = ['update', 'announcement', 'news'].includes(String(p.kind)) ? String(p.kind) : 'update'

const { db, where } = await openLocal({ migrateNow: false })
const existing = await one<{ id: string; published_at: number | null }>(
  db,
  'SELECT id, published_at FROM posts WHERE slug = ?',
  p.slug,
)
console.log(`Database: ${where}`)
console.log(
  `${existing ? 'Update' : 'New'} post "${p.title}" (${kind}${p.version ? `, v${p.version}` : ''}), /updates/${p.slug}`,
)
if (!write) {
  console.log('Dry run. Add --yes to publish.')
  process.exit(0)
}
const t = Date.now()
if (existing)
  await run(
    db,
    `UPDATE posts SET kind = ?, title = ?, summary = ?, body = ?, version = ?, pinned = ?, status = 'published',
       published_at = ?, updated_at = ? WHERE id = ?`,
    kind,
    p.title,
    p.summary ?? '',
    p.body,
    p.version ?? null,
    p.pinned ? 1 : 0,
    existing.published_at ?? t,
    t,
    existing.id,
  )
else
  await run(
    db,
    `INSERT INTO posts (id, slug, kind, title, summary, body, version, pinned, status, published_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'published', ?, ?, ?)`,
    newId(),
    p.slug,
    kind,
    p.title,
    p.summary ?? '',
    p.body,
    p.version ?? null,
    p.pinned ? 1 : 0,
    t,
    t,
    t,
  )
console.log('Published.')
process.exit(0)
