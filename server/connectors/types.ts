/**
 * App connector system 1.0: common types.
 * Every app (Gmail, KakaoTalk, Notepad, ...) is an AppConnector registered in the ConnectorManager.
 * Nothing here touches the database; existing chat/memory/actions code is untouched.
 */

export type Platform = 'web' | 'windows' | 'android'
export type Category =
  | 'google'
  | 'microsoft'
  | 'messenger'
  | 'content'
  | 'productivity'
  | 'naver'
  | 'windows'
  | 'android'
  | 'test'
  | 'custom'
export type Risk = 'read' | 'write' | 'dangerous'

/**
 * real: talks to the actual service.
 * mock: simulated, for tests and demos; never touches a real service.
 * planned: listed so it can be found, but nothing runs yet (reported as unsupported, never as working).
 */
export type ConnectorMode = 'real' | 'mock' | 'planned'
/** How the user connects: none, official OAuth, API key in server env, or the Windows/Android local agent. */
export type AuthKind = 'none' | 'oauth' | 'api_key' | 'local_agent'
export type ConnectionState = 'disconnected' | 'connected' | 'error' | 'unavailable'

export type Capability = {
  /** Unique within the connector, e.g. 'send_mail'. */
  name: string
  label: string
  risk: Risk
  /** Permission scope that must be granted before this capability runs (least privilege). */
  scope: string
  /** Sending, deleting, outside transfer: always waits for the user's approval. */
  needsApproval: boolean
  /** Argument name -> description, shown to the AI selector. */
  args?: Record<string, string>
}

export type ConnectorInfo = {
  /** Lowercase letters, digits and hyphens, e.g. 'gmail', 'win-notepad'. */
  id: string
  name: string
  category: Category
  platforms: Platform[]
  mode: ConnectorMode
  auth: AuthKind
  /** Words that point to this app in a user command (used by select()). */
  keywords: string[]
  capabilities: Capability[]
  description?: string
}

export type Args = Record<string, unknown>
export type ConnectorContext = { userId: string; grantedScopes: ReadonlySet<string>; signal: AbortSignal }

export type ErrorCode =
  | 'not_found'
  | 'not_supported'
  | 'not_connected'
  | 'permission_denied'
  | 'invalid_args'
  | 'timeout'
  | 'agent_offline'
  | 'auth_required'
  | 'not_configured'
  | 'quota_exceeded'
  | 'failed'

/** authUrl: where the user logs in / approves access when code is 'auth_required'. */
export type ExecResult = { ok: true; summary: string; data?: unknown } | { ok: false; error: string; code?: ErrorCode; authUrl?: string }
export type ConnectResult = { ok: true } | { ok: false; error: string; code?: ErrorCode; authUrl?: string }

export interface AppConnector {
  readonly info: ConnectorInfo
  /** Called when the user connects (OAuth exchange, agent handshake...). Omitted = nothing to do. */
  connect?(ctx: ConnectorContext): Promise<ConnectResult>
  disconnect?(ctx: ConnectorContext): Promise<void>
  /** JARVIS scopes usable right now without asking the user anything (key set, login covers them). Enables auto-connect. */
  available?(userId: string): Promise<string[]>
  /** Runs one capability. Arguments were already checked against the capability's arg list. */
  execute(ctx: ConnectorContext, capability: string, args: Args): Promise<ExecResult>
}
