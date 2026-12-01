import { createApp } from '../src/app.ts'
import { openPglite } from '../src/db/pglite.ts'
import { migrate } from '../src/db/migrate.ts'
import { MIGRATIONS } from '../src/db/local.ts'
import { hashPassword } from '../src/lib/crypto.ts'
import { newId, run } from '../src/lib/db.ts'

export const PASSWORD = 'test-password-123'
let hashed: string | null = null

/** A fresh in-memory Postgres with all migrations, plus a tiny browser that keeps cookies. */
export async function setup(env: Record<string, string> = {}) {
  const db = await openPglite()
  await migrate(db, db.exec, MIGRATIONS)
  const app = createApp(() => db)
  const fullEnv = { SETUP_TOKEN: 'setup-secret', VAULT_KEY: 'vault-secret', ...env }

  function browser(origin = 'http://localhost') {
    let cookie = ''
    const call = async (
      method: string,
      path: string,
      body?: unknown,
      headers: Record<string, string> = {},
    ) => {
      const res = await app.fetch(
        new Request(`http://localhost${path}`, {
          method,
          headers: {
            ...(body === undefined ? {} : { 'content-type': 'application/json' }),
            ...(origin ? { origin } : {}),
            ...(cookie ? { cookie } : {}),
            ...headers,
          },
          body: body === undefined ? undefined : JSON.stringify(body),
        }),
        fullEnv,
      )
      const set = res.headers.get('set-cookie')
      if (set)
        cookie = set.startsWith('sura_session=;') || /Max-Age=0/.test(set) ? '' : set.split(';')[0]!
      const text = await res.text()
      return {
        status: res.status,
        body: (text ? JSON.parse(text) : null) as any,
        headers: res.headers,
      }
    }
    return {
      get: (p: string) => call('GET', p),
      post: (p: string, b: unknown = {}, h?: Record<string, string>) => call('POST', p, b, h),
      patch: (p: string, b: unknown = {}) => call('PATCH', p, b),
      put: (p: string, b: unknown = {}) => call('PUT', p, b),
      del: (p: string) => call('DELETE', p),
      get cookie() {
        return cookie
      },
    }
  }

  /** Make an account straight in the database and sign in as it. */
  async function as(role: 'superadmin' | 'admin' | 'employee' | 'client', name: string = role) {
    hashed ??= await hashPassword(PASSWORD)
    const id = newId()
    const email = `${name.toLowerCase().replace(/\W/g, '')}-${id}@example.test`
    await run(
      db,
      'INSERT INTO users (id, email, name, role, password_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      id,
      email,
      name,
      role,
      hashed,
      Date.now(),
      Date.now(),
    )
    const b = browser()
    const res = await b.post('/api/auth/login', { login: email, password: PASSWORD })
    if (res.status !== 200) throw new Error(`login failed: ${JSON.stringify(res.body)}`)
    return Object.assign(b, { id, email, name })
  }

  return { db, app, env: fullEnv, browser, as }
}

export const sampleInquiry = {
  businessName: 'Test Bakery',
  businessType: 'Food & Drink',
  templateId: 'tpl_pantry',
  pages: ['Home', 'Menu'],
  features: ['Menu with categories'],
  details: 'We sell bread and want a menu online.',
}
