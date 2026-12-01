import test from 'node:test'
import assert from 'node:assert/strict'
import { setup, sampleInquiry } from './helpers.ts'

test('inquiry to launched project, start to finish', async () => {
  const { as } = await setup()
  const client = await as('client', 'Maria')
  const employee = await as('employee', 'Jon')
  const admin = await as('admin', 'Lead')

  // 1. Client sends an inquiry. The team hears about it.
  const sent = await client.post('/api/inquiries', {
    ...sampleInquiry,
    design: { colors: ['#aa5533', 'red'], style: 'Warm' },
  })
  assert.equal(sent.status, 201)
  const inq = sent.body.inquiry
  assert.match(inq.ref, /^SR-[0-9A-Z]{5}$/)
  assert.deepEqual(inq.design.colors, ['#aa5533'], 'bad colors are dropped')
  const notes = (await employee.get('/api/notifications')).body.notifications
  assert.ok(notes.some((n: any) => n.kind === 'inquiry' && n.link === `/app/inquiries/${inq.id}`))
  assert.equal((await employee.get('/api/inquiries?status=new')).body.inquiries.length, 1)

  // 2. Team works it: assign, internal note, move status. Client sees status, not notes.
  assert.equal(
    (
      await employee.patch(`/api/inquiries/${inq.id}`, {
        status: 'talking',
        assigneeId: employee.id,
      })
    ).status,
    200,
  )
  assert.equal(
    (
      await employee.post('/api/notes', {
        type: 'inquiry',
        id: inq.id,
        body: 'Budget seems tight.',
      })
    ).status,
    201,
  )
  assert.equal((await client.get(`/api/inquiries/${inq.id}`)).body.inquiry.status, 'talking')
  assert.equal((await client.get(`/api/notes?type=inquiry&id=${inq.id}`)).status, 403)
  const chat = (await client.get(`/api/chats/${inq.conversationId}/messages`)).body.messages
  assert.ok(chat.some((m: any) => m.kind === 'system' && /Talking/.test(m.body)))

  // 3. Convert to a project. Pages/features become agreed scope; both chats exist.
  const conv = await employee.post(`/api/inquiries/${inq.id}/convert`, {
    name: 'Test Bakery website',
  })
  assert.equal(conv.status, 201)
  const pid = conv.body.projectId
  assert.equal(
    (await employee.post(`/api/inquiries/${inq.id}/convert`, {})).status,
    400,
    'only once',
  )
  const p = (await client.get(`/api/projects/${pid}`)).body
  assert.equal(p.project.name, 'Test Bakery website')
  assert.deepEqual(p.scope.map((s: any) => s.title).sort(), [
    'Home',
    'Menu',
    'Menu with categories',
  ])
  assert.equal(p.milestones.length, 5)
  assert.equal(p.template.slug, 'pantry')
  assert.ok(p.project.clientChannelId)

  // 4. Client asks for a feature; the team agrees.
  await client.post(`/api/projects/${pid}/scope`, {
    title: 'Online ordering',
    status: 'done',
    area: 'feature',
  })
  const req = (await client.get(`/api/projects/${pid}`)).body.scope.find(
    (s: any) => s.title === 'Online ordering',
  )
  assert.equal(req.status, 'requested', 'clients can only request')
  assert.equal(
    (
      await client.patch(`/api/projects/${pid}/scope/${req.id}`, {
        title: 'Online ordering + delivery',
      })
    ).status,
    200,
  )
  await employee.patch(`/api/projects/${pid}/scope/${req.id}`, { status: 'agreed' })
  assert.equal(
    (await client.patch(`/api/projects/${pid}/scope/${req.id}`, { title: 'Too late' })).status,
    403,
  )

  // 5. Approvals: changes need a reason; approve works once.
  await employee.post(`/api/projects/${pid}/approvals`, {
    title: 'Homepage design',
    link: 'figma.com/file/x',
  })
  const ap = (await client.get(`/api/projects/${pid}`)).body.approvals[0]
  assert.equal(ap.link, 'https://figma.com/file/x')
  assert.equal(
    (await client.patch(`/api/projects/${pid}/approvals/${ap.id}`, { status: 'changes' })).body
      .field,
    'response',
  )
  assert.equal(
    (await client.patch(`/api/projects/${pid}/approvals/${ap.id}`, { status: 'approved' })).status,
    200,
  )
  assert.equal(
    (
      await client.patch(`/api/projects/${pid}/approvals/${ap.id}`, {
        status: 'changes',
        response: 'x',
      })
    ).status,
    400,
  )

  // 6. Tasks, my tasks, comments.
  const task = (
    await employee.post(`/api/projects/${pid}/tasks`, {
      title: 'Build menu page',
      assigneeId: employee.id,
      priority: 'high',
      dueDate: '2026-12-20',
    })
  ).body.id
  assert.equal(
    (await employee.get('/api/tasks/mine')).body.tasks[0].projectName,
    'Test Bakery website',
  )
  await admin.post(`/api/projects/${pid}/tasks/${task}/comments`, { body: 'Use their best photos' })
  assert.ok(
    (await employee.get('/api/notifications')).body.notifications.some(
      (n: any) => n.kind === 'task',
    ),
  )
  await employee.patch(`/api/projects/${pid}/tasks/${task}`, { status: 'done' })

  // 7. Quote: hidden while draft, client accepts once sent, admin marks paid.
  await admin.post(`/api/projects/${pid}/quotes`, {
    title: 'Website',
    items: [
      { label: 'Design and build', qty: 1, amount: 15000 },
      { label: 'Domain', qty: 1, amount: 700 },
    ],
  })
  const q = (await admin.get(`/api/projects/${pid}`)).body.quotes[0]
  assert.equal(q.total, 15700)
  assert.equal(q.currency, 'PHP')
  assert.equal(
    (await client.patch(`/api/projects/${pid}/quotes/${q.id}`, { status: 'accepted' })).status,
    404,
  )
  await admin.patch(`/api/projects/${pid}/quotes/${q.id}`, { status: 'sent' })
  assert.equal(
    (await client.patch(`/api/projects/${pid}/quotes/${q.id}`, { status: 'paid' })).status,
    403,
  )
  assert.equal(
    (await client.patch(`/api/projects/${pid}/quotes/${q.id}`, { status: 'accepted' })).status,
    200,
  )
  await admin.patch(`/api/projects/${pid}/quotes/${q.id}`, { status: 'paid' })

  // 8. No reviews before launch. Launch, then the client reviews; it's public only after approval.
  assert.equal(
    (
      await client.post('/api/me/reviews', {
        projectId: pid,
        rating: 5,
        body: 'Too early to say anything.',
      })
    ).status,
    403,
  )
  await employee.patch(`/api/projects/${pid}`, {
    status: 'launched',
    progress: 100,
    liveUrl: 'testbakery.example',
  })
  const final = (await client.get(`/api/projects/${pid}`)).body
  assert.equal(final.project.liveUrl, 'https://testbakery.example/')
  assert.ok(final.activity.some((a: any) => /Launched/.test(a.text)))
  assert.equal(
    (
      await client.post('/api/me/reviews', {
        projectId: pid,
        rating: 5,
        body: 'They were great to work with.',
      })
    ).status,
    201,
  )
  assert.equal((await client.get('/api/public/reviews')).body.count, 0)
  const rev = (await admin.get('/api/admin/reviews')).body.reviews[0]
  await admin.patch(`/api/admin/reviews/${rev.id}`, { status: 'approved', featured: true })
  assert.equal((await client.get('/api/public/reviews')).body.average, 5)
  assert.equal((await client.get('/api/public/home')).body.testimonials.length, 1)

  // 9. Superadmin sees it all in stats.
  const sup = await as('superadmin')
  const stats = (await sup.get('/api/super/stats')).body
  assert.equal(stats.inquiries.won, 1)
  assert.equal(stats.money.PHP.paid, 15700)
  assert.equal(stats.winRate, 100)
})

test('guest question lands in the inquiry inbox; bots are ignored', async () => {
  const { as, browser } = await setup()
  const anon = browser()
  const res = await anon.post('/api/public/question', {
    name: 'Walk In',
    email: 'walk@example.test',
    message: 'Do you build booking sites?',
  })
  assert.equal(res.status, 201)
  await anon.post('/api/public/question', {
    name: 'Bot',
    email: 'bot@example.test',
    message: 'spam spam',
    website: 'http://spam',
  })
  const admin = await as('admin')
  const list = (await admin.get('/api/inquiries')).body.inquiries
  assert.equal(list.length, 1)
  assert.equal(list[0].source, 'question')
  // No account behind it, so it can't become a project yet.
  assert.equal((await admin.post(`/api/inquiries/${list[0].id}/convert`, {})).status, 400)
})

test('closed inquiries setting stops new ones from clients', async () => {
  const { as, browser } = await setup()
  const admin = await as('admin')
  await admin.put('/api/admin/settings/site', { inquiriesOpen: false, currency: 'php' })
  const client = await as('client')
  assert.equal((await client.post('/api/inquiries', sampleInquiry)).status, 503)
  assert.equal(
    (
      await browser().post('/api/public/question', {
        name: 'A B',
        email: 'a@example.test',
        message: 'hello there',
      })
    ).status,
    503,
  )
  assert.equal((await browser().get('/api/public/site')).body.site.currency, 'PHP')
})

test('client invite to a project joins them to it', async () => {
  const { as, browser } = await setup()
  const admin = await as('admin')
  const { id } = (await admin.post('/api/projects', { name: 'Shared' })).body
  const inv = (await admin.post('/api/admin/invites', { role: 'client', projectId: id })).body
  const b = browser()
  await b.post('/api/auth/register', {
    name: 'Partner',
    email: 'partner@example.test',
    password: 'partner-pass-1',
    invite: inv.token,
  })
  assert.equal((await b.get(`/api/projects/${id}`)).status, 200)
})
