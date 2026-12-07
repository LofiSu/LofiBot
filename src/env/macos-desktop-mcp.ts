import { randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { isAbsolute } from 'node:path'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'

const [, , helper, bundleId, appPath] = process.argv
if (process.platform !== 'darwin' || !helper || !isAbsolute(helper) || !appPath || !isAbsolute(appPath) || !bundleId || !/^[\w-]+(?:\.[\w-]+)+$/.test(bundleId)) {
  throw new Error('usage on macOS: node macos-desktop-mcp.js /absolute/path/to/accessibility-helper com.example.app /Applications/Example.app')
}

function configuredLabels(name: string): Set<string> {
  const value: unknown = JSON.parse(process.env[name] ?? '[]')
  if (!Array.isArray(value) || value.some(label => typeof label !== 'string' || !label.trim())) {
    throw new Error(`${name} must contain a JSON array of exact non-empty control labels`)
  }
  return new Set(value)
}

const pressLabels = configuredLabels('LOFIBOT_DESKTOP_PRESS_LABELS')
const textLabels = configuredLabels('LOFIBOT_DESKTOP_TEXT_LABELS')
const server = new Server({ name: 'macos-desktop', version: '1.0.0' }, { capabilities: { tools: {} } })
const emptyInput = { type: 'object' as const, properties: {}, additionalProperties: false }
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    { name: 'open_app', description: 'Open and activate the configured macOS application.', inputSchema: emptyInput },
    { name: 'capture_window', description: 'Capture the configured app’s uniquely identified focused window as an image artifact.', inputSchema: emptyInput },
    { name: 'inspect_window', description: 'Read the configured app’s focused window and current Accessibility controls. Returns control IDs for the next action.', inputSchema: emptyInput },
    {
      name: 'act_on_control', description: 'Press a control or replace editable text in the inspected foreground window. Inspect again after each action.',
      inputSchema: {
        type: 'object', properties: {
          controlId: { type: 'string' },
          action: { type: 'string', enum: ['press', 'set_text'] },
          text: { type: 'string', description: 'Required only for set_text.' },
        }, required: ['controlId', 'action'], additionalProperties: false,
      },
    },
  ],
}))

type Control = { path: number[]; role: string; label: string; identifier: string }
type Window = { pid: number; windowTitle: string; windowNumber: number | null; controls: Control[] }

function dispatch(request: Record<string, unknown>): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const child = spawn(helper, [bundleId, appPath], { stdio: ['pipe', 'pipe', 'pipe'] })
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error('Desktop operation timed out. Inspect again before retrying any action.'))
    }, 10_000)
    let output = ''
    let error = ''
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      output += chunk
      if (output.length > 1_400_000) {
        child.kill('SIGKILL')
        reject(new Error('Desktop response exceeded output limit.'))
      }
    })
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { error = (error + chunk).slice(0, 2000) })
    child.on('error', reject)
    child.stdin.on('error', reject)
    child.on('close', code => {
      clearTimeout(timer)
      if (code !== 0) {
        reject(new Error(error.trim() || `Desktop helper exited with status ${code}.`))
        return
      }
      try { resolve(JSON.parse(output)) } catch { reject(new Error('Desktop helper returned invalid JSON.')) }
    })
    child.stdin.end(JSON.stringify(request))
  })
}

let snapshot: { pid: number; windowTitle: string; windowNumber: number | null; controls: Map<string, Control> } | undefined
let busy = false
server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
  const fail = (text: string) => ({ isError: true, content: [{ type: 'text' as const, text }] })
  if (busy) return fail('A desktop action is already in progress.')
  busy = true
  try {
    const args = params.arguments ?? {}
    let result: unknown
    if (params.name === 'open_app' && Object.keys(args).length === 0) {
      snapshot = undefined
      result = await dispatch({ action: 'open' })
    } else if (params.name === 'capture_window' && Object.keys(args).length === 0) {
      const captured = await dispatch({ action: 'capture' }) as { image: string }
      return { content: [{ type: 'image' as const, data: captured.image, mimeType: 'image/jpeg' }] }
    } else if (params.name === 'inspect_window' && Object.keys(args).length === 0) {
      snapshot = undefined
      const window = await dispatch({ action: 'inspect' }) as Window
      const controls = new Map(window.controls.map(control => [randomUUID(), control]))
      snapshot = { pid: window.pid, windowTitle: window.windowTitle, windowNumber: window.windowNumber, controls }
      result = { windowTitle: window.windowTitle, actionableWindow: window.windowNumber !== null, controls: [...controls].map(([controlId, control]) => ({
        controlId, role: control.role, label: control.label, identifier: control.identifier,
        pressAllowed: pressLabels.has(control.label), textAllowed: textLabels.has(control.label),
      })) }
    } else if (params.name === 'act_on_control') {
      const { action, controlId, text } = args
      if (Object.keys(args).some(key => !['action', 'controlId', 'text'].includes(key)) ||
          typeof controlId !== 'string' ||
          !(action === 'press' && text === undefined ||
            action === 'set_text' && typeof text === 'string' && Buffer.byteLength(text) <= 8000)) {
        return fail('Invalid desktop action arguments.')
      }
      const current = snapshot
      snapshot = undefined
      const target = current?.controls.get(controlId)
      if (!current || !target) return fail('Inspect the window again to obtain a current control ID.')
      if (current.windowNumber === null) return fail('The inspected window has no unique on-screen identity.')
      const allowed = action === 'press' ? pressLabels : textLabels
      if (!allowed.has(target.label)) return fail('The owner has not enabled this action for the control label.')
      result = await dispatch({ action, pid: current.pid, windowTitle: current.windowTitle,
        windowNumber: current.windowNumber, target, text })
    } else {
      return fail('Unknown desktop tool or invalid arguments.')
    }
    return { content: [{ type: 'text' as const, text: JSON.stringify(result) }] }
  } catch (error) {
    return fail(error instanceof Error ? error.message : 'Desktop operation failed.')
  } finally {
    busy = false
  }
})

await server.connect(new StdioServerTransport())
