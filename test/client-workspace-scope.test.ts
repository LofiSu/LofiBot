import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { expect, test } from 'vitest'
import { Runtime } from '../src/runtime.ts'
import { MockModel } from '../src/harness/model.ts'
import { createClientService } from '../src/client/service.ts'
import type { Trigger } from '../src/shared/types.ts'

test('each conversation resolves its approved project at admission without accepting client paths', async () => {
  const home = mkdtempSync(join(tmpdir(), 'client-project-scope-'))
  const runtime = Runtime.create({ home, model: new MockModel(), env: {} })
  const inputs: Trigger[] = []
  runtime.submitInboxTrigger = async trigger => { inputs.push(trigger); return 'failed' }
  const resolved: string[] = []
  const service = createClientService({ runtime, home, workspaceRootForConversation: async conversationId => {
    resolved.push(conversationId)
    return conversationId === 'bound' ? '/approved/project' : undefined
  } })
  const message = () => ({ version: 1, requestId: randomUUID(), type: 'chat.send', text: 'Owner task' })
  try {
    await expect(service.dispatch('bound', message(), () => {})).rejects.toThrow('did not accept')
    await expect(service.dispatch('unbound', message(), () => {})).rejects.toThrow('did not accept')
    expect(resolved).toEqual(['bound', 'unbound'])
    expect(inputs[0]?.channel?.address?.workspaceRoot).toBe('/approved/project')
    expect(inputs[1]?.channel?.address?.workspaceRoot).toBeUndefined()
    await expect(service.dispatch('bound', { ...message(), workspaceRoot: '/unapproved' }, () => {})).rejects.toThrow()
    expect(inputs).toHaveLength(2)
  } finally { await runtime.finish(); rmSync(home, { recursive: true, force: true }) }
})
