// Passwords: PBKDF2-SHA256, 100k rounds (the most Cloudflare Workers allows), 16-byte salt.
// Stored as "pbkdf2$<rounds>$<salt b64>$<hash b64>" so the rounds can change later.

const ROUNDS = 100_000
const enc = new TextEncoder()

export const toB64 = (bytes: ArrayBuffer | Uint8Array) => {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
  let s = ''
  for (const b of arr) s += String.fromCharCode(b)
  return btoa(s)
}
export const fromB64 = (value: string) => Uint8Array.from(atob(value), (c) => c.charCodeAt(0))
const toB64Url = (bytes: Uint8Array) =>
  toB64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')

async function derive(password: string, salt: Uint8Array, rounds: number) {
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, [
    'deriveBits',
  ])
  return new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: 'PBKDF2', hash: 'SHA-256', salt, iterations: rounds },
      key,
      256,
    ),
  )
}

export async function hashPassword(password: string) {
  const salt = crypto.getRandomValues(new Uint8Array(16))
  const hash = await derive(password, salt, ROUNDS)
  return `pbkdf2$${ROUNDS}$${toB64(salt)}$${toB64(hash)}`
}

export async function verifyPassword(password: string, stored: string) {
  const [scheme, rounds, salt, hash] = stored.split('$')
  if (scheme !== 'pbkdf2' || !rounds || !salt || !hash) return false
  const actual = await derive(password, fromB64(salt), Number(rounds))
  return sameBytes(actual, fromB64(hash))
}

function sameBytes(a: Uint8Array, b: Uint8Array) {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!
  return diff === 0
}

/** Random token for cookies, invite links and reset links. */
export const randomToken = (bytes = 32) => toB64Url(crypto.getRandomValues(new Uint8Array(bytes)))

export async function sha256(value: string) {
  return toB64Url(new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(value))))
}

// Vault: AES-GCM with a key made from the VAULT_KEY secret. Output "v1.<iv>.<ciphertext>".
async function vaultKey(secret: string) {
  const raw = await crypto.subtle.digest('SHA-256', enc.encode(secret))
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt'])
}

export async function seal(secret: string, plain: string) {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const data = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    await vaultKey(secret),
    enc.encode(plain),
  )
  return `v1.${toB64(iv)}.${toB64(data)}`
}

export async function open(secret: string, sealed: string) {
  const [v, iv, data] = sealed.split('.')
  if (v !== 'v1' || !iv || !data) throw new Error('Unknown vault format')
  const plain = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: fromB64(iv) },
    await vaultKey(secret),
    fromB64(data),
  )
  return new TextDecoder().decode(plain)
}
