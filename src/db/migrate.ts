// Applies migrations/*.sql in name order, once each, and remembers them in `_migrations`.
// Node only (reads files). Same runner for the live Supabase database and local PGlite.

import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Db } from '../lib/db.ts'
import { all } from '../lib/db.ts'

export async function migrate(db: Db, exec: (sql: string) => Promise<void>, dir: string) {
  await exec(
    'CREATE TABLE IF NOT EXISTS _migrations (name TEXT PRIMARY KEY, applied_at BIGINT NOT NULL); ALTER TABLE _migrations ENABLE ROW LEVEL SECURITY;',
  )
  const done = new Set(
    (await all<{ name: string }>(db, 'SELECT name FROM _migrations')).map((r) => r.name),
  )
  const applied: string[] = []
  for (const file of readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .sort()) {
    if (done.has(file)) continue
    const text = readFileSync(join(dir, file), 'utf8')
    try {
      await exec(
        `BEGIN;\n${text}\n;INSERT INTO _migrations (name, applied_at) VALUES ('${file.replace(/'/g, "''")}', ${Date.now()});\nCOMMIT;`,
      )
    } catch (err) {
      await exec('ROLLBACK;').catch(() => {})
      throw new Error(`Migration ${file} failed: ${(err as Error).message}`)
    }
    applied.push(file)
  }
  return applied
}

export async function migrationStatus(db: Db, dir: string) {
  const done = new Set(
    (await all<{ name: string }>(db, 'SELECT name FROM _migrations').catch(() => [])).map(
      (r) => r.name,
    ),
  )
  return readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .sort()
    .map((f) => ({ name: f, applied: done.has(f) }))
}
