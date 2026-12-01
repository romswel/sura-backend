import type { Context } from 'hono'
import type { AppEnv, User } from '../types.ts'
import { isAdmin, isStaff } from '../types.ts'
import type { Db, Row } from './db.ts'
import { all, one, run, now, newId } from './db.ts'
import { HttpError, clientIp, notFound } from './http.ts'

// ---- Who can open a project -------------------------------------------------------------
// admin/superadmin: every project. employee: projects they were added to. client: their own.
// A project someone can't open answers 404, not 403, so ids can't be probed.

export interface ProjectAccess {
  project: Row & { id: string; name: string; client_channel_id: string; team_channel_id: string }
  staff: boolean
  memberRole: 'client' | 'lead' | 'member' | null
}

export async function projectAccess(db: Db, user: User, projectId: string): Promise<ProjectAccess> {
  const project = await one<ProjectAccess['project']>(
    db,
    'SELECT * FROM projects WHERE id = ?',
    projectId,
  )
  if (!project) throw notFound('Project')
  const member = await one<{ role: ProjectAccess['memberRole'] }>(
    db,
    'SELECT role FROM project_members WHERE project_id = ? AND user_id = ?',
    projectId,
    user.id,
  )
  if (isAdmin(user)) return { project, staff: true, memberRole: member?.role ?? null }
  if (!member) throw notFound('Project')
  if (isStaff(user)) return { project, staff: true, memberRole: member.role }
  if (member.role !== 'client') throw notFound('Project')
  return { project, staff: false, memberRole: member.role }
}

export async function projectStaffAccess(db: Db, user: User, projectId: string) {
  const access = await projectAccess(db, user, projectId)
  if (!access.staff) throw notFound('Project')
  return access
}

// ---- Who can open a conversation --------------------------------------------------------
// Bind order: ?1 = user id, ?2 = 1 if staff, ?3 = 1 if admin.
export const CONVERSATION_ACCESS = `(
  (c.kind IN ('direct', 'group') AND EXISTS (
     SELECT 1 FROM conversation_members cm WHERE cm.conversation_id = c.id AND cm.user_id = ?1))
  OR (c.kind IN ('inquiry', 'support') AND (?2 = 1 OR c.owner_id = ?1))
  OR (c.kind = 'project_client' AND (?3 = 1 OR EXISTS (
     SELECT 1 FROM project_members pm WHERE pm.project_id = c.project_id AND pm.user_id = ?1)))
  OR (c.kind = 'project_team' AND ?2 = 1 AND (?3 = 1 OR EXISTS (
     SELECT 1 FROM project_members pm WHERE pm.project_id = c.project_id AND pm.user_id = ?1)))
)`

export const accessArgs = (user: User) => [user.id, isStaff(user) ? 1 : 0, isAdmin(user) ? 1 : 0]

export async function conversationAccess(db: Db, user: User, conversationId: string) {
  const conv = await one<
    Row & { id: string; kind: string; project_id: string | null; owner_id: string | null }
  >(
    db,
    `SELECT c.* FROM conversations c WHERE c.id = ?4 AND ${CONVERSATION_ACCESS}`,
    ...accessArgs(user),
    conversationId,
  )
  if (!conv) throw notFound('Chat')
  return conv
}

/** Everyone who can read a conversation. Used for notifications. */
export async function conversationAudience(
  db: Db,
  conv: { id: string; kind: string; project_id: string | null; owner_id: string | null },
) {
  if (conv.kind === 'direct' || conv.kind === 'group')
    return (
      await all<{ user_id: string }>(
        db,
        'SELECT user_id FROM conversation_members WHERE conversation_id = ?',
        conv.id,
      )
    ).map((r) => r.user_id)
  if (conv.kind === 'inquiry' || conv.kind === 'support') {
    const staff = await staffIds(db)
    return conv.owner_id ? [...staff, conv.owner_id] : staff
  }
  const admins = await staffIds(db, true)
  const members = await all<{ user_id: string; role: string }>(
    db,
    'SELECT user_id, role FROM project_members WHERE project_id = ?',
    conv.project_id,
  )
  const ids = members
    .filter((m) => conv.kind === 'project_client' || m.role !== 'client')
    .map((m) => m.user_id)
  return [...new Set([...admins, ...ids])]
}

export async function staffIds(db: Db, adminsOnly = false) {
  const rows = await all<{ id: string }>(
    db,
    `SELECT id FROM users WHERE status = 'active' AND role IN (${adminsOnly ? "'admin','superadmin'" : "'employee','admin','superadmin'"})`,
  )
  return rows.map((r) => r.id)
}

// ---- Notifications, audit, activity -----------------------------------------------------

export async function notify(
  db: Db,
  userIds: Iterable<string>,
  n: { kind: string; title: string; body?: string | null; link?: string | null },
  skip?: string,
) {
  const ids = [...new Set(userIds)].filter((id) => id && id !== skip)
  if (!ids.length) return
  const t = now()
  await db.batch(
    ids.map((id) =>
      db
        .prepare(
          'INSERT INTO notifications (user_id, kind, title, body, link, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        )
        .bind(id, n.kind, n.title.slice(0, 160), n.body?.slice(0, 300) ?? null, n.link ?? null, t),
    ),
  )
}

export async function audit(
  c: Context<AppEnv>,
  action: string,
  target?: { type: string; id: string | null },
  detail?: Record<string, unknown>,
) {
  await run(
    c.get('db'),
    'INSERT INTO audit_log (actor_id, action, target_type, target_id, detail, ip, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    c.get('user')?.id ?? null,
    action,
    target?.type ?? null,
    target?.id ?? null,
    detail ? JSON.stringify(detail) : null,
    clientIp(c),
    now(),
  )
}

export async function logActivity(
  db: Db,
  projectId: string,
  actorId: string | null,
  kind: string,
  text: string,
  visibility: 'team' | 'client' = 'client',
) {
  await run(
    db,
    'INSERT INTO activity (project_id, actor_id, kind, text, visibility, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    projectId,
    actorId,
    kind,
    text.slice(0, 300),
    visibility,
    now(),
  )
}

/** A system line inside a chat, e.g. "Inquiry moved to Proposal". */
export async function systemMessage(
  db: Db,
  conversationId: string | null | undefined,
  body: string,
) {
  if (!conversationId) return
  const t = now()
  await run(
    db,
    `INSERT INTO messages (conversation_id, sender_id, kind, body, rev, created_at)
     VALUES (?, NULL, 'system', ?, nextval('message_rev'), ?)`,
    conversationId,
    body,
    t,
  )
  await run(db, 'UPDATE conversations SET last_message_at = ? WHERE id = ?', t, conversationId)
}

export async function createConversation(
  db: Db,
  kind: string,
  fields: {
    title?: string | null
    ownerId?: string | null
    projectId?: string | null
    inquiryId?: string | null
    createdBy?: string | null
  },
) {
  const id = newId()
  await run(
    db,
    `INSERT INTO conversations (id, kind, title, owner_id, project_id, inquiry_id, created_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    kind,
    fields.title ?? null,
    fields.ownerId ?? null,
    fields.projectId ?? null,
    fields.inquiryId ?? null,
    fields.createdBy ?? null,
    now(),
  )
  return id
}

// ---- Rate limits ------------------------------------------------------------------------

export async function limit(
  c: Context<AppEnv>,
  name: string,
  max: number,
  windowMs: number,
  key?: string,
) {
  const db = c.get('db')
  const t = now()
  const k = `${name}:${key ?? clientIp(c)}`
  const row = await one<{ count: number; reset_at: number }>(
    db,
    `INSERT INTO rate_limits (key, count, reset_at) VALUES (?1, 1, ?2)
     ON CONFLICT (key) DO UPDATE SET
       count = CASE WHEN rate_limits.reset_at < ?3 THEN 1 ELSE rate_limits.count + 1 END,
       reset_at = CASE WHEN rate_limits.reset_at < ?3 THEN ?2 ELSE rate_limits.reset_at END
     RETURNING count, reset_at`,
    k,
    t + windowMs,
    t,
  )
  if (Math.random() < 0.02)
    await run(db, 'DELETE FROM rate_limits WHERE reset_at < ?', t - 86_400_000)
  if (row && row.count > max) {
    const mins = Math.max(1, Math.ceil((row.reset_at - t) / 60_000))
    throw new HttpError(
      429,
      `Too many tries. Please wait ${mins} minute${mins === 1 ? '' : 's'} and try again.`,
    )
  }
}
