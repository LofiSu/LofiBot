/** Opt-in learned-embedding recall benchmark; only synthetic notes leave the process. */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { embeddingFromEnv } from '../src/memory/http-embedding.ts'
import { HashedEmbedding } from '../src/memory/embedding.ts'
import { MemoryNotes } from '../src/memory/notes.ts'
import { Store } from '../src/store/sqlite.ts'
const provider = embeddingFromEnv()
assert.ok(provider.prepare, 'Configure a learned HTTP embedding provider; hashed vectors cannot satisfy this benchmark')
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lofibot-semantic-quality-'))
let store = new Store(home)
const redact = (text: string) => text
const documents = [
  ['access', 'Credentials can be recovered through a temporary sign-in link delivered to the registered mailbox.'],
  ['shipping', 'Parcels typically arrive within three business days after dispatch from the warehouse.'],
  ['refund', 'Payments are reimbursed to the original credit card after the returned merchandise is inspected.'],
  ['backup', 'Encrypted database snapshots are copied every night to an offsite recovery location.'],
  ['plants', 'Indoor orchids thrive in indirect sunlight and require careful watering.'],
  ['music', 'A string quartet consists of two violins, one viola, and a cello.'],
]
const queries = [
  ['access', 'I forgot my password. How do I regain entry to my account?'],
  ['shipping', 'When will my order reach my home?'],
  ['refund', 'How will I get my money back for goods I sent back?'],
  ['access', '忘记密码后如何重新登录账户？'],
  ['shipping', '购买的包裹多久可以送达？'],
  ['backup', '数据库丢失后从哪里恢复数据？'],
]
const scope = 'synthetic-evaluation'
try {
  let notes = new MemoryNotes(store, redact, { embedding: provider })
  const hashed = new MemoryNotes(store, redact, { embedding: new HashedEmbedding() })
  for (const [id, text] of documents) {
    notes.execute(scope, { command: 'create', path: `/memories/${id}.md`, file_text: text })
    hashed.execute('hashed-baseline', { command: 'create', path: `/memories/${id}.md`, file_text: text })
  }
  notes.execute('other-scope', { command: 'create', path: '/memories/private.md', file_text: 'An unauthorized memory containing all query terms.' })
  const results = []
  for (const [expected, query] of queries) {
    await notes.prepareIndex(scope, query!)
    const context = notes.readIndex(scope, query!) ?? ''
    const predicted = context.match(/^Note \/memories\/(\w+)\.md/)?.[1]
    const baseline = hashed.readIndex('hashed-baseline', query!)?.match(/^Note \/memories\/(\w+)\.md/)?.[1]
    results.push({ query, expected, predicted: predicted ?? null, hashedPrediction: baseline ?? null, pass: predicted === expected })
    assert.ok(!context.includes('unauthorized'))
  }
  const correct = results.filter(result => result.pass).length
  assert.equal(correct, queries.length, JSON.stringify(results))
  store.close(); store = new Store(home)
  const freshProvider = embeddingFromEnv()
  notes = new MemoryNotes(store, redact, { embedding: freshProvider })
  // Only the query is warmed: source vectors must come from persisted SQLite.
  await freshProvider.prepare!([queries[3]![1]!])
  assert.match(notes.readIndex(scope, queries[3]![1]!)!, /^Note \/memories\/access\.md/)
  notes.execute(scope, { command: 'delete', path: '/memories/access.md' })
  await notes.prepareIndex(scope, queries[3]![1]!)
  assert.ok(!notes.readIndex(scope, queries[3]![1]!)?.includes('access.md'))
  const report = { model: process.env.LOFIBOT_EMBEDDING_MODEL, fixture: '6 synthetic paraphrase/cross-language queries over 6 notes',
    results, top1Accuracy: correct / queries.length,
    hashedTop1Accuracy: results.filter(result => result.hashedPrediction === result.expected).length / queries.length,
    restartAndDeletionPassed: true, timestamp: new Date().toISOString() }
  if (process.env.LOFIBOT_QUALITY_REPORT) fs.writeFileSync(process.env.LOFIBOT_QUALITY_REPORT, JSON.stringify(report, null, 2) + '\n')
  process.stdout.write(JSON.stringify(report, null, 2) + '\n')
} finally { if (store.isOpen) store.close(); fs.rmSync(home, { recursive: true, force: true }) }
