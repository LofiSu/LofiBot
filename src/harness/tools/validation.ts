import { Ajv, type ValidateFunction } from 'ajv'
import type { ToolSpec } from '../model.ts'
import { ToolBoundaryError } from './errors.ts'

/** No coercion, defaults, remote reference loading, or unknown-key removal. */
const validator = new Ajv({ allErrors: false, strict: true, validateFormats: false, addUsedSchema: false, ownProperties: true })
const compiled = new Map<string, ValidateFunction>()
const MAX_SCHEMA_BYTES = 64 * 1024
const MAX_CACHE_ENTRIES = 256

function assertBoundedSchema(schema: unknown): void {
  let nodes = 0
  const bound = (value: unknown, depth: number): void => {
    if (++nodes > 4096 || depth > 32) throw new ToolBoundaryError('SCHEMA_UNSUPPORTED', 'schema exceeds supported limits')
    if (value && typeof value === 'object') for (const child of Object.values(value)) bound(child, depth + 1)
  }
  bound(schema, 0)
  const visitSchema = (value: unknown): void => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return
    const node = value as Record<string, unknown>
    if (node.$ref !== undefined && (typeof node.$ref !== 'string' || !node.$ref.startsWith('#/'))) {
      throw new ToolBoundaryError('SCHEMA_UNSUPPORTED', 'external references are disabled')
    }
    if (node.pattern !== undefined || node.patternProperties !== undefined) {
      throw new ToolBoundaryError('SCHEMA_UNSUPPORTED', 'regular expression schemas are disabled')
    }
    // These maps have user-defined names as keys, not schema keywords.
    for (const key of ['properties', '$defs', 'definitions', 'dependentSchemas', 'dependencies']) {
      const map = node[key]
      if (map && typeof map === 'object') for (const child of Object.values(map)) visitSchema(child)
    }
    for (const key of ['items','additionalProperties','additionalItems','contains','not','if','then','else','propertyNames','unevaluatedProperties','unevaluatedItems']) {
      const child = node[key]
      if (Array.isArray(child)) child.forEach(visitSchema)
      else visitSchema(child)
    }
    for (const key of ['allOf','anyOf','oneOf','prefixItems']) {
      const children = node[key]
      if (Array.isArray(children)) children.forEach(visitSchema)
    }
  }
  visitSchema(schema)
}

export function prepareToolSchema(spec: ToolSpec): ValidateFunction {
  const key = JSON.stringify(spec.parameters)
  if (key.length > MAX_SCHEMA_BYTES) throw new ToolBoundaryError('SCHEMA_UNSUPPORTED', 'schema exceeds supported limits')
  let validate = compiled.get(key)
  if (!validate) {
    assertBoundedSchema(spec.parameters)
    try { validate = validator.compile(spec.parameters) }
    catch { throw new ToolBoundaryError('SCHEMA_UNSUPPORTED', 'tool schema cannot be validated') }
    finally { validator.removeSchema(spec.parameters) }
    if (compiled.size >= MAX_CACHE_ENTRIES) compiled.delete(compiled.keys().next().value!)
    compiled.set(key, validate)
  }
  return validate
}

export function validateToolInput(spec: ToolSpec, input: unknown): void {
  const validate = prepareToolSchema(spec)
  if (!validate(input)) {
    // Paths, keys and supplied values can all contain secrets: export only a controlled keyword.
    const keyword = validate.errors?.[0]?.keyword ?? 'type'
    throw new ToolBoundaryError('INVALID_ARGUMENTS', `tool input failed ${keyword} validation`)
  }
}
