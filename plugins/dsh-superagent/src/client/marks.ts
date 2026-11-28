/** Pure mappers from domain states (Tickets, Threads, Sources, Decisions, Workers) to UI status indicators. */
import type { DecisionRow, SourceStatusRow, ThreadRow, TicketStage, TicketSummary } from './api.ts'
import { zh, type DshSuperagentKey } from './locales.ts'
import { valueLabel, type T } from './text.ts'
import type { DotState, IconName, TagTone } from './controls.tsx'

export interface Mark { label: string; tone: TagTone; dot: DotState; icon: IconName }

/** What `ticketMark` reads: a stage, the action it names where it has one, and how the ticket ended. */
/** What `ticketMark` reads: a stage, the action it names where it has one, and how the ticket ended. */
export type TicketMarkState = { stage: string; action?: string; ended?: TicketSummary['ended'] }
/** The actions a person's stage names. */
type PersonAction = Extract<TicketStage, { stage: 'person' }>['action']
export function ticketMark(t: T, ticket: TicketMarkState): Mark {
  switch (ticket.stage) {
    case 'ended': return { label: valueLabel(t, 'outcome', ticket.ended?.outcome), tone: 'neutral', dot: 'idle', icon: 'stop' }
    case 'person': {
      // A person's stage always names one of these actions.
      const action = ticket.action as PersonAction
      const icon: IconName = action === 'review' ? 'review' : action === 'failed' ? 'alert' : action === 'blocked' ? 'blocked'
        : action === 'delivery' ? 'inbox' : 'ask'
      return { label: t(`stage.${action}`), tone: action === 'failed' ? 'danger' : 'warning', dot: action === 'failed' ? 'error'
        : 'warning', icon }
    }
    case 'working': return ticket.action === 'queued' ? { label: t('stage.queued'), tone: 'neutral', dot: 'idle', icon: 'queue' }
      : { label: t('stage.working'), tone: 'info', dot: 'ongoing', icon: 'running' }
    default: return { label: t('stage.idle'), tone: 'neutral', dot: 'idle', icon: 'clock' }
  }
}
/** A tag a worker card wears: the words, as their key, and the tone `Tag` draws them in. */
export interface WorkerTag { key: DshSuperagentKey; tone: TagTone }
/**
 * What `workerTags` reads of a worker: whether its Session waits for the operator inside its turn (the task's own `waiting`),
 * and whether the Web UI says its last turn ended unread (`completionUnread` of the Host's Session status).
 */
export type WorkerTagState = { waiting?: boolean; unread: boolean }
/**
 * What a worker wears beyond its dot, strongest first: that its Session waits for the operator inside its turn — an approval
 * nobody decided or a question still open — which is theirs to answer whether or not the worker runs; and that its last turn
 * ended and nobody has read it, which the Web UI says of a Session that stopped outside the main view until it runs again or
 * is opened, so a running worker never wears it. Each is what the sidebar said of the worker's row and a dot cannot, so a
 * worker with nothing to say wears nothing, as it always did.
 */
export function workerTags(worker: WorkerTagState): WorkerTag[] {
  const tags: WorkerTag[] = []
  if (worker.waiting) tags.push({ key: 'canvas.workerWaiting', tone: 'warning' })
  if (worker.unread) tags.push({ key: 'canvas.workerUnread', tone: 'info' })
  return tags
}
export const reportDot = (report: string | undefined): DotState => report === 'failed' ? 'error'
  : report === 'blocked' || report === 'waiting' ? 'warning' : report === 'ready' ? 'done' : 'ongoing'

const THREAD_MARKS: Record<ThreadRow['stage'], Omit<Mark, 'label' | 'tone'> & { label: DshSuperagentKey }> = {
  error: { dot: 'error', icon: 'alert', label: 'threadPollFailed' },
  evaluating: { dot: 'ongoing', icon: 'running', label: 'threadEvaluating' },
  queued: { dot: 'warning', icon: 'queue', label: 'threadQueued' },
  subscribed: { dot: 'done', icon: 'inbox', label: 'threadSubscribed' },
  dormant: { dot: 'idle', icon: 'clock', label: 'threadDormantShort' },
  unsubscribed: { dot: 'idle', icon: 'hash', label: 'threadUnsubscribed' },
}
export function threadMark(t: T, thread: Pick<ThreadRow, 'stage' | 'pending'>): Omit<Mark, 'tone'> {
  const { dot, icon, label } = THREAD_MARKS[thread.stage]
  return { dot, icon, label: t(label, { count: thread.pending }) }
}

const SOURCE_MARKS: Record<SourceStatusRow['state'], { dot: DotState; label: DshSuperagentKey }> = {
  missing: { dot: 'idle', label: 'sourceNotInstalled' }, off: { dot: 'idle', label: 'sourceOff' },
  error: { dot: 'error', label: 'sourceState.error' }, setup: { dot: 'idle', label: 'sourceState.setup' },
  starting: { dot: 'ongoing', label: 'sourceState.ongoing' }, paused: { dot: 'warning', label: 'sourceState.warning' },
  ready: { dot: 'done', label: 'sourceState.done' },
}
export const sourceMark = (t: T, state: SourceStatusRow['state']) => ({ dot: SOURCE_MARKS[state].dot, label: t(SOURCE_MARKS[state].label) })

type Outcome = DecisionRow['outcome']
const DECISION_MARKS: Record<Outcome, Omit<Mark, 'label'>> = {
  accept: { dot: 'done', icon: 'decision', tone: 'success' }, reopen: { dot: 'done', icon: 'refresh', tone: 'success' },
  stop: { dot: 'idle', icon: 'stop', tone: 'danger' }, ignore: { dot: 'idle', icon: 'dismiss', tone: 'neutral' },
  unavailable: { dot: 'warning', icon: 'alert', tone: 'warning' }, wouldAccept: { dot: 'idle', icon: 'dismiss', tone: 'warning' },
}
/** Maps a Decision outcome to its visual mark, distinguishing `wouldAccept` (an ignore that observe mode would have accepted). */
export function decisionMark(t: T, outcome: Outcome): Mark {
  return { ...DECISION_MARKS[outcome], label: outcome === 'wouldAccept' ? t('wouldAccept') : valueLabel(t, 'decision', outcome) }
}

/**
 * What a Session is doing, for a task view: the tool it runs now, named in the operator's language where the plugin knows it, and
 * as the Host names it where it does not. The time it started is left to the caller, which formats it.
 */
export function toolText(t: T, tool: { name: string; since: string }): string {
  const known = `tool.${tool.name}`
  const label = known in zh ? t(known as keyof typeof zh) : tool.name
  return t('dock.toolNow', { tool: label })
}
