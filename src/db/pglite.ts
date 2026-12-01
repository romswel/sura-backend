// Real Postgres running inside Node (WebAssembly), for tests and offline practice.
// Data lives in .data/pglite unless you pass "memory://".

import { PGlite, types } from '@electric-sql/pglite'
import { makeDb, type Db, type Row } from '../lib/db.ts'

export async function openPglite(
  dataDir = 'memory://',
): Promise<Db & { exec(sql: string): Promise<void> }> {
  const pg = await PGlite.create(dataDir, {
    parsers: { [types.INT8]: (v: string) => Number(v), [types.NUMERIC]: (v: string) => Number(v) },
  })
  const query = async (q: string, v: unknown[]) => {
    const res = await pg.query<Row>(q, v as never[])
    return { rows: res.rows, count: res.affectedRows ?? res.rows.length }
  }
  const db = makeDb({
    query,
    transaction: async (work) => {
      await pg.transaction(async (tx) => {
        await work(async (q, v) => {
          const res = await tx.query<Row>(q, v as never[])
          return { rows: res.rows, count: res.affectedRows ?? res.rows.length }
        })
      })
    },
  })
  return Object.assign(db, { exec: async (text: string) => void (await pg.exec(text)) })
}
