// The database layer every route uses. Production: Supabase Postgres through postgres.js
// (src/db/postgres.ts). Local practice DB and tests: PGlite (src/db/pglite.ts). Same SQL for both.
//
// Write SQL with `?` (in order) or `?1`, `?2`… (numbered, can repeat). They become $1, $2… for
// Postgres. Don't mix the two styles in one query. Cast a value when Postgres can't guess its type
// (`?1::text IS NULL`). Lists: `id IN ${IN_LIST}` with JSON.stringify(list) (see IN_LIST below).

export type Row = Record<string, unknown>

export interface DbStatement {
  bind(...values: unknown[]): DbStatement
  first<T = Row>(): Promise<T | null>
  all<T = Row>(): Promise<{ results: T[] }>
  run(): Promise<{ meta: { changes: number } }>
}

export interface Db {
  prepare(sql: string): DbStatement
  /** Runs all statements in one transaction. */
  batch(statements: DbStatement[]): Promise<unknown[]>
  /** Called after each request. Closes the connection on Workers; no-op locally. */
  close?(): Promise<void>
}

/** What an adapter must provide; Statement does the rest. */
export interface Runner {
  query(sql: string, values: unknown[]): Promise<{ rows: Row[]; count: number }>
  transaction(work: (q: Runner['query']) => Promise<void>): Promise<void>
}

export function toPg(sql: string) {
  let i = 0
  return sql.replace(/\?(\d+)?/g, (_, n: string | undefined) => `$${n ?? ++i}`)
}

export class Statement implements DbStatement {
  readonly runner: Runner
  readonly sql: string
  readonly values: unknown[]
  constructor(runner: Runner, sql: string, values: unknown[] = []) {
    this.runner = runner
    this.sql = sql
    this.values = values
  }
  bind(...values: unknown[]) {
    return new Statement(this.runner, this.sql, values)
  }
  async first<T>() {
    const { rows } = await this.runner.query(this.sql, this.values)
    return (rows[0] as T) ?? null
  }
  async all<T>() {
    const { rows } = await this.runner.query(this.sql, this.values)
    return { results: rows as T[] }
  }
  async run() {
    const { count } = await this.runner.query(this.sql, this.values)
    return { meta: { changes: count } }
  }
}

export function makeDb(runner: Runner, close?: () => Promise<void>): Db {
  return {
    prepare: (sql) => new Statement(runner, toPg(sql)),
    async batch(statements) {
      await runner.transaction(async (q) => {
        for (const s of statements as Statement[]) await q(s.sql, s.values)
      })
      return []
    },
    close,
  }
}

const clean = (values: unknown[]) =>
  values.map((v) => (v === undefined ? null : typeof v === 'boolean' ? (v ? 1 : 0) : v))

export const stmt = (db: Db, sql: string, ...values: unknown[]) =>
  db.prepare(sql).bind(...clean(values))

export const one = <T = Row>(db: Db, sql: string, ...values: unknown[]) =>
  stmt(db, sql, ...values).first<T>()

export const all = async <T = Row>(db: Db, sql: string, ...values: unknown[]) =>
  (await stmt(db, sql, ...values).all<T>()).results

export const run = (db: Db, sql: string, ...values: unknown[]) => stmt(db, sql, ...values).run()

export const now = () => Date.now()

/**
 * SQL for "is in this JS list": pass JSON.stringify(list) as the value.
 * The value is sent as text and turned into JSON inside SQL. Never cast a parameter straight to
 * jsonb: postgres.js then JSON-encodes the already-encoded string and Postgres sees a scalar
 * ("cannot extract elements from a scalar", live bug 2026-12-01).
 */
export const IN_LIST = '(SELECT jsonb_array_elements_text(CAST(? AS text)::jsonb))'
export const IN_IDS = '(SELECT jsonb_array_elements_text(CAST(? AS text)::jsonb)::bigint)'

const ALPHABET = '0123456789abcdefghjkmnpqrstvwxyz'

/** Short random id, e.g. "k3v9q2m8x1c7d4fa". 80 bits of randomness. */
export function newId(length = 16) {
  const bytes = crypto.getRandomValues(new Uint8Array(length))
  let out = ''
  for (const b of bytes) out += ALPHABET[b & 31]
  return out
}

export function parseJson<T>(value: unknown, fallback: T): T {
  if (typeof value !== 'string' || !value) return fallback
  try {
    return JSON.parse(value) as T
  } catch {
    return fallback
  }
}
