import type { ToolCall, ToolSpec } from '../model.ts'
import { UserError } from '../../shared/errors.ts'
import { validateToolInput } from './validation.ts'

/** Every invocation, including host-driven resumes, crosses this validation boundary. */
export class ToolExecutor {
  async execute<T>(input: {
    call: ToolCall
    resolve: () => Promise<ToolSpec>
    authorize: () => void
    invoke: () => Promise<T>
  }): Promise<T> {
    input.authorize()
    const call = input.call
    if (!call || typeof call.id !== 'string' || !call.id.trim() || typeof call.name !== 'string' || !call.name.trim()
      || !call.args || typeof call.args !== 'object' || Array.isArray(call.args)
      || ![Object.prototype, null].includes(Object.getPrototypeOf(call.args))) {
      throw new UserError('INVALID_ARGUMENTS: malformed tool call envelope')
    }
    const spec = await input.resolve()
    // Discovery can yield while owner permissions change in another process.
    input.authorize()
    validateToolInput(spec, call.args)
    return input.invoke()
  }
}
