// "Sign in with Arsela": staff sign in through the Arsela App Hub (OpenID
// Connect: code + PKCE + client secret). The App Hub only lets through
// people allowed to open the Weekly Brief (its company and per-person
// rules), so no separate list is kept here.
//
// A successful sign-in creates an ordinary reader session (src/readerAuth.ts)
// with source 'arsela' and the person's email, so the Reader Access
// dashboard lists it, tracks it and can revoke it like any other. It is
// view-only unless the email is in app_settings.arsela_editor_emails.
//
// Settings: ARSELA_CLIENT_ID and ARSELA_CLIENT_SECRET (secrets);
// ARSELA_ISSUER defaults to the live App Hub.

import { Hono } from 'hono'
import type { Context } from 'hono'
import type { AppEnv, Bindings } from './types'
import { createReaderSession, buildReaderSetCookie, isArselaEditor } from './readerAuth'

const DEFAULT_ISSUER = 'https://arsela-app-hub.arsela.workers.dev'
const STATE_COOKIE = 'mvb_arsela_state'
const enc = new TextEncoder()

export const isArselaConfigured = (env: Bindings) => Boolean(env.ARSELA_CLIENT_ID && env.ARSELA_CLIENT_SECRET)
const issuerOf = (env: Bindings) => (env.ARSELA_ISSUER || DEFAULT_ISSUER).replace(/\/$/, '')
const callbackUrl = (reqUrl: string) => `${new URL(reqUrl).origin}/auth/arsela/callback`

function b64url(bytes: ArrayBuffer | Uint8Array) {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
  let s = ''
  for (const b of arr) s += String.fromCharCode(b)
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}
function b64urlBytes(s: string) {
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4))
  return Uint8Array.from(bin, (ch) => ch.charCodeAt(0))
}
const random = (n = 32) => b64url(crypto.getRandomValues(new Uint8Array(n)))
const decodeJson = <T>(part: string) => JSON.parse(new TextDecoder().decode(b64urlBytes(part))) as T

async function hmac(secret: string, data: string) {
  const key = await crypto.subtle.importKey('raw', enc.encode(`mvb-arsela-state:${secret}`), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  return b64url(await crypto.subtle.sign('HMAC', key, enc.encode(data)))
}
function sameString(a: string, b: string) {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}
function readCookie(header: string | undefined, name: string) {
  const m = header?.match(new RegExp(`(?:^|; )${name}=([^;]*)`))
  return m ? decodeURIComponent(m[1]) : ''
}
function stateCookie(c: Context, value: string, maxAge: number) {
  const secure = new URL(c.req.url).protocol === 'https:' ? '; Secure' : ''
  c.header('Set-Cookie', `${STATE_COOKIE}=${encodeURIComponent(value)}; HttpOnly; Path=/auth/arsela; Max-Age=${maxAge}; SameSite=Lax${secure}`, { append: true })
}
const loginError = (c: Context, code: string) => c.redirect(`/login?error=${encodeURIComponent(code)}`, 302)

let jwksCache: { at: number; issuer: string; keys: (JsonWebKey & { kid?: string })[] } | null = null
async function hubKeys(issuer: string, refresh = false) {
  if (!refresh && jwksCache && jwksCache.issuer === issuer && Date.now() - jwksCache.at < 3600_000) return jwksCache.keys
  const res = await fetch(`${issuer}/oauth/jwks`, { headers: { accept: 'application/json' } })
  if (!res.ok) throw new Error(`jwks ${res.status}`)
  const { keys } = (await res.json()) as { keys: (JsonWebKey & { kid?: string })[] }
  jwksCache = { at: Date.now(), issuer, keys }
  return keys
}

async function verifyIdToken(idToken: string, env: Bindings, nonce: string) {
  const issuer = issuerOf(env)
  const [h, p, s] = idToken.split('.')
  if (!h || !p || !s) throw new Error('malformed')
  const header = decodeJson<{ alg?: string; kid?: string }>(h)
  if (header.alg !== 'RS256') throw new Error('alg')
  let jwk = (await hubKeys(issuer)).find((k) => k.kid === header.kid)
  if (!jwk) jwk = (await hubKeys(issuer, true)).find((k) => k.kid === header.kid)
  if (!jwk) throw new Error('unknown key')
  const key = await crypto.subtle.importKey('jwk', { kty: 'RSA', n: jwk.n, e: jwk.e, alg: 'RS256', ext: true }, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify'])
  if (!(await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64urlBytes(s), enc.encode(`${h}.${p}`)))) throw new Error('signature')
  const claims = decodeJson<Record<string, any>>(p)
  const now = Math.floor(Date.now() / 1000)
  if (claims.iss !== issuer) throw new Error('issuer')
  if (claims.aud !== env.ARSELA_CLIENT_ID) throw new Error('audience')
  if (typeof claims.exp !== 'number' || claims.exp < now - 60) throw new Error('expired')
  if (claims.nonce !== nonce) throw new Error('nonce')
  if (typeof claims.email !== 'string' || !claims.email) throw new Error('email')
  return claims as { email: string; name?: string; sub: string }
}

export const arselaAuth = new Hono<AppEnv>()

arselaAuth.get('/start', async (c) => {
  if (!isArselaConfigured(c.env)) return loginError(c, 'arsela_not_configured')
  const state = random()
  const nonce = random()
  const verifier = random(48)
  const challenge = b64url(await crypto.subtle.digest('SHA-256', enc.encode(verifier)))
  const payload = b64url(enc.encode(JSON.stringify({ state, nonce, verifier, exp: Date.now() + 10 * 60_000 })))
  stateCookie(c, `${payload}.${await hmac(c.env.ARSELA_CLIENT_SECRET!, payload)}`, 600)
  const u = new URL(`${issuerOf(c.env)}/oauth/authorize`)
  u.search = new URLSearchParams({
    response_type: 'code',
    client_id: c.env.ARSELA_CLIENT_ID!,
    redirect_uri: callbackUrl(c.req.url),
    scope: 'openid email profile',
    state,
    nonce,
    code_challenge: challenge,
    code_challenge_method: 'S256',
  }).toString()
  return c.redirect(u.toString(), 302)
})

arselaAuth.get('/callback', async (c) => {
  if (!isArselaConfigured(c.env)) return loginError(c, 'arsela_not_configured')
  const raw = readCookie(c.req.header('Cookie'), STATE_COOKIE)
  stateCookie(c, '', 0) // one use
  const [payload, sig] = raw.split('.')
  if (!payload || !sig || !sameString(sig, await hmac(c.env.ARSELA_CLIENT_SECRET!, payload))) return loginError(c, 'arsela_expired')
  const saved = decodeJson<{ state: string; nonce: string; verifier: string; exp: number }>(payload)
  if (saved.exp < Date.now() || c.req.query('state') !== saved.state) return loginError(c, 'arsela_expired')
  if (c.req.query('iss') && c.req.query('iss') !== issuerOf(c.env)) return loginError(c, 'arsela_failed')
  const err = c.req.query('error')
  if (err) return loginError(c, err === 'access_denied' ? 'arsela_no_access' : 'arsela_failed')
  const code = c.req.query('code')
  if (!code) return loginError(c, 'arsela_failed')

  let claims: { email: string; name?: string }
  try {
    const res = await fetch(`${issuerOf(c.env)}/oauth/token`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        accept: 'application/json',
        authorization: `Basic ${btoa(`${encodeURIComponent(c.env.ARSELA_CLIENT_ID!)}:${encodeURIComponent(c.env.ARSELA_CLIENT_SECRET!)}`)}`,
      },
      body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: callbackUrl(c.req.url), code_verifier: saved.verifier }),
    })
    const json = (await res.json().catch(() => ({}))) as { id_token?: string; error?: string }
    if (!res.ok || !json.id_token) return loginError(c, json.error === 'invalid_grant' ? 'arsela_no_access' : 'arsela_failed')
    claims = await verifyIdToken(json.id_token, c.env, saved.nonce)
  } catch (e) {
    console.error('Sign in with Arsela failed', e)
    return loginError(c, 'arsela_failed')
  }

  const email = claims.email.trim().toLowerCase()
  const role = (await isArselaEditor(c.env.DB, email)) ? 'admin' : 'reader'
  const { id, days } = await createReaderSession(c.env.DB, claims.name || email, c.req.header('User-Agent') || '', role, { email })
  c.header('Set-Cookie', buildReaderSetCookie(id, days), { append: true })
  return c.redirect('/', 302)
})
