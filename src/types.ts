import type { Db } from './lib/db.ts'

export type Role = 'superadmin' | 'admin' | 'employee' | 'client'

export interface Env {
  /** Postgres connection string (Supabase Transaction pooler). Set as a Worker secret. */
  DATABASE_URL?: string
  /** Optional Cloudflare Hyperdrive binding in front of Supabase, for faster connections. */
  HYPERDRIVE?: { connectionString: string }
  /** One-time secret that lets the owners create the superadmin at /setup. */
  SETUP_TOKEN?: string
  /** Secret used to encrypt the credentials vault. Changing it makes old secrets unreadable. */
  VAULT_KEY?: string
  /** Comma-separated website origins allowed to call the API, e.g. https://sura.pages.dev */
  APP_ORIGINS?: string
}

export interface User {
  id: string
  email: string | null
  username: string | null
  name: string
  role: Role
  status: 'active' | 'suspended'
  company: string | null
  phone: string | null
  title: string | null
  bio: string | null
  tone: number
  show_on_site: number
  site_order: number
  created_at: number
  last_seen_at: number | null
}

export type AppEnv = {
  Bindings: Env
  Variables: { db: Db; user: User | null; sessionId: string | null }
}

export const ROLE_RANK: Record<Role, number> = { client: 0, employee: 1, admin: 2, superadmin: 3 }

export const isStaff = (u: Pick<User, 'role'>) => ROLE_RANK[u.role] >= 1
export const isAdmin = (u: Pick<User, 'role'>) => ROLE_RANK[u.role] >= 2
export const isSuper = (u: Pick<User, 'role'>) => u.role === 'superadmin'

/** What the browser is allowed to know about the signed-in person. */
export function publicUser(u: User) {
  return {
    id: u.id,
    name: u.name,
    email: u.email,
    username: u.username,
    role: u.role,
    company: u.company,
    phone: u.phone,
    title: u.title,
    bio: u.bio,
    tone: u.tone,
    showOnSite: Boolean(u.show_on_site),
    createdAt: u.created_at,
  }
}

/** Just enough to show someone in a list, chat or assignee picker. */
export const personCols = 'id, name, role, title, company, tone'
