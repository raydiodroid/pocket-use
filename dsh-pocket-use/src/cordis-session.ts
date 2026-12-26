// Structural subset of DSH 0.2.3-alpha.2. No runtime imports from its package tree.
import type { Observation } from './types.js'

export type MainPart = { type: 'text'; text: string } | { type: 'image'; attachment: Observation['attachment'] }
interface Message { id: string; role: 'user'; source: { kind: string }; content: readonly MainPart[] }
interface SessionEvent { seq: number; type: string; surfaceOp?: unknown; data: { id?: string; turn?: number; reason?: {kind: string} } }
interface DurableSession {
  surface: { nodes: readonly number[] }
  append(type: 'user/message', message: Message, options: {
    surfaceOp: { op: 'replace'; startSeq: number; endSeq: number }; sourceEventSeqs: number[]
  }): { seq: number }
}
interface Frame {
  type: 'start'|'end'|'chunk'; turn?: number; attemptId: string
  chunk?: {type: string; text?: string}
}
interface Agent {
  id: string; session: DurableSession; followup(message: Message): void
  inbox: { remove(id: string): boolean }
  cancel(cause: {kind: 'hook'; reason: string}, options: {keepInbox: true}): void
  ctx: {
    on(e: 'agent/inbox/claimed'|'agent/inbox/discarded', fn: (v: {agent: Agent; message: Message; turn: number}) => void): () => void
    on(e: 'agent/assistant-stream', fn: (v: {agent: Agent; frame: Frame}) => void): () => void
    on(e: 'session/event', fn: (s: DurableSession, v: SessionEvent) => void): () => void
    on(e: 'agent/disposed', fn: (v: {agent: Agent}) => void): () => void
  }
}
export interface CordisSessionContext {
  onAgentDisposed?(callback: (event: {agent: {id: string}}) => void): () => void
  agents?: { get(id: string): Agent | undefined }
  typert?: { lookups: { get(kind: 'agent'): {resolve?(id: string): Promise<Agent>} | undefined } }
}
function message(content: readonly MainPart[]): Message {
  return { id: crypto.randomUUID(), role: 'user', source: {kind: 'pocket-use'}, content }
}

export function createCordisConversation(ctx: CordisSessionContext, target: string | (() => string)) {
  // In a shared session the operator can move the panel to another conversation. Resolve the
  // bound conversation on every turn rather than pinning the one that first connected.
  const current = typeof target === 'function' ? target : () => target
  if (typeof target !== 'function' && !target?.trim()) throw new Error('Select a DSH main session.')
  let reclaimable: {session: DurableSession; nodes: number[]} | undefined
  let previous: {session: DurableSession; seq: number} | undefined

  async function* stream(content: readonly MainPart[], signal: AbortSignal, observation: boolean) {
    signal.throwIfAborted()
    const sessionId = current()
    if (!sessionId?.trim()) throw new Error('Selected DSH main session unavailable.')
    const agent = ctx.agents?.get(sessionId) ?? await ctx.typert?.lookups.get('agent')?.resolve?.(sessionId)
    if (agent?.id !== sessionId) throw new Error('Selected DSH main session unavailable.')
    signal.throwIfAborted()
    const input = message(content), parts: string[] = [], nodes: number[] = []
    const attempts = new Set<string>()
    let turn: number | undefined, mixed = false, ended = false, failure = false, sent = false
    let notify: (() => void) | undefined
    const subscribers: (() => void)[] = []
    const detach = () => {
      signal.removeEventListener('abort', abort)
      for (const off of subscribers.splice(0).reverse()) off()
    }
    const finish = (failed: boolean) => { ended = true; failure = failed; notify?.() }
    const abort = () => {
      detach()
      if (ended) return
      finish(true)
      if (!sent) return
      if (turn === undefined) agent.inbox.remove(input.id)
      else if (!mixed) agent.cancel({kind: 'hook', reason: 'PocketUse stopped'}, {keepInbox: true})
    }
    try {
      subscribers.push(agent.ctx.on('agent/inbox/claimed', e => {
        if (e.agent !== agent) return
        if (e.message.id === input.id) turn = e.turn
        else if (turn !== undefined && e.turn === turn) mixed = true
      }))
      subscribers.push(agent.ctx.on('agent/inbox/discarded', e => {
        if (e.agent === agent && e.message.id === input.id) finish(true)
      }))
      // DSH disposes the agent scope before emitting its final notification on the host.
      const disposed = (event: {agent: {id: string}}) => { if (event.agent === agent) finish(true) }
      subscribers.push(ctx.onAgentDisposed ? ctx.onAgentDisposed(disposed) : agent.ctx.on('agent/disposed', disposed))
      subscribers.push(agent.ctx.on('agent/assistant-stream', ({agent: owner, frame}) => {
        if (ended || owner !== agent || turn === undefined) return
        if (frame.type === 'start' && frame.turn === turn) attempts.add(frame.attemptId)
        if (!attempts.has(frame.attemptId)) return
        if (frame.type === 'end') attempts.delete(frame.attemptId)
        if (frame.type === 'chunk' && frame.chunk?.type === 'text-delta' && frame.chunk.text) {
          parts.push(frame.chunk.text); notify?.()
        }
      }))
      subscribers.push(agent.ctx.on('session/event', (s, e) => {
        if (ended || s !== agent.session || turn === undefined) return
        if (e.type === 'turn/end' && e.data.turn === turn) {
          finish(e.data.reason?.kind !== 'completed'); return
        }
        if (e.type === 'user/message' && e.data.id !== input.id) mixed = true
        if (e.surfaceOp === 'append' && (e.type === 'user/message' && e.data.id === input.id
          || ['assistant/message','tool/result'].includes(e.type) && e.data.turn === turn)) nodes.push(e.seq)
      }))
      signal.addEventListener('abort', abort, {once: true})
      signal.throwIfAborted()
      sent = true
      agent.followup(input)
      while (true) {
        signal.throwIfAborted()
        if (failure) throw new Error('DSH turn did not complete.')
        if (parts.length) { yield parts.shift()!; continue }
        if (ended) break
        await new Promise<void>(resolve => { notify = resolve })
      }
      if (observation && !mixed && nodes.length >= 2) reclaimable = {session: agent.session, nodes}
    } finally {
      if (!ended) abort()
      else detach()
    }
  }
  return {
    reply: (content: readonly MainPart[], signal: AbortSignal) => stream(content, signal, false),
    async wake(content: readonly MainPart[], signal: AbortSignal) {
      reclaimable = undefined
      const iterator = stream(content, signal, true)
      let prefix = ''
      while (true) {
        const piece = await iterator.next()
        if (piece.done) {
          if (prefix.trim() === 'NO_OP') return 'NO_OP' as const
          reclaimable = undefined
          return { reply: (async function* () { if (prefix) yield prefix })() }
        }
        prefix += piece.value
        if (prefix.length > 64 || !'NO_OP'.startsWith(prefix.trim())) break
      }
      return { reply: (async function* () {
        try { yield prefix; yield* iterator } finally { reclaimable = undefined; await iterator.return() }
      })() }
    },
    reclaim(count: number) {
      const quiet = reclaimable; reclaimable = undefined
      if (!quiet) return
      const { session, nodes } = quiet
      const surface = session.surface.nodes
      let start = surface.indexOf(nodes[0])
      if (start < 0 || !nodes.every((n, i) => surface[start+i] === n)) return
      const cited = nodes.slice()
      if (previous?.session === session && start > 0 && surface[start-1] === previous.seq) cited.unshift(surface[--start])
      const event = session.append('user/message', message([{type:'text', text:'[PocketUse 静默观察 × ' + count + ']'}]), {
        surfaceOp: {op:'replace', startSeq: cited[0], endSeq: cited[cited.length-1]}, sourceEventSeqs: cited
      })
      previous = {session, seq:event.seq}
    }
  }
}
