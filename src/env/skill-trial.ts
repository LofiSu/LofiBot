import { createLiveModel, resolveLiveModelApi } from '../harness/model.ts'
import { readOwnerSkillValidation } from './skill-validation.ts'
import { MAX_SKILL_BODY_CHARS } from './skills.ts'

export async function tryOwnerSkill(home: string, id: string, task: string, expected: string, env = process.env) {
  if (!task.trim() || task.length > 8_000 || !expected.trim() || expected.length > 4_000) {
    throw new Error('skill trial requires a bounded task and expected response')
  }
  const { report, document } = readOwnerSkillValidation(home, id)
  if (!report.ok || !document || document.body.length > MAX_SKILL_BODY_CHARS) {
    throw new Error('skill trial requires a valid skill with a bounded body')
  }
  let api: ReturnType<typeof resolveLiveModelApi>
  try { api = resolveLiveModelApi(env) } catch { throw new Error('invalid skill trial model configuration') }
  const allowedBase = env.LOFIBOT_SKILL_MODEL_BASE?.trim()
  if (!api || !allowedBase || api.base.replace(/\/$/, '') !== allowedBase.replace(/\/$/, '')) {
    throw new Error('skill trial requires an explicitly authorized model base')
  }
  const client = createLiveModel(api, env, { rejectRedirects: true, maxResponseBytes: 64 * 1024 })
  let response
  try {
    response = await client.complete({
      role: 'worker', tools: [], signal: AbortSignal.timeout(30_000),
      messages: [
        { role: 'system', content: 'Use this owner-authored playbook to answer the user request. Work only with the text provided.' },
        { role: 'system', content: document.body },
        { role: 'user', content: task },
      ],
    })
  } catch { throw new Error('skill trial model request failed') }
  if (response.toolCalls?.length || typeof response.text !== 'string' || response.text.length > 8_000) {
    throw new Error('invalid skill trial response')
  }
  const actual = response.text.trim()
  return { id, digest: report.digest, ok: actual === expected.trim(), actual }
}
