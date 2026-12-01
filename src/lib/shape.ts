import type { Row } from './db.ts'
import { parseJson } from './db.ts'

// Turn database rows into the camelCase objects the website uses. One place, so the frontend
// types in sura-frontend/src/lib/types.ts can mirror them.

export const template = (r: Row) => ({
  id: r.id,
  slug: r.slug,
  name: r.name,
  category: r.category,
  summary: r.summary,
  description: r.description,
  layout: r.layout,
  palette: parseJson(r.palette, {
    bg: '#f5f5f2',
    surface: '#ffffff',
    text: '#121314',
    accent: '#121314',
  }),
  font: r.font,
  features: parseJson<string[]>(r.features, []),
  pages: parseJson<string[]>(r.pages, []),
  tags: parseJson<string[]>(r.tags, []),
  priceNote: r.price_note ?? null,
  previewUrl: r.preview_url ?? null,
  status: r.status,
  featured: Boolean(r.featured),
  sort: r.sort,
  updatedAt: r.updated_at,
})

export const post = (r: Row, withBody = true) => ({
  id: r.id,
  slug: r.slug,
  kind: r.kind,
  title: r.title,
  summary: r.summary,
  ...(withBody ? { body: r.body } : {}),
  version: r.version ?? null,
  pinned: Boolean(r.pinned),
  status: r.status,
  author: r.author_name ?? null,
  publishedAt: r.published_at ?? null,
  updatedAt: r.updated_at,
})

export const faq = (r: Row) => ({
  id: r.id,
  question: r.question,
  answer: r.answer,
  category: r.category,
  sort: r.sort,
  published: Boolean(r.published),
})

export const review = (r: Row) => ({
  id: r.id,
  name: r.name,
  business: r.business ?? null,
  rating: r.rating,
  body: r.body,
  status: r.status,
  featured: Boolean(r.featured),
  reply: r.reply ?? null,
  projectId: r.project_id ?? null,
  createdAt: r.created_at,
})

export const person = (r: Row) => ({
  id: r.id,
  name: r.name,
  role: r.role,
  title: r.title ?? null,
  company: r.company ?? null,
  tone: r.tone ?? 0,
})

export const teamMember = (r: Row) => ({
  id: r.id,
  name: r.name,
  title: r.title ?? null,
  bio: r.bio ?? null,
  tone: r.tone ?? 0,
})

export const inquiry = (r: Row) => ({
  id: r.id,
  ref: r.ref,
  source: r.source,
  userId: r.user_id ?? null,
  name: r.name,
  email: r.email,
  phone: r.phone ?? null,
  businessName: r.business_name ?? null,
  businessType: r.business_type ?? null,
  websiteKind: r.website_kind ?? null,
  templateId: r.template_id ?? null,
  templateName: r.template_name ?? null,
  pages: parseJson<string[]>(r.pages, []),
  features: parseJson<string[]>(r.features, []),
  design: parseJson<Record<string, unknown>>(r.design, {}),
  budget: r.budget ?? null,
  timeline: r.timeline ?? null,
  details: r.details,
  status: r.status,
  assigneeId: r.assignee_id ?? null,
  assigneeName: r.assignee_name ?? null,
  followUpAt: r.follow_up_at ?? null,
  conversationId: r.conversation_id ?? null,
  projectId: r.project_id ?? null,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
})

export const project = (r: Row) => ({
  id: r.id,
  name: r.name,
  clientId: r.client_id ?? null,
  clientName: r.client_name ?? null,
  clientCompany: r.client_company ?? null,
  inquiryId: r.inquiry_id ?? null,
  templateId: r.template_id ?? null,
  status: r.status,
  progress: r.progress,
  summary: r.summary,
  previewUrl: r.preview_url ?? null,
  liveUrl: r.live_url ?? null,
  design: parseJson<Record<string, unknown>>(r.design, {}),
  startDate: r.start_date ?? null,
  dueDate: r.due_date ?? null,
  clientChannelId: r.client_channel_id ?? null,
  teamChannelId: r.team_channel_id ?? null,
  openTasks: r.open_tasks ?? undefined,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
})

export const task = (r: Row) => ({
  id: r.id,
  projectId: r.project_id,
  projectName: r.project_name ?? undefined,
  title: r.title,
  description: r.description,
  status: r.status,
  priority: r.priority,
  assigneeId: r.assignee_id ?? null,
  assigneeName: r.assignee_name ?? null,
  dueDate: r.due_date ?? null,
  sort: r.sort,
  comments: r.comments ?? 0,
  createdAt: r.created_at,
  completedAt: r.completed_at ?? null,
})

export const quote = (r: Row) => {
  const items = parseJson<{ label: string; qty: number; amount: number }[]>(r.items, [])
  return {
    id: r.id,
    title: r.title,
    items,
    total: items.reduce((sum, i) => sum + i.qty * i.amount, 0),
    currency: r.currency,
    status: r.status,
    dueDate: r.due_date ?? null,
    note: r.note,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }
}
