import { randomUUID } from 'node:crypto'
import type { AppConnector, ConnectorInfo } from './types.js'

/**
 * Protocol for the future Windows/Android local agent (planned: Tauri 2 desktop app, see docs/windows-desktop.md).
 * The agent runs on the user's PC, connects out to this server and runs allowlisted capabilities there
 * (open Notepad, type text, search files...). This server never runs anything on the PC by itself.
 *
 * Not implemented yet: the transport (a WebSocket the agent opens). Until one is attached,
 * Windows/Android apps stay 'planned' in the catalog.
 */
export type AgentRequest = { id: string; connector: string; capability: string; args: Record<string, unknown> }
export type AgentResponse = { id: string; ok: true; summary: string; data?: unknown } | { id: string; ok: false; error: string }

export interface LocalAgentTransport {
  /** Which device this agent runs on, e.g. 'windows'. */
  readonly platform: 'windows' | 'android'
  /** False when the PC is off, asleep or the agent is not running. */
  online(userId: string): boolean
  send(userId: string, req: AgentRequest, signal: AbortSignal): Promise<AgentResponse>
}

/** Turns a catalog entry into a real connector backed by the local agent. */
export function localAgentConnector(info: ConnectorInfo, transport: LocalAgentTransport): AppConnector {
  const real: ConnectorInfo = { ...info, mode: 'real' }
  return {
    info: real,
    async connect(ctx) {
      return transport.online(ctx.userId)
        ? { ok: true }
        : { ok: false, error: 'PC의 JARVIS 로컬 에이전트가 꺼져 있습니다 (PC 종료·절전 중에는 연결할 수 없습니다).', code: 'agent_offline' }
    },
    async execute(ctx, capability, args) {
      if (!transport.online(ctx.userId))
        return { ok: false, error: 'PC의 JARVIS 로컬 에이전트에 연결할 수 없습니다.', code: 'agent_offline' }
      const res = await transport.send(ctx.userId, { id: randomUUID(), connector: info.id, capability, args }, ctx.signal)
      return res.ok ? { ok: true, summary: res.summary, data: res.data } : { ok: false, error: res.error, code: 'failed' }
    },
  }
}
