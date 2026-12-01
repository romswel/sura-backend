import test from 'node:test'
import assert from 'node:assert/strict'
import { setup } from './helpers.ts'

const palette = { bg: '#ffffff', surface: '#f5f5f5', text: '#111111', accent: '#ff6600' }

test('starting content is there and contacts are blank', async () => {
  const { browser } = await setup()
  const b = browser()
  const home = (await b.get('/api/public/home')).body
  assert.ok(home.templates.length >= 6)
  assert.equal(home.posts[0].slug, 'sura-is-open')
  assert.equal(home.team.length, 0)
  for (const value of Object.values(home.settings.contact)) assert.equal(value, '')
  const all = (await b.get('/api/public/templates')).body.templates
  assert.ok(all.every((t: any) => t.status === 'published'))
  assert.ok((await b.get('/api/public/faqs')).body.faqs.length >= 6)
  assert.equal((await b.get('/api/public/templates/pantry')).body.template.layout, 'menu')
  assert.equal((await b.get('/api/public/templates/nope')).status, 404)
})

test('admins manage templates; drafts stay private', async () => {
  const { as, browser } = await setup()
  const admin = await as('admin')
  const bad = await admin.post('/api/admin/templates', {
    name: 'X',
    category: 'Y',
    summary: 'Z',
    layout: 'shop',
    palette: { ...palette, bg: 'white' },
  })
  assert.equal(bad.body.field, 'palette.bg')
  const made = await admin.post('/api/admin/templates', {
    name: 'Night Market',
    category: 'Food & Drink',
    summary: 'Stalls and menus',
    layout: 'menu',
    palette,
    features: ['Menu', 'Menu', 'Map'],
    tags: ['Street Food'],
    status: 'draft',
  })
  assert.equal(made.status, 201)
  assert.equal((await browser().get('/api/public/templates/night-market')).status, 404)
  const t = (await admin.get('/api/admin/templates')).body.templates.find(
    (x: any) => x.id === made.body.id,
  )
  assert.deepEqual(t.features, ['Menu', 'Map'], 'duplicates removed')
  assert.deepEqual(t.tags, ['street food'])
  await admin.put(`/api/admin/templates/${made.body.id}`, { ...t, palette, status: 'published' })
  assert.equal((await browser().get('/api/public/templates/night-market')).status, 200)
  // A second template with the same name gets its own address.
  const twin = await admin.post('/api/admin/templates', {
    name: 'Night Market',
    category: 'Food',
    summary: 's',
    layout: 'menu',
    palette,
    status: 'published',
  })
  assert.equal(
    (await admin.get('/api/admin/templates')).body.templates.find((x: any) => x.id === twin.body.id)
      .slug,
    'night-market-2',
  )
})

test('saved templates follow the account', async () => {
  const { as } = await setup()
  const client = await as('client')
  await client.put('/api/me/saved/tpl_stall')
  assert.deepEqual((await client.get('/api/public/templates')).body.saved, ['tpl_stall'])
  assert.equal((await client.get('/api/public/templates/stall')).body.saved, true)
  assert.equal((await client.get('/api/me/home')).body.saved.length, 1)
  await client.del('/api/me/saved/tpl_stall')
  assert.equal((await client.get('/api/me/saved')).body.templates.length, 0)
})

test('updates posts: drafts hidden, published shown', async () => {
  const { as, browser } = await setup()
  const admin = await as('admin')
  const { id } = (
    await admin.post('/api/admin/posts', {
      title: 'Big news',
      kind: 'news',
      body: 'Hello',
      status: 'draft',
    })
  ).body
  assert.equal((await browser().get('/api/public/posts/big-news')).status, 404)
  await admin.put(`/api/admin/posts/${id}`, {
    title: 'Big news',
    kind: 'news',
    body: 'Hello',
    status: 'published',
  })
  const post = (await browser().get('/api/public/posts/big-news')).body.post
  assert.equal(post.author, 'admin')
  assert.ok(post.publishedAt)
  assert.equal((await browser().get('/api/public/posts?kind=news')).body.posts.length, 1)
})

test('team members show on About only when switched on', async () => {
  const { as, browser } = await setup()
  const sup = await as('superadmin', 'Owner')
  const emp = await as('employee', 'Dev')
  await sup.patch(`/api/admin/team/${emp.id}`, {
    title: 'Developer',
    bio: 'Builds things.',
    showOnSite: true,
  })
  const team = (await browser().get('/api/public/team')).body.team
  assert.deepEqual(
    team.map((t: any) => [t.name, t.title]),
    [['Dev', 'Developer']],
  )
  assert.equal(team[0].email, undefined, 'no private fields')
  const admin = await as('admin', 'Adm')
  assert.equal((await admin.patch(`/api/admin/team/${sup.id}`, { bio: 'x' })).status, 403)
})

test('contact settings are validated', async () => {
  const { as, browser } = await setup()
  const admin = await as('admin')
  assert.equal(
    (await admin.put('/api/admin/settings/contact', { email: 'not-an-email' })).body.field,
    'email',
  )
  await admin.put('/api/admin/settings/contact', {
    email: 'hello@example.test',
    facebook: 'facebook.com/sura',
  })
  const contact = (await browser().get('/api/public/site')).body.contact
  assert.equal(contact.email, 'hello@example.test')
  assert.equal(contact.facebook, 'https://facebook.com/sura')
})
