import { createHash } from 'node:crypto'
import { McpArtifactStore, artifactTextPreview, type ArtifactOwner, type ArtifactInput, type McpArtifactLimits, type ArtifactView, type ArtifactRelease } from './mcp-artifacts.ts'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { ErrorCode, McpError, ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js'
import type { MetricName } from '../metrics/metrics.ts'
import { UserError } from '../shared/errors.ts'
import type { McpServerConfig } from './mcp-config.ts'
import type { ToolSpec } from './model.ts'
import { McpStderrCollector, normalizeMcpDescription } from './mcp-diagnostics.ts'

export interface McpToolSourceDeps {
  log: (line: string) => void
  metrics: { increment(name: MetricName, by?: number): void }
  redact: (text: string) => string
  spill: { put(body: string): string }
  workspaceDir: string
  baseEnv?: NodeJS.ProcessEnv
  /** Cap for connecting and listing one server. Defaults to 10s; tests lower it. */
  listTimeoutMs?: number
  artifactLimits?: Partial<McpArtifactLimits>
  knownSecrets?: readonly string[]
}

export interface McpToolSnapshot { tools: ToolSpec[]; version: string }

export interface McpToolSourceLike {
  snapshot?(): Promise<McpToolSnapshot>
  specs(): Promise<ToolSpec[]>
  invoke(name: string, args: Record<string, unknown>, expectedCatalogVersion?: string, owner?: ArtifactOwner): Promise<unknown>
  catalogVersion?(): string
  readArtifact?(server: string, id: string, owner: ArtifactOwner): ArtifactView
  releaseArtifact?(server: string, id: string, owner: ArtifactOwner): ArtifactRelease
  close(): Promise<void>
}

const NAME_PREFIX = 'mcp__'
const LIST_TIMEOUT_MS = 10_000
const SPILL_LIMIT = 64 * 1024
const PREVIEW_LIMIT = 500
const TIMED_OUT = Symbol('timed-out')

/** A request may have committed external effects despite transport failure. */
export class McpOutcomeUnknownError extends UserError {
  readonly code = 'OUTCOME_UNKNOWN'
  readonly status = 'unknown'
  readonly retryable = false
}

type CallToolResult = Awaited<ReturnType<Client['callTool']>>

/** Structural view of an MCP content block; the SDK's unions vary by version. */
interface McpBlock {
  type: string
  text?: string
  data?: string
  mimeType?: string
  resource?: { mimeType?: string; text?: string; blob?: string }
}

const INHERITED_ENV = [
  'PATH',
  'HOME',
  'LANG',
  'TZ',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
] as const

/** Stable provider name; the discovered mapping retains the exact remote name. */
export function mcpToolName(server: string, tool: string): string {
  const direct = `${NAME_PREFIX}${server}__${tool}`
  if (/^[A-Za-z0-9_-]{1,64}$/.test(direct)) return direct
  const prefix = server.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 20)
  const label = tool.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 8) || 'tool'
  const digest = createHash('sha256').update(JSON.stringify([server, tool])).digest('hex').slice(0, 24)
  return `${NAME_PREFIX}${prefix}__${label}_${digest}`
}

/**
 * Child processes see only what the harness chooses to pass: a fixed
 * inheritance allowlist plus the server's explicit config. Credentials in the
 * parent environment never reach a third-party MCP server by default.
 */
export function childEnv(
  config: McpServerConfig,
  baseEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const env: Record<string, string> = {}
  for (const key of INHERITED_ENV) {
    const value = baseEnv[key]
    if (value !== undefined) env[key] = value
  }
  return { ...env, ...config.env }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> {
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<typeof TIMED_OUT>(resolve => {
    timer = setTimeout(() => resolve(TIMED_OUT), ms)
    timer.unref?.()
  })
  try {
    return await Promise.race([promise, timeout])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

interface Connection {
  config: McpServerConfig
  client: Client
  /** Resolves true when the server finished its initialize handshake. */
  ready: Promise<boolean>
  specs?: ToolSpec[]
  remoteNames?: Map<string, string>
  stale: boolean
  generation: number
  listing?: Promise<void>
}

/**
 * M1 tool source: starts one stdio MCP server per config, lists their tools,
 * and namespaces them as `mcp__<server>__<tool>`.
 *
 * Connections start in the constructor so a slow server never delays Runtime
 * creation. `specs()` bounds the wait; a server that fails or never finishes
 * initializing is omitted without affecting the others.
 */
export class McpToolSource implements McpToolSourceLike {
  private readonly connections: Connection[] = []
  private version = 0
  private discoveryRequested = false
  private closed = false
  private readonly artifacts: McpArtifactStore
  private readonly stderr = new Map<string, McpStderrCollector>()

  constructor(configs: McpServerConfig[], private readonly deps: McpToolSourceDeps) {
    this.artifacts = new McpArtifactStore(deps.workspaceDir, deps.redact, deps.artifactLimits)
    for (const config of configs) {
      const client = new Client({ name: `lofibot-${config.name}`, version: '0.1.0' })
      const connection: Connection = { config, client, ready: this.connect(config, client), stale: false, generation: 0 }
      client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
        connection.stale = true
        connection.specs = undefined
        connection.generation++
        this.version++
      })
      this.connections.push(connection)
    }
  }

  catalogVersion(): string { return String(this.version) }
  /** Host diagnostics only; never include in a model tool result. */
  stderrDiagnostics(server: string): string { return this.stderr.get(server)?.text() ?? '' }

  async snapshot(): Promise<McpToolSnapshot> {
    if (this.closed) return { tools: [], version: this.catalogVersion() }
    this.discoveryRequested = true
    await this.loadSpecs()
    return {
      tools: structuredClone(this.connections.flatMap(connection => connection.specs ?? [])),
      version: this.catalogVersion(),
    }
  }

  async specs(): Promise<ToolSpec[]> { return (await this.snapshot()).tools }

  async invoke(name: string, args: Record<string, unknown>, expectedCatalogVersion?: string, owner?: ArtifactOwner): Promise<unknown> {
    if (this.closed) throw new UserError('mcp source is closed')
    if (expectedCatalogVersion !== undefined && expectedCatalogVersion !== this.catalogVersion()) {
      throw new UserError('mcp catalog is stale; refresh tool specifications before calling')
    }
    // Direct source callers retain first-use discovery. Once a snapshot was
    // requested, invoking an unknown alias never probes or guesses a method.
    if (!this.discoveryRequested) await this.specs()
    const connection = this.connections.find(item => item.remoteNames?.has(name))
    if (!connection) throw new UserError('mcp tool is not configured or not discovered')
    if (connection.stale || (expectedCatalogVersion !== undefined && expectedCatalogVersion !== this.catalogVersion())) {
      throw new UserError('mcp catalog is stale; refresh tool specifications before calling')
    }
    const tool = connection.remoteNames!.get(name)!

    const timeoutMs = connection.config.timeoutMs
    const controller = new AbortController()
    const deadline = setTimeout(() => controller.abort(), timeoutMs)
    let result: CallToolResult
    try {
      // Abort at the same deadline observed by the caller. The SDK propagates
      // cancellation, but a server or its remote service can ignore it.
      result = await connection.client.callTool({ name: tool, arguments: args }, undefined, {
        signal: controller.signal,
        timeout: timeoutMs,
        maxTotalTimeout: timeoutMs,
      })
    } catch (error) {
      if (controller.signal.aborted || (error instanceof McpError && error.code === ErrorCode.RequestTimeout)) {
        this.deps.metrics.increment('mcp.call_timeout')
        throw new McpOutcomeUnknownError(`mcp tool ${name} timed out after ${timeoutMs}ms; outcome unknown, do not retry without verification`)
      }
      this.deps.metrics.increment('mcp.call_error')
      // callTool can also throw locally while validating a successful remote
      // result against outputSchema. McpError is not proof of a remote failure.
      // Only an explicitly returned isError result below is an acknowledged
      // tool failure; no thrown SDK error can justify retrying the operation.
      throw new McpOutcomeUnknownError(`mcp tool ${name} did not return a validated result; outcome unknown, do not retry without verification`)
    } finally {
      clearTimeout(deadline)
    }
    const blocks = (result.content ?? []) as McpBlock[]
    if (result.isError === true) {
      this.deps.metrics.increment('mcp.call_error')
      const text = blocks
        .filter(block => block.type === 'text')
        .map(block => block.text ?? '')
        .join('\n')
      throw new UserError(`mcp tool ${name} failed: ${this.deps.redact(text || 'tool reported an error')}`)
    }

    try {
      const normalized = this.normalize(connection.config.name, blocks, owner)
      this.deps.metrics.increment('mcp.call')
      return this.maybeSpill(normalized)
    } catch (error) {
      this.deps.metrics.increment('mcp.call_error')
      const code = error instanceof UserError && /^ARTIFACT_(PATH|LIMIT|BUSY|DENIED):/.exec(error.message)?.[0].slice(0,-1)
      const recovery = code === 'ARTIFACT_BUSY' ? '; explicit host recovery is required after quiescing artifact writers' : ''
      throw new McpOutcomeUnknownError(`mcp tool result could not be stored${code ? ` (${code})` : ''}${recovery}; outcome unknown, do not repeat the external operation`)
    }
  }

  async close(): Promise<void> {
    this.closed = true
    await Promise.allSettled(this.connections.map(connection => connection.client.close()))
  }

  private async connect(config: McpServerConfig, client: Client): Promise<boolean> {
    const collector = new McpStderrCollector({secrets:[...(this.deps.knownSecrets ?? []),...Object.values(config.env)],redact:this.deps.redact})
    this.stderr.set(config.name,collector)
    try {
      const transport = new StdioClientTransport({
        command: config.command,
        args: config.args,
        env: childEnv(config, this.deps.baseEnv),
        stderr: 'pipe',
      })
      transport.stderr?.on('data',(chunk:Buffer)=>collector.write(chunk))
      transport.stderr?.on('end',()=>collector.end())
      await client.connect(transport)
      this.deps.metrics.increment('mcp.connect')
      this.deps.log(`[mcp] connected server=${config.name}`)
      return true
    } catch (error) {
      this.deps.metrics.increment('mcp.connect_error')
      this.deps.log(`[mcp] connect failed server=${config.name} error=${this.deps.redact(errorMessage(error))}`)
      return false
    }
  }

  private async loadSpecs(): Promise<void> {
    // Share a deadline across handshake and listing. A failed server may retry
    // on the next explicit discovery; healthy cached servers are untouched.
    const deadline = Date.now() + (this.deps.listTimeoutMs ?? LIST_TIMEOUT_MS)
    const remaining = (): number => Math.max(0, deadline - Date.now())
    await Promise.all(this.connections.map(async connection => {
      if (connection.specs && !connection.stale) return
      if (connection.listing) return connection.listing
      const generation = connection.generation
      const listing = (async () => {
        const connected = await withTimeout(connection.ready, remaining())
        if (connected !== true || this.closed) {
          this.deps.log(`[mcp] skipping server=${connection.config.name} reason=not-connected`)
          return
        }
        try {
          const listed = await withTimeout(connection.client.listTools(), remaining())
          if (listed === TIMED_OUT) {
            this.deps.log(`[mcp] skipping server=${connection.config.name} reason=list-timeout`)
            return
          }
          if (this.closed || generation !== connection.generation) return
          const remoteNames = new Map<string, string>()
          const specs = listed.tools.map(tool => {
            if (!tool.name) throw new UserError('MCP tool name must not be empty')
            const name = mcpToolName(connection.config.name, tool.name)
            if (remoteNames.has(name) || this.connections.some(other => other !== connection && other.remoteNames?.has(name))) {
              throw new UserError('MCP tool name collision; server tools were not published')
            }
            remoteNames.set(name, tool.name)
            return {
              name, description: normalizeMcpDescription(this.deps.redact(tool.description ?? '')),
              parameters: (tool.inputSchema ?? { type: 'object' }) as ToolSpec['parameters'],
            }
          })
          connection.remoteNames = remoteNames
          connection.specs = specs
          connection.stale = false
          this.version++
        } catch (error) {
          this.deps.log(`[mcp] list failed server=${connection.config.name} error=${this.deps.redact(errorMessage(error))}`)
        }
      })()
      connection.listing = listing
      try { await listing } finally { if (connection.listing === listing) connection.listing = undefined }
    }))
  }

  /**
   * Turn MCP content blocks into transcript-safe data: text stays text, and
   * image/resource payloads become files under the workspace. Raw base64 must
   * never reach the model conversation.
   */
  private normalize(server: string, blocks: McpBlock[], owner?: ArtifactOwner): unknown {
    const texts: string[] = []
    const inputs: ArtifactInput[] = []
    for (const block of blocks) {
      if (block.type === 'text') { texts.push(this.deps.redact(block.text ?? '')); continue }
      if (block.type === 'image' || block.type === 'audio') {
        inputs.push({ base64: block.data ?? '', mimeType: block.mimeType ?? 'application/octet-stream' })
        continue
      }
      if (block.type === 'resource' && block.resource) {
        const resource = block.resource
        const mimeType = resource.mimeType ?? (resource.text !== undefined ? 'text/plain' : 'application/octet-stream')
        if (resource.text !== undefined) inputs.push({ text: resource.text, mimeType })
        else if (resource.blob !== undefined) inputs.push({ base64: resource.blob, mimeType })
        continue
      }
      texts.push(this.deps.redact(JSON.stringify(block)))
    }
    const text = texts.join('\n')
    if (!inputs.length) return text
    const stored = this.artifacts.writeBatch(server, inputs, owner)
    if(owner) return {text:artifactTextPreview(text,4096),artifacts:stored.map(item=>({server,...item.metadata,
      ...(item.metadata.detectedMimeType==='text/plain'?{preview:artifactTextPreview(this.artifacts.view(server,item.metadata.id,owner).text??'',4096)}:{})}))}
    return { text, paths: stored.map(item => item.path), mimeTypes: inputs.map(item => this.deps.redact(item.mimeType)), artifacts: stored.map(item => item.metadata) }
  }

  readArtifact(server: string, id: string, owner: ArtifactOwner): ArtifactView {
    return this.artifacts.view(server, id, owner)
  }

  releaseArtifact(server: string, id: string, owner: ArtifactOwner): ArtifactRelease {
    return this.artifacts.release(server, id, owner)
  }

  private maybeSpill(normalized: unknown): unknown {
    const json = JSON.stringify(normalized) ?? ''
    if (json.length <= SPILL_LIMIT) return normalized
    // Redact before it is written at rest: spill bodies are not re-scrubbed
    // later, and the model only ever sees the preview.
    const body = this.deps.redact(json)
    return {
      spillId: this.deps.spill.put(body),
      bytes: Buffer.byteLength(body),
      preview: body.slice(0, PREVIEW_LIMIT),
    }
  }
}
