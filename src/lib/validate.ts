import { badRequest } from './http.ts'

// Small input checkers. Each one either returns a clean value or throws a 400 that names the field,
// so the form can show the message next to the right box.

type TextOpts = { max?: number; min?: number; optional?: boolean; multiline?: boolean }

export function text(value: unknown, field: string, label: string, opts: TextOpts = {}) {
  const { max = 200, min = 1, optional = false, multiline = false } = opts
  if (value === undefined || value === null || value === '') {
    if (optional) return null
    throw badRequest(`${label} is required.`, field)
  }
  if (typeof value !== 'string') throw badRequest(`${label} should be text.`, field)
  // Strip control characters except line breaks/tabs in multiline fields.
  let v = value.replace(
    multiline ? /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g : /[\u0000-\u001f\u007f]/g,
    '',
  )
  v = multiline ? v.replace(/\r\n/g, '\n').trim() : v.replace(/\s+/g, ' ').trim()
  if (!v) {
    if (optional) return null
    throw badRequest(`${label} is required.`, field)
  }
  if (v.length < min) throw badRequest(`${label} needs at least ${min} characters.`, field)
  if (v.length > max) throw badRequest(`${label} can be up to ${max} characters.`, field)
  return v
}

export const req = (value: unknown, field: string, label: string, opts: TextOpts = {}) =>
  text(value, field, label, { ...opts, optional: false }) as string

export const opt = (value: unknown, field: string, label: string, opts: TextOpts = {}) =>
  text(value, field, label, { ...opts, optional: true })

export function email(value: unknown, field = 'email', optional = false) {
  const v = text(value, field, 'Email', { max: 160, optional })
  if (v === null) return null
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(v))
    throw badRequest('That email doesn’t look right.', field)
  return v.toLowerCase()
}

export function username(value: unknown, field = 'username') {
  const v = req(value, field, 'Username', { max: 32, min: 3 })
  if (!/^[a-zA-Z0-9._-]+$/.test(v))
    throw badRequest('Use letters, numbers, dots, dashes or underscores only.', field)
  return v
}

export function password(value: unknown, field = 'password') {
  if (typeof value !== 'string' || !value) throw badRequest('Password is required.', field)
  if (value.length < 10) throw badRequest('Use at least 10 characters.', field)
  if (value.length > 200) throw badRequest('That password is too long.', field)
  if (/^(.)\1+$/.test(value) || /^(0123456789|1234567890|password)/i.test(value))
    throw badRequest('That password is too easy to guess.', field)
  return value
}

export function oneOf<T extends string>(
  value: unknown,
  field: string,
  choices: readonly T[],
  fallback?: T,
): T {
  if ((value === undefined || value === null || value === '') && fallback !== undefined)
    return fallback
  if (typeof value !== 'string' || !choices.includes(value as T))
    throw badRequest(`Pick one of: ${choices.join(', ')}.`, field)
  return value as T
}

export function int(
  value: unknown,
  field: string,
  label: string,
  min: number,
  max: number,
  fallback?: number,
) {
  if ((value === undefined || value === null || value === '') && fallback !== undefined)
    return fallback
  const n = typeof value === 'string' ? Number(value) : value
  if (typeof n !== 'number' || !Number.isInteger(n) || n < min || n > max)
    throw badRequest(`${label} should be a whole number from ${min} to ${max}.`, field)
  return n
}

export function bool(value: unknown, fallback = false) {
  return typeof value === 'boolean' ? value : fallback
}

export function list(value: unknown, field: string, label: string, maxItems = 30, maxLength = 80) {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) throw badRequest(`${label} should be a list.`, field)
  if (value.length > maxItems) throw badRequest(`${label} can have up to ${maxItems} items.`, field)
  const out: string[] = []
  for (const item of value) {
    const v = text(item, field, label, { max: maxLength, optional: true })
    if (v && !out.includes(v)) out.push(v)
  }
  return out
}

export function url(value: unknown, field: string, label: string, optional = true) {
  const v = text(value, field, label, { max: 500, optional })
  if (v === null) return null
  let parsed: URL
  try {
    parsed = new URL(/^https?:\/\//i.test(v) ? v : `https://${v}`)
  } catch {
    throw badRequest(`${label} should be a web address.`, field)
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:')
    throw badRequest(`${label} should start with https://`, field)
  return parsed.toString()
}

export function date(value: unknown, field: string, label: string) {
  if (value === undefined || value === null || value === '') return null
  if (
    typeof value !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
    Number.isNaN(Date.parse(value))
  )
    throw badRequest(`${label} should be a date.`, field)
  return value
}

export function color(value: unknown, field: string) {
  if (typeof value !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(value))
    throw badRequest('Colors should look like #1a2b3c.', field)
  return value.toLowerCase()
}

export function slugify(value: string) {
  return (
    value
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[̀-ͯ]/g, '')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 60) || 'item'
  )
}
