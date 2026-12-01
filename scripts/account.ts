// Create an account directly in the database (Supabase if DATABASE_URL is set, else the local
// practice DB). Handy for the first superadmin instead of /setup.
//   npm run account -- --role superadmin --username owner --name "Your Name" --password "long password"
// Everyone else should be invited from the Team page so they pick their own password.

import { parseArgs } from 'node:util'
import { openLocal } from '../src/db/local.ts'
import { hashPassword } from '../src/lib/crypto.ts'
import { newId, run } from '../src/lib/db.ts'

const { values } = parseArgs({
  options: {
    role: { type: 'string', default: 'client' },
    username: { type: 'string' },
    email: { type: 'string' },
    name: { type: 'string' },
    password: { type: 'string' },
  },
})

const roles = ['superadmin', 'admin', 'employee', 'client']
if (!roles.includes(values.role!)) throw new Error(`--role must be one of ${roles.join(', ')}`)
if (!values.name) throw new Error('--name is required')
if (!values.username && !values.email) throw new Error('Give --username or --email')
if (!values.password || values.password.length < 10)
  throw new Error('--password needs at least 10 characters')

const { db, where } = await openLocal()
const t = Date.now()
await run(
  db,
  'INSERT INTO users (id, username, email, name, role, password_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  newId(),
  values.username ?? null,
  values.email?.toLowerCase() ?? null,
  values.name,
  values.role,
  await hashPassword(values.password),
  t,
  t,
)
console.log(
  `Created ${values.role} "${values.name}" in ${where}. Sign in with ${values.username ?? values.email}.`,
)
process.exit(0)
