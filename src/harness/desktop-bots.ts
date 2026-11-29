import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import type { Ticket } from '../shared/types.ts'

const BOT_ID = /^bot-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/

export interface DesktopBot {
  id: string
  name: string
  description: string
  avatar?: number
}

/** Only exclusive desktop tickets may receive an isolated identity or history. */
export function desktopProfileId(ticket: Ticket | undefined): string | undefined {
  const thread = ticket?.channels[0]?.thread
  const id = thread?.startsWith('desktop-') ? thread.slice('desktop-'.length) : undefined
  if (!id || (!BOT_ID.test(id) && !GROUP_ID.test(id))) return undefined
  return ticket?.channels.every(channel =>
    channel.source === 'cli' && channel.thread === thread && channel.address?.desktop === '1',
  ) ? id : undefined
}

export function readDesktopBot(home: string, id: string): DesktopBot | undefined {
  if (!BOT_ID.test(id)) return undefined
  try {
    const file = join(home, 'desktop', 'bots', id + '.json')
    const profile = JSON.parse(readFileSync(file, 'utf8')) as Partial<DesktopBot> | null
    if (profile?.id !== id || typeof profile.name !== 'string' || typeof profile.description !== 'string') return undefined
    const name = profile.name.trim()
    if (!name || name.length > 80 || profile.description.length > 4000) return undefined
    const avatar = profile.avatar
    return {
      id, name, description: profile.description,
      ...(typeof avatar === 'number' && Number.isInteger(avatar) && avatar >= 0 && avatar < 4 ? { avatar } : {}),
    }
  } catch (error) {
    if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return undefined
  }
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
    const bot = readDesktopBot(home, id)
    if (bot) bots.push(bot)
  }
  return bots
}

const GROUP_ID = /^group-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/

export interface DesktopGroup {
  id: string
  name: string
  members: string[]
}

export function listDesktopGroups(home: string, bots: readonly DesktopBot[]): DesktopGroup[] {
  const directory = join(home, 'desktop', 'groups')
  const available = new Set(bots.map(bot => bot.id))
  let entries
  try {
    entries = readdirSync(directory, { withFileTypes: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  const groups: DesktopGroup[] = []
  for (const entry of entries) {
    const id = entry.name.slice(0, -5)
    if (!entry.isFile() || !entry.name.endsWith('.json') || !GROUP_ID.test(id)) continue
    try {
      const record = JSON.parse(readFileSync(join(directory, entry.name), 'utf8')) as Partial<DesktopGroup> | null
      if (record?.id !== id || typeof record.name !== 'string' || !Array.isArray(record.members)) continue
      const name = record.name.trim()
      const members = [...new Set(record.members)]
      if (!name || name.length > 80 || members.length < 2 || !members.every(member => available.has(member))) continue
      groups.push({ id, name, members })
    } catch (error) {
      if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  return groups
}

export function desktopTicketBot(home: string, ticket: Ticket | undefined): DesktopBot | undefined {
  const profile = desktopProfileId(ticket)
  if (!profile) return undefined
  if (BOT_ID.test(profile)) return readDesktopBot(home, profile)
  const botId = ticket?.channels[0]?.address?.desktopBot
  if (!botId || !ticket?.channels.every(channel => channel.address?.desktopBot === botId)) return undefined
  const bots = listDesktopBots(home)
  const group = listDesktopGroups(home, bots).find(entry => entry.id === profile)
  return group?.members.includes(botId) ? bots.find(bot => bot.id === botId) : undefined
}

export function routeDesktopGroupMessage(
  group: DesktopGroup, bots: readonly DesktopBot[], text: string, preferredMember?: string,
): { botId: string; text: string } {
  const members = group.members.map(id => bots.find(bot => bot.id === id)).filter(bot => bot !== undefined)
  if (!text.startsWith('@')) {
    if (preferredMember && !group.members.includes(preferredMember)) throw new Error('Select a bot that belongs to this group.')
    return { botId: preferredMember ?? group.members[0]!, text }
  }
  const normalized = text.toLowerCase()
  const candidates = members.filter(bot => {
    const mention = '@' + bot.name.toLowerCase()
    return normalized.startsWith(mention) && /[\s,:，：]/.test(normalized.charAt(mention.length) || ' ')
  }).sort((first, second) => second.name.length - first.name.length)
  const bot = candidates[0]
  if (!bot) throw new Error('Mention a bot that belongs to this group.')
  if (candidates[1]?.name.toLowerCase() === bot.name.toLowerCase()) {
    throw new Error('More than one group member has that name.')
  }
  const message = text.slice(bot.name.length + 1).replace(/^[\s,:，：]+/, '')
  if (!message) throw new Error('Enter a message after the mention.')
  return { botId: bot.id, text: message }
}
