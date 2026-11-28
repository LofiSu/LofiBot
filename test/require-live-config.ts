import { resolveLiveApi } from '../src/harness/providers.ts'

if (!resolveLiveApi()) {
  throw new Error('Set LOFIBOT_API_BASE, LOFIBOT_API_KEY and LOFIBOT_API_MODEL, or configure a provider preset before running live tests.')
}
