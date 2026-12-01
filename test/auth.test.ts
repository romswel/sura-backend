import test from 'node:test'
import assert from 'node:assert/strict'
import { setup, PASSWORD } from './helpers.ts'

test('health answers and sets safe headers', async () => {
  const { browser } = await setup()
  const res = await browser().get('/api/health')
  assert.equal(res.status, 200)
  assert.equal(res.body.ok, true)
  assert.equal(res.headers.get('cache-control'), 'no-store')
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff')
})

test('sign up, stay signed in, sign out', async () => {
  const { browser } = await setup()
  const b = browser()
  const reg = await b.post('/api/auth/register', {
    name: 'Ana Cruz',
    email: 'Ana@Example.test',
    password: PASSWORD,
    company: 'Ana Bakes',
  })
  assert.equal(reg.status, 201)
  assert.equal(reg.body.user.role, 'client')
  assert.equal(reg.body.user.email, 'ana@example.test')
  assert.match(reg.headers.get('set-cookie') ?? '', /HttpOnly/)
  assert.match(reg.headers.get('set-cookie') ?? '', /SameSite=Lax/)
  assert.equal((await b.get('/api/auth/me')).body.user.name, 'Ana Cruz')
  await b.post('/api/auth/logout')
  assert.equal((await b.get('/api/auth/me')).body.user, null)
  const login = await b.post('/api/auth/login', { login: 'ANA@example.test', password: PASSWORD })
  assert.equal(login.status, 200)
})

test('sign up refuses weak passwords, bad emails and duplicates; never self-assigns a role', async () => {
  const { browser } = await setup()
  const b = browser()
  assert.equal(
    (
      await b.post('/api/auth/register', {
        name: 'A B',
        email: 'a@example.test',
        password: 'short',
      })
    ).body.field,
    'password',
  )
  assert.equal(
    (await b.post('/api/auth/register', { name: 'A B', email: 'nope', password: PASSWORD })).body
      .field,
    'email',
  )
  const ok = await b.post('/api/auth/register', {
    name: 'A B',
    email: 'a@example.test',
    password: PASSWORD,
    role: 'superadmin',
  })
  assert.equal(ok.body.user.role, 'client')
  assert.equal(
    (
      await browser().post('/api/auth/register', {
        name: 'A B',
        email: 'a@example.test',
        password: PASSWORD,
      })
    ).status,
    409,
  )
})

test('wrong password is a plain 401 and repeated tries get rate limited', async () => {
  const { browser, as } = await setup()
  const client = await as('client', 'Lim')
  const b = browser()
  const bad = await b.post('/api/auth/login', { login: client.email, password: 'wrong-password-1' })
  assert.equal(bad.status, 401)
  let last = 0
  for (let i = 0; i < 9; i++)
    last = (await b.post('/api/auth/login', { login: client.email, password: 'wrong-password-1' }))
      .status
  assert.equal(last, 429)
})

test('requests from other websites are blocked', async () => {
  const { browser } = await setup()
  const evil = browser('https://evil.example')
  const res = await evil.post('/api/auth/register', {
    name: 'X Y',
    email: 'x@example.test',
    password: PASSWORD,
  })
  assert.equal(res.status, 403)
  const json = await browser().post('/api/auth/login', 'x', { 'content-type': 'text/plain' })
  assert.equal(json.status, 415)
})

test('setup creates one superadmin with the secret, then closes', async () => {
  const { browser } = await setup()
  const b = browser()
  assert.deepEqual((await b.get('/api/auth/setup')).body, { open: true, hasSuperadmin: false })
  assert.equal(
    (
      await b.post('/api/auth/setup', {
        token: 'wrong',
        username: 'owner',
        name: 'Owner',
        password: PASSWORD,
      })
    ).status,
    400,
  )
  const ok = await b.post('/api/auth/setup', {
    token: 'setup-secret',
    username: 'owner',
    name: 'Owner',
    password: PASSWORD,
  })
  assert.equal(ok.status, 201)
  assert.equal(ok.body.user.role, 'superadmin')
  assert.equal(
    (
      await browser().post('/api/auth/setup', {
        token: 'setup-secret',
        username: 'two',
        name: 'Two',
        password: PASSWORD,
      })
    ).status,
    403,
  )
  // Username sign in works.
  assert.equal(
    (await browser().post('/api/auth/login', { login: 'OWNER', password: PASSWORD })).status,
    200,
  )
})

test('setup is off without SETUP_TOKEN', async () => {
  const { browser } = await setup({ SETUP_TOKEN: '' })
  assert.equal((await browser().get('/api/auth/setup')).body.open, false)
  assert.equal(
    (
      await browser().post('/api/auth/setup', {
        token: '',
        username: 'o',
        name: 'O',
        password: PASSWORD,
      })
    ).status,
    403,
  )
})

test('invites set the role; only superadmin can invite admins', async () => {
  const { browser, as } = await setup()
  const admin = await as('admin', 'Admin')
  assert.equal((await admin.post('/api/admin/invites', { role: 'admin' })).status, 403)
  const inv = await admin.post('/api/admin/invites', {
    role: 'employee',
    email: 'new@example.test',
  })
  assert.equal(inv.status, 201)
  const b = browser()
  assert.equal((await b.get(`/api/auth/invite/${inv.body.token}`)).body.role, 'employee')
  assert.equal(
    (
      await b.post('/api/auth/register', {
        name: 'New Person',
        email: 'other@example.test',
        password: PASSWORD,
        invite: inv.body.token,
      })
    ).body.field,
    'email',
  )
  const reg = await b.post('/api/auth/register', {
    name: 'New Person',
    email: 'new@example.test',
    password: PASSWORD,
    invite: inv.body.token,
  })
  assert.equal(reg.body.user.role, 'employee')
  assert.equal(
    (
      await browser().post('/api/auth/register', {
        name: 'Again',
        email: 'again@example.test',
        password: PASSWORD,
        invite: inv.body.token,
      })
    ).status,
    400,
  )
  const sup = await as('superadmin', 'Boss')
  assert.equal((await sup.post('/api/admin/invites', { role: 'admin' })).status, 201)
})

test('password change and reset links end old sessions', async () => {
  const { browser, as } = await setup()
  const client = await as('client', 'Reset Me')
  const other = browser()
  await other.post('/api/auth/login', { login: client.email, password: PASSWORD })
  assert.equal(
    (
      await client.post('/api/auth/password', {
        current: 'nope-nope-nope',
        next: 'brand-new-pass-1',
      })
    ).status,
    400,
  )
  assert.equal(
    (await client.post('/api/auth/password', { current: PASSWORD, next: 'brand-new-pass-1' }))
      .status,
    200,
  )
  assert.equal((await other.get('/api/auth/me')).body.user, null, 'other device signed out')
  assert.ok((await client.get('/api/auth/me')).body.user, 'this device stays signed in')

  const admin = await as('admin', 'Helper')
  const link = await admin.post(`/api/admin/users/${client.id}/reset-link`, {})
  assert.equal(link.status, 201)
  const anon = browser()
  assert.equal(
    (await anon.post('/api/auth/reset', { token: link.body.token, password: 'after-reset-pass-1' }))
      .status,
    200,
  )
  assert.equal(
    (await anon.post('/api/auth/reset', { token: link.body.token, password: 'after-reset-pass-2' }))
      .status,
    400,
  )
  assert.equal((await client.get('/api/auth/me')).body.user, null)
  assert.equal(
    (
      await browser().post('/api/auth/login', {
        login: client.email,
        password: 'after-reset-pass-1',
      })
    ).status,
    200,
  )
  // An admin can't reset another admin or the superadmin.
  const admin2 = await as('admin', 'Peer')
  assert.equal((await admin.post(`/api/admin/users/${admin2.id}/reset-link`, {})).status, 403)
})

test('suspended accounts are signed out and cannot sign in', async () => {
  const { browser, as } = await setup()
  const sup = await as('superadmin', 'Owner')
  const client = await as('client', 'Paused')
  assert.equal(
    (await sup.patch(`/api/super/accounts/${client.id}`, { status: 'suspended' })).status,
    200,
  )
  assert.equal((await client.get('/api/auth/me')).body.user, null)
  assert.equal(
    (await browser().post('/api/auth/login', { login: client.email, password: PASSWORD })).status,
    403,
  )
  assert.equal(
    (await sup.patch(`/api/super/accounts/${sup.id}`, { role: 'client' })).status,
    400,
    'cannot demote yourself',
  )
})
