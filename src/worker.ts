// Cloudflare Workers entry. Each request opens a short Postgres connection to Supabase
// (through Hyperdrive when that binding exists) and closes it after the response.
import { createApp } from './app.ts'
import { openPostgres } from './db/postgres.ts'
import type { Env } from './types.ts'

function connectionString(env: Env) {
  const url = env.HYPERDRIVE?.connectionString ?? env.DATABASE_URL
  if (!url) throw new Error('DATABASE_URL is not set on the Worker.')
  return url
}

const app = createApp((env) => openPostgres(connectionString(env), { max: 2 }))

export default app
