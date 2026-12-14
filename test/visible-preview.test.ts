import { expect, it } from 'vitest'
import { createVisiblePreview } from '../src/env/visible-preview.ts'

it('streams complete words while holding a credential split across provider chunks', () => {
  const preview = createVisiblePreview(['test secret phrase'], [])
  const first = preview('The task finished with a useful result. Reference: test secret ')
  expect(first).toContain('The task finished')
  const second = preview('phrase and a follow-up is ready to review in the workbench today.')
  expect(first + second).toContain('[redacted]')
  expect(first + second).not.toContain('test secret')
})

it.each([
  '-----BEGIN PRIVATE KEY-----\nprivate-block-material\n-----END PRIVATE KEY-----',
  'SecretAccessKey\n: "private-json-material"',
  'aws_secret_access_key         = private-assignment-material',
])('holds a suspected multiline credential for final redaction', credential => {
  const preview = createVisiblePreview([], [])
  const content = 'A visible conclusion was produced. ' + credential + ' ordinary-looking suffix after credential'
  const incremental = [...content].map(character => preview(character)).join('')
  expect(incremental).toContain('A visible conclusion')
  expect(incremental).not.toContain('private-')
  expect(incremental).not.toContain('suffix')
})

it('redacts a supported credential shape split inside a word', () => {
  const preview = createVisiblePreview([], [])
  const before = preview('Summary of the completed operation: sk-abcdefgh')
  const after = preview('ijklmnopqrst recorded. Review the completed operation to confirm these details.')
  expect(before + after).toContain('[redacted]')
  expect(before + after).not.toContain('sk-abcdef')
})

it('publishes incremental Chinese text without waiting for an ASCII space', () => {
  const preview = createVisiblePreview([], [])
  expect(preview('这是一段持续生成的中文回复，工作台正在显示已经通过检查的内容，接下来会继续输出更多细节。'))
    .toContain('持续生成的中文回复')
})

it.each(['abcdefgh', 'sk-', 'abcdefghijklmnopqrst '])(
  'merges credential shapes and overlapping literals before emitting text',
  literal => {
    const preview = createVisiblePreview([literal], [])
    const prefix = preview('The response contains a synthetic example: sk-abcdefghijklmnopqrst ')
    const tail = preview('and then it finishes with an ordinary sentence for the desktop to show.')
    expect(prefix + tail).toContain('[redacted]')
    expect(prefix + tail).not.toMatch(/sk-|abcdefgh|ijklmnopqrst/)
  },
)

it('rechecks credential boundaries created by removing an adjacent literal', () => {
  const preview = createVisiblePreview(['literalprefix'], [])
  const text = preview('The result references literalprefixsk-abcdefghijklmnopqrst as a synthetic marker. The rest of the response follows.')
  expect(text).toContain('[redacted]')
  expect(text).not.toMatch(/literalprefix|sk-|ijklmnopqrst/)
})
