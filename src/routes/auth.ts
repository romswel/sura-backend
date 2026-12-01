import { Hono } from 'hono'
import type { AppEnv, User } from '../types.ts'
import { publicUser, isStaff, ROLE_RANK } from '../types.ts'
import { all, one, run, now, newId } from '../lib/db.ts'
import { hashPassword, verifyPassword, sha256 } from '../lib/crypto.ts'
import { HttpError, badRequest, readBody, forbidden } from '../lib/http.ts'
import { email, password, req, opt, int, username, bool } from '../lib/validate.ts'
import { startSession, endSession, needUser } from '../lib/session.ts'
import { audit, limit, notify, staffIds } from '../lib/guard.ts'

export const auth = new Hono<AppEnv>()

// A real hash of a random password, so a login for an unknown account takes the same time.
let dummyHash: Promise<string> | null = null
const dummy = () => (dummyHash ??= hashPassword(crypto.randomUUID()))

auth.get('/me', (c) => {
  const user = c.get('user')
  return c.json({ user: user ? publicUser(user) : null })
})

auth.post('/login', async (c) => {
  const body = await readBody(c)
  const login = req(body.login, 'login', 'Email or username', { max: 160 }).toLowerCase()
  const pass = typeof body.password === 'string' ? body.password : ''
  if (!pass) throw badRequest('Password is required.', 'password')
  await limit(c, 'login-ip', 20, 15 * 60_000)
  await limit(c, 'login-acct', 8, 15 * 60_000, login)

  const db = c.get('db')
  const user = await one<User & { password_hash: string }>(
    db,
    'SELECT * FROM users WHERE email = ?1 OR lower(username) = ?1',
    login,
  )
  const ok = await verifyPassword(pass, user?.password_hash ?? (await dummy()))
  if (!user || !ok) throw new HttpError(401, 'Wrong email/username or password.', 'password')
  if (user.status !== 'active')
    throw new HttpError(
      403,
      'This account is paused. Message the Sura team if you think this is a mistake.',
    )

  await startSession(c, user.id, bool(body.remember, true))
  await audit(c, 'auth.login', { type: 'user', id: user.id })
  return c.json({ user: publicUser(user) })
})

auth.post('/logout', async (c) => {
  await endSession(c)
  return c.json({ ok: true })
})

auth.post('/register', async (c) => {
  const body = await readBody(c)
  await limit(c, 'register', 8, 60 * 60_000)
  const db = c.get('db')
  const name = req(body.name, 'name', 'Name', { max: 80, min: 2 })
  const mail = email(body.email) as string
  const pass = password(body.password)
  const company = opt(body.company, 'company', 'Business name', { max: 120 })
  const phone = opt(body.phone, 'phone', 'Phone', { max: 40 })

  let role: User['role'] = 'client'
  let invite: {
    id: string
    role: User['role']
    email: string | null
    project_id: string | null
    expires_at: number
    used_at: number | null
  } | null = null
  if (typeof body.invite === 'string' && body.invite) {
    invite = await one(db, 'SELECT * FROM invites WHERE token_hash = ?', await sha256(body.invite))
    if (!invite || invite.used_at || invite.expires_at < now())
      throw badRequest(
        'This invite link has expired or was already used. Ask for a new one.',
        'invite',
      )
    if (invite.email && invite.email.toLowerCase() !== mail)
      throw badRequest('This invite was made for a different email address.', 'email')
    role = invite.role
  }

  if (await one(db, 'SELECT id FROM users WHERE email = ?', mail))
    throw new HttpError(409, 'There’s already an account with this email. Try signing in.', 'email')

  const id = newId()
  const t = now()
  await run(
    db,
    `INSERT INTO users (id, email, name, role, password_hash, company, phone, tone, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    mail,
    name,
    role,
    await hashPassword(pass),
    company,
    phone,
    Math.floor(Math.random() * 8),
    t,
    t,
  )
  if (invite) {
    await run(db, 'UPDATE invites SET used_at = ?, used_by = ? WHERE id = ?', t, id, invite.id)
    if (invite.project_id) {
      await run(
        db,
        'INSERT INTO project_members (project_id, user_id, role, added_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING',
        invite.project_id,
        id,
        role === 'client' ? 'client' : 'member',
        t,
      )
    }
  }

  await startSession(c, id, true)
  await audit(c, invite ? 'auth.register_invite' : 'auth.register', { type: 'user', id }, { role })
  await notify(db, await staffIds(db, role !== 'client'), {
    kind: 'account',
    title: role === 'client' ? `New client account: ${name}` : `${name} joined the team`,
    body: company ?? mail,
    link: role === 'client' ? `/app/clients/${id}` : '/app/team',
  })
  const user = await one<User>(db, 'SELECT * FROM users WHERE id = ?', id)
  return c.json({ user: publicUser(user!) }, 201)
})

auth.patch('/me', async (c) => {
  const user = needUser(c)
  const body = await readBody(c)
  const db = c.get('db')
  const name = req(body.name ?? user.name, 'name', 'Name', { max: 80, min: 2 })
  const company = opt(body.company, 'company', 'Business name', { max: 120 })
  const phone = opt(body.phone, 'phone', 'Phone', { max: 40 })
  const tone = int(body.tone, 'tone', 'Color', 0, 7, user.tone)
  const staff = isStaff(user)
  const title = staff ? opt(body.title, 'title', 'Job title', { max: 60 }) : user.title
  const bio = staff ? opt(body.bio, 'bio', 'About you', { max: 400, multiline: true }) : user.bio

  let newEmail = user.email
  if (body.email !== undefined && body.email !== user.email) {
    newEmail = email(body.email, 'email', user.role === 'superadmin')
    const current = typeof body.currentPassword === 'string' ? body.currentPassword : ''
    const row = await one<{ password_hash: string }>(
      db,
      'SELECT password_hash FROM users WHERE id = ?',
      user.id,
    )
    if (!(await verifyPassword(current, row!.password_hash)))
      throw badRequest('Enter your current password to change your email.', 'currentPassword')
    if (
      newEmail &&
      (await one(db, 'SELECT id FROM users WHERE email = ? AND id != ?', newEmail, user.id))
    )
      throw new HttpError(409, 'Another account uses that email.', 'email')
  }

  await run(
    db,
    `UPDATE users SET name = ?, company = ?, phone = ?, tone = ?, title = ?, bio = ?, email = ?, updated_at = ? WHERE id = ?`,
    name,
    company,
    phone,
    tone,
    title,
    bio,
    newEmail,
    now(),
    user.id,
  )
  const fresh = await one<User>(db, 'SELECT * FROM users WHERE id = ?', user.id)
  return c.json({ user: publicUser(fresh!) })
})

auth.post('/password', async (c) => {
  const user = needUser(c)
  const body = await readBody(c)
  await limit(c, 'password', 10, 15 * 60_000, user.id)
  const db = c.get('db')
  const row = await one<{ password_hash: string }>(
    db,
    'SELECT password_hash FROM users WHERE id = ?',
    user.id,
  )
  if (!(await verifyPassword(String(body.current ?? ''), row!.password_hash)))
    throw badRequest('Your current password is wrong.', 'current')
  const next = password(body.next, 'next')
  await run(
    db,
    'UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?',
    await hashPassword(next),
    now(),
    user.id,
  )
  await run(db, 'DELETE FROM sessions WHERE user_id = ? AND id != ?', user.id, c.get('sessionId'))
  await audit(c, 'auth.password_changed', { type: 'user', id: user.id })
  return c.json({ ok: true })
})

auth.get('/sessions', async (c) => {
  const user = needUser(c)
  const rows = await all<{
    id: string
    created_at: number
    last_used_at: number
    user_agent: string
    ip: string
  }>(
    c.get('db'),
    'SELECT id, created_at, last_used_at, user_agent, ip FROM sessions WHERE user_id = ? AND expires_at > ? ORDER BY last_used_at DESC',
    user.id,
    now(),
  )
  return c.json({
    sessions: rows.map((s) => ({
      id: s.id,
      createdAt: s.created_at,
      lastUsedAt: s.last_used_at,
      device: s.user_agent,
      ip: s.ip,
      current: s.id === c.get('sessionId'),
    })),
  })
})

auth.delete('/sessions/:id', async (c) => {
  const user = needUser(c)
  await run(
    c.get('db'),
    'DELETE FROM sessions WHERE id = ? AND user_id = ?',
    c.req.param('id'),
    user.id,
  )
  return c.json({ ok: true })
})

auth.post('/sessions/sign-out-others', async (c) => {
  const user = needUser(c)
  await run(
    c.get('db'),
    'DELETE FROM sessions WHERE user_id = ? AND id != ?',
    user.id,
    c.get('sessionId'),
  )
  await audit(c, 'auth.signed_out_others', { type: 'user', id: user.id })
  return c.json({ ok: true })
})

auth.get('/invite/:token', async (c) => {
  await limit(c, 'invite-check', 30, 15 * 60_000)
  const row = await one<{
    role: string
    email: string | null
    expires_at: number
    used_at: number | null
    project: string | null
    inviter: string
  }>(
    c.get('db'),
    `SELECT i.role, i.email, i.expires_at, i.used_at, p.name AS project, u.name AS inviter
     FROM invites i JOIN users u ON u.id = i.created_by LEFT JOIN projects p ON p.id = i.project_id
     WHERE i.token_hash = ?`,
    await sha256(c.req.param('token')),
  )
  if (!row || row.used_at || row.expires_at < now()) return c.json({ valid: false })
  return c.json({
    valid: true,
    role: row.role,
    email: row.email,
    project: row.project,
    inviter: row.inviter,
  })
})

auth.post('/reset', async (c) => {
  const body = await readBody(c)
  await limit(c, 'reset', 10, 15 * 60_000)
  const db = c.get('db')
  const token = typeof body.token === 'string' ? body.token : ''
  const row = await one<{
    token_hash: string
    user_id: string
    expires_at: number
    used_at: number | null
  }>(db, 'SELECT * FROM password_resets WHERE token_hash = ?', await sha256(token))
  if (!row || row.used_at || row.expires_at < now())
    throw badRequest(
      'This reset link has expired or was already used. Ask the team for a new one.',
      'token',
    )
  const pass = password(body.password)
  const t = now()
  await run(
    db,
    'UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?',
    await hashPassword(pass),
    t,
    row.user_id,
  )
  await run(db, 'UPDATE password_resets SET used_at = ? WHERE token_hash = ?', t, row.token_hash)
  await run(db, 'DELETE FROM sessions WHERE user_id = ?', row.user_id)
  await audit(c, 'auth.password_reset', { type: 'user', id: row.user_id })
  return c.json({ ok: true })
})

// ---- First run: create the superadmin ---------------------------------------------------
// Works only while no superadmin exists AND the SETUP_TOKEN secret is set on the server.

auth.get('/setup', async (c) => {
  const exists = await one(c.get('db'), "SELECT id FROM users WHERE role = 'superadmin' LIMIT 1")
  return c.json({ open: !exists && Boolean(c.env?.SETUP_TOKEN), hasSuperadmin: Boolean(exists) })
})

auth.post('/setup', async (c) => {
  await limit(c, 'setup', 10, 60 * 60_000)
  const db = c.get('db')
  if (await one(db, "SELECT id FROM users WHERE role = 'superadmin' LIMIT 1"))
    throw forbidden('Setup is already finished.')
  const secret = c.env?.SETUP_TOKEN
  if (!secret) throw forbidden('Setup is turned off. Set SETUP_TOKEN on the server first.')
  const body = await readBody(c)
  const given = typeof body.token === 'string' ? body.token : ''
  if ((await sha256(given)) !== (await sha256(secret)))
    throw badRequest('That setup code is wrong.', 'token')

  const id = newId()
  const t = now()
  await run(
    db,
    `INSERT INTO users (id, username, email, name, role, password_hash, title, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'superadmin', ?, 'Owner', ?, ?)`,
    id,
    username(body.username),
    email(body.email, 'email', true),
    req(body.name, 'name', 'Name', { max: 80, min: 2 }),
    await hashPassword(password(body.password)),
    t,
    t,
  )
  await startSession(c, id, true)
  await audit(c, 'auth.setup_superadmin', { type: 'user', id })
  const user = await one<User>(db, 'SELECT * FROM users WHERE id = ?', id)
  return c.json({ user: publicUser(user!) }, 201)
})

export const canManage = (actor: User, target: { role: User['role'] }) =>
  actor.role === 'superadmin' || ROLE_RANK[actor.role] > ROLE_RANK[target.role]
