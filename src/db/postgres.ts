// Supabase Postgres via postgres.js. Works on Cloudflare Workers (nodejs_compat) and in Node.
// Use Supabase's Transaction pooler connection string (port 6543); prepared statements are off for it.

import postgres from 'postgres'
import { makeDb, type Db, type Row } from '../lib/db.ts'

export function openPostgres(url: string, opts: { max?: number } = {}): Db {
  const sql = postgres(url, {
    max: opts.max ?? 3,
    prepare: false,
    fetch_types: false,
    idle_timeout: 20,
    connect_timeout: 10,
    connection: { application_name: 'sura-api' },
    // COUNT(*), SUM() and BIGINT come back as numbers, not strings. Our values stay far below 2^53.
    types: {
      bigint: {
        to: 20,
        from: [20, 1700],
        serialize: (x: unknown) => String(x),
        parse: (x: string) => Number(x),
      },
    },
  })
  type Exec = (q: string, v: unknown[]) => Promise<{ rows: Row[]; count: number }>
  const exec =
    (runner: { unsafe: (q: string, v?: never[]) => Promise<unknown> }): Exec =>
    async (q, v) => {
      const res = (await runner.unsafe(q, v as never[])) as unknown as Row[] & { count: number }
      return { rows: [...res], count: res.count ?? 0 }
    }
  return makeDb(
    {
      query: exec(sql),
      transaction: async (work) => {
        await sql.begin(async (tx) => work(exec(tx as never)))
      },
    },
    () => sql.end({ timeout: 5 }),
  )
}

/** Run a whole .sql file (many statements). Used by the migration script. */
export async function execPostgres(url: string, text: string) {
  const sql = postgres(url, { max: 1, prepare: false, onnotice: () => {} })
  try {
    await sql.unsafe(text)
  } finally {
    await sql.end({ timeout: 5 })
  }
}
