import type { Context } from 'hono'

/** Throw this anywhere in a route. The app turns it into `{ error, field? }` JSON. */
export class HttpError extends Error {
  status: number
  field?: string
  constructor(status: number, message: string, field?: string) {
    super(message)
    this.status = status
    this.field = field
  }
}

export const badRequest = (message: string, field?: string) => new HttpError(400, message, field)
export const notFound = (what = 'That') => new HttpError(404, `${what} wasn't found.`)
export const forbidden = (message = "You don't have access to this.") => new HttpError(403, message)

const MAX_BODY = 64_000

export async function readBody(c: Context): Promise<Record<string, unknown>> {
  const type = c.req.header('content-type') ?? ''
  if (!type.includes('application/json')) throw new HttpError(415, 'Send JSON.')
  const text = await c.req.text()
  if (text.length > MAX_BODY) throw new HttpError(413, 'That is too much text to send at once.')
  try {
    const parsed: unknown = JSON.parse(text || '{}')
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error()
    return parsed as Record<string, unknown>
  } catch {
    throw badRequest('The request could not be read.')
  }
}

export function clientIp(c: Context) {
  return (
    c.req.header('cf-connecting-ip') ??
    c.req.header('x-forwarded-for')?.split(',')[0]?.trim() ??
    'local'
  )
}
