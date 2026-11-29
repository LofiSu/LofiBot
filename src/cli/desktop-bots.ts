import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

const BOT_ID = /^bot-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/

export interface DesktopBot {
  id: string
  name: string
  description: string
}

export function listDesktopBots(home: string): DesktopBot[] {
  const directory = join(home, 'desktop', 'bots')
  let entries
  try {
    entries = readdirSync(directory, { withFileTypes: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  const bots: DesktopBot[] = []
  for (const entry of entries) {
    const id = entry.name.slice(0, -5)
    if (!entry.isFile() || !entry.name.endsWith('.json') || !BOT_ID.test(id)) continue
    try {
      const profile = JSON.parse(readFileSync(join(directory, entry.name), 'utf8')) as Partial<DesktopBot> | null
      if (profile?.id !== id || typeof profile.name !== 'string' || typeof profile.description !== 'string') continue
      const name = profile.name.trim()
      if (!name || name.length > 80 || profile.description.length > 4000) continue
      bots.push({ id, name, description: profile.description })
    } catch (error) {
      if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  return bots
}
