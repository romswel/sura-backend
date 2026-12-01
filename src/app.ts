import { Hono } from 'hono'
import type { AppEnv } from './types.ts'
import type { Db } from './lib/db.ts'
import { HttpError } from './lib/http.ts'
import { checkOrigin, loadSession } from './lib/session.ts'
import { auth } from './routes/auth.ts'
import { publicRoutes } from './routes/public.ts'
import { inquiries, notes } from './routes/inquiries.ts'
import { projects, tasks, people } from './routes/projects.ts'
import { chats, notifications, pulse } from './routes/chats.ts'
import { me, clients } from './routes/staff.ts'
import { admin } from './routes/admin.ts'
import { superadmin } from './routes/superadmin.ts'

/** Builds the API. `getDb` gives the database for one request (Supabase on Workers, PGlite in tests). */
export function createApp(getDb: (env: AppEnv['Bindings']) => Db) {
  const app = new Hono<AppEnv>()

  app.use('*', async (c, next) => {
    const db = getDb(c.env)
    c.set('db', db)
    try {
      await next()
    } finally {
      // On Workers each request opens its own connection; close it after the response.
      if (db.close) {
        const closing = db.close().catch(() => {})
        try {
          c.executionCtx.waitUntil(closing)
        } catch {
          /* Node: no execution context */
        }
      }
    }
    c.header('Cache-Control', 'no-store')
    c.header('X-Content-Type-Options', 'nosniff')
    c.header('Referrer-Policy', 'no-referrer')
    c.header('X-Frame-Options', 'DENY')
  })
  app.use('/api/*', checkOrigin)
  app.use('/api/*', loadSession)

  app.get('/api/health', (c) =>
    c.json({ ok: true, service: 'sura-api', vault: Boolean(c.env?.VAULT_KEY) }),
  )

  app.route('/api/auth', auth)
  app.route('/api/public', publicRoutes)
  app.route('/api/me', me)
  app.route('/api/inquiries', inquiries)
  app.route('/api/notes', notes)
  app.route('/api/projects', projects)
  app.route('/api/tasks', tasks)
  app.route('/api/people', people)
  app.route('/api/clients', clients)
  app.route('/api/chats', chats)
  app.route('/api/notifications', notifications)
  app.route('/api/pulse', pulse)
  app.route('/api/admin', admin)
  app.route('/api/super', superadmin)

  app.notFound((c) => c.json({ error: 'Not found.' }, 404))

  app.onError((err, c) => {
    if (err instanceof HttpError) {
      return c.json(
        { error: err.message, ...(err.field ? { field: err.field } : {}) },
        err.status as 400,
      )
    }
    // Never echo internals or request bodies to the browser or logs.
    console.error(
      `[api] ${c.req.method} ${new URL(c.req.url).pathname}:`,
      err instanceof Error ? err.message : err,
    )
    return c.json({ error: 'Something went wrong on our side. Please try again.' }, 500)
  })

  return app
}
