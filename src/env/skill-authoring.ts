import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { MAX_SKILL_BODY_CHARS, MAX_SKILL_DESCRIPTION_CHARS, MAX_SKILL_FILE_BYTES, SKILL_FILE, SKILL_ID_PATTERN, SKILLS_DIR } from './skills.ts'
import { readSkillFile, validateSkillDocument } from './skill-validation.ts'

export function createOwnerSkill(home: string, id: string, description: string, body: string) {
  if (!SKILL_ID_PATTERN.test(id)) throw new Error('invalid skill ID')
  const summary = description.trim()
  if (!summary || summary.length > MAX_SKILL_DESCRIPTION_CHARS || /[\u0000-\u001f\u007f]/.test(description)) {
    throw new Error('skill description must be a bounded single line')
  }
  if (body.length > MAX_SKILL_FILE_BYTES) throw new Error('skill body is too large')
  const content = body.replace(/\r\n/g, '\n').replace(/^\n+/, '').trimEnd()
  if (!content.trim() || content.length > MAX_SKILL_BODY_CHARS || /[\u0000-\u0008\u000b-\u001f\u007f]/.test(content)) {
    throw new Error('skill body must be nonempty bounded Markdown')
  }
  const raw = Buffer.from(`---\nname: ${id}\ndescription: ${JSON.stringify(summary)}\n---\n\n${content}\n`)
  const ownerHome = path.resolve(home)
  const requestedRoot = path.join(ownerHome, SKILLS_DIR)
  checkOwnerDirectoryIfPresent(ownerHome)
  checkOwnerDirectoryIfPresent(requestedRoot)
  validatePackage(requestedRoot, id, raw)

  const homeStat = ensureOwnerDirectory(ownerHome)
  const canonicalHome = fs.realpathSync(ownerHome)
  assertSameDirectory(canonicalHome, homeStat)
  return withPublicationLock(canonicalHome, () => {
    assertSameDirectory(canonicalHome, homeStat)
    const root = path.join(canonicalHome, SKILLS_DIR)
    const rootStat = ensureOwnerDirectory(root)
    const target = path.join(root, id)
    assertVacant(target)
    const report = validatePackage(root, id, raw)

    // The complete directory is published in one operation. No target
    // directory is reserved while staging or after a pre-publication crash.
    publishStaged(root, rootStat, '.create-', raw, stage => {
      assertVacant(target)
      fs.renameSync(stage, target)
    })
    return report
  })
}

export function updateOwnerSkill(home: string, id: string, expectedDigest: string, draft: string) {
  if (!SKILL_ID_PATTERN.test(id)) throw new Error('invalid skill ID')
  if (!/^[a-f0-9]{64}$/.test(expectedDigest)) throw new Error('expected skill digest must be a SHA-256 hex digest')
  const raw = readSkillFile(draft)
  const ownerHome = path.resolve(home)
  const homeStat = ownerDirectory(ownerHome)
  const canonicalHome = fs.realpathSync(ownerHome)
  assertSameDirectory(canonicalHome, homeStat)
  const root = path.join(canonicalHome, SKILLS_DIR)
  const rootStat = ownerDirectory(root)
  const dir = path.join(root, id)
  const directoryStat = ownerDirectory(dir)
  const target = path.join(dir, SKILL_FILE)
  const assertExpectedDigest = () => {
    const actual = createHash('sha256').update(readSkillFile(target)).digest('hex')
    if (actual !== expectedDigest) throw new Error('skill digest changed since it was read')
  }
  assertExpectedDigest()
  validatePackage(root, id, raw)

  return withPublicationLock(canonicalHome, () => {
    assertSameDirectory(canonicalHome, homeStat)
    assertSameDirectory(root, rootStat)
    assertSameDirectory(dir, directoryStat)
    assertExpectedDigest()
    const report = validatePackage(root, id, raw)
    if (report.digest === expectedDigest) return report
    publishStaged(dir, directoryStat, '.update-', raw, (_stage, file) => {
      assertSameDirectory(root, rootStat)
      assertExpectedDigest()
      fs.renameSync(file, target)
    })
    return report
  })
}

function publishStaged(
  directory: string, expectedDirectory: fs.Stats, prefix: string, raw: Buffer,
  publish: (stage: string, file: string) => void,
) {
  const stage = fs.mkdtempSync(path.join(directory, prefix))
  const stageStat = ownerDirectory(stage)
  const file = path.join(stage, SKILL_FILE)
  try {
    fs.writeFileSync(file, raw, { flag: 'wx', mode: 0o600 })
    assertSameDirectory(directory, expectedDirectory)
    assertSameDirectory(stage, stageStat)
    publish(stage, file)
  } finally {
    try {
      assertSameDirectory(directory, expectedDirectory)
      assertSameDirectory(stage, stageStat)
      fs.rmSync(file, { force: true })
      fs.rmdirSync(stage)
    } catch { /* Cleanup cannot change the publication result. */ }
  }
}

function validatePackage(root: string, id: string, raw: Buffer) {
  const { report, document } = validateSkillDocument(root, id, raw)
  if (!report.ok) throw new Error(`invalid skill package (${report.issues.map(issue => issue.code).join(', ')})`)
  if (!document || document.body.length > MAX_SKILL_BODY_CHARS
    || /[\u0000-\u0008\u000b-\u001f\u007f]/.test(document.body)
    || /[\u0000-\u001f\u007f]/.test(document.description)) {
    throw new Error('skill document must contain a bounded description and Markdown body')
  }
  return report
}

function withPublicationLock<T>(home: string, publish: () => T): T {
  const lock = path.join(home, '.skill-authoring.sqlite')
  const fd = fs.openSync(lock, fs.constants.O_CREAT | fs.constants.O_RDWR | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK, 0o600)
  let stat: fs.Stats
  try {
    stat = fs.fstatSync(fd)
    const uid = process.getuid?.()
    if (!stat.isFile() || stat.size !== 0 || stat.nlink !== 1 || (stat.mode & 0o077) !== 0 || (uid !== undefined && stat.uid !== uid)) {
      throw new Error('skill publication requires a private regular lock database')
    }
  } finally {
    fs.closeSync(fd)
  }
  assertLockIdentity(lock, stat)
  for (const suffix of ['-journal', '-wal', '-shm']) {
    assertVacant(lock + suffix, 'unexpected skill publication lock sidecar')
  }
  const db = new DatabaseSync(lock)
  try {
    assertLockIdentity(lock, stat)
    db.exec('PRAGMA busy_timeout = 3000')
    db.exec('PRAGMA journal_mode = MEMORY')
    db.exec('BEGIN IMMEDIATE')
    assertLockIdentity(lock, stat)
    return publish()
  } finally {
    try { db.close() } catch { /* The connection only holds a lock. */ }
  }
}

function assertLockIdentity(lock: string, expected: fs.Stats) {
  const stat = fs.lstatSync(lock)
  if (!stat.isFile() || stat.dev !== expected.dev || stat.ino !== expected.ino
    || stat.size !== 0 || stat.nlink !== 1 || stat.uid !== expected.uid || (stat.mode & 0o077) !== 0) {
    throw new Error('skill publication lock changed')
  }
}

function assertVacant(target: string, message = 'skill package already exists') {
  try {
    fs.lstatSync(target)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  throw new Error(message)
}

function checkOwnerDirectoryIfPresent(dir: string) {
  try {
    ownerDirectory(dir)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

function ownerDirectory(dir: string) {
  const stat = fs.lstatSync(dir)
  const uid = process.getuid?.()
  if (!stat.isDirectory() || (stat.mode & 0o022) !== 0 || (uid !== undefined && stat.uid !== uid)) {
    throw new Error('skill authoring requires owner-controlled real directories')
  }
  return stat
}

function ensureOwnerDirectory(dir: string) {
  try {
    fs.mkdirSync(dir, { mode: 0o700 })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
  return ownerDirectory(dir)
}

function assertSameDirectory(dir: string, expected: fs.Stats) {
  const stat = ownerDirectory(dir)
  if (stat.dev !== expected.dev || stat.ino !== expected.ino) throw new Error('skill publication directory changed')
}
