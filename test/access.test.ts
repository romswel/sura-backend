import test from 'node:test'
import assert from 'node:assert/strict'
import { setup, sampleInquiry } from './helpers.ts'
import { one } from '../src/lib/db.ts'

test('role walls: client < employee < admin < superadmin', async () => {
  const { as, browser } = await setup()
  const anon = browser()
  const client = await as('client')
  const employee = await as('employee')
  const admin = await as('admin')
  const sup = await as('superadmin')

  assert.equal((await anon.get('/api/projects')).status, 401)
  for (const path of ['/api/clients', '/api/people', '/api/tasks/mine']) {
    assert.equal((await client.get(path)).status, 403, path)
    assert.equal((await employee.get(path)).status, 200, path)
  }
  for (const path of ['/api/admin/templates', '/api/admin/team']) {
    assert.equal((await employee.get(path)).status, 403, path)
    assert.equal((await admin.get(path)).status, 200, path)
  }
  assert.equal((await admin.get('/api/super/stats')).status, 403)
  assert.equal((await sup.get('/api/super/stats')).status, 200)
  assert.equal((await client.post('/api/projects', { name: 'Sneaky' })).status, 403)
})

test('clients only see their own inquiries and projects', async () => {
  const { as } = await setup()
  const a = await as('client', 'Alpha')
  const b = await as('client', 'Bravo')
  const admin = await as('admin')
  const inq = (await a.post('/api/inquiries', sampleInquiry)).body.inquiry
  assert.equal((await b.get(`/api/inquiries/${inq.id}`)).status, 404)
  assert.equal((await b.get('/api/inquiries')).body.inquiries.length, 0)
  assert.equal((await b.get(`/api/chats/${inq.conversationId}/messages`)).status, 404)
  assert.equal(
    (await b.post(`/api/chats/${inq.conversationId}/messages`, { body: 'hi' })).status,
    404,
  )

  const { projectId } = (await admin.post(`/api/inquiries/${inq.id}/convert`, {})).body
  assert.equal((await a.get(`/api/projects/${projectId}`)).status, 200)
  assert.equal((await b.get(`/api/projects/${projectId}`)).status, 404)
  assert.equal((await b.get('/api/projects')).body.projects.length, 0)
})

test('employees see only projects they were added to; admins see all', async () => {
  const { as } = await setup()
  const admin = await as('admin')
  const onIt = await as('employee', 'On It')
  const notOnIt = await as('employee', 'Not On It')
  const { id } = (await admin.post('/api/projects', { name: 'Internal site' })).body
  assert.equal((await notOnIt.get(`/api/projects/${id}`)).status, 404)
  assert.equal(
    (await admin.post(`/api/projects/${id}/members`, { userId: onIt.id, role: 'member' })).status,
    201,
  )
  assert.equal((await onIt.get(`/api/projects/${id}`)).status, 200)
  assert.equal((await notOnIt.get('/api/projects')).body.projects.length, 0)
  // A member who isn't the lead can't add people.
  assert.equal((await onIt.post(`/api/projects/${id}/members`, { userId: notOnIt.id })).status, 403)
  // Tasks can only go to people on the project.
  assert.equal(
    (await onIt.post(`/api/projects/${id}/tasks`, { title: 'x', assigneeId: notOnIt.id })).body
      .field,
    'assigneeId',
  )
})

test('clients never get team-only data from a project', async () => {
  const { as } = await setup()
  const admin = await as('admin')
  const client = await as('client', 'Client')
  const { id } = (await admin.post('/api/projects', { name: 'Shop', clientId: client.id })).body
  await admin.post(`/api/projects/${id}/tasks`, { title: 'Secret team task' })
  await admin.post(`/api/projects/${id}/links`, {
    title: 'Team doc',
    url: 'https://example.test/team',
    visibility: 'team',
  })
  await admin.post(`/api/projects/${id}/links`, {
    title: 'Shared doc',
    url: 'https://example.test/shared',
    visibility: 'client',
  })
  await admin.post(`/api/projects/${id}/vault`, {
    label: 'Hosting',
    username: 'root',
    secret: 's3cret',
    visibility: 'team',
  })
  await admin.post(`/api/projects/${id}/quotes`, {
    title: 'Draft quote',
    items: [{ label: 'Site', qty: 1, amount: 100 }],
  })

  const view = (await client.get(`/api/projects/${id}`)).body
  assert.equal(view.viewer.staff, false)
  assert.equal(view.tasks.length, 0)
  assert.equal(view.project.teamChannelId, null)
  assert.deepEqual(
    view.links.map((l: any) => l.title),
    ['Shared doc'],
  )
  assert.equal(view.vault.length, 0)
  assert.equal(view.quotes.length, 0, 'drafts are hidden')
  const team = view.members.filter((m: any) => m.projectRole !== 'client')
  assert.ok(team.length && team.every((m: any) => m.email === null), 'no team emails for clients')
  assert.ok(view.members.find((m: any) => m.id === client.id).email, 'own email is fine')
  const full = (await admin.get(`/api/projects/${id}`)).body
  assert.equal(full.tasks.length, 1)
  assert.equal((await client.get(`/api/chats/${full.project.teamChannelId}/messages`)).status, 404)
  assert.equal((await client.post(`/api/projects/${id}/tasks`, { title: 'x' })).status, 404)
  assert.equal((await client.get(`/api/notes?type=project&id=${id}`)).status, 403)
  // Clients can only touch their own design notes.
  await client.patch(`/api/projects/${id}`, {
    status: 'launched',
    name: 'Hacked',
    design: { clientNotes: 'Blue please', notes: 'x' },
  })
  const after = (await admin.get(`/api/projects/${id}`)).body.project
  assert.equal(after.status, 'planning')
  assert.equal(after.name, 'Shop')
  assert.equal(after.design.clientNotes, 'Blue please')
})

test('vault secrets are encrypted at rest and every reveal is audited', async () => {
  const { as, db } = await setup()
  const admin = await as('admin')
  const client = await as('client')
  const sup = await as('superadmin')
  const { id } = (await admin.post('/api/projects', { name: 'Vault test', clientId: client.id }))
    .body
  const shared = (
    await admin.post(`/api/projects/${id}/vault`, {
      label: 'Domain',
      username: 'me',
      secret: 'hunter2-long',
      visibility: 'client',
    })
  ).body.id
  const stored = (await one<{ secret: string }>(
    db,
    'SELECT secret FROM vault_items WHERE id = ?',
    shared,
  ))!
  assert.ok(!stored.secret.includes('hunter2'))
  assert.match(stored.secret, /^v1\./)
  assert.equal(
    (await client.post(`/api/projects/${id}/vault/${shared}/reveal`, {})).body.secret,
    'hunter2-long',
  )
  // Client adds their own login for the team.
  const own = (
    await client.post(`/api/projects/${id}/vault`, {
      label: 'My Facebook',
      secret: 'fb-pass-123',
      visibility: 'team',
    })
  ).body.id
  const mine = (await client.get(`/api/projects/${id}`)).body.vault.find((v: any) => v.id === own)
  assert.equal(mine.visibility, 'client', 'clients always share with both sides')
  const audit = (await sup.get('/api/super/audit?action=vault.revealed')).body.entries
  assert.equal(audit.length, 1)
})

test('vault is off cleanly without VAULT_KEY', async () => {
  const { as } = await setup({ VAULT_KEY: '' })
  const admin = await as('admin')
  const { id } = (await admin.post('/api/projects', { name: 'No vault' })).body
  const res = await admin.post(`/api/projects/${id}/vault`, { label: 'x', secret: 'y' })
  assert.equal(res.status, 503)
  assert.equal((await admin.get(`/api/projects/${id}`)).body.vaultReady, false)
})
