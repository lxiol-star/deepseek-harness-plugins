/**
 * Turn DSH session events into the unified turn shape that session-sync expects.
 *
 * Rules copied from the proven renderer in dsh-notion-session (same host API):
 * - `surfaceOp === 'replacement'` events rebuild the model surface after compaction and would
 *   duplicate text, so they are skipped.
 * - `user/message` counts only when it is a direct user message (`data.source.kind` absent or
 *   'user'); synthetic injections are not dialogue.
 * - Since 0.2.2 tool calls are assistant content blocks; standalone `tool/call` is kept for
 *   older producers. Results are matched back to their call by callId.
 */

const USER_LIMIT = 60_000
const ASSISTANT_LIMIT = 60_000
const TOOL_INPUT_LIMIT = 600
const TOOL_OUTPUT_LIMIT = 600

function clipText(value, max) {
  const text = String(value ?? '')
  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`
}

function contentText(content, max) {
  if (typeof content === 'string') return clipText(content, max)
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (typeof block === 'string') parts.push(block)
    else if (block?.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return clipText(parts.filter(Boolean).join('\n'), max)
}

function isoTime(event) {
  const value = event?.time ?? event?.createdAt
  const date = typeof value === 'number' ? new Date(value) : new Date(String(value ?? ''))
  return Number.isNaN(date.getTime()) ? null : date.toISOString()
}

export function renderTurns(events) {
  const turns = []
  let current = null
  const openCalls = new Map() // callId → the tool item awaiting its result

  const toolItem = (callId, name, input, time) => {
    let parsed = input
    if (typeof input !== 'string') {
      try { parsed = JSON.stringify(input ?? {}) } catch { parsed = String(input ?? '') }
    }
    const item = { role: 'tool', name: String(name || 'unknown'), input: clipText(parsed, TOOL_INPUT_LIMIT), output: '', is_error: false }
    if (callId) openCalls.set(callId, item)
    return item
  }

  for (const event of events ?? []) {
    if (event?.surfaceOp === 'replacement' || event?.data?.surfaceOp === 'replacement') continue
    const data = event?.data ?? {}
    const message = data.message ?? {}

    if (event.type === 'turn/start') {
      // A new turn opens on its first direct user message (below); this only closes a stale one.
      continue
    }

    if (event.type === 'user/message') {
      if (data.source?.kind && data.source.kind !== 'user') continue
      const text = contentText(message.content ?? data.content, USER_LIMIT)
      if (!text) continue
      current = { ordinal: turns.length, status: 'running', started_at: isoTime(event), items: [] }
      turns.push(current)
      current.items.push({ role: 'user', text })
    } else if (event.type === 'assistant/message') {
      if (!current) continue
      const text = contentText(message.content ?? data.content, ASSISTANT_LIMIT)
      if (text) current.items.push({ role: 'assistant', text })
      if (Array.isArray(message.content)) {
        for (const block of message.content) {
          if (block?.type !== 'tool-call') continue
          current.items.push(toolItem(String(block.id ?? block.callId ?? ''), block.name ?? block.toolName, block.arguments ?? block.input, isoTime(event)))
        }
      }
    } else if (event.type === 'tool/call') {
      if (!current) continue
      const callId = String(data.callId ?? data.toolCallId ?? data.id ?? '')
      // Since 0.2.2 a call appears twice: as a `tool-call` block inside the assistant message
      // AND as this standalone event. The block was already rendered, so only the legacy
      // producers (no block) reach the renderCall here.
      if (callId && openCalls.has(callId)) continue
      const name = data.name ?? data.toolName ?? data.tool ?? data.call?.name
      current.items.push(toolItem(callId, name, data.input ?? data.arguments ?? data.args ?? data.call?.input, isoTime(event)))
    } else if (event.type === 'tool/result') {
      const callId = String(data.callId ?? data.toolCallId ?? message.source?.callId ?? '')
      const output = contentText(message.content ?? data.content ?? data.result ?? data.output, TOOL_OUTPUT_LIMIT)
      const failed = Boolean(data.isError ?? data.error ?? message?.isError)
      // The committed log often carries NO callId on the result (keys: message/meta/step/turn).
      // With several calls waiting, hand the result to the OLDEST unanswered one: results arrive
      // in call order, and "most recent" would give every output to the last call.
      let item = callId ? openCalls.get(callId) : undefined
      if (!item) {
        for (const [key, candidate] of openCalls) {
          if (!candidate.output) { item = candidate; openCalls.delete(key); break }
        }
      } else {
        openCalls.delete(callId)
      }
      if (item) {
        item.output = output
        item.is_error = failed
      } else if (current) {
        current.items.push({ role: 'tool', name: 'result', input: '', output, is_error: failed })
      }
    } else if (event.type === 'turn/end') {
      if (!current) continue
      const kind = data?.reason?.kind
      current.status = kind === 'error' ? 'error' : 'ended'
      // Calls that never got a result (cancelled turn) are marked instead of left dangling.
      for (const [callId, item] of openCalls) {
        if (current.items.includes(item)) {
          item.output = item.output || '(no result: the turn ended first)'
          openCalls.delete(callId)
        }
      }
    }
  }
  return turns
}

export function titleFromEvents(events) {
  for (const event of events ?? []) {
    if (event.type !== 'user/message') continue
    const data = event.data ?? {}
    if (data.source?.kind && data.source.kind !== 'user') continue
    const text = contentText(data.message?.content ?? data.content, 200).trim()
    if (text) return text.split('\n')[0].slice(0, 120)
  }
  return ''
}
