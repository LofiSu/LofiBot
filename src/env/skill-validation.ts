import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { MAX_SKILL_FILE_BYTES, SKILL_FILE, SKILL_ID_PATTERN, SKILLS_DIR, parseSkill } from './skills.ts'

export function readSkillFile(file: string): Buffer {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW)
  try {
    const stat = fs.fstatSync(fd)
    if (!stat.isFile() || stat.size < 1 || stat.size > MAX_SKILL_FILE_BYTES) throw new Error('invalid skill file size or type')
    const bytes = Buffer.alloc(stat.size)
    let offset = 0
    while (offset < bytes.length) {
      const count = fs.readSync(fd, bytes, offset, bytes.length - offset, null)
      if (!count) throw new Error('skill file changed while reading')
      offset += count
    }
    if (fs.readSync(fd, Buffer.alloc(1), 0, 1, null) !== 0) throw new Error('skill file changed while reading')
    return bytes
  } finally {
    fs.closeSync(fd)
  }
}

function validateReference(root: string, dir: string, link: string, validDocument: boolean): string | undefined {
  if (!link || link.startsWith('#') || /^https?:\/\//i.test(link) || /^mailto:/i.test(link)) return
  let target: string
  try { target = decodeURIComponent(link.split(/[?#]/, 1)[0] ?? '') }
  catch { return 'invalid-link-encoding' }
  if (!target || path.isAbsolute(target) || /^[a-z][a-z0-9+.-]*:/i.test(target) || /[\\\u0000-\u001f\u007f]/.test(target)) {
    return 'outside-skill-directory'
  }
  const resolved = path.resolve(dir, target)
  const relative = path.relative(root, resolved)
  if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
    return 'outside-skill-directory'
  }
  if (validDocument && resolved === path.join(dir, SKILL_FILE)) return
  try {
    let prefix = root
    for (const part of relative.split(path.sep)) {
      prefix = path.join(prefix, part)
      if (fs.lstatSync(prefix).isSymbolicLink()) return 'symlink-reference'
    }
    if (!fs.statSync(resolved).isFile()) return 'missing-reference'
    if (path.basename(resolved) === SKILL_FILE) {
      const linked = parseSkill(readSkillFile(resolved).toString('utf8'))
      if (!linked || linked.name !== path.basename(path.dirname(resolved))) return 'invalid-linked-skill'
    }
  } catch { return 'missing-reference' }
}

function withoutInlineCode(line: string) {
  const runs = [...line.matchAll(/`+/g)]
  const closing = new Map<number, number>()
  const next = new Array<number | undefined>(runs.length)
  for (let index = runs.length - 1; index >= 0; index -= 1) {
    const size = runs[index]![0].length
    next[index] = closing.get(size)
    closing.set(size, index)
  }
  let offset = 0
  const parts: string[] = []
  for (let index = 0; index < runs.length; index += 1) {
    const end = next[index]
    if (end === undefined) continue
    parts.push(line.slice(offset, runs[index]!.index), ' ')
    offset = runs[end]!.index + runs[end]![0].length
    index = end
  }
  return parts.join('') + line.slice(offset)
}

function linkDestination(line: string, start: number) {
  while (start < line.length && /\s/.test(line[start]!)) start += 1
  if (line[start] === '<') {
    const stop = line.indexOf('>', start + 1)
    const end = stop < 0 ? -1 : line.indexOf(')', stop + 1)
    if (end !== -1) return { link: line.slice(start + 1, stop), end }
    return
  }
  let depth = 0
  let stop = start
  while (stop < line.length) {
    const char = line[stop]!
    if (char === '(') depth += 1
    else if (char === ')') {
      if (depth === 0) break
      depth -= 1
    } else if (/\s/.test(char)) break
    stop += 1
  }
  const end = depth === 0 && stop > start ? line.indexOf(')', stop) : -1
  if (end !== -1) return { link: line.slice(start, stop), end }
}

function* markdownLinks(body: string) {
  let fence: { marker: string; quoteDepth: number } | undefined
  for (const raw of body.split('\n')) {
    const quote = /^(?: {0,3}>[ \t]?)+/.exec(raw)?.[0] ?? ''
    const quoteDepth = quote.split('>').length - 1
    const content = raw.slice(quote.length)
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(content)
    if (fence && quoteDepth < fence.quoteDepth) fence = undefined
    if (fence) {
      if (quoteDepth === fence.quoteDepth && marker && marker[1]![0] === fence.marker[0]
        && marker[1]!.length >= fence.marker.length && !marker[2]?.trim()) fence = undefined
      continue
    }
    if (marker) {
      fence = { marker: marker[1]!, quoteDepth }
      continue
    }
    if (/^(?: {4}|\t)/.test(content)) continue
    const line = withoutInlineCode(content)
    let labels = 0
    for (let index = 0; index < line.length; index += 1) {
      switch (line[index]) {
        case '\\': index += 1; break
        case '[': labels += 1; break
        case ']': {
          if (labels === 0) break
          labels -= 1
          if (line[index + 1] !== '(') break
          const target = linkDestination(line, index + 2)
          if (!target) break
          yield target.link
          index = target.end
          break
        }
      }
    }
  }
}

export function validateOwnerSkill(home: string, id: string) {
  return readOwnerSkillValidation(home, id).report
}

export function readOwnerSkillValidation(home: string, id: string) {
  if (!SKILL_ID_PATTERN.test(id)) throw new Error('invalid skill ID')
  const root = path.resolve(home, SKILLS_DIR)
  const dir = path.join(root, id)
  if (!fs.lstatSync(root).isDirectory() || !fs.lstatSync(dir).isDirectory()) {
    throw new Error('skill package must use real directories')
  }
  return validateSkillDocument(root, id, readSkillFile(path.join(dir, SKILL_FILE)))
}

export function validateSkillDocument(root: string, id: string, raw: Buffer) {
  if (!SKILL_ID_PATTERN.test(id)) throw new Error('invalid skill ID')
  if (raw.length < 1 || raw.length > MAX_SKILL_FILE_BYTES) throw new Error('invalid skill file size')
  const dir = path.join(root, id)
  const text = new TextDecoder('utf-8', { fatal: true }).decode(raw)
  const parsed = parseSkill(text)
  const issues: Array<{ code: string; link?: string }> = []
  if (!parsed) issues.push({ code: 'invalid-description' })
  else {
    if (parsed.name !== id) issues.push({ code: 'name-does-not-match-directory' })
    if (!parsed.body.trim()) issues.push({ code: 'empty-body' })
    const links = new Set<string>()
    for (const link of markdownLinks(parsed.body)) {
      if (links.has(link)) continue
      if (links.size === 100) {
        issues.push({ code: 'too-many-links' })
        break
      }
      links.add(link)
      const code = validateReference(root, dir, link, parsed.name === id)
      if (code) issues.push({ code, link })
    }
  }
  return {
    report: { id, digest: createHash('sha256').update(raw).digest('hex'), ok: issues.length === 0, issues },
    document: parsed,
  }
}
