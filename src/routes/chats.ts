import { Hono } from 'hono'
import type { AppEnv, User } from '../types.ts'
import { isAdmin, isStaff, personCols } from '../types.ts'
import type { Db, Row } from '../lib/db.ts'
import { IN_IDS, IN_LIST, all, one, run, now } from '../lib/db.ts'
import { readBody, badRequest, forbidden, notFound } from '../lib/http.ts'
import { req } from '../lib/validate.ts'
import { needUser, needRole } from '../lib/session.ts'
import {
  CONVERSATION_ACCESS,
  accessArgs,
  conversationAccess,
  conversationAudience,
  createConversation,
  limit,
  notify,
  staffIds,
  systemMessage,
} from '../lib/guard.ts'
import * as shape from '../lib/shape.ts'

// Chat works by polling: the browser asks for changes since the last `rev` it saw.
// Every insert/edit/delete/reaction gives the message a new, higher rev.

export const chats = new Hono<AppEnv>()

export const REACTIONS = ['👍', '❤️', '😂', '🎉', '👀', '✅'] as const
const NEXT_REV = "nextval('message_rev')"
// Two sends can commit out of order, so a poll looks a little further back and the browser
// merges by message id. Cheap, and no message is ever missed.
const REV_OVERLAP = 20

const LIST_SQL = `
  SELECT c.*, p.name AS project_name, i.ref AS inquiry_ref, i.business_name AS inquiry_business,
    o.name AS owner_name, o.company AS owner_company,
    (SELECT m.body FROM messages m WHERE m.conversation_id = c.id AND m.deleted_at IS NULL ORDER BY m.id DESC LIMIT 1) AS last_body,
    (SELECT m.kind FROM messages m WHERE m.conversation_id = c.id AND m.deleted_at IS NULL ORDER BY m.id DESC LIMIT 1) AS last_kind,
    (SELECT u.name FROM messages m JOIN users u ON u.id = m.sender_id WHERE m.conversation_id = c.id AND m.deleted_at IS NULL ORDER BY m.id DESC LIMIT 1) AS last_sender,
    (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id AND m.deleted_at IS NULL AND m.kind = 'text'
       AND (m.sender_id IS NULL OR m.sender_id != ?1)
       AND m.id > COALESCE((SELECT r.last_read_id FROM conversation_reads r WHERE r.conversation_id = c.id AND r.user_id = ?1), 0)) AS unread
  FROM conversations c
  LEFT JOIN projects p ON p.id = c.project_id
  LEFT JOIN inquiries i ON i.id = c.inquiry_id
  LEFT JOIN users o ON o.id = c.owner_id`

async function membersOf(db: Db, ids: string[]) {
  if (!ids.length) return new Map<string, Row[]>()
  const rows = await all(
    db,
    `SELECT cm.conversation_id, u.id, u.name, u.role, u.title, u.company, u.tone, u.last_seen_at FROM conversation_members cm
     JOIN users u ON u.id = cm.user_id WHERE cm.conversation_id IN ${IN_LIST}`,
    JSON.stringify(ids),
  )
  const map = new Map<string, Row[]>()
  for (const r of rows) {
    const list = map.get(r.conversation_id as string) ?? []
    list.push(r)
    map.set(r.conversation_id as string, list)
  }
  return map
}

function titleFor(c: Row, me: User, members: Row[]) {
  switch (c.kind) {
    case 'direct':
      return (members.find((m) => m.id !== me.id)?.name as string) ?? 'Just you'
    case 'group':
      return (c.title as string) || members.map((m) => m.name).join(', ')
    case 'project_client':
      return (c.project_name as string) ?? 'Project'
    case 'project_team':
      return `${c.project_name ?? 'Project'} · team`
    case 'inquiry':
      return `${c.inquiry_business ?? 'Inquiry'} · ${c.inquiry_ref ?? ''}`.trim()
    case 'support':
      return isStaff(me)
        ? `${c.owner_name ?? 'Client'}${c.owner_company ? ` · ${c.owner_company}` : ''}`
        : 'Sura team'
    default:
      return 'Chat'
  }
}

function summary(c: Row, me: User, members: Row[]) {
  return {
    id: c.id,
    kind: c.kind,
    title: titleFor(c, me, members),
    projectId: c.project_id ?? null,
    inquiryId: c.inquiry_id ?? null,
    ownerId: c.owner_id ?? null,
    members: members.map((m) => ({ ...shape.person(m), lastSeenAt: m.last_seen_at })),
    lastMessageAt: c.last_message_at ?? c.created_at,
    lastBody: c.last_body ? String(c.last_body).slice(0, 120) : null,
    lastKind: c.last_kind ?? null,
    lastSender: c.last_sender ?? null,
    unread: Number(c.unread ?? 0),
  }
}

chats.get('/', async (c) => {
  const user = needUser(c)
  const db = c.get('db')
  const rows = await all(
    db,
    `${LIST_SQL} WHERE ${CONVERSATION_ACCESS} ORDER BY COALESCE(c.last_message_at, c.created_at) DESC LIMIT 300`,
    ...accessArgs(user),
  )
  const members = await membersOf(
    db,
    rows.filter((r) => r.kind === 'direct' || r.kind === 'group').map((r) => r.id as string),
  )
  return c.json({ chats: rows.map((r) => summary(r, user, members.get(r.id as string) ?? [])) })
})

chats.get('/unread', async (c) => {
  const user = needUser(c)
  const row = await one<{ n: number }>(
    c.get('db'),
    `SELECT COALESCE(SUM(unread), 0)::int AS n FROM (${LIST_SQL} WHERE ${CONVERSATION_ACCESS}) x`,
    ...accessArgs(user),
  )
  return c.json({ unread: row?.n ?? 0 })
})

/** Team messenger: start a direct chat (returns the existing one if there is one) or a group. */
chats.post('/', async (c) => {
  const user = needRole(c, 'employee')
  const body = await readBody(c)
  const db = c.get('db')
  const ids = Array.isArray(body.userIds)
    ? [...new Set(body.userIds.map(String))].filter((id) => id !== user.id)
    : []
  if (!ids.length) throw badRequest('Pick at least one person.', 'userIds')
  if (ids.length > 50) throw badRequest('Up to 50 people per group.', 'userIds')
  const found = await all<{ id: string }>(
    db,
    `SELECT id FROM users WHERE status = 'active' AND role != 'client' AND id IN ${IN_LIST}`,
    JSON.stringify(ids),
  )
  if (found.length !== ids.length)
    throw badRequest('Team chats are for team members only.', 'userIds')

  if (body.kind !== 'group' && ids.length === 1) {
    const existing = await one<{ id: string }>(
      db,
      `SELECT c.id FROM conversations c WHERE c.kind = 'direct'
       AND EXISTS (SELECT 1 FROM conversation_members a WHERE a.conversation_id = c.id AND a.user_id = ?)
       AND EXISTS (SELECT 1 FROM conversation_members b WHERE b.conversation_id = c.id AND b.user_id = ?)`,
      user.id,
      ids[0],
    )
    if (existing) return c.json({ id: existing.id })
  }
  const kind = body.kind === 'group' || ids.length > 1 ? 'group' : 'direct'
  const title = kind === 'group' ? req(body.title, 'title', 'Group name', { max: 60 }) : null
  const id = await createConversation(db, kind, { title, createdBy: user.id })
  const t = now()
  await db.batch(
    [user.id, ...ids].map((uid) =>
      db
        .prepare(
          'INSERT INTO conversation_members (conversation_id, user_id, joined_at) VALUES (?, ?, ?)',
        )
        .bind(id, uid, t),
    ),
  )
  if (kind === 'group') await systemMessage(db, id, `${user.name} made the group “${title}”.`)
  return c.json({ id }, 201)
})

/** A client's general line to the team. Made the first time they open it. */
chats.post('/support', async (c) => {
  const user = needUser(c)
  if (isStaff(user)) throw badRequest('This is for client accounts.')
  const db = c.get('db')
  const existing = await one<{ id: string }>(
    db,
    "SELECT id FROM conversations WHERE kind = 'support' AND owner_id = ?",
    user.id,
  )
  if (existing) return c.json({ id: existing.id })
  const id = await createConversation(db, 'support', { ownerId: user.id, createdBy: user.id })
  await systemMessage(
    db,
    id,
    'Ask us anything here. Questions, ideas, or just to say hi. The whole team can see this chat.',
  )
  return c.json({ id }, 201)
})

chats.get('/:id', async (c) => {
  const user = needUser(c)
  const db = c.get('db')
  const conv = await conversationAccess(db, user, c.req.param('id'))
  const row = await one(db, `${LIST_SQL} WHERE c.id = ?2`, user.id, conv.id)
  const members = (await membersOf(db, [conv.id])).get(conv.id) ?? []
  // Everyone who can read it, for "Seen by" and @names.
  const audienceIds = await conversationAudience(db, conv)
  const audience = await all(
    db,
    `SELECT ${personCols}, last_seen_at FROM users WHERE id IN ${IN_LIST} ORDER BY role = 'client' DESC, name`,
    JSON.stringify(audienceIds),
  )
  return c.json({
    chat: summary(row!, user, members),
    people: audience.map((p) => ({ ...shape.person(p), lastSeenAt: p.last_seen_at })),
    canManage: conv.kind === 'group' && members.some((m) => m.id === user.id),
  })
})

async function messagesOut(db: Db, rows: Row[], userId: string) {
  if (!rows.length) return []
  const ids = rows.map((r) => r.id)
  const reactions = await all<{ message_id: number; emoji: string; user_id: string }>(
    db,
    `SELECT message_id, emoji, user_id FROM message_reactions WHERE message_id IN ${IN_IDS}`,
    JSON.stringify(ids),
  )
  const replyIds = rows.map((r) => r.reply_to).filter(Boolean)
  const replies = replyIds.length
    ? await all(
        db,
        `SELECT m.id, m.body, m.deleted_at, u.name FROM messages m LEFT JOIN users u ON u.id = m.sender_id WHERE m.id IN ${IN_IDS}`,
        JSON.stringify(replyIds),
      )
    : []
  return rows.map((m) => {
    const mine = reactions.filter((r) => r.message_id === m.id)
    const grouped: Record<string, { count: number; mine: boolean; userIds: string[] }> = {}
    for (const r of mine) {
      const g = (grouped[r.emoji] ??= { count: 0, mine: false, userIds: [] })
      g.count++
      g.userIds.push(r.user_id)
      if (r.user_id === userId) g.mine = true
    }
    const reply = replies.find((r) => r.id === m.reply_to)
    return {
      id: m.id,
      kind: m.kind,
      senderId: m.sender_id ?? null,
      senderName: m.sender_name ?? null,
      senderTone: m.sender_tone ?? 0,
      senderRole: m.sender_role ?? null,
      body: m.deleted_at ? '' : m.body,
      replyTo: reply
        ? {
            id: reply.id,
            body: reply.deleted_at ? '' : String(reply.body).slice(0, 140),
            name: reply.name ?? null,
            deleted: Boolean(reply.deleted_at),
          }
        : null,
      reactions: Object.entries(grouped).map(([emoji, g]) => ({ emoji, ...g })),
      editedAt: m.edited_at ?? null,
      deleted: Boolean(m.deleted_at),
      createdAt: m.created_at,
      rev: m.rev,
    }
  })
}

const MSG_SELECT = `SELECT m.*, u.name AS sender_name, u.tone AS sender_tone, u.role AS sender_role
  FROM messages m LEFT JOIN users u ON u.id = m.sender_id`

/**
 * ?since=<rev>  → everything that changed after that rev (new, edited, deleted, reacted)
 * ?before=<id>  → an older page for scrolling up
 * neither       → the latest page
 */
chats.get('/:id/messages', async (c) => {
  const user = needUser(c)
  const db = c.get('db')
  const conv = await conversationAccess(db, user, c.req.param('id'))
  const since = Number(c.req.query('since'))
  const before = Number(c.req.query('before'))
  let rows: Row[]
  if (Number.isFinite(since) && since > 0) {
    rows = await all(
      db,
      `${MSG_SELECT} WHERE m.conversation_id = ? AND m.rev > ? ORDER BY m.id LIMIT 200`,
      conv.id,
      since - REV_OVERLAP,
    )
  } else if (Number.isFinite(before) && before > 0) {
    rows = (
      await all(
        db,
        `${MSG_SELECT} WHERE m.conversation_id = ? AND m.id < ? ORDER BY m.id DESC LIMIT 40`,
        conv.id,
        before,
      )
    ).reverse()
  } else {
    rows = (
      await all(
        db,
        `${MSG_SELECT} WHERE m.conversation_id = ? ORDER BY m.id DESC LIMIT 40`,
        conv.id,
      )
    ).reverse()
  }
  const [revRow, reads] = await Promise.all([
    one<{ rev: number }>(
      db,
      'SELECT COALESCE(MAX(rev), 0) AS rev FROM messages WHERE conversation_id = ?',
      conv.id,
    ),
    all<{ user_id: string; last_read_id: number }>(
      db,
      'SELECT user_id, last_read_id FROM conversation_reads WHERE conversation_id = ?',
      conv.id,
    ),
  ])
  return c.json({
    messages: await messagesOut(db, rows, user.id),
    rev: revRow?.rev ?? 0,
    hasMore: !(Number.isFinite(since) && since > 0) && rows.length === 40,
    reads: reads.map((r) => ({ userId: r.user_id, lastReadId: r.last_read_id })),
  })
})

chats.post('/:id/messages', async (c) => {
  const user = needUser(c)
  const db = c.get('db')
  const conv = await conversationAccess(db, user, c.req.param('id'))
  await limit(c, 'chat-send', 40, 60_000, user.id)
  const body = await readBody(c)
  const text = req(body.body, 'body', 'Message', { max: 4000, multiline: true })
  const clientKey = typeof body.clientKey === 'string' ? body.clientKey.slice(0, 64) : null
  if (clientKey) {
    const dupe = await one<{ id: number }>(
      db,
      'SELECT id FROM messages WHERE conversation_id = ? AND sender_id = ? AND client_key = ?',
      conv.id,
      user.id,
      clientKey,
    )
    if (dupe) return c.json({ id: dupe.id })
  }
  let replyTo: number | null = null
  if (body.replyTo) {
    replyTo = Number(body.replyTo)
    if (
      !(await one(
        db,
        'SELECT id FROM messages WHERE id = ? AND conversation_id = ?',
        replyTo,
        conv.id,
      ))
    )
      replyTo = null
  }
  const t = now()
  const inserted = await one<{ id: number }>(
    db,
    `INSERT INTO messages (conversation_id, sender_id, body, reply_to, client_key, rev, created_at) VALUES (?, ?, ?, ?, ?, ${NEXT_REV}, ?) RETURNING id`,
    conv.id,
    user.id,
    text,
    replyTo,
    clientKey,
    t,
  )
  const id = Number(inserted!.id)
  await run(db, 'UPDATE conversations SET last_message_at = ? WHERE id = ?', t, conv.id)
  await markRead(db, conv.id, user.id, id)

  // A client writing in a chat with no one assigned yet: let the team know once.
  if (!isStaff(user) && (conv.kind === 'support' || conv.kind === 'inquiry')) {
    const recent = await one<{ n: number }>(
      db,
      "SELECT COUNT(*) AS n FROM messages WHERE conversation_id = ? AND sender_id = ? AND created_at > ? AND kind = 'text'",
      conv.id,
      user.id,
      t - 30 * 60_000,
    )
    if ((recent?.n ?? 0) <= 1)
      await notify(db, await staffIds(db), {
        kind: 'message',
        title: `${user.name} sent a message`,
        body: text.slice(0, 140),
        link: `/app/messages/${conv.id}`,
      })
  }
  return c.json({ id }, 201)
})

async function ownMessage(
  db: Db,
  user: User,
  convId: string,
  messageId: string,
  allowAdmin = false,
) {
  const m = await one<{ id: number; sender_id: string; deleted_at: number | null; kind: string }>(
    db,
    'SELECT id, sender_id, deleted_at, kind FROM messages WHERE id = ? AND conversation_id = ?',
    Number(messageId),
    convId,
  )
  if (!m || m.deleted_at) throw notFound('Message')
  if (m.sender_id !== user.id && !(allowAdmin && isAdmin(user)))
    throw forbidden('You can only change your own messages.')
  return m
}

chats.patch('/:id/messages/:mid', async (c) => {
  const user = needUser(c)
  const db = c.get('db')
  const conv = await conversationAccess(db, user, c.req.param('id'))
  const m = await ownMessage(db, user, conv.id, c.req.param('mid'))
  const body = await readBody(c)
  await run(
    db,
    `UPDATE messages SET body = ?, edited_at = ?, rev = ${NEXT_REV} WHERE id = ?`,
    req(body.body, 'body', 'Message', { max: 4000, multiline: true }),
    now(),
    m.id,
  )
  return c.json({ ok: true })
})

chats.delete('/:id/messages/:mid', async (c) => {
  const user = needUser(c)
  const db = c.get('db')
  const conv = await conversationAccess(db, user, c.req.param('id'))
  const m = await ownMessage(db, user, conv.id, c.req.param('mid'), true)
  await run(
    db,
    `UPDATE messages SET body = '', deleted_at = ?, rev = ${NEXT_REV} WHERE id = ?`,
    now(),
    m.id,
  )
  await run(db, 'DELETE FROM message_reactions WHERE message_id = ?', m.id)
  return c.json({ ok: true })
})

chats.post('/:id/messages/:mid/react', async (c) => {
  const user = needUser(c)
  const db = c.get('db')
  const conv = await conversationAccess(db, user, c.req.param('id'))
  const body = await readBody(c)
  const emoji = String(body.emoji ?? '')
  if (!(REACTIONS as readonly string[]).includes(emoji))
    throw badRequest('Pick one of the reactions.', 'emoji')
  const m = await one<{ id: number }>(
    db,
    "SELECT id FROM messages WHERE id = ? AND conversation_id = ? AND deleted_at IS NULL AND kind = 'text'",
    Number(c.req.param('mid')),
    conv.id,
  )
  if (!m) throw notFound('Message')
  const had = await one(
    db,
    'SELECT 1 FROM message_reactions WHERE message_id = ? AND user_id = ? AND emoji = ?',
    m.id,
    user.id,
    emoji,
  )
  if (had)
    await run(
      db,
      'DELETE FROM message_reactions WHERE message_id = ? AND user_id = ? AND emoji = ?',
      m.id,
      user.id,
      emoji,
    )
  else
    await run(
      db,
      'INSERT INTO message_reactions (message_id, user_id, emoji) VALUES (?, ?, ?)',
      m.id,
      user.id,
      emoji,
    )
  await run(db, `UPDATE messages SET rev = ${NEXT_REV} WHERE id = ?`, m.id)
  return c.json({ ok: true })
})

async function markRead(db: Db, convId: string, userId: string, lastId: number) {
  await run(
    db,
    `INSERT INTO conversation_reads (conversation_id, user_id, last_read_id) VALUES (?1, ?2, ?3)
     ON CONFLICT (conversation_id, user_id) DO UPDATE SET last_read_id = GREATEST(conversation_reads.last_read_id, excluded.last_read_id)`,
    convId,
    userId,
    lastId,
  )
}

chats.post('/:id/read', async (c) => {
  const user = needUser(c)
  const db = c.get('db')
  const conv = await conversationAccess(db, user, c.req.param('id'))
  const body = await readBody(c)
  const lastId = Number(body.lastId)
  if (!Number.isInteger(lastId) || lastId < 0) throw badRequest('Bad message id.')
  await markRead(db, conv.id, user.id, lastId)
  return c.json({ ok: true })
})

// ---- Groups -----------------------------------------------------------------------------

async function myGroup(db: Db, user: User, id: string) {
  const conv = await conversationAccess(db, user, id)
  if (conv.kind !== 'group') throw badRequest('Only group chats can be changed.')
  return conv
}

chats.patch('/:id', async (c) => {
  const user = needUser(c)
  const db = c.get('db')
  const conv = await myGroup(db, user, c.req.param('id'))
  const body = await readBody(c)
  const title = req(body.title, 'title', 'Group name', { max: 60 })
  await run(db, 'UPDATE conversations SET title = ? WHERE id = ?', title, conv.id)
  await systemMessage(db, conv.id, `${user.name} renamed the group to “${title}”.`)
  return c.json({ ok: true })
})

chats.post('/:id/members', async (c) => {
  const user = needRole(c, 'employee')
  const db = c.get('db')
  const conv = await myGroup(db, user, c.req.param('id'))
  const body = await readBody(c)
  const ids = Array.isArray(body.userIds) ? body.userIds.map(String).slice(0, 50) : []
  const people = await all<{ id: string; name: string }>(
    db,
    `SELECT id, name FROM users WHERE status = 'active' AND role != 'client' AND id IN ${IN_LIST}`,
    JSON.stringify(ids),
  )
  const t = now()
  for (const p of people) {
    await run(
      db,
      'INSERT INTO conversation_members (conversation_id, user_id, joined_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING',
      conv.id,
      p.id,
      t,
    )
  }
  if (people.length)
    await systemMessage(db, conv.id, `${user.name} added ${people.map((p) => p.name).join(', ')}.`)
  return c.json({ ok: true })
})

chats.delete('/:id/members/:userId', async (c) => {
  const user = needUser(c)
  const db = c.get('db')
  const conv = await myGroup(db, user, c.req.param('id'))
  const target = c.req.param('userId') === 'me' ? user.id : c.req.param('userId')
  const person = await one<{ name: string }>(db, 'SELECT name FROM users WHERE id = ?', target)
  await run(
    db,
    'DELETE FROM conversation_members WHERE conversation_id = ? AND user_id = ?',
    conv.id,
    target,
  )
  await systemMessage(
    db,
    conv.id,
    target === user.id
      ? `${user.name} left the group.`
      : `${user.name} removed ${person?.name ?? 'someone'}.`,
  )
  return c.json({ ok: true })
})

// ---- Notifications + one cheap poll for the badges ---------------------------------------

export const notifications = new Hono<AppEnv>()

notifications.get('/', async (c) => {
  const user = needUser(c)
  const rows = await all(
    c.get('db'),
    'SELECT * FROM notifications WHERE user_id = ? ORDER BY id DESC LIMIT 60',
    user.id,
  )
  return c.json({
    notifications: rows.map((n) => ({
      id: n.id,
      kind: n.kind,
      title: n.title,
      body: n.body,
      link: n.link,
      read: Boolean(n.read_at),
      createdAt: n.created_at,
    })),
  })
})

notifications.post('/read', async (c) => {
  const user = needUser(c)
  const body = await readBody(c)
  const db = c.get('db')
  if (Array.isArray(body.ids) && body.ids.length)
    await run(
      db,
      `UPDATE notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL AND id IN ${IN_IDS}`,
      now(),
      user.id,
      JSON.stringify(body.ids.map(Number)),
    )
  else
    await run(
      db,
      'UPDATE notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL',
      now(),
      user.id,
    )
  return c.json({ ok: true })
})

notifications.delete('/', async (c) => {
  const user = needUser(c)
  await run(
    c.get('db'),
    'DELETE FROM notifications WHERE user_id = ? AND read_at IS NOT NULL',
    user.id,
  )
  return c.json({ ok: true })
})

export const pulse = new Hono<AppEnv>()

pulse.get('/', async (c) => {
  const user = c.get('user')
  if (!user) return c.json({ signedIn: false })
  const db = c.get('db')
  const [chatRow, noteRow, latest] = await Promise.all([
    one<{ n: number }>(
      db,
      `SELECT COALESCE(SUM(unread), 0)::int AS n FROM (${LIST_SQL} WHERE ${CONVERSATION_ACCESS}) x`,
      ...accessArgs(user),
    ),
    one<{ n: number }>(
      db,
      'SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND read_at IS NULL',
      user.id,
    ),
    one<{ id: number; title: string; link: string | null }>(
      db,
      'SELECT id, title, link FROM notifications WHERE user_id = ? AND read_at IS NULL ORDER BY id DESC LIMIT 1',
      user.id,
    ),
  ])
  return c.json({ signedIn: true, chats: chatRow?.n ?? 0, notifications: noteRow?.n ?? 0, latest })
})
