import type { Context, MiddlewareHandler } from 'hono'
import { getCookie, setCookie, deleteCookie } from 'hono/cookie'
import type { AppEnv, Role, User } from '../types.ts'
import { ROLE_RANK } from '../types.ts'
import { one, run, now } from './db.ts'
import { randomToken, sha256 } from './crypto.ts'
import { HttpError, clientIp, forbidden } from './http.ts'

export const COOKIE = 'sura_session'
const DAY = 86_400_000
const LONG = 30 * DAY
const SHORT = DAY

const isHttps = (c: Context) =>
  new URL(c.req.url).protocol === 'https:' || c.req.header('x-forwarded-proto') === 'https'

/** Loads the signed-in user (if any) on every request. Never trusts anything but the cookie. */
export const loadSession: MiddlewareHandler<AppEnv> = async (c, next) => {
  c.set('user', null)
  c.set('sessionId', null)
  const token = getCookie(c, COOKIE)
  if (token && token.length < 100) {
    const id = await sha256(token)
    const db = c.get('db')
    const row = await one<User & { expires_at: number; last_used_at: number; sid: string }>(
      db,
      `SELECT u.*, s.id AS sid, s.expires_at, s.last_used_at FROM sessions s
       JOIN users u ON u.id = s.user_id WHERE s.id = ?`,
      id,
    )
    const t = now()
    if (row && row.expires_at > t && row.status === 'active') {
      c.set('user', row)
      c.set('sessionId', row.sid)
      // Touch at most every 10 minutes so reads stay cheap.
      if (t - row.last_used_at > 600_000) {
        await run(db, 'UPDATE sessions SET last_used_at = ? WHERE id = ?', t, id)
        await run(db, 'UPDATE users SET last_seen_at = ? WHERE id = ?', t, row.id)
      }
    } else if (token) {
      deleteCookie(c, COOKIE, { path: '/' })
      if (row) await run(db, 'DELETE FROM sessions WHERE id = ?', id)
    }
  }
  await next()
}

export async function startSession(c: Context<AppEnv>, userId: string, remember: boolean) {
  const token = randomToken()
  const t = now()
  await run(
    c.get('db'),
    `INSERT INTO sessions (id, user_id, created_at, expires_at, last_used_at, user_agent, ip)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    await sha256(token),
    userId,
    t,
    t + (remember ? LONG : SHORT),
    t,
    (c.req.header('user-agent') ?? '').slice(0, 200),
    clientIp(c),
  )
  await run(c.get('db'), 'UPDATE users SET last_seen_at = ? WHERE id = ?', t, userId)
  setCookie(c, COOKIE, token, {
    path: '/',
    httpOnly: true,
    secure: isHttps(c),
    sameSite: 'Lax',
    ...(remember ? { maxAge: LONG / 1000 } : {}),
  })
}

export async function endSession(c: Context<AppEnv>) {
  const sid = c.get('sessionId')
  if (sid) await run(c.get('db'), 'DELETE FROM sessions WHERE id = ?', sid)
  deleteCookie(c, COOKIE, { path: '/', secure: isHttps(c) })
}

export function needUser(c: Context<AppEnv>): User {
  const user = c.get('user')
  if (!user) throw new HttpError(401, 'Please sign in first.')
  return user
}

export function needRole(c: Context<AppEnv>, min: Role): User {
  const user = needUser(c)
  if (ROLE_RANK[user.role] < ROLE_RANK[min]) throw forbidden()
  return user
}

/**
 * Blocks form posts from other websites. Browsers always send Origin on POST/PATCH/DELETE,
 * and our API only accepts JSON, which other sites can't send without permission.
 */
export const checkOrigin: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (!['GET', 'HEAD', 'OPTIONS'].includes(c.req.method)) {
    const origin = c.req.header('origin')
    if (c.req.header('sec-fetch-site') === 'cross-site' && !originAllowed(c, origin))
      throw forbidden('Requests from other websites are blocked.')
    if (origin && !originAllowed(c, origin))
      throw forbidden('Requests from other websites are blocked.')
  }
  await next()
}

function originAllowed(c: Context<AppEnv>, origin: string | undefined) {
  if (!origin) return false
  const self = new URL(c.req.url)
  if (origin === self.origin) return true
  const allowed = (c.env?.APP_ORIGINS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  if (allowed.includes(origin)) return true
  // Local development: any localhost port may talk to a localhost API.
  const local = (h: string) => h === 'localhost' || h === '127.0.0.1'
  try {
    return local(self.hostname) && local(new URL(origin).hostname)
  } catch {
    return false
  }
}
