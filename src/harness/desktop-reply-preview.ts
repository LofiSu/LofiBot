import { prepareCompletion } from '../context/invocation.ts'
import { randomUUID } from 'node:crypto'
import { AsyncLocalStorage } from 'node:async_hooks'
import { createVisiblePreview } from '../env/visible-preview.ts'
import type { Model, VisibleStreamRequest } from './model.ts'

export interface DesktopPreviewScope {
  session: string
  signal: AbortSignal
  write: (text: string, previewId: string) => void
  ownsTicket: (ticketId: string) => boolean
}

export const desktopPreviewScope = new AsyncLocalStorage<DesktopPreviewScope>()

/** Convert authenticated application batches into preview updates. */
export function receiveDesktopPreviewFrames(write: DesktopPreviewScope['write']): (batch: string) => void {
  let active: string | undefined
  return batch => {
    if (!batch) {
      if (active) write('', active)
      active = undefined
      return
    }
    for (const line of batch.split('\n')) {
      if (!line) continue
      let frame: unknown
      try {
        frame = JSON.parse(line)
      } catch {
        continue
      }
      if (!frame || typeof frame !== 'object' || !('previewId' in frame) || !('text' in frame)
        || typeof frame.text !== 'string' || typeof frame.previewId !== 'string'
        || !/^[0-9a-f-]{36}$/.test(frame.previewId)) continue
      if (frame.text) active = frame.previewId
      else if (active === frame.previewId) active = undefined
      write(frame.text, frame.previewId)
    }
  }
}

interface VisibleReplyInput {
  session: string
  ticketId: string
  previewId?: string
  model: Model
  messages: VisibleStreamRequest['messages']
  expectedText: string
  explicitSecrets: readonly string[]
  discoveredSecrets: readonly string[]
  eligible: () => boolean
}

/**
 * Stream only after the caller resolves delivery authorization. Recheck on
 * every chunk, during idle periods, and before returning the durable candidate.
 */
export async function streamDesktopReply(input: VisibleReplyInput): Promise<string | undefined> {
  const scope = desktopPreviewScope.getStore()
  if (!scope || scope.session !== input.session || !input.model.streamVisible) return
  const permitted = () => !scope.signal.aborted && scope.ownsTicket(input.ticketId) && input.eligible()
  if (!permitted()) return

  const controller = new AbortController()
  const signal = AbortSignal.any([scope.signal, controller.signal])
  const preview = createVisiblePreview(input.explicitSecrets, input.discoveredSecrets)
  const previewId = input.previewId ?? randomUUID()
  let received = 0
  let emitted = false
  // A provider can stop sending frames while another process commits a stop.
  const idleCheck = setInterval(() => {
    try {
      if (!permitted()) controller.abort()
    } catch {
      controller.abort()
    }
  }, 100)
  try {
    const prepared = prepareCompletion(input.model, { role: 'router', messages: input.messages, tools: [] })
    await input.model.streamVisible({
      messages: input.messages,
      maxOutputTokens: prepared.maxOutputTokens,
      signal,
      onText(chunk) {
        if (!permitted() || received + chunk.length > 512 * 1024
          || !input.expectedText.startsWith(chunk, received)) {
          controller.abort()
          return
        }
        received += chunk.length
        const text = preview(chunk)
        if (text) {
          scope.write(text, previewId)
          emitted = true
        }
      },
    })
    if (permitted() && !signal.aborted && received === input.expectedText.length && input.expectedText.trim()) {
      return input.expectedText
    }
  } catch {
    // The caller can still use its existing reply when streaming is unavailable.
  } finally {
    clearInterval(idleCheck)
  }
  if (emitted && !scope.signal.aborted) scope.write('', previewId)
}
