import test from 'node:test'
import assert from 'node:assert/strict'
import { setup } from './helpers.ts'

test('send, poll by rev, edit, react, delete, read', async () => {
  const { as } = await setup()
  const a = await as('employee', 'Ana')
  const b = await as('employee', 'Ben')
  const { id } = (await a.post('/api/chats', { userIds: [b.id] })).body
  assert.equal(
    (await a.post('/api/chats', { userIds: [b.id] })).body.id,
    id,
    'one direct chat per pair',
  )

  const first = await b.get(`/api/chats/${id}/messages`)
  const rev0 = first.body.rev
  const sent = await a.post(`/api/chats/${id}/messages`, {
    body: 'hello  there\nsecond line',
    clientKey: 'k1',
  })
  assert.equal(sent.status, 201)
  assert.equal(
    (await a.post(`/api/chats/${id}/messages`, { body: 'hello', clientKey: 'k1' })).body.id,
    sent.body.id,
    'retries do not double-send',
  )

  assert.equal((await b.get('/api/chats/unread')).body.unread, 1)
  const changes = await b.get(`/api/chats/${id}/messages?since=${rev0}`)
  assert.equal(changes.body.messages.length, 1)
  assert.equal(changes.body.messages[0].body, 'hello  there\nsecond line')
  const rev1 = changes.body.rev

  await b.post(`/api/chats/${id}/messages/${sent.body.id}/react`, { emoji: '👍' })
  assert.equal(
    (await b.post(`/api/chats/${id}/messages/${sent.body.id}/react`, { emoji: '💩' })).status,
    400,
  )
  assert.equal(
    (await b.patch(`/api/chats/${id}/messages/${sent.body.id}`, { body: 'not mine' })).status,
    403,
  )
  await a.patch(`/api/chats/${id}/messages/${sent.body.id}`, { body: 'hello (edited)' })
  const after = (await b.get(`/api/chats/${id}/messages?since=${rev1}`)).body.messages
  assert.equal(after.length, 1, 'one changed message, even after two changes')
  assert.equal(after[0].body, 'hello (edited)')
  assert.ok(after[0].editedAt)
  assert.deepEqual(
    after[0].reactions.map((r: any) => [r.emoji, r.count]),
    [['👍', 1]],
  )

  await b.post(`/api/chats/${id}/read`, { lastId: sent.body.id })
  assert.equal((await b.get('/api/chats/unread')).body.unread, 0)
  const reads = (await a.get(`/api/chats/${id}/messages`)).body.reads
  assert.ok(reads.some((r: any) => r.userId === b.id && r.lastReadId === sent.body.id))

  await a.del(`/api/chats/${id}/messages/${sent.body.id}`)
  const gone = (await b.get(`/api/chats/${id}/messages`)).body.messages.find(
    (m: any) => m.id === sent.body.id,
  )
  assert.equal(gone.deleted, true)
  assert.equal(gone.body, '')
})

test('team chats are staff only; clients get a support line', async () => {
  const { as } = await setup()
  const client = await as('client', 'Cara')
  const emp = await as('employee', 'Eli')
  const other = await as('client', 'Other')
  assert.equal((await client.post('/api/chats', { userIds: [emp.id] })).status, 403)
  assert.equal((await emp.post('/api/chats', { userIds: [client.id] })).status, 400)

  const { id } = (await client.post('/api/chats/support', {})).body
  assert.equal((await client.post('/api/chats/support', {})).body.id, id)
  await client.post(`/api/chats/${id}/messages`, { body: 'Do you do logos?' })
  const list = (await emp.get('/api/chats')).body.chats
  const row = list.find((c: any) => c.id === id)
  assert.equal(row.title, 'Cara')
  assert.equal(row.unread, 1)
  assert.equal((await client.get('/api/chats')).body.chats[0].title, 'Sura team')
  assert.equal((await other.get(`/api/chats/${id}`)).status, 404)
  assert.ok(
    (await emp.get('/api/notifications')).body.notifications.some((n: any) => n.kind === 'message'),
  )
})

test('groups: rename, add, leave', async () => {
  const { as } = await setup()
  const a = await as('admin', 'Ana')
  const b = await as('employee', 'Ben')
  const c = await as('employee', 'Cy')
  assert.equal((await a.post('/api/chats', { kind: 'group', userIds: [b.id] })).body.field, 'title')
  const { id } = (await a.post('/api/chats', { kind: 'group', title: 'Builders', userIds: [b.id] }))
    .body
  assert.equal((await c.get(`/api/chats/${id}`)).status, 404)
  await b.post(`/api/chats/${id}/members`, { userIds: [c.id] })
  assert.equal((await c.get(`/api/chats/${id}`)).status, 200)
  await c.patch(`/api/chats/${id}`, { title: 'Crew' })
  assert.equal((await a.get(`/api/chats/${id}`)).body.chat.title, 'Crew')
  await c.del(`/api/chats/${id}/members/me`)
  assert.equal((await c.get(`/api/chats/${id}`)).status, 404)
})

test('pulse gives one cheap number for each badge', async () => {
  const { as, browser } = await setup()
  assert.deepEqual((await browser().get('/api/pulse')).body, { signedIn: false })
  const client = await as('client')
  const admin = await as('admin')
  const { id } = (await admin.post('/api/projects', { name: 'Pulse', clientId: client.id })).body
  const chatId = (await client.get(`/api/projects/${id}`)).body.project.clientChannelId
  await admin.post(`/api/chats/${chatId}/messages`, { body: 'Welcome!' })
  const p = (await client.get('/api/pulse')).body
  assert.equal(p.chats, 1)
  assert.ok(p.notifications >= 1)
  await client.post('/api/notifications/read', {})
  assert.equal((await client.get('/api/pulse')).body.notifications, 0)
})
