import type { ToolCall } from './model.ts'

/** Safe protocol errors never include model-supplied names, IDs or arguments. */
export class ToolCallProtocolError extends Error {
  constructor(readonly code: 'INVALID_TOOL_CALLS' | 'DUPLICATE_TOOL_CALL') {
    super(code === 'DUPLICATE_TOOL_CALL'
      ? 'Model returned a duplicate tool call ID.'
      : 'Model returned an invalid tool call batch.')
    this.name = 'ToolCallProtocolError'
  }
}

function plainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

/** Validate the entire response before a caller can execute any of its calls. */
export function validateToolCalls(value: unknown): ToolCall[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) throw new ToolCallProtocolError('INVALID_TOOL_CALLS')
  const ids = new Set<string>()
  const calls: ToolCall[] = []
  for (const call of value) {
    if (!plainRecord(call) || typeof call.id !== 'string' || !call.id.trim()
      || typeof call.name !== 'string' || !call.name.trim() || !plainRecord(call.args)) {
      throw new ToolCallProtocolError('INVALID_TOOL_CALLS')
    }
    if (ids.has(call.id)) throw new ToolCallProtocolError('DUPLICATE_TOOL_CALL')
    ids.add(call.id)
    calls.push({ id: call.id, name: call.name, args: call.args })
  }
  return calls
}

/** Provider JSON parsing is part of the same strict boundary, not a fallback. */
export function parseToolArguments(value: unknown): unknown {
  if (typeof value !== 'string') throw new ToolCallProtocolError('INVALID_TOOL_CALLS')
  try { return JSON.parse(value) } catch { throw new ToolCallProtocolError('INVALID_TOOL_CALLS') }
}
