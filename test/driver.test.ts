// Runs the API through postgres.js, the driver production uses on Cloudflare, against PGlite
// served over a real TCP socket. The other tests call PGlite directly, which hides driver
// differences (two live bugs on 2026-12-01 were exactly that). Keep the flow here broad.

import test from 'node:test'
import assert from 'node:assert/strict'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { createApp } from '../src/app.ts'
import { openPostgres, execPostgres } from '../src/db/postgres.ts'
import { migrate } from '../src/db/migrate.ts'
import { MIGRATIONS } from '../src/db/local.ts'
import { hashPassword } from '../src/lib/crypto.ts'
import { newId, run } from '../src/lib/db.ts'

const PASSWORD = 'driver-test-pass-1'

test('the API works through postgres.js (the production driver)', async () => {
  const pg = await PGlite.create()
  const port = 15432 + Math.floor(Math.random() * 1000)
  const server = new PGLiteSocketServer({ db: pg, port, host: '127.0.0.1' })
  await server.start()
  const url = `postgres://postgres@127.0.0.1:${port}/postgres`
  const setupDb = { ...openPostgres(url), close: undefined }
  try {
    await migrate(setupDb, (sql) => execPostgres(url, sql), MIGRATIONS)
    // A fresh connection per request, closed afterwards, exactly like the Worker.
    const app = createApp(() => openPostgres(url))
    const env = { VAULT_KEY: 'driver-vault', SETUP_TOKEN: '' }
    const browser = () => {
      let cookie = ''
      return async (method: string, path: string, body?: unknown) => {
        const res = await app.fetch(
          new Request(`http://localhost${path}`, {
            method,
            headers: { 'content-type': 'application/json', origin: 'http://localhost', cookie },
            body: body === undefined ? undefined : JSON.stringify(body),
          }),
          env,
        )
        const set = res.headers.get('set-cookie')
        if (set) cookie = set.split(';')[0]!
        const json = (await res.json()) as any
        assert.ok(res.status < 400, `${method} ${path} -> ${res.status} ${JSON.stringify(json)}`)
        return json
      }
    }

    const hash = await hashPassword(PASSWORD)
    const staff = [newId(), newId()]
    for (const [i, id] of staff.entries())
      await run(
        setupDb,
        "INSERT INTO users (id, email, name, role, password_hash, created_at, updated_at) VALUES (?, ?, ?, 'admin', ?, ?, ?)",
        id,
        `staff${i}@example.test`,
        `Staff ${i}`,
        hash,
        Date.now(),
        Date.now(),
      )
    const admin = browser()
    await admin('POST', '/api/auth/login', { login: 'staff0@example.test', password: PASSWORD })
    const client = browser()
    await client('POST', '/api/auth/register', {
      name: 'Driver Client',
      email: 'client@example.test',
      password: PASSWORD,
    })

    // Public reads (parameterless queries, several at once).
    assert.ok((await client('GET', '/api/public/home')).templates.length > 0)
    // Inquiry + its chat: GET /chats/:id uses list parameters (the jsonb bug).
    const { inquiry } = await client('POST', '/api/inquiries', {
      businessName: 'Driver Shop',
      details: 'Testing the production driver path.',
    })
    const chat = await client('GET', `/api/chats/${inquiry.conversationId}`)
    assert.ok(chat.people.some((p: any) => p.name === 'Driver Client'))
    const sent = await client('POST', `/api/chats/${inquiry.conversationId}/messages`, {
      body: 'hello',
      clientKey: 'k1',
    })
    await admin('POST', `/api/chats/${inquiry.conversationId}/messages/${sent.id}/react`, {
      emoji: '👍',
    })
    const msgs = await client('GET', `/api/chats/${inquiry.conversationId}/messages`)
    assert.equal(msgs.messages.find((m: any) => m.id === sent.id).reactions[0].count, 1)
    // Support chat, team group chat (list of user ids), notifications read by id.
    const support = await client('POST', '/api/chats/support')
    await client('GET', `/api/chats/${support.id}`)
    const group = await admin('POST', '/api/chats', {
      kind: 'group',
      title: 'Crew',
      userIds: [staff[1]],
    })
    await admin('POST', `/api/chats/${group.id}/members`, { userIds: [staff[1]] })
    assert.ok((await admin('GET', '/api/chats')).chats.length >= 3)
    const notes = (await admin('GET', '/api/notifications')).notifications
    assert.ok(notes.length > 0)
    await admin('POST', '/api/notifications/read', { ids: notes.map((n: any) => n.id) })
    // Transaction path: convert to a project (batch inserts), then the whole project bundle.
    const { projectId } = await admin('POST', `/api/inquiries/${inquiry.id}/convert`, {})
    await admin('POST', `/api/projects/${projectId}/tasks`, { title: 'Through the driver' })
    const p = await client('GET', `/api/projects/${projectId}`)
    assert.equal(p.milestones.length, 5)
    await admin('GET', '/api/me/home')
    await client('GET', '/api/me/home')
    await client('GET', '/api/pulse')
  } finally {
    await server.stop()
    await pg.close()
  }
})
