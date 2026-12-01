// Supabase Postgres via postgres.js. Works on Cloudflare Workers (nodejs_compat) and in Node.
// Use Supabase's Transaction pooler connection string (port 6543); prepared statements are off for it.

import postgres from 'postgres'
import { makeDb, type Db, type Row } from '../lib/db.ts'

export function openPostgres(url: string, opts: { max?: number } = {}): Db {
  const sql = postgres(url, {
    max: opts.max ?? 1,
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

  // One query at a time per Db. Through Supabase's transaction pooler, a query without
  // parameters that waits behind another query on the same connection never returns
  // (found 2026-12-01; queries with parameters were fine). Running them one after another
  // avoids it. On Workers each request has its own Db, so this only orders one request's queries.
  let chain: Promise<unknown> = Promise.resolve()
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = chain.then(fn, fn)
    chain = next.catch(() => {})
    return next
  }

  type Exec = (q: string, v: unknown[]) => Promise<{ rows: Row[]; count: number }>
  const exec =
    (runner: { unsafe: (q: string, v?: never[]) => Promise<unknown> }): Exec =>
    async (q, v) => {
      const res = (await runner.unsafe(q, v as never[])) as unknown as Row[] & { count: number }
      return { rows: [...res], count: res.count ?? 0 }
    }
  const direct = exec(sql)
  return makeDb(
    {
      query: (q, v) => serial(() => direct(q, v)),
      transaction: (work) =>
        serial(async () => {
          await sql.begin(async (tx) => work(exec(tx as never)))
        }),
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
