/**
 * The tasks of the main Session as its views show them: every open ticket with its stage, the group that stage puts it in
 * (`ticketBucket`: what waits for whom), its worker's latest report and todo list, and whether that worker holds a slot right
 * now, beside the main Session's own state. A read model over the store and the executor's live state: it writes nothing, so
 * the composer dock and the task canvas poll it. It also says what a batch close of a group would do (`batchCloseView`), which
 * the route that closes shows a person before anything ends.
 */
import { latestAssignment, latestReport, type Ticket, type TicketStage } from '../../core/index.ts'
import type { CloseOutcome } from '../../core/tickets.ts'
import { ticketLine } from '../../core/questions.ts'
import type { Exchange, Todos } from '../sessions.ts'
import { ticketSummary } from './records.ts'
import type { TowerView } from '../tower.ts'

/** How many tasks the composer dock lists; the canvas and the panel show them all. */
export const DOCK_TASKS = 12
/** The longest question about a ticket that the task views send, in characters. */
export const ASK_MAX = 4000

/**
 * The six groups the task views sort the open tickets into, in the order the operator reads them: what went wrong and needs
 * handling, what a worker asks them, what a worker finished and left for their review, what runs, what waits for a worker slot,
 * and what waits for a Trigger. A mapping for the views alone: `TicketStage` stays as the engine and the executor share it.
 */
export type TaskBucket = 'failed' | 'answer' | 'review' | 'running' | 'queued' | 'idle'
/** Every bucket, first to last, which is the order the task views list them in. */
export const TASK_BUCKETS: readonly TaskBucket[] = ['failed', 'answer', 'review', 'running', 'queued', 'idle']

/**
 * The bucket a ticket's stage puts it in, where the first rule that matches wins: a person's stage is a failed or blocked worker
 * or an undelivered input to handle (`failed`), a question to answer (`answer`) or a report to review (`review`); a working
 * ticket holds a worker slot (`running`) or waits for one (`queued`); anything else is `idle`. A worker that reported ready and
 * a worker that asks a question inside its turn both wait for a person, but not for the same thing, so they are never one group.
 * A person's stage this version has no words for is something to handle, not something to sit on.
 */
export function ticketBucket(task: { stage: string; action?: string }): TaskBucket {
  if (task.stage === 'person') return task.action === 'answer' ? 'answer' : task.action === 'review' ? 'review' : 'failed'
  if (task.stage === 'working') return task.action === 'queued' ? 'queued' : 'running'
  return 'idle'
}

/** The action a ticket's stage names: what waits for a person, or a place in the queue. */
export type StageAction = Extract<TicketStage, { stage: 'person' }>['action'] | 'queued'
/**
 * One open ticket as the task views show it: the fields of its summary that the composer dock and the task canvas read, with a
 * stage that reads without narrowing, beside whether its worker holds a slot and the todo list it last wrote.
 */
/**
 * A Session the main Session started for itself, as opposed to an executor a ticket owns. `origin` is the Host's word for how
 * it was started (`subagent`, or whatever a teammate or tower sets), and `live` is its turn running now.
 */
export interface ChildSession {
  id: string
  /** The Session that started it: the main Session, or an executor whose own helpers this is. */
  parentId: string
  title?: string
  origin?: string
  live: boolean
  /** The Session waits for a person inside its turn: an approval nobody decided, or a question still open. */
  waiting?: boolean
  /** The tool it runs right now, which is the finer grain the canvas classifies on when several children run at once. */
  tool?: { name: string; since: string }
}
export interface TaskView {
  id: string
  title: string
  stage: TicketStage['stage']
  action?: StageAction
  /** The group the stage puts the ticket in, as `ticketBucket` names it: what waits for whom. */
  bucket: TaskBucket
  /** What waits for the person, while the stage is one of theirs. */
  note?: { text: string; error: boolean }
  /** The worker's latest report, empty before its first. */
  summary: string
  /** The worker Session's id, once an Assignment started; every later one runs in that same Session. */
  sessionId: string
  createdAt: string
  /** When the worker of the latest Assignment started; a ticket still waiting for one has none. */
  startedAt?: string
  updatedAt: string
  /** The worker's turn, or a shell job or subagent of its turn, runs now. */
  live: boolean
  /** Present once the worker wrote a todo list; empty (`total` 0) once it cleared it. */
  todos?: Todos
  /** The tool its worker runs at this moment, which changes faster than any report. */
  tool?: { name: string; since: string }
  /**
   * The worker's Session waits for the operator inside its turn — an approval nobody decided or a question still open —
   * which the ticket's stage cannot say: to the ticket the worker is working. Read from the Host's own record of the
   * Session, so a worker waiting on a person is never only a running dot.
   *
   * What the sidebar also says of a worker's row, that a turn ended and nobody read it, is not here: the Host keeps that in
   * its Web UI, and the canvas reads it where the sidebar does (see `sessionStatusStore` in `client/provider.tsx`).
   */
  waiting?: boolean
  /**
   * The worker Session's pages in Notion, and when the dock pushed them: the ticket was archived and hidden since, and the
   * card shows where to read it. A Session restored afterwards moves this to the ticket's `restored`.
   */
  archived?: { at: string; pages: number; notion: string[] }
  /** The worker Session is in DSH's own archive set, so no list of ongoing Sessions shows it; archived from here or elsewhere. */
  hidden?: true
  /**
   * The dock may archive the worker Session to Notion now: the ticket has one, its worker is idle, and its latest report is one a
   * person acts on. A ticket without it says nothing of why, which its `live`, `sessionId` and `archived` already tell.
   */
  canArchive?: true
}
export interface TasksView {
  /** The main Session's id: the dock belongs to the conversation of that Session and no other. */
  masterId: string
  /** The main Session's turn runs now. */
  active: boolean
  paused: boolean
  /** Executor Sessions an open ticket's worker may hold at once. */
  maxWorkers: number
  /** Open tickets whose worker holds a slot. */
  running: number
  /** Open tickets that wait for a person: a review, an answer, a blocked or failed worker, an undelivered input. */
  awaiting: number
  /** Open tickets waiting for a worker slot. */
  queued: number
  total: number
  /** How many open tickets each bucket holds, every bucket counted, an empty one as 0; the six add up to `total`. */
  buckets: Record<TaskBucket, number>
  /** Every open ticket, by bucket from `failed` to `idle`, newest first within a bucket. */
  tasks: TaskView[]
  /** The tool the main Session runs now, which is what it is busy with between turns of its own. */
  masterTool?: { name: string; since: string }
  /** The main Session's child Sessions that no ticket owns, oldest first: what it started for itself. */
  children: readonly ChildSession[]
  /** The main Session's latest exchanges, oldest first: the operator's questions from the task canvas and the replies that ended its turns. */
  conversation: readonly Exchange[]
  /** The tower missions the workspace runs, when its tower has any: the plan behind the child Sessions. */
  tower?: TowerView
}
/** What the task views read: the open tickets, the main Session's state, the executor's live state, and each managed Session's last todo list. */
export interface TasksHost {
  readonly masterId: string
  readonly active: boolean
  readonly paused: boolean
  readonly maxWorkers: number
  /** Every open ticket, dismissed or not. */
  openTickets(): Ticket[]
  /** Whether `ticket`'s worker holds a worker slot now. */
  live(ticket: Ticket): boolean
  /** The todo list the Session last wrote, if it wrote one. */
  todos(sessionId: string): Todos | undefined
  /** The tool the Session runs now, with the moment it started, or undefined when it runs none. */
  tool(sessionId: string): { name: string; since: string } | undefined
  /** Whether the Session waits for a person inside its turn: an approval nobody decided, or a question still open. */
  waiting(sessionId: string): boolean
  /**
   * Every child Session this plugin knows of — started by the main Session or by an executor — so the canvas can show which card
   * grew them. A ticket's executor is not one of them: a ticket runs its own top-level Session.
   */
  children(): readonly ChildSession[]
  /** The main Session's latest exchanges, oldest first. */
  conversation(): readonly Exchange[]
  /** Whether the Session is in DSH's own archive set, which hides it from every list of ongoing Sessions. */
  archived?(sessionId: string): boolean
}

/**
 * Why the worker Session of a ticket is not archived to Notion now, or undefined when it may be: its worker must have a Session
 * (`none`), must not be writing it (`live`), and must have ended its turn with a report a person acts on (`report`) — ready,
 * dropped, blocked or failed — never a progress report or a wait. A worker that still writes would archive half a turn.
 */
export type ArchiveRefusal = 'none' | 'live' | 'report'
export function archiveRefusal(ticket: Ticket, live: boolean): ArchiveRefusal | undefined {
  if (!ticket.assignments.some(assignment => assignment.startedAt)) return 'none'
  if (live) return 'live'
  const state = latestReport(ticket)?.state
  return state === 'ready' || state === 'dropped' || state === 'blocked' || state === 'failed' ? undefined : 'report'
}

/**
 * A task's place in the order the operator reads the list: its bucket's place in `TASK_BUCKETS`, from what needs handling to
 * what waits for a Trigger.
 */
export function taskRank(task: Pick<TaskView, 'bucket'>): number {
  return TASK_BUCKETS.indexOf(task.bucket)
}

/** Builds the task list: the open tickets that are not dismissed, by bucket, newest first within a bucket. */
export function tasksView(host: TasksHost): TasksView {
  const tasks = host.openTickets().filter(ticket => ticket.dismissed !== true)
    .map((ticket): TaskView => {
      const summary = ticketSummary(ticket), startedAt = latestAssignment(ticket)?.startedAt
      // Every started Assignment of a Ticket runs in its one shared worker Session.
      const todos = summary.sessionId ? host.todos(summary.sessionId) : undefined
      const tool = summary.sessionId ? host.tool(summary.sessionId) : undefined
      // It says something of the worker's Session, so a ticket that has no worker yet has none of it.
      const waiting = summary.sessionId ? host.waiting(summary.sessionId) : false
      return { id: summary.id, title: summary.title, stage: summary.stage, bucket: ticketBucket(summary),
        ...'action' in summary ? { action: summary.action } : {}, ...'note' in summary ? { note: summary.note } : {},
        summary: summary.summary, sessionId: summary.sessionId, createdAt: summary.createdAt,
        ...startedAt ? { startedAt } : {}, updatedAt: summary.updatedAt, live: host.live(ticket),
        ...todos ? { todos } : {}, ...tool ? { tool } : {}, ...waiting ? { waiting } : {},
        ...ticket.archived ? { archived: ticket.archived } : {}, ...host.archived?.(summary.sessionId) ? { hidden: true } : {},
        ...!ticket.archived && !host.archived?.(summary.sessionId) && !archiveRefusal(ticket, host.live(ticket)) ? { canArchive: true } : {} }
    })
    .sort((one, other) => taskRank(one) - taskRank(other) || other.updatedAt.localeCompare(one.updatedAt))
  const buckets: Record<TaskBucket, number> = { failed: 0, answer: 0, review: 0, running: 0, queued: 0, idle: 0 }
  for (const task of tasks) buckets[task.bucket]++
  const masterTool = host.tool(host.masterId)
  return { masterId: host.masterId, active: host.active, paused: host.paused, maxWorkers: host.maxWorkers,
    // A worker that runs now, every ticket of a person's stage, and the queue: what the dock's summary and the canvas count.
    running: tasks.filter(task => task.live && task.bucket === 'running').length,
    awaiting: buckets.failed + buckets.answer + buckets.review, queued: buckets.queued,
    total: tasks.length, buckets, tasks,
    ...masterTool ? { masterTool } : {}, children: host.children(), conversation: host.conversation() }
}

/**
 * The groups a batch close takes and the outcome it closes each with: work a worker left for review is done, and what waits for a
 * slot or for a Trigger and got neither is dropped. A group left out is closed one ticket at a time, since a failed or blocked
 * worker, a question to answer, and work that runs each take a person's judgement of their own.
 */
export const BATCH_OUTCOME = { review: 'completed', queued: 'dropped', idle: 'dropped' } as const satisfies Partial<Record<TaskBucket, CloseOutcome>>
/** A group a batch close takes. */
export type BatchBucket = keyof typeof BATCH_OUTCOME
/** One ticket a batch close would end, as its preview lists it: what tells it from the others, and what its end lets go. */
export interface BatchCloseTicket {
  id: string
  title: string
  bucket: TaskBucket
  /** The worker's todo list as `done/total`, once it wrote one that counts. */
  progress?: string
  /** The Inputs that reached the ticket and that its worker did not receive; its end lets them go. */
  unread: number
}
/** What closing the open tickets of the groups named would do. Nothing is closed here: a person reads this first. */
export interface BatchClosePreview {
  outcome: CloseOutcome
  /** The tickets, in the order the task list shows them. */
  tickets: BatchCloseTicket[]
  /** The Inputs the ends let go, every ticket counted. */
  unreadWillDrop: number
}
/**
 * What a batch close of `buckets` would do, each of which `BATCH_OUTCOME` closes with one outcome: the tickets the task list
 * shows for them, dismissed ones aside, each with the Inputs its end lets go. The list is all a confirm closes, no more.
 */
export function batchCloseView(host: TasksHost, buckets: readonly BatchBucket[]): BatchClosePreview {
  const wanted = new Set<string>(buckets)
  const unread = new Map(host.openTickets().map(ticket => [ticket.id, ticket.undelivered.length]))
  const tickets = tasksView(host).tasks.filter(task => wanted.has(task.bucket)).map((task): BatchCloseTicket => ({ id: task.id, title: task.title,
    bucket: task.bucket, ...task.todos && task.todos.total > 0 ? { progress: `${task.todos.done}/${task.todos.total}` } : {},
    unread: unread.get(task.id) ?? 0 }))
  return { outcome: BATCH_OUTCOME[buckets[0]!], tickets, unreadWillDrop: tickets.reduce((sum, ticket) => sum + ticket.unread, 0) }
}

/**
 * The message that carries the operator's question about one ticket from the task canvas to the main Session. It names the
 * ticket on the line the prompt tells the model to read, after a line that says who asks.
 */
export const operatorQuestion = (ticketId: string, title: string, question: string): string =>
  `The operator asks from the Superagent task canvas; answer here.\n${ticketLine(ticketId, title)}\n${question}`
