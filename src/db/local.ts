// Opens the database for Node scripts and the local server:
// DATABASE_URL set → that Postgres (e.g. Supabase). Not set → PGlite practice DB in .data/pglite.

import { mkdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { openPostgres, execPostgres } from './postgres.ts'
import { openPglite } from './pglite.ts'
import { migrate } from './migrate.ts'

export const ROOT = fileURLToPath(new URL('../../', import.meta.url))
export const MIGRATIONS = `${ROOT}migrations`

export async function openLocal({ migrateNow = true } = {}) {
  const url = process.env.DATABASE_URL
  if (url) {
    // One shared pool for the whole process, so no per-request close().
    const db = { ...openPostgres(url, { max: 5 }), close: undefined }
    const exec = (sql: string) => execPostgres(url, sql)
    const applied = migrateNow ? await migrate(db, exec, MIGRATIONS) : []
    return { db, exec, applied, where: `Postgres at ${new URL(url).hostname}` }
  }
  mkdirSync(`${ROOT}.data`, { recursive: true })
  const db = await openPglite(process.env.PGLITE_DIR ?? `${ROOT}.data/pglite`)
  const applied = migrateNow ? await migrate(db, db.exec, MIGRATIONS) : []
  return {
    db,
    exec: db.exec,
    applied,
    where:
      process.env.PGLITE_DIR === 'memory://'
        ? 'in-memory practice database'
        : 'local practice database (.data/pglite)',
  }
}
