// Local API: Node's http server. Uses Supabase when DATABASE_URL is set in .env, otherwise the
// local practice database (PGlite in .data/pglite). Production runs src/worker.ts on Cloudflare.

import { createServer } from 'node:http'
import { createApp } from '../app.ts'
import { openLocal } from '../db/local.ts'

const { db, applied, where } = await openLocal()
if (applied.length) console.log(`Applied migrations: ${applied.join(', ')}`)

const env = {
  SETUP_TOKEN: process.env.SETUP_TOKEN,
  VAULT_KEY: process.env.VAULT_KEY,
  APP_ORIGINS: process.env.APP_ORIGINS,
}
const app = createApp(() => db)
const host = process.env.HOST ?? '127.0.0.1'
const port = Number(process.env.PORT ?? 8787)

const server = createServer(async (req, res) => {
  try {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk as Buffer)
    const headers = new Headers()
    for (const [k, v] of Object.entries(req.headers)) {
      if (Array.isArray(v)) v.forEach((x) => headers.append(k, x))
      else if (v !== undefined) headers.set(k, v)
    }
    const response = await app.fetch(
      new Request(`http://${req.headers.host ?? `${host}:${port}`}${req.url}`, {
        method: req.method,
        headers,
        body:
          req.method === 'GET' || req.method === 'HEAD' || !chunks.length
            ? undefined
            : Buffer.concat(chunks),
      }),
      env,
    )
    res.statusCode = response.status
    response.headers.forEach((value, key) => key !== 'set-cookie' && res.setHeader(key, value))
    const cookies = response.headers.getSetCookie()
    if (cookies.length) res.setHeader('set-cookie', cookies)
    res.end(Buffer.from(await response.arrayBuffer()))
  } catch (err) {
    console.error(err)
    res.statusCode = 500
    res.end('{"error":"Local server error"}')
  }
})

server.listen(port, host, () => {
  console.log(`Sura API on http://${host}:${port}/api/health  (database: ${where})`)
  if (!env.VAULT_KEY)
    console.log('Note: VAULT_KEY is empty, so the credentials vault is off. See .env.example.')
})

for (const signal of ['SIGINT', 'SIGTERM'] as const)
  process.on(signal, () => server.close(() => process.exit(0)))
