import type { ConnectorManager } from './manager.js'
import type { TokenStore } from './tokenStore.js'

/**
 * Auto-connect: an app is on as soon as the server can use it (its API key is set, or the one Google login covers it).
 * The user only turns things off. What is off is remembered next to the logins, so it survives a restart.
 * Entries: 'gmail' (whole app) or 'gmail:dangerous' (one permission).
 * A new connector joins by implementing available() (defineConnector does it for API-key apps).
 */
const OFF = '_off'

export function createAutoConnect(manager: ConnectorManager, store: TokenStore, opts: { blockLogins?: boolean } = {}) {
  const read = async (userId: string) => new Set((await store.get(userId, OFF))?.scopes ?? [])
  const write = (userId: string, off: Set<string>) => store.set(userId, OFF, { accessToken: '', expiresAt: 0, scopes: [...off] })
  return {
    /** Brings this user's connections in line with keys, logins and what was turned off. */
    async sync(userId: string) {
      await manager.sync(userId, await read(userId), (info) => Boolean(opts.blockLogins) && info.auth === 'oauth')
    },
    /** The user picked exactly these permissions for an app. */
    async choose(userId: string, id: string, scopes: string[]) {
      const off = await read(userId)
      for (const x of [...off]) if (x === id || x.startsWith(`${id}:`)) off.delete(x)
      const known = new Set(manager.get(userId, id)?.capabilities.map((c) => c.scope))
      for (const s of known) if (!scopes.includes(s)) off.add(`${id}:${s}`)
      await write(userId, off)
    },
    async turnOff(userId: string, id: string) {
      await write(userId, (await read(userId)).add(id))
    },
  }
}
