import { Ajv, type ValidateFunction } from 'ajv'
import type { ToolSpec } from '../model.ts'
import { UserError } from '../../shared/errors.ts'

/** No coercion, defaults, remote reference loading, or unknown-key removal. */
const validator = new Ajv({ allErrors: false, strict: true, validateFormats: false, addUsedSchema: false, ownProperties: true })
const compiled = new Map<string, ValidateFunction>()
const MAX_SCHEMA_BYTES = 64 * 1024
const MAX_CACHE_ENTRIES = 256

function assertBoundedSchema(schema: unknown): void {
  let nodes = 0
  const visit = (value: unknown, depth: number): void => {
    if (++nodes > 4096 || depth > 32) throw new UserError('SCHEMA_UNSUPPORTED: schema exceeds supported limits')
    if (!value || typeof value !== 'object') return
    for (const [key, child] of Object.entries(value)) {
      // External references and arbitrary regex execution are outside the supported dialect.
      if (key === '$ref' && (typeof child !== 'string' || !child.startsWith('#/'))) throw new UserError('SCHEMA_UNSUPPORTED: external references are disabled')
      if (key === 'pattern' || key === 'patternProperties') throw new UserError('SCHEMA_UNSUPPORTED: regular expression schemas are disabled')
      visit(child, depth + 1)
    }
  }
  visit(schema, 0)
}

export function validateToolInput(spec: ToolSpec, input: unknown): void {
  const key = JSON.stringify(spec.parameters)
  if (key.length > MAX_SCHEMA_BYTES) throw new UserError('SCHEMA_UNSUPPORTED: schema exceeds supported limits')
  let validate = compiled.get(key)
  if (!validate) {
    assertBoundedSchema(spec.parameters)
    try { validate = validator.compile(spec.parameters) } catch { throw new UserError('SCHEMA_UNSUPPORTED: tool schema cannot be validated') }
    if (compiled.size >= MAX_CACHE_ENTRIES) compiled.delete(compiled.keys().next().value!)
    compiled.set(key, validate)
  }
  if (!validate(input)) {
    // Paths, keys and supplied values can all contain secrets: export only a controlled keyword.
    const keyword = validate.errors?.[0]?.keyword ?? 'type'
    throw new UserError(`INVALID_ARGUMENTS: tool input failed ${keyword} validation`)
  }
}
