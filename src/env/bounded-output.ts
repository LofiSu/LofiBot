import { StringDecoder } from 'node:string_decoder'

/** Decode only complete code points when a byte budget cuts a UTF-8 prefix. */
function utf8Prefix(text: string, bytes: number): string {
  const decoder = new StringDecoder('utf8')
  return decoder.write(Buffer.from(text).subarray(0, Math.max(0, bytes)))
}

/** One subprocess stream, bounded both while collecting and after redaction. */
export class BoundedOutput {
  private readonly decoder = new StringDecoder('utf8')
  private text = ''
  private bytes = 0
  private truncated = false

  constructor(private readonly limit: number) {}

  append(chunk: Buffer): void {
    const accepted = chunk.subarray(0, Math.max(0, this.limit - this.bytes))
    this.bytes += accepted.length
    this.text += this.decoder.write(accepted)
    this.truncated ||= accepted.length < chunk.length
  }

  finish(redact: (text: string) => string, diagnostic = ''): string {
    // An incomplete character cut by the budget is omitted, not replaced.
    // Actual incomplete process output is decoded normally when it fits.
    const text = redact(this.text + (this.truncated ? '' : this.decoder.end()))
    const suffix = redact(diagnostic)
    if (!this.truncated && Buffer.byteLength(text + suffix) <= this.limit) return text + suffix
    const tail = redact('\n[truncated]') + suffix
    const tailBytes = Buffer.byteLength(tail)
    if (tailBytes >= this.limit) return utf8Prefix(tail, this.limit)
    return utf8Prefix(text, this.limit - tailBytes) + tail
  }
}
