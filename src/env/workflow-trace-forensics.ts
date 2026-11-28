import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { redactCredentialPatterns } from './sanitize.ts'

const MAX_BYTES = 8 * 1024 * 1024
const MAX_NODES = 20_000
const MAX_SAMPLES = 500_000
const MAX_DEPTH = 128
const TOP = 20

interface Frame {
  symbol: string
  file?: string
  line?: number
}

interface Node {
  id: number
  frame: Frame
  children: number[]
  parent?: Node
  selfUs: number
  inclusiveUs: number
}

interface HotFrame {
  frame: Frame
  selfUs: number
}

function invalid(): never {
  throw new Error('invalid CPU profile: expected a bounded sampled Chrome or Node profile')
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid()
  return value as Record<string, unknown>
}

function integer(value: unknown, min: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min) invalid()
  return value
}

function readSnapshot(file: string): unknown {
  const flags = fs.constants
  let fd: number
  try {
    fd = fs.openSync(file, flags.O_RDONLY | flags.O_NOFOLLOW | flags.O_NONBLOCK)
  } catch {
    throw new Error('unable to open a regular CPU profile (symbolic links are unsupported)')
  }
  try {
    const before = fs.fstatSync(fd, { bigint: true })
    if (!before.isFile()) throw new Error('expected a regular CPU profile')
    if (before.size > BigInt(MAX_BYTES)) throw new Error('CPU profile exceeds the 8 MiB byte limit')
    const buffer = Buffer.alloc(Number(before.size) + 1)
    let read = 0
    while (read < buffer.length) {
      const count = fs.readSync(fd, buffer, read, buffer.length - read, read)
      if (count === 0) break
      read += count
    }
    const after = fs.fstatSync(fd, { bigint: true })
    if (BigInt(read) !== before.size || after.size !== before.size
      || after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs) {
      throw new Error('CPU profile changed while being read')
    }
    try {
      return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, read)))
    } catch {
      invalid()
    }
  } finally {
    fs.closeSync(fd)
  }
}

function safeFile(source: string): string | undefined {
  if (source.length > 512) return
  let file = source
  if (source.startsWith('file:')) {
    const url = URL.parse(source)
    if (!url || url.host || url.username || url.password || url.search || url.hash) return
    try { file = fileURLToPath(url) } catch { return }
  }
  if (!path.posix.isAbsolute(file) || /[?#\x00-\x1f\x7f]/.test(file) || file.includes('://')) return
  const safe = redactCredentialPatterns(file)
  if (safe === file) return file
}

function sourceFrame(value: unknown): Frame {
  const { functionName, url, lineNumber } = record(value)
  if (typeof functionName !== 'string' || typeof url !== 'string') invalid()
  const line = integer(lineNumber, -1)
  const symbol = !functionName || functionName.length > 160 || /[\\\/\x00-\x1f\x7f]/.test(functionName)
    ? '(anonymous)' : redactCredentialPatterns(functionName)
  const file = safeFile(url)
  return file && line >= 0 && line < Number.MAX_SAFE_INTEGER ? { symbol, file, line: line + 1 } : { symbol }
}

function graph(rawNodes: unknown) {
  if (!Array.isArray(rawNodes) || rawNodes.length === 0 || rawNodes.length > MAX_NODES) invalid()
  const nodes = new Map<number, Node>()
  let edges = 0
  for (const entry of rawNodes) {
    const { id: rawId, callFrame, children = [] } = record(entry)
    const id = integer(rawId, 1)
    if (nodes.has(id) || !Array.isArray(children) || (edges += children.length) >= rawNodes.length) invalid()
    nodes.set(id, {
      id, frame: sourceFrame(callFrame), children: children.map(child => integer(child, 1)), selfUs: 0, inclusiveUs: 0,
    })
  }
  for (const node of nodes.values()) {
    for (const childId of node.children) {
      const child = nodes.get(childId)
      if (!child || child.parent) invalid()
      child.parent = node
    }
  }
  const roots = [...nodes.values()].filter(node => !node.parent)
  if (roots.length !== 1) invalid()
  const ordered = [{ node: roots[0]!, depth: 0 }]
  for (const { node, depth } of ordered) {
    if (depth > MAX_DEPTH) invalid()
    for (const child of node.children) ordered.push({ node: nodes.get(child)!, depth: depth + 1 })
  }
  if (ordered.length !== nodes.size) invalid()
  return { nodes, ordered }
}

function key(frame: Frame): string {
  return JSON.stringify([frame.file, frame.line, frame.symbol])
}

function stack(node: Node): Frame[] {
  const frames: Frame[] = []
  while (node.parent) {
    frames.push(node.frame)
    node = node.parent
  }
  return frames.reverse()
}

export function validateSampledCpuProfile(raw: unknown) {
  const { nodes: rawNodes, startTime, endTime, samples, timeDeltas } = record(raw)
  const elapsedUs = integer(endTime, integer(startTime, 0)) - Number(startTime)
  if (!Array.isArray(samples) || !Array.isArray(timeDeltas)
    || samples.length > MAX_SAMPLES || samples.length !== timeDeltas.length) invalid()
  const { nodes, ordered } = graph(rawNodes)
  let sampledUs = 0
  for (const [index, sample] of samples.entries()) {
    const node = nodes.get(integer(sample, 1))
    const delta = integer(timeDeltas[index], 0)
    if (!node || delta > elapsedUs - sampledUs) invalid()
    sampledUs += delta
    node.selfUs += delta
  }

  return { nodes, ordered, elapsedUs, sampledUs, sampleCount: samples.length }
}

function analyze(file: string) {
  const { nodes, ordered, elapsedUs, sampledUs, sampleCount } = validateSampledCpuProfile(readSnapshot(file))
  const self = new Map<string, HotFrame>()
  for (const { node } of ordered.reverse()) {
    node.inclusiveUs += node.selfUs
    if (node.parent) node.parent.inclusiveUs += node.inclusiveUs
    if (node.selfUs === 0) continue
    const id = node.frame.file ? key(node.frame) : String(node.id)
    const accumulated = self.get(id)
    if (accumulated) accumulated.selfUs += node.selfUs
    else self.set(id, { frame: node.frame, selfUs: node.selfUs })
  }

  const hotPaths = [...nodes.values()].filter(node => node.parent && node.inclusiveUs > 0)
    .sort((a, b) => b.inclusiveUs - a.inclusiveUs || a.id - b.id).slice(0, TOP)
    .map(node => ({ frames: stack(node), selfUs: node.selfUs, inclusiveUs: node.inclusiveUs }))
  return { self, summary: {
    elapsedUs, sampledUs, unattributedUs: elapsedUs - sampledUs, samples: sampleCount,
    locatedSelfUs: [...self.values()].reduce((total, item) => total + (item.frame.file ? item.selfUs : 0), 0),
    hotSelf: [...self.values()].sort((a, b) => b.selfUs - a.selfUs).slice(0, TOP),
    hotPaths,
  } }
}

export function inspectCpuProfiles(file: string, compare?: string) {
  const baseline = analyze(file)
  if (compare === undefined) return {
    kind: 'unpaired', evidence: 'Single capture. Hotspots are observations without a comparison or causal conclusion.',
    profile: baseline.summary,
  }
  const candidate = analyze(compare)
  const changes = new Map<string, { frame: Frame; beforeSelfUs: number; afterSelfUs: number }>()
  for (const [index, result] of [baseline, candidate].entries()) {
    for (const [id, item] of result.self) {
      if (!item.frame.file) continue
      const change = changes.get(id) ?? { frame: item.frame, beforeSelfUs: 0, afterSelfUs: 0 }
      if (index === 0) change.beforeSelfUs = item.selfUs
      else change.afterSelfUs = item.selfUs
      changes.set(id, change)
    }
  }
  const beforeSampledUs = baseline.summary.sampledUs
  const afterSampledUs = candidate.summary.sampledUs
  return {
    kind: 'paired', evidence: 'Differences compare these captures. Workload, environment, and causation require independent evidence.',
    baseline: baseline.summary, candidate: candidate.summary,
    changes: [...changes.values()].map(change => ({
      ...change, deltaSelfUs: change.afterSelfUs - change.beforeSelfUs,
      deltaShare: beforeSampledUs && afterSampledUs
        ? change.afterSelfUs / afterSampledUs - change.beforeSelfUs / beforeSampledUs
        : null,
    })).sort((a, b) => Math.abs(b.deltaSelfUs) - Math.abs(a.deltaSelfUs)
      || Math.abs(b.deltaShare ?? 0) - Math.abs(a.deltaShare ?? 0)).slice(0, TOP),
  }
}
