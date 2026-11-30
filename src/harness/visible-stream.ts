const MAX_FRAME_LENGTH = 128 * 1024
const MAX_VISIBLE_LENGTH = 512 * 1024

type StreamFrame = (data: string) => { text?: string; done?: true } | undefined

/** This transport handles only protocol fields. Its output still needs caller-side redaction. */
export async function readVisibleStream(
  response: Response,
  signal: AbortSignal,
  frame: StreamFrame,
  onText: (text: string) => void,
): Promise<void> {
  const mediaType = response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase()
  if (!response.ok || mediaType !== 'text/event-stream' || !response.body) {
    void response.body?.cancel().catch(() => undefined)
    throw new Error(response.ok ? 'Expected a visible text stream' : `Visible stream HTTP ${response.status}`)
  }

  const reader = response.body.getReader()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let line = ''
  let data: string[] = []
  let frameLength = 0
  let visibleLength = 0
  let previousCR = false

  const abort = (): void => { void reader.cancel().catch(() => undefined) }
  signal.addEventListener('abort', abort, { once: true })
  const endLine = (): boolean => {
    if (!line) {
      const payload = data.join('\n')
      data = []
      frameLength = 0
      if (!payload) return false
      const result = frame(payload)
      if (result?.text) {
        visibleLength += result.text.length
        if (visibleLength > MAX_VISIBLE_LENGTH) throw new Error('Visible text exceeds limit')
        signal.throwIfAborted()
        onText(result.text)
      }
      signal.throwIfAborted()
      return result?.done === true
    }
    if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''))
    line = ''
    return false
  }
  const append = (part: string, separatorLength = 0): void => {
    frameLength += part.length + separatorLength
    if (frameLength > MAX_FRAME_LENGTH) throw new Error('Visible stream event exceeds limit')
    line += part
  }
  try {
    signal.throwIfAborted()
    for (;;) {
      const { done, value } = await reader.read()
      signal.throwIfAborted()
      if (done) {
        decoder.decode()
        throw new Error('Visible stream ended before completion')
      }
      const chunk = decoder.decode(value, { stream: true })
      if (!chunk) continue
      const offset = previousCR && chunk.startsWith('\n') ? 1 : 0
      let start = offset
      for (const end of chunk.slice(offset).matchAll(/\r\n|\r|\n/g)) {
        const index = offset + end.index!
        append(chunk.slice(start, index), end[0].length)
        if (endLine()) return
        start = index + end[0].length
      }
      if (start < chunk.length) append(chunk.slice(start))
      previousCR = chunk.endsWith('\r')
    }
  } finally {
    signal.removeEventListener('abort', abort)
    abort()
    reader.releaseLock()
  }
}
