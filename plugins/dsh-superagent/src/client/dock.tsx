/**
 * The task dock above the main Session's composer: every open ticket under the group its stage puts it in — what needs handling,
 * what a worker asks, what a worker left for review, what runs, and the rest folded until opened — each group headed by its name
 * and its number, their number in a collapsed pill, and a question box for the one the operator ticks. It reads `GET tasks` and
 * writes nothing of its own: a question goes into the composer and is sent the way the Send button sends it, so the main Session
 * answers it as a turn of the operator. A ticket left for review opens its worker's Session to read the report first, and that is
 * the one action of its card beside closing it.
 *
 * Closing is the dock's one write on a ticket. A card's `⋯` opens a menu of what can be done to that ticket alone — closing it,
 * and archiving its worker Session to Notion — and closing ends the ticket as the operator picks — completed, dropped, or
 * stopped — after a dialog says what will happen. A whole group closes at once only where one outcome fits every ticket of it:
 * the review group marks all completed, and the others close as dropped. The host previews what that would do, ticket by ticket
 * with the unread messages each end lets go, and the operator confirms that list: a token carries it, so what closes is what
 * was shown.
 *
 * Archiving is the other write, and it is two steps the same way. The host renders the worker Session and scans it, and shows
 * what the pages hold — a credential-shaped line stops it there, with nothing to confirm — before the operator's confirm pushes
 * the pages and hides the Session. The close dialog offers it beside closing, for a ticket that is done with.
 */
import { Fragment, useEffect, useRef, useState, type FormEvent } from 'react'
import { createPortal } from 'react-dom'
import { ticketLine } from '../core/questions.ts'
import {
  caller, usePoll, type ArchiveBatchResult, type ArchivePreviewTicket, type ArchiveStatus, type ArchiveTicketOutcome, type BatchCloseTicket,
  type CloseOutcome, type TaskView, type TasksView,
} from './api.ts'
import STYLES from './client.css?raw'
import { Button, Icon, Input, Modal, SegmentedControl, StateDot, Tag, type DotState } from './controls.tsx'
import type { DshSuperagentKey } from './locales.ts'
import { ticketMark, toolText } from './marks.ts'
import { messages } from './provider.tsx'
import { errorText, fullTime, readableMarkers, valueLabel, when, type T } from './text.ts'
import { KeyValues, StageMark } from './widgets.tsx'

/**
 * The public actions over the composer that DeepSeek Harness 0.2.2-rc.5 passes every entry of `conversation.input.dock`
 * (`InputActions`); each is optional here, because the dock reads them defensively from the slot rather than from a typed import.
 */
export interface DockInputActions {
  /** A revision-guarded copy of the editor selection, the handle `insertText` inserts at. */
  captureInsertion?: () => unknown
  /** Inserts plain text in one undo step; false when the draft changed or submission locked the editor. */
  insertText?: (text: string, span: unknown) => boolean
  /** Replaces the whole draft with plain text. */
  setDraft?: (text: string) => void
  /** Enters submission, as the Send button does. */
  submit?: () => void
}
/** The composer state the dock reads before it writes to the draft. */
export interface DockInput { draft: string; attachmentIds: readonly unknown[]; phase: string }
/**
 * What the dock slot passes this entry: the Session it sits in, its composer, and the public actions over that composer. The
 * slot also provides `useInput`, a selector hook over the live input machine: the snapshot in `input` is fresh on every
 * keystroke or not as the host decides, so the state is read from the hook when the slot has one.
 */
export interface DockSlotProps { sessionId: string; input?: DockInput; inputActions?: DockInputActions; useInput?: UseInput }
/**
 * The slot's `useInput`, a React hook over the live input machine: `useInput(state => state)` in a component's body returns the
 * state as of this render and renders the component again when it changes. Like any hook it is not callable from an event
 * handler, and it takes the selector: the built-in input bar reads it as `useInput(s => s)`.
 */
export type UseInput = <T>(select: (state: DockInput) => T) => T

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap {
    /**
     * The full-width entries above a conversation's composer card, which `dsh-client-ui-conversation` declares since DeepSeek
     * Harness 0.2.2-rc.5.
     */
    'conversation.input.dock': { kind: 'list'; scope: 'session'; owner: DockSlotProps }
  }
}

/** What stands in for the slot's input hook where there is none: it reads nothing, and is called as often as the real one. */
const NO_INPUT_HOOK = (_select: (state: DockInput) => DockInput): DockInput | undefined => undefined

/**
 * How many cards the dock lists, the folded groups aside; each group's header says how many the group holds, so the dock counts
 * nothing beyond what it lists. The canvas shows every ticket. Declared here and not imported from the host's view: that module
 * reads the store, and none of that belongs in the browser bundle.
 */
const DOCK_TASKS = 12

/** The storage key and value that remember a collapsed dock across Sessions and reloads. */
const COLLAPSED = 'dsh-superagent.dock.collapsed'
/** The storage key and value that remember the folded `other` group across Sessions and reloads. */
const FOLDED = 'dsh-superagent.dock.folded'
/**
 * The one group of the dock's list that is not a bucket: the tickets waiting for a worker slot and those waiting for a Trigger,
 * which need nobody now and are the many. The dock lists them together, folded until the operator opens them.
 */
export const OTHER = 'other'
/** A group of the dock's list: a bucket by its name, or `other` for the queue and the idle tickets together. */
export type DockGroup = TaskView['bucket'] | typeof OTHER
/** The buckets the dock heads by their own name; every other ticket, the queue and the idle ones, is one of the others. */
const NAMED: readonly TaskView['bucket'][] = ['failed', 'answer', 'review', 'running']
const groupOf = (task: TaskView): DockGroup => NAMED.includes(task.bucket) ? task.bucket : OTHER
/** The words that name a group. */
const groupKey = (group: DockGroup): DshSuperagentKey => group === OTHER ? 'dock.other' : `bucket.${group}`
/** How often the dock reads the task list; a hidden page polls six times more slowly. */
const POLL_MS = 2000
/** How often the relative start time of a task is re-read, between two unchanged polls. */
const TICK_MS = 30_000
/** How long a refusal to ask stays visible before it clears itself. */
const NOTICE_MS = 6000

/** Whether the operator collapsed the dock, as they last left it; a storage that cannot be read leaves it expanded. */
export function readCollapsed(storage: Pick<Storage, 'getItem'> | undefined = globalThis.localStorage): boolean {
  try { return storage?.getItem(COLLAPSED) === '1' } catch { return false }
}

/**
 * Whether the `other` group is folded, as the operator last left it. Only that group is remembered: the others wait for a person
 * or run now, and one of them that stayed folded could hide, from every later Session, a ticket that came after the fold. Nothing
 * stored, or a storage that cannot be read, folds it: it is the group that needs nobody, and the one there are the most of.
 */
export function readFolded(storage: Pick<Storage, 'getItem'> | undefined = globalThis.localStorage): boolean {
  try { return storage?.getItem(FOLDED) !== '0' } catch { return true }
}

/** One group of the dock's list as it is drawn: its name, how many tickets it holds, whether it is folded, and the cards it shows. */
export interface DockGroupView { group: DockGroup; total: number; folded: boolean; tasks: TaskView[] }
/**
 * Splits the host's ranked list into the groups the dock draws, in that order, a group without a ticket left out. A folded group
 * draws none of its tickets and takes nothing from the `budget` of cards; the open groups share it from the first on, and each
 * shows at least its first card, so that opening a group always shows something. The header of a group cut by the budget still
 * counts the whole group.
 */
export function dockGroups(tasks: readonly TaskView[], folded: readonly DockGroup[] = [], budget = DOCK_TASKS): DockGroupView[] {
  const split = new Map<DockGroup, TaskView[]>()
  for (const task of tasks) {
    const group = groupOf(task)
    const members = split.get(group)
    if (members) members.push(task); else split.set(group, [task])
  }
  let left = budget
  return [...split].map(([group, members]) => {
    const isFolded = folded.includes(group)
    const shown = isFolded ? [] : members.slice(0, Math.max(left, 1))
    left -= shown.length
    return { group, total: members.length, folded: isFolded, tasks: shown }
  })
}

/** The message the main Session receives for a question about one ticket: a first line naming the ticket, then the question. */
export const taskQuestion = (ticketId: string, title: string, question: string): string => `${ticketLine(ticketId, title)}\n${question}`

export type AskOutcome = 'sent' | 'unsupported' | 'unknown' | 'draftBusy' | 'sending' | 'busy' | 'changed'
/** The composer phases in which the operator's own submission is under way, and a question must wait. */
const SUBMITTING = new Set(['submitting', 'sending'])
/**
 * Puts `text` into the composer and submits it, as the Send button does. Nothing is sent while the composer holds a draft of
 * the operator's, or an attachment of theirs, or is busy with a submission or a command of theirs; and nothing is sent while
 * its state is unknown, because an unknown composer may hold a draft.
 * @param input - the composer's state read now, or undefined when it could not be read.
 */
export function askThroughComposer(input: DockInput | undefined, actions: DockInputActions | undefined, text: string): AskOutcome {
  const insert = actions?.captureInsertion && actions.insertText
  if (!actions?.submit || !(insert || actions.setDraft)) return 'unsupported'
  if (!input) return 'unknown'
  if (input.draft.trim() !== '' || input.attachmentIds.length > 0) return 'draftBusy'
  if (SUBMITTING.has(input.phase)) return 'sending'
  if (input.phase !== 'plain') return 'busy'
  if (insert) { if (!actions.insertText!(text, actions.captureInsertion!())) return 'changed' } else actions.setDraft!(text)
  actions.submit()
  return 'sent'
}

/** The one dot that summarizes a task list: what failed, then what else waits for a person, then what runs, then nothing. */
export function dockDot(tasks: readonly Pick<TaskView, 'stage' | 'action' | 'live'>[]): DotState {
  if (tasks.some(task => task.stage === 'person' && (task.action === 'failed' || task.action === 'delivery'))) return 'error'
  if (tasks.some(task => task.stage === 'person')) return 'warning'
  if (tasks.some(task => task.stage === 'working' && (task.live || task.action !== 'queued'))) return 'ongoing'
  return 'idle'
}

/** What a task's progress line says: what waits for the person, else the worker's checklist, else its latest report. */
export function taskProgress(t: T, task: Pick<TaskView, 'stage' | 'note' | 'todos' | 'summary'>): { ratio?: string; text: string } {
  if (task.stage === 'person' && task.note) return { text: readableMarkers(t, task.note.text) }
  if (task.todos && task.todos.total > 0) return { ratio: `${task.todos.done}/${task.todos.total}`, text: task.todos.current }
  return { text: task.summary ?? '' }
}
/** The moment a task's progress counts from: when its worker started, else when the ticket opened. */
export const started = (task: TaskView): string => task.startedAt ?? task.createdAt
/** Whether a ticket has a worker whose state is worth naming: one that was assigned, and is not waiting for a slot. */
const hasWorker = (task: TaskView): boolean => task.stage === 'working' && task.action !== 'queued'

/** The outcomes a person closes a ticket as, in the order the dialog offers them. */
export const OUTCOMES: readonly CloseOutcome[] = ['completed', 'dropped', 'stopped']
/**
 * The outcome the dialog offers first for a ticket of the group: work left for review is done, what waits for a slot or for a
 * Trigger and got neither is dropped, and the rest — work that runs, a question, a failure — is stopped, which is what closing
 * it is. A person picks another as they like.
 */
export function defaultOutcome(bucket: TaskView['bucket']): CloseOutcome {
  return bucket === 'review' ? 'completed' : bucket === 'queued' || bucket === 'idle' ? 'dropped' : 'stopped'
}
/**
 * The groups that close at once, each with the buckets the host is asked to preview for it: the review group marks all
 * completed, and the others — the queue and the idle tickets together — close as dropped. The failed, the questions, and the
 * work that runs have no batch, since each of their tickets takes a person's own judgement.
 */
export const BATCH: Partial<Record<DockGroup, { key: DshSuperagentKey; buckets: TaskView['bucket'][] }>> = {
  review: { key: 'dock.closeAllReview', buckets: ['review'] }, [OTHER]: { key: 'dock.closeAllOther', buckets: ['queued', 'idle'] },
}
/**
 * What the dock asks the operator to confirm before it closes anything: one ticket as they pick to end it, or a group's tickets
 * exactly as the host's preview listed them, under the token that confirms that list and no other.
 */
type Closing = { kind: 'one'; task: TaskView; outcome: CloseOutcome }
  | { kind: 'batch'; outcome: CloseOutcome; token: string; tickets: BatchCloseTicket[]; unreadWillDrop: number }

/** What keeps Notion away in its own words; a problem the dock has no words for reads as the Host words it. */
export function problemText(t: T, problem: string, detail?: string): string {
  const words = valueLabel(t, 'archiveProblem', problem)
  return words === problem ? detail ?? problem : words
}

/**
 * Why a card's menu does not offer to archive its worker Session now, or undefined when it does. The Host says whether the ticket
 * may be (`canArchive`: its worker has a Session, is idle, and settled its turn), and the dock words what it knows of the rest:
 * the worker still runs or has not finished its turn, there is no Session yet, or Notion is not reachable from this machine.
 */
export function archiveBlocked(t: T, task: Pick<TaskView, 'live' | 'sessionId' | 'canArchive'>, notion: ArchiveStatus | undefined): string | undefined {
  if (task.canArchive) {
    if (!notion) return t('dock.archiveBlocked.checking')
    return notion.available ? undefined : t('dock.archiveBlocked.unavailable', { problem: problemText(t, notion.problem, notion.detail) })
  }
  if (!task.sessionId) return t('dock.archiveBlocked.none')
  return task.live ? t('dock.archiveBlocked.live') : t('dock.archiveBlocked.report')
}

/** Where an archive stands in the dock: asked of the Host, shown under a token, stopped by a credential-shaped line, done, or refused. */
type ArchiveStep =
  | { kind: 'asking' }
  | { kind: 'ready'; token: string; tickets: ArchivePreviewTicket[] }
  | { kind: 'blocked'; tickets: ArchivePreviewTicket[] }
  | { kind: 'done'; result: ArchiveBatchResult }
  | { kind: 'refused'; message: string }

/** The size of a number of bytes a person reads: bytes up to a thousand, then whole kilobytes. */
export const sizeText = (bytes: number): string => bytes < 1000 ? String(bytes) : `${Math.round(bytes / 1000)}K`

/** What a page of the preview holds that a person should know before confirming; the text of the page is never among it. */
export function warningText(t: T, warning: ArchivePreviewTicket['warnings'][number]): string {
  switch (warning.kind) {
    case 'secret': return t('dock.archiveWarning.secret', { page: String(warning.page), line: String(warning.line), name: warning.name ?? '' })
    case 'intranet': return t('dock.archiveWarning.intranet', { count: String(warning.count) })
    case 'path': return t('dock.archiveWarning.path', { count: String(warning.count) })
    case 'clipped': return t('dock.archiveWarning.clipped', { count: String(warning.count) })
    case 'split': return t('dock.archiveWarning.split', { count: String(warning.count) })
    case 'log': return t('dock.archiveWarning.log', { count: String(warning.count) })
    case 'copies': return t('dock.archiveWarning.copies', { count: String(warning.count) })
  }
}

/** What became of one ticket of a confirmed archive, in a line; the pages in Notion follow as links. */
export function outcomeText(t: T, outcome: ArchiveTicketOutcome, title: string): string {
  switch (outcome.state) {
    case 'archived': return t('dock.archiveResult.archived', { title, pages: String(outcome.pages) })
    case 'failed-gated': {
      // The page that stopped is the one after the last that went up.
      const page = String(outcome.pages + 1)
      const where = outcome.gated?.length
        ? outcome.gated.map(hit => t('dock.archiveGatedAt', { page: String(hit.page), line: String(hit.line), name: hit.name })).join('；')
        : t('dock.archiveNoGateLine', { page })
      return t('dock.archiveResult.failed-gated', { title, where })
    }
    case 'failed': return t('dock.archiveResult.failed', { title, reason: outcome.reason ?? '' })
    case 'skipped': return t(`dock.archiveResult.skipped.${outcome.skipped ?? 'batch-stopped'}`, { title })
  }
}

/**
 * A card's `⋯` menu: what can be done to that ticket alone, drawn where the button is and closed by a choice, Escape, a click
 * elsewhere, or focus leaving it. Arrow keys move between the items and Enter chooses; focus comes to the first item as it
 * opens, and goes back to the button when the menu closes without a choice.
 */
function CardMenu({ anchor, label, items, onClose }: {
  anchor: HTMLElement; label: string; onClose: () => void
  /** What the menu offers: an item that opens a dialog says so, and one that cannot be chosen says why. */
  items: { key: string; label: string; popup?: 'dialog'; disabled?: boolean; title?: string; choose: () => void }[]
}) {
  const menu = useRef<HTMLDivElement>(null)
  useEffect(() => {
    menu.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus()
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onClose(); anchor.focus(); return }
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
      const entries = [...(menu.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])]
      if (!entries.length) return
      event.preventDefault()
      const at = entries.indexOf(document.activeElement as HTMLElement)
      entries[(at + (event.key === 'ArrowDown' ? 1 : entries.length - 1)) % entries.length]!.focus()
    }
    // A press anywhere but on the menu and its button closes it; the button's own click then toggles it.
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && !menu.current?.contains(event.target) && !anchor.contains(event.target)) onClose()
    }
    document.addEventListener('keydown', onKeyDown)
    document.addEventListener('pointerdown', onPointerDown)
    return () => { document.removeEventListener('keydown', onKeyDown); document.removeEventListener('pointerdown', onPointerDown) }
  }, [])
  const box = anchor.getBoundingClientRect()
  return createPortal(<div ref={menu} role="menu" aria-label={label} className="dt-dock-menu"
    // Tabbing out of the menu closes it, as a click elsewhere does.
    onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) onClose() }}
    style={{ top: box.bottom + 4, right: Math.max(8, window.innerWidth - box.right) }}>
    {items.map(item => <button key={item.key} type="button" role="menuitem" className="dt-dock-menu-item" aria-haspopup={item.popup}
      aria-disabled={item.disabled ? 'true' : undefined} title={item.title}
      onClick={() => { if (item.disabled) return; onClose(); anchor.focus(); item.choose() }}>{item.label}</button>)}
  </div>, document.body)
}

/** A plain list, as the close dialog's is: the dialog is the whole confirmation, and the list scrolls inside it. */
const LIST = { margin: 0, padding: 0, listStyle: 'none', display: 'grid', gap: 6 } as const

/** The pages a preview rendered, each with its size and what it holds: what the operator confirms before anything is sent. */
function ArchiveBoard({ t, tickets }: { t: T; tickets: ArchivePreviewTicket[] }) {
  return <ul style={LIST}>
    {tickets.map(ticket => <li key={ticket.id}>
      <span>{t('dock.archiveTicketLine', { title: ticket.title, pages: String(ticket.pages), bytes: sizeText(ticket.bytes) })}</span>
      {ticket.warnings.length > 0 && <ul style={{ ...LIST, margin: '2px 0 0 12px', color: 'var(--dsw-alias-label-secondary)' }}>
        {ticket.warnings.map((warning, index) => <li key={index}>{warningText(t, warning)}</li>)}</ul>}
    </li>)}
  </ul>
}

/** The links to a ticket's pages in Notion, one a page, in a new tab. */
function NotionLinks({ t, pages, notion }: { t: T; pages: number; notion: readonly string[] }) {
  return <>{notion.slice(0, pages).map((url, index) => <a key={url} className="dt-dock-open" href={url} target="_blank" rel="noopener noreferrer">
    {t('dock.notionLink', { page: String(index + 1) })}</a>)}</>
}

export interface TaskDockProps extends DockSlotProps {
  t: T
  /** Opens a worker's Session in the Workspace UI. */
  openSession: (sessionId: string) => Promise<void>
  /** Opens the Superagent panel, which lists every ticket. */
  openPanel: () => void
  intervalMs?: number
}

/** The dock of the main Session: nothing in any other Session, and nothing while no ticket is open. */
export function TaskDock({ t, sessionId, input, inputActions, useInput, openSession, openPanel, intervalMs = POLL_MS }: TaskDockProps) {
  const copy = useRef(t)
  copy.current = t
  // The composer's state as of this render, read the way the built-in input bar reads it: the hook is called here, in the body,
  // with its selector, and the dock renders again whenever the composer changes. A slot without the hook gets a stand-in that is
  // called just as often, since the number of hooks a component calls must not change between renders.
  const composerNow: DockInput | undefined = (useInput ?? NO_INPUT_HOOK)(state => state) ?? input
  const { data, error, reload } = usePoll<TasksView>(() => caller(() => messages(copy.current))('GET tasks'), [], intervalMs)
  const [collapsed, setCollapsed] = useState(() => readCollapsed())
  // The others as the operator left them; a group of theirs folded in this mount is open again on the next one.
  const [folded, setFolded] = useState<readonly DockGroup[]>(() => readFolded() ? [OTHER] : [])
  const [selected, setSelected] = useState<string>()
  const [question, setQuestion] = useState('')
  const [notice, setNotice] = useState<string>()
  const [tick, setTick] = useState(0)
  // What the operator is asked to confirm before anything closes, the reason they typed for it, and whether the host is being asked or told now.
  const [closing, setClosing] = useState<Closing>()
  const [reason, setReason] = useState('')
  const [closingBusy, setClosingBusy] = useState(false)
  // A card's `⋯` menu, the ticket it is for and the button it opens from.
  const [menu, setMenu] = useState<{ task: TaskView; anchor: HTMLElement }>()
  // Archiving: the dialog of its own, the archive step inside the close dialog once its box is ticked, and whether the host is being asked now.
  const [archiving, setArchiving] = useState<{ task: TaskView; step: ArchiveStep }>()
  const [closeStep, setCloseStep] = useState<ArchiveStep>()
  const [alsoArchive, setAlsoArchive] = useState(false)
  const [archiveBusy, setArchiveBusy] = useState(false)
  const [archiveAsking, setArchiveAsking] = useState(false)
  /** What the host last said of Notion, for the menus; unknown until it answered once. */
  const [notion, setNotion] = useState<ArchiveStatus>()
  const notionAsked = useRef(0)
  const call = caller(() => messages(copy.current))
  useEffect(() => { const timer = setInterval(() => setTick(now => now + 1), TICK_MS); return () => clearInterval(timer) }, [])
  useEffect(() => { if (!notice) return; const timer = setTimeout(() => setNotice(undefined), NOTICE_MS); return () => clearTimeout(timer) },
    [notice])
  // Only the main Session shows the dock: the tasks are its tickets, and a question here is a turn of that Session.
  const shown = data && data.masterId === sessionId ? data : undefined
  const hasTasks = !!shown && shown.total > 0
  // Whether Notion is reachable is learned once a mount that has tickets to show, and again as a menu opens; `ntn` is not to be
  // asked with every poll. A host that cannot say leaves it unknown, and the preview says what is wrong.
  const reachNotion = async () => {
    if (Date.now() - notionAsked.current < 30_000) return
    notionAsked.current = Date.now()
    try { setNotion(await call('GET archive/status')) } catch { /* Asked again as the next menu opens. */ }
  }
  useEffect(() => { if (hasTasks) void reachNotion() }, [hasTasks])
  if (!shown || shown.total === 0) return null

  const toggle = () => {
    const next = !collapsed
    setCollapsed(next)
    try { globalThis.localStorage?.setItem(COLLAPSED, next ? '1' : '0') } catch { /* a storage that cannot be written keeps the dock as it is for this mount */ }
  }
  const fold = (group: DockGroup) => {
    const next = folded.includes(group) ? folded.filter(name => name !== group) : [...folded, group]
    setFolded(next)
    // Only the others are written down; what a person's group does now is undone by the next mount, on purpose.
    if (group !== OTHER) return
    try { globalThis.localStorage?.setItem(FOLDED, next.includes(OTHER) ? '1' : '0') } catch { /* a storage that cannot be written keeps the group as it is for this mount */ }
  }
  const groups = dockGroups(shown.tasks, folded)
  const listed = groups.flatMap(group => group.tasks), ordinal = new Map(listed.map((task, index) => [task.id, index]))
  // The one the operator ticked stays picked while its group is folded, so a question half written is not lost with it.
  const picked = shown.tasks.find(task => task.id === selected)
  const ask = (event: FormEvent) => {
    event.preventDefault()
    if (!picked) return
    const text = question.trim()
    if (!text) return
    const outcome = askThroughComposer(composerNow, inputActions, taskQuestion(picked.id, picked.title, text))
    if (outcome !== 'sent') { setNotice(t(`dock.${outcome}`)); return }
    setQuestion('')
    setSelected(undefined)
    setNotice(undefined)
  }
  // Closing. Each step says what became of it in the notice, and the list is read again at once: a closed ticket leaves it.
  const cancelClosing = () => {
    if (closingBusy || archiveBusy) return
    setClosing(undefined); setReason(''); setCloseStep(undefined); setAlsoArchive(false)
  }
  /** The first step of a batch: the host says what would end, under a token; nothing closes until the operator confirms that. */
  const preview = async (group: DockGroup) => {
    const batch = BATCH[group]
    if (!batch || closingBusy) return
    setClosingBusy(true)
    try {
      const preview = await call('POST tickets/close/preview', { body: { buckets: batch.buckets } })
      // An empty group has nothing to confirm, and a dialog that lists nothing only asks for a click.
      if (!preview.tickets.length) setNotice(t('dock.closeEmpty'))
      else setClosing({ kind: 'batch', outcome: preview.outcome, token: preview.token, tickets: preview.tickets, unreadWillDrop: preview.unreadWillDrop })
    } catch (failure) { setNotice(errorText(failure)) } finally { setClosingBusy(false) }
  }
  // Archiving a worker Session to Notion, then hiding it. Both steps are the Host's; the dock shows what it says and sends the
  // token back, never a page. The same two steps serve the dialog of their own and the close dialog's box.
  /** The first step: the Host renders and scans the pages, and says what they hold. A credential-shaped line stops it here. */
  const previewArchive = async (task: TaskView, into: (step: ArchiveStep) => void) => {
    setArchiveAsking(true)
    try {
      const preview = await call('POST tickets/archive/preview', { body: { ticketIds: [task.id] } })
      into(preview.state === 'ready' ? { kind: 'ready', token: preview.token, tickets: preview.tickets } : { kind: 'blocked', tickets: preview.tickets })
    } catch (failure) { into({ kind: 'refused', message: errorText(failure) }) } finally { setArchiveAsking(false) }
  }
  /** The second step: the token names the pages the operator saw; each Session is hidden once all of its pages are up. */
  const confirmArchive = async (task: TaskView, token: string, into: (step: ArchiveStep) => void): Promise<ArchiveBatchResult | undefined> => {
    setArchiveBusy(true)
    try {
      const result = await call('POST tickets/archive/confirm', { body: { token } })
      into({ kind: 'done', result })
      setNotice(result.tickets.map(outcome => outcomeText(t, outcome, task.title)).join(' '))
      return result
    } catch (failure) { into({ kind: 'refused', message: errorText(failure) }); return undefined }
    finally { setArchiveBusy(false); void reload() }
  }
  const openMenu = (task: TaskView, anchor: HTMLElement) => { void reachNotion(); setMenu({ task, anchor }) }
  const startArchive = (task: TaskView) => { setNotice(undefined); setArchiving({ task, step: { kind: 'asking' } }); void previewArchive(task, step => setArchiving(current => current && { ...current, step })) }
  const cancelArchiving = () => { if (!archiveBusy) setArchiving(undefined) }
  const finishArchiving = async () => {
    if (archiving?.step.kind === 'ready') await confirmArchive(archiving.task, archiving.step.token, step => setArchiving(current => current && { ...current, step }))
  }
  /** A person changes their mind: the worker Session is back in the lists; what was archived stays in Notion. */
  const unarchive = async (task: TaskView) => {
    setNotice(undefined)
    try { await call('POST tickets/unarchive', { body: { ticket_id: task.id } }); setNotice(t('dock.unarchived', { title: task.title })) }
    catch (failure) { setNotice(errorText(failure)) } finally { void reload() }
  }
  /** What the close dialog does once its box is ticked: the archive first — a ticket whose archive stops is not closed behind its back — then the close. */
  const closeOneWithArchive = async (task: TaskView, outcome: CloseOutcome) => {
    if (closeStep?.kind !== 'ready') return
    const result = await confirmArchive(task, closeStep.token, setCloseStep)
    if (result?.tickets.every(outcome => outcome.state === 'archived')) await closeOne(task, outcome, result.tickets[0]!)
  }
  const closeOne = async (task: TaskView, outcome: CloseOutcome, archived?: ArchiveTicketOutcome) => {
    const why = reason.trim()
    setClosingBusy(true)
    try {
      const result = await call('POST tickets/close', { body: { ticket_id: task.id, outcome, ...why ? { reason: why } : {} } })
      setClosing(undefined); setReason(''); setCloseStep(undefined); setAlsoArchive(false)
      // A ticket that ended on its own meanwhile is not one the dock closed, and the dock does not say it did.
      setNotice(!result.closed ? t('dock.closedAlready', { title: task.title })
        : t('dock.closedOne', { title: task.title }) + (result.unreadDropped ? t('dock.closedUnread', { count: String(result.unreadDropped) }) : '')
          + (archived ? t('dock.closeArchived', { title: task.title }) : ''))
    } catch (failure) { setClosing(undefined); setCloseStep(undefined); setNotice(errorText(failure)) } finally { setClosingBusy(false); void reload() }
  }
  /** The second step of a batch: the token names the list the operator saw, and only the tickets of it still there end. */
  const closeBatch = async () => {
    if (closing?.kind !== 'batch') return
    setClosingBusy(true)
    try {
      const result = await call('POST tickets/close/confirm', { body: { token: closing.token } })
      setClosing(undefined)
      setNotice(t('dock.closedBatch', { count: String(result.closed.length) })
        + (result.skipped.length ? t('dock.closedSkipped', { count: String(result.skipped.length) }) : ''))
    } catch (failure) { setClosing(undefined); setNotice(errorText(failure)) } finally { setClosingBusy(false); void reload() }
  }
  const counts = ([[shown.running, 'dock.running'], [shown.awaiting, 'dock.awaiting'], [shown.queued, 'dock.queued']] as const)
    .filter(([count]) => count > 0)
  // Why the close dialog's archive box cannot be ticked, for the one ticket it would archive, and why the open menu's archive
  // item cannot be chosen, for its ticket.
  const archiveBox = closing?.kind === 'one' && closing.task.canArchive ? archiveBlocked(t, closing.task, notion) : undefined
  const menuBlocked = menu ? archiveBlocked(t, menu.task, notion) : undefined
  return <section className="dt-dock" data-collapsed={collapsed ? '1' : undefined} data-tick={tick} aria-label={t('dock.title')}>
    <style>{STYLES}</style>
    <div className="dt-dock-head">
      <button type="button" className="dt-dock-toggle" aria-expanded={!collapsed} aria-label={t(collapsed ? 'dock.expand' : 'dock.collapse')}
        title={error ? errorText(error) : undefined} onClick={toggle}>
        <Icon name={collapsed ? 'chevron-right' : 'chevron-down'} size={14} />
        <span className="dt-dock-title">{t('dock.title')}</span>
        <StateDot state={dockDot(shown.tasks)} />
        <span className="dt-dock-count">{shown.total}</span>
      </button>
      {!collapsed && <>
        <span className="dt-dock-summary">{counts.map(([count, key]) => <span key={key}>{t(key, { count: String(count) })}</span>)}</span>
        {/* Once a ticket is ticked the ask form names it, so the instruction to tick one would only be noise. With none ticked the
            form is gone, so what the dock has to say — a ticket it closed, a preview the host refused — is said here. */}
        {!picked && <span className="dt-dock-hint" role={notice ? 'status' : undefined}>{notice ?? t('dock.hint')}</span>}
        <span className="dt-dock-spacer" />
        {shown.paused && <Tag tone="quiet">{t('dock.paused')}</Tag>}
        <Button variant="ghost" size="sm" onClick={openPanel}>{t('dock.openCanvas')}<Icon name="chevron-right" size={12} /></Button>
      </>}
    </div>
    {!collapsed && <ul className="dt-dock-list">
      {groups.map(group => {
        const name = t(groupKey(group.group)), open = !group.folded, batch = BATCH[group.group]
        return <Fragment key={group.group}>
          {/* The header spans the grid of cards, and counts the whole group, not only what the dock lists of it. The visible name
              is the button's accessible name, count included; the fold is its tooltip and its expanded state. A group that closes
              at once has that at the other end of its header, its own button and not part of the fold's. */}
          <li className="dt-dock-group" style={{ gridColumn: '1 / -1', display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <button type="button" className="dt-dock-toggle" data-group={group.group} aria-expanded={open}
              title={t(open ? 'dock.fold' : 'dock.unfold', { group: name })} onClick={() => fold(group.group)}>
              <Icon name={open ? 'chevron-down' : 'chevron-right'} size={12} />
              <span>{name} ({group.total})</span>
            </button>
            {batch && <Button variant="ghost" size="sm" className="dt-dock-batch" data-group={group.group} disabled={closingBusy}
              onClick={() => { void preview(group.group) }}>{t(closingBusy && !closing ? 'dock.closePreviewing' : batch.key)}</Button>}
          </li>
          {group.tasks.map(task => {
            const mark = ticketMark(t, task), on = task.id === selected, progress = taskProgress(t, task), start = started(task)
            // What a worker left for review is read where it wrote it: the report button opens the worker's Session, and what can
            // be done to the ticket — closing it, archiving its Session — is behind the `⋯` beside it, its own control, so one is
            // never pressed for the other.
            const report = task.bucket === 'review' && !!task.sessionId
            const openWorker = () => { openSession(task.sessionId).catch(failure => setNotice(errorText(failure))) }
            const menuLabel = t('dock.menu', { title: task.title })
            return <li key={task.id} className="dt-dock-card" data-bucket={task.bucket} data-tone={mark.tone} data-selected={on ? '1' : undefined}>
              <div className="dt-dock-top">
                <input type="checkbox" className="dt-dock-check" checked={on} aria-label={t('dock.select', { title: task.title })}
                  onChange={() => { setSelected(on ? undefined : task.id); setNotice(undefined) }} />
                <span className="dt-dock-name" title={task.title}>{ordinal.get(task.id)! + 1}. {task.title}</span>
                <StageMark state={task.live && mark.dot === 'ongoing' ? 'ongoing' : mark.dot} icon={mark.icon} label={mark.label} />
                {report && <Button variant="primary" size="sm" onClick={openWorker}>{t('dock.viewReport')}</Button>}
                <Button variant="ghost" size="sm" className="dt-dock-more" aria-label={menuLabel} title={menuLabel} aria-haspopup="menu"
                  aria-expanded={menu?.task.id === task.id ? 'true' : undefined}
                  onClick={event => { setNotice(undefined); menu?.task.id === task.id ? setMenu(undefined) : openMenu(task, event.currentTarget) }}>⋯</Button>
              </div>
              {(progress.text || progress.ratio) && <div className="dt-dock-line">
                {progress.ratio && <span className="dt-dock-ratio">{progress.ratio}</span>}
                <span className="dt-dock-ellipsis" title={progress.text}>{progress.text}</span>
              </div>}
              {task.tool && <div className="dt-dock-tool"><StateDot state="ongoing" />{toolText(t, task.tool)}</div>}
              <div className="dt-dock-meta">
                {hasWorker(task) && <span className="dt-dock-live"><StateDot state={task.live ? 'ongoing' : 'idle'} />
                  {t(task.live ? 'dock.live' : 'dock.idle')}</span>}
                <time dateTime={start} title={t('dock.started', { time: fullTime(start, t('lang')) })}>{when(start, t('lang'))}</time>
                {/* A ticket left for review opens its worker's Session by the card's action, so it needs no second link. */}
                {task.sessionId && !report && <button type="button" className="dt-dock-open" onClick={openWorker}>{t('dock.openWorker')}</button>}
                {/* An archived Session is read in Notion now; one hidden without its pages says so. */}
                {task.archived && <span className="dt-dock-archive" data-archived="1">{t('dock.archivedBadge')}
                  <NotionLinks t={t} pages={task.archived.pages} notion={task.archived.notion} /></span>}
                {task.hidden && !task.archived && <span className="dt-dock-live" data-hidden="1"><StateDot state="idle" />{t('dock.hiddenBadge')}</span>}
              </div>
            </li>
          })}
        </Fragment>
      })}
      {menu && <CardMenu anchor={menu.anchor} label={t('dock.menu', { title: menu.task.title })} onClose={() => setMenu(undefined)}
        items={[
          { key: 'close', label: t('dock.closeMenu'), popup: 'dialog', choose: () => { setReason(''); setNotice(undefined); setAlsoArchive(false); setCloseStep(undefined);
            setClosing({ kind: 'one', task: menu.task, outcome: defaultOutcome(menu.task.bucket) }) } },
          // An archived Session is brought back; any other is archived when nothing blocks it, and the reason is its tooltip.
          menu.task.archived || menu.task.hidden
            ? { key: 'unarchive', label: t('dock.unarchiveMenu'), choose: () => { void unarchive(menu.task) } }
            : { key: 'archive', label: t('dock.archiveMenu'), disabled: !!menuBlocked, title: menuBlocked, choose: () => startArchive(menu.task) },
        ]} />}
    </ul>}
    {!collapsed && picked && <form className="dt-dock-ask" onSubmit={ask}>
      <span className="dt-dock-target" title={picked.title}>{t('dock.askAbout', { title: picked.title })}</span>
      <Input className="dt-dock-question" aria-label={t('dock.askAbout', { title: picked.title })} placeholder={t('dock.askPlaceholder')}
        value={question} onChange={event => setQuestion(event.target.value)} autoFocus />
      <Button variant="primary" size="sm" type="submit" disabled={!question.trim()}>{t('dock.ask')}</Button>
      <Button variant="ghost" size="sm" onClick={() => { setSelected(undefined); setQuestion(''); setNotice(undefined) }}>{t('cancel')}</Button>
      {notice && <span className="dt-dock-notice" role="status">{notice}</span>}
    </form>}
    {/* Closing one ticket: the outcome comes first, since it is what the record will say, then a reason if the person has one, and
        what every end does to what the worker never read. Nothing reaches the host before the confirm. With the archive box
        ticked the dialog turns to the archive's two steps — what its pages hold, then the confirm — and closes after them. */}
    <Modal open={closing?.kind === 'one'} onClose={cancelClosing} title={t('dock.closeTitle')} closeLabel={t('close')}
      description={closing?.kind === 'one' ? closeStep?.kind === 'ready' || closeStep?.kind === 'blocked' ? t('dock.archiveTitle')
        : t('dock.closeOneLead', { title: closing.task.title }) : undefined}
      footer={closing?.kind === 'one' && (closeStep?.kind === 'ready' ? <>
        <Button variant="ghost" disabled={archiveBusy} onClick={() => setCloseStep(undefined)}>{t('dock.back')}</Button>
        <Button variant="primary" disabled={archiveBusy} onClick={() => { void closeOneWithArchive(closing.task, closing.outcome) }}>
          {t(archiveBusy ? 'dock.archiveBusy' : 'dock.archiveAndClose')}</Button>
      </> : closeStep?.kind === 'blocked' || closeStep?.kind === 'refused' ? <>
        {/* What the host refused leaves the close to the person; what the gate stopped leaves the archive, and only that. */}
        {closeStep.kind === 'refused' && <Button variant="ghost" disabled={archiveBusy} onClick={() => { void closeOne(closing.task, closing.outcome) }}>{t('dock.closeOnly')}</Button>}
        <Button variant={closeStep.kind === 'blocked' ? 'primary' : 'ghost'} disabled={archiveBusy} onClick={() => setCloseStep(undefined)}>{t('dock.back')}</Button>
      </> : closeStep?.kind === 'done' ? <>
        <Button variant="ghost" disabled={archiveBusy} onClick={cancelClosing}>{t('cancel')}</Button>
        <Button variant="primary" disabled={archiveBusy} onClick={() => { void closeOne(closing.task, closing.outcome) }}>{t('dock.closeOnly')}</Button>
      </> : <>
        <Button variant="ghost" onClick={cancelClosing}>{t('cancel')}</Button>
        <Button variant="primary" disabled={closingBusy || archiveBusy || archiveAsking} onClick={() => {
          // With the box ticked the archive comes first, under its own preview: a ticket whose archive stops is not closed behind its back.
          if (alsoArchive && closing.task.canArchive) { setCloseStep({ kind: 'asking' }); void previewArchive(closing.task, setCloseStep) }
          else void closeOne(closing.task, closing.outcome)
        }}>{t(closingBusy ? 'dock.closeBusy' : archiveAsking ? 'dock.archivePreviewing' : 'dock.closeConfirm')}</Button>
      </>)}>
      {closeStep?.kind === 'asking' && <p className="dt-hint">{t('dock.archivePreviewing')}</p>}
      {closing?.kind === 'one' && (closeStep?.kind === 'ready' || closeStep?.kind === 'blocked' ? <>
        <p className="dt-hint">{t('dock.archiveLead')}</p>
        {closeStep.kind === 'blocked' && <p className="dt-dock-notice" role="alert">{t('dock.archiveBlockedLead')}</p>}
        <ArchiveBoard t={t} tickets={closeStep.tickets} />
      </> : closeStep?.kind === 'refused' ? <p className="dt-dock-notice" role="alert">{closeStep.message}</p>
        : closeStep?.kind === 'done' ? <ul style={LIST}>
          {closeStep.result.tickets.map(outcome => <li key={outcome.id}>{outcomeText(t, outcome, closing.task.title)}
            <NotionLinks t={t} pages={outcome.pages} notion={outcome.notion} /></li>)}
        </ul> : <>
        <SegmentedControl label={t('dock.closeOutcome')} value={closing.outcome} onChange={outcome => setClosing({ ...closing, outcome })}
          options={OUTCOMES.map(value => ({ value, label: t(`outcome.${value}`), title: t(`dock.closeHint.${value}`) }))} />
        <p className="dt-hint">{t(`dock.closeHint.${closing.outcome}`)}</p>
        <Input aria-label={t('dock.closeReason')} placeholder={t('dock.closeReason')} value={reason} maxLength={200} onChange={event => setReason(event.target.value)} />
        <p className="dt-dock-notice">{t('dock.closeUnreadHint')}</p>
        {/* A ticket whose worker settled its turn offers its Session to Notion on the way out; what keeps that away is the box's tooltip. */}
        {closing.task.canArchive && <label className="dt-dock-archive" title={archiveBox}>
          <input type="checkbox" checked={alsoArchive} disabled={!!archiveBox} onChange={event => setAlsoArchive(event.target.checked)} />
          {t('dock.alsoArchive')}
        </label>}
      </>)}
    </Modal>
    {/* Closing a group: the host's list, as it stood when the operator asked, each ticket with what its end lets go. The dialog
        is the whole confirmation; the list scrolls inside it, however long the group is. */}
    <Modal open={closing?.kind === 'batch'} onClose={cancelClosing} title={t('dock.closeTitle')} closeLabel={t('close')}
      description={closing?.kind === 'batch' ? t('dock.closeBatchLead', { count: String(closing.tickets.length) }) : undefined}
      footer={closing?.kind === 'batch' && <>
        <Button variant="ghost" onClick={cancelClosing}>{t('cancel')}</Button>
        <Button variant="primary" disabled={closingBusy} onClick={() => { void closeBatch() }}>{t(closingBusy ? 'dock.closeBusy' : 'dock.closeConfirm')}</Button>
      </>}>
      {closing?.kind === 'batch' && <>
        <KeyValues rows={[[t('dock.closeOutcome'), t(`outcome.${closing.outcome}`)]]} />
        <ul className="dt-dock-close-list" style={{ margin: 0, padding: 0, listStyle: 'none', display: 'grid', gap: 6 }}>
          {closing.tickets.map(item => <li key={item.id} data-ticket={item.id} style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
            <span title={item.title} style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{item.title}</span>
            {item.progress && <Tag tone="quiet">{item.progress}</Tag>}
            {item.unread > 0 && <Tag tone="warning">{t('dock.closeUnread', { count: String(item.unread) })}</Tag>}
          </li>)}
        </ul>
        <p className={closing.unreadWillDrop ? 'dt-dock-notice' : 'dt-hint'} role={closing.unreadWillDrop ? 'alert' : undefined}>
          {t(closing.unreadWillDrop ? 'dock.closeUnreadMany' : 'dock.closeUnreadNone', { count: String(closing.unreadWillDrop) })}</p>
      </>}
    </Modal>
    {/* Archiving a worker Session to Notion: what the host rendered and scanned, then the confirm under the token that names those
        pages. A page with a credential-shaped line stops it at the first step, and says so, with nothing to confirm. */}
    <Modal open={!!archiving} onClose={cancelArchiving} title={t('dock.archiveTitle')} closeLabel={t('close')}
      description={archiving && (archiving.step.kind === 'ready' || archiving.step.kind === 'blocked') ? t('dock.archiveLead') : undefined}
      footer={archiving && (archiving.step.kind === 'ready' ? <>
        <Button variant="ghost" disabled={archiveBusy} onClick={cancelArchiving}>{t('cancel')}</Button>
        <Button variant="primary" disabled={archiveBusy} onClick={() => { void finishArchiving() }}>{t(archiveBusy ? 'dock.archiveBusy' : 'dock.archiveConfirm')}</Button>
      </> : <Button variant={archiving.step.kind === 'blocked' ? 'primary' : 'ghost'} onClick={cancelArchiving}>{t('close')}</Button>)}>
      {archiving && (archiving.step.kind === 'asking' ? <p className="dt-hint">{t('dock.archivePreviewing')}</p>
        : archiving.step.kind === 'blocked' ? <>
          <p className="dt-dock-notice" role="alert">{t('dock.archiveBlockedLead')}</p>
          <ArchiveBoard t={t} tickets={archiving.step.tickets} />
        </> : archiving.step.kind === 'refused' ? <p className="dt-dock-notice" role="alert">{archiving.step.message}</p>
        : archiving.step.kind === 'done' ? <ul style={LIST}>
          {archiving.step.result.tickets.map(outcome => <li key={outcome.id} style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6 }}>
            {outcomeText(t, outcome, archiving.task.title)}<NotionLinks t={t} pages={outcome.pages} notion={outcome.notion} /></li>)}
        </ul> : <ArchiveBoard t={t} tickets={archiving.step.tickets} />)}
    </Modal>
  </section>
}
