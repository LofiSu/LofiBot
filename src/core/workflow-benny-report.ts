import { createHash } from 'node:crypto'
import type { Store } from '../store/sqlite.ts'

const KIND = 'benny_report'

export interface BennyOrigin {
  workspace: string
  channel: string
  thread: string
  message: string
}

export interface BennyReport {
  id: string
  owner: string
  project: string
  origin: BennyOrigin
  text?: string
  followUps?: Array<{ message: string; text: string }>
  reproductionRequested: boolean
}

export type BennyScope = Pick<BennyReport, 'owner' | 'project' | 'origin'>

export class BennyReports {
  constructor(private readonly store: Store, private readonly authorize: (scope: Readonly<BennyScope>) => boolean) {}

  receive(scope: BennyScope, text: string): BennyReport | undefined {
    if (!validText(text, 16_000)) return
    return this.update(scope, report => {
      if (report.text !== undefined && report.text !== text) return
      return { ...report, text }
    })
  }

  receiveFollowUp(scope: BennyScope, message: string, text: string): BennyReport | undefined {
    if (scope.origin.message !== scope.origin.thread || message === scope.origin.thread
      || !/^[0-9]{1,16}[.][0-9]{6}$/.test(message) || !validText(text, 4_000)) return
    return this.update(scope, report => {
      const followUps = report.followUps ?? []
      const previous = followUps.find(item => item.message === message)
      if (previous) return previous.text === text ? report : undefined
      if (followUps.length >= 16) return
      return { ...report, followUps: [...followUps, { message, text }] }
    })
  }

  private update(
    scope: BennyScope, change: (report: BennyReport) => BennyReport | undefined,
  ): BennyReport | undefined {
    if (!validScope(scope)) return
    const { owner, project, origin: { workspace, channel, thread, message } } = scope
    const frozen = Object.freeze({ owner, project, origin: Object.freeze({ workspace, channel, thread, message }) })
    const id = reportId(frozen)
    return this.store.atomic(() => {
      if (!this.authorize(frozen)) return
      const current = this.store.getDoc<BennyReport>(KIND, id)
      if (current && (current.project !== project || current.origin.thread !== thread)) return
      const next = change(current ?? { ...frozen, id, reproductionRequested: false })
      if (next) this.store.putDoc(KIND, id, next)
      return next
    }, 'immediate')
  }
}

function reportId(scope: BennyScope): string {
  const { workspace, channel, message } = scope.origin
  return createHash('sha256').update(JSON.stringify([scope.owner, workspace, channel, message])).digest('hex')
}

function validScope(scope: BennyScope): boolean {
  const { workspace, channel, thread, message } = scope.origin
  return [scope.owner, scope.project].every(value => typeof value === 'string' && /^[a-zA-Z0-9_.:-]{1,128}$/.test(value))
    && /^T[A-Z0-9]{1,32}$/.test(workspace) && /^[CG][A-Z0-9]{1,32}$/.test(channel)
    && [thread, message].every(value => typeof value === 'string' && /^[0-9]{1,16}[.][0-9]{6}$/.test(value))
}

function validText(value: unknown, limit: number): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= limit && !value.includes(String.fromCharCode(0))
}
