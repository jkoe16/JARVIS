import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import type { SupabaseClient } from '@supabase/supabase-js'

/**
 * Secret that encrypts saved logins: CONNECTOR_TOKEN_KEY, else derived from the server-only Supabase key
 * (a copy of the database alone can't be decrypted; changing that key means logging in again). Null = don't save.
 */
export function tokenSecret(env: Record<string, string | undefined> = process.env): string | null {
  const own = env.CONNECTOR_TOKEN_KEY || ''
  if (own.length >= 16) return own
  const service = env.SUPABASE_SERVICE_ROLE_KEY || env.SUPABASE_SECRET_KEY || ''
  return service ? createHash('sha256').update(`jarvis-connector-tokens\n${service}`).digest('hex') : null
}

/**
 * OAuth token storage. Tokens never go to the browser.
 * - Default: in memory (lost when the server restarts; Render free sleeps after idle, so re-login is needed).
 * - Durable: Supabase table connector_tokens (005_connector_tokens.sql, a NEW table; existing tables untouched),
 *   used when tokenSecret() gives a key. Tokens are encrypted with AES-256-GCM before saving.
 */
export type TokenSet = { accessToken: string; refreshToken?: string; expiresAt: number; scopes: string[] }

export interface TokenStore {
  readonly persistent: boolean
  get(userId: string, provider: string): Promise<TokenSet | null>
  set(userId: string, provider: string, tokens: TokenSet): Promise<void>
  delete(userId: string, provider: string): Promise<void>
}

export function memoryTokenStore(): TokenStore {
  const m = new Map<string, TokenSet>()
  const k = (u: string, p: string) => `${u}\n${p}`
  return {
    persistent: false,
    async get(u, p) {
      return m.get(k(u, p)) ?? null
    },
    async set(u, p, t) {
      m.set(k(u, p), t)
    },
    async delete(u, p) {
      m.delete(k(u, p))
    },
  }
}

export function encrypt(secret: string, plain: string): string {
  const key = createHash('sha256').update(secret).digest()
  const iv = randomBytes(12)
  const c = createCipheriv('aes-256-gcm', key, iv)
  const data = Buffer.concat([c.update(plain, 'utf8'), c.final()])
  return ['v1', iv.toString('base64'), c.getAuthTag().toString('base64'), data.toString('base64')].join('.')
}

export function decrypt(secret: string, box: string): string {
  const [v, iv, tag, data] = box.split('.')
  if (v !== 'v1' || !iv || !tag || !data) throw new Error('bad token box')
  const d = createDecipheriv('aes-256-gcm', createHash('sha256').update(secret).digest(), Buffer.from(iv, 'base64'))
  d.setAuthTag(Buffer.from(tag, 'base64'))
  return Buffer.concat([d.update(Buffer.from(data, 'base64')), d.final()]).toString('utf8')
}

/** Supabase store with in-memory fallback if the table is missing or unreachable (never crashes the server). */
export function supabaseTokenStore(db: SupabaseClient, secret: string): TokenStore {
  const mem = memoryTokenStore()
  let warned = false
  // This server is the only writer, so a value read once stays right. Failed reads are tried again.
  const loaded = new Set<string>()
  const fallback = (err: unknown) => {
    if (!warned) console.error('[connectors] token table unavailable, using memory (run 005_connector_tokens.sql):', err instanceof Error ? err.message : err)
    warned = true
  }
  const table = () => db.from('connector_tokens')
  return {
    /** False once the table turned out to be missing or unreachable: logins then live in memory only. */
    get persistent() {
      return !warned
    },
    async get(u, p) {
      if (loaded.has(`${u}\n${p}`)) return mem.get(u, p)
      try {
        const { data, error } = await table().select('data').eq('user_id', u).eq('provider', p).maybeSingle()
        if (error) throw new Error(error.message)
        if (data && !(await mem.get(u, p))) await mem.set(u, p, JSON.parse(decrypt(secret, (data as { data: string }).data)) as TokenSet)
        loaded.add(`${u}\n${p}`)
        return mem.get(u, p)
      } catch (err) {
        fallback(err)
        return mem.get(u, p)
      }
    },
    async set(u, p, t) {
      await mem.set(u, p, t)
      try {
        const { error } = await table().upsert({ user_id: u, provider: p, data: encrypt(secret, JSON.stringify(t)), updated_at: new Date().toISOString() })
        if (error) throw new Error(error.message)
      } catch (err) {
        fallback(err)
      }
    },
    async delete(u, p) {
      await mem.delete(u, p)
      try {
        const { error } = await table().delete().eq('user_id', u).eq('provider', p)
        if (error) throw new Error(error.message)
      } catch (err) {
        fallback(err)
      }
    },
  }
}
