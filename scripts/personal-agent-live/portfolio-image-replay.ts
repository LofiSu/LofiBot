/** Read-only replay of owner-sent historical iMessage screenshots through the live model. */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { parseEnv } from 'node:util'
import { DatabaseSync } from 'node:sqlite'
import { createAgentTracing } from '../../src/harness/tracing.ts'
import { requireLiveModelFromEnv, type ModelMessage } from '../../src/harness/model.ts'

const rowId = Number(process.argv[2])
const output = path.resolve(process.argv[3] ?? '')
if (!Number.isSafeInteger(rowId) || rowId <= 0 || !process.argv[3] || fs.existsSync(output)) {
  throw new Error('Usage: portfolio-image-replay.ts <positive-message-rowid> <new-output-directory>')
}
const root = fs.realpathSync(path.join(os.homedir(), 'Library/Messages/Attachments'))
const db = new DatabaseSync(path.join(os.homedir(), 'Library/Messages/chat.db'), { readOnly: true })
let files: Array<{ filename: string; mime: string; name: string }>
try {
  const ownerMessage = db.prepare('SELECT is_from_me FROM message WHERE ROWID = ?').get(rowId)
  if (ownerMessage?.is_from_me !== 1) throw new Error('Historical replay requires an owner-sent message')
  files = db.prepare(`
    SELECT a.filename AS filename, a.mime_type AS mime, a.transfer_name AS name
    FROM message_attachment_join j JOIN attachment a ON a.ROWID = j.attachment_id
    WHERE j.message_id = ? ORDER BY a.ROWID
  `).all(rowId) as typeof files
} finally { db.close() }
if (files.length === 0 || files.length > 8) throw new Error('Expected 1..8 historical attachments')
const images = files.map(file => {
  if (file.mime !== 'image/png' && file.mime !== 'image/jpeg') throw new Error(`Unsupported historical attachment: ${file.mime}`)
  const filename = file.filename.startsWith('~/') ? path.join(os.homedir(), file.filename.slice(2)) : file.filename
  const full = fs.realpathSync(filename)
  if (!full.startsWith(`${root}${path.sep}`)) throw new Error('Attachment path leaves Messages Attachments')
  const bytes = fs.readFileSync(full)
  if (bytes.length > 8 * 1024 * 1024) throw new Error('Attachment exceeds 8 MB')
  return { name: file.name, mime: file.mime as 'image/png' | 'image/jpeg', bytes }
})
if (process.argv[4] === '--inspect') {
  fs.mkdirSync(output, { recursive: false, mode: 0o700 })
  const manifest = { rowId, images: images.map(image => ({ name: image.name, mimeType: image.mime,
    bytes: image.bytes.length, sha256: createHash('sha256').update(image.bytes).digest('hex') })) }
  fs.writeFileSync(path.join(output, 'manifest.json'), JSON.stringify(manifest, null, 2), { mode: 0o600 })
  console.log(JSON.stringify({ output, imageCount: images.length, localOnly: true }))
  process.exit(0)
}
const configured = parseEnv(fs.readFileSync(path.join(os.homedir(), 'Library/Application Support/LofiBot/AlwaysOn/runtime.env'), 'utf8'))
const model = requireLiveModelFromEnv(configured)
fs.mkdirSync(output, { recursive: false, mode: 0o700 })
const tracing = createAgentTracing({ LOFIBOT_TRACE_ENABLED: '1' }, String, undefined, { rawDir: path.join(output, 'trace') })!
const messages: ModelMessage[] = [{ role: 'user', content: 'Read these historical portfolio screenshots. Extract each visible product name, code, amount, gain/loss, and the date shown. Keep uncertain or cut-off fields explicit. Do not treat old values as current and do not give trading instructions.' }]
for (const [index, image] of images.entries()) {
  const id = `historical-image-${index}`
  messages.push({ role: 'assistant', content: '', toolCalls: [{ id, name: 'read_imessage_attachment', args: { index } }] })
  messages.push({ role: 'tool', name: 'read_imessage_attachment', toolCallId: id,
    content: JSON.stringify({ name: image.name, mimeType: image.mime, bytes: image.bytes.length, historical: true }),
    toolImage: { mediaType: image.mime, data: image.bytes.toString('base64'), bytes: image.bytes.length } })
}
try {
  const result = await tracing.run('historical.portfolio.replay', 'CHAIN', { 'source.message_rowid': rowId },
    { rowId, imageCount: images.length, model: model.modelId ?? model.name }, async () =>
      tracing.run('model.complete', 'LLM', { 'llm.model_name': model.modelId ?? model.name },
        { role: 'worker', messages, tools: [] }, () => model.complete({ role: 'worker', messages, tools: [] })))
  fs.writeFileSync(path.join(output, 'result.json'), JSON.stringify({ rowId, model: model.modelId ?? model.name,
    imageCount: images.length, text: result.text, usage: result.usage }, null, 2), { mode: 0o600 })
  console.log(JSON.stringify({ output, model: model.modelId ?? model.name, imageCount: images.length,
    usage: result.usage, textLength: result.text?.length }))
} finally { await tracing.shutdown() }
