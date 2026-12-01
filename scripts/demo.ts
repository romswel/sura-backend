// Fill the LOCAL practice database with sample accounts and a project so you can click around.
//   npm run demo
// Refuses to run when DATABASE_URL is set, so it can never touch the live Supabase data.

import { openLocal } from '../src/db/local.ts'
import { createApp } from '../src/app.ts'
import { one } from '../src/lib/db.ts'

const PASSWORD = 'practice-only-123'
if (process.env.DATABASE_URL) {
  console.error(
    'DATABASE_URL is set. Demo data only goes into the local practice database. Run with DATABASE_URL= npm run demo',
  )
  process.exit(1)
}
const { db } = await openLocal()
const app = createApp(() => db)
const env = {
  VAULT_KEY: process.env.VAULT_KEY ?? 'local-demo-vault-key',
  SETUP_TOKEN: 'local-demo',
}

function agent() {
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
    const json = (await res.json()) as Record<string, unknown>
    if (!res.ok) throw new Error(`${method} ${path}: ${JSON.stringify(json)}`)
    return json as Record<string, any>
  }
}

if (await one(db, "SELECT id FROM users WHERE username = 'owner'")) {
  console.log('Demo data is already there. Delete the .data folder to start over.')
  process.exit(0)
}

const owner = agent()
await owner('POST', '/api/auth/setup', {
  token: 'local-demo',
  username: 'owner',
  name: 'Sura Owner',
  password: PASSWORD,
})

async function invite(
  role: string,
  name: string,
  email: string,
  extra: Record<string, unknown> = {},
) {
  const { token } = await owner('POST', '/api/admin/invites', { role, email })
  const a = agent()
  await a('POST', '/api/auth/register', {
    name,
    email,
    password: PASSWORD,
    invite: token,
    ...extra,
  })
  return a
}

const adminA = await invite('admin', 'Demo Admin', 'admin@example.test')
await invite('employee', 'Demo Employee', 'employee@example.test')
const client = agent()
await client('POST', '/api/auth/register', {
  name: 'Demo Client',
  email: 'client@example.test',
  password: PASSWORD,
  company: 'Demo Bakery',
})

const { inquiry } = await client('POST', '/api/inquiries', {
  businessName: 'Demo Bakery',
  businessType: 'Food & Drink',
  websiteKind: 'Menu and ordering',
  templateId: 'tpl_pantry',
  pages: ['Home', 'Menu', 'About', 'Visit us'],
  features: ['Menu with categories', 'Order by chat or call'],
  budget: '10,000 to 25,000',
  timeline: 'Within a month',
  details: 'Practice inquiry. We bake bread and cakes and take orders through Facebook right now.',
})
await client('POST', `/api/chats/${inquiry.conversationId}/messages`, {
  body: 'Hi! Practice message from the demo client.',
})
const { projectId } = await adminA('POST', `/api/inquiries/${inquiry.id}/convert`, {})
await adminA('POST', `/api/projects/${projectId}/tasks`, {
  title: 'Collect menu photos',
  priority: 'high',
})
await adminA('POST', `/api/projects/${projectId}/approvals`, {
  title: 'Homepage layout',
  detail: 'Practice approval request.',
})
await adminA('PATCH', `/api/projects/${projectId}`, { status: 'design', progress: 20 })

console.log(`Demo data ready. Password for every account: ${PASSWORD}
  owner (superadmin)      sign in with: owner
  admin@example.test      admin
  employee@example.test   employee
  client@example.test     client`)
process.exit(0)
