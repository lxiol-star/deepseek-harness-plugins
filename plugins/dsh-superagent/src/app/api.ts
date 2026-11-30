/** Type-only management API contract between the web panel and host routes, imported by the panel without bundling host code. */
import type { ModelCatalog } from '@deepseek-ai/dsh-api-session-controller/types'
import type { PromptConfig, Prompts } from './prompts.ts'
import type { PromptsView, StateView, TicketPageView } from './http.ts'
import type { HistoryView } from './settings-history.ts'
import type { OverviewView } from './views/overview.ts'
import type { SettingsView } from './views/settings.ts'
import type { SourceStatusView } from './views/sources.ts'
import type { DecisionListView, SearchView, ThreadDetailView, ThreadListView } from './views/threads.ts'
import type { TicketListView } from './views/tickets.ts'
import type { BatchClosePreview, TasksView, TaskBucket } from './views/tasks.ts'
import type { ArchiveBatchResult, ArchivePreview, ArchiveStatus } from './archive.ts'
import type { TicketOutcome } from '../core/index.ts'
import type { CloseOutcome } from '../core/tickets.ts'

export const TICKET_FILTERS = ['open', 'person', 'working', 'idle', 'ended'] as const
export const THREAD_FILTERS = ['subscribed', 'evaluating', 'recent', 'all'] as const
export type TicketFilter = typeof TICKET_FILTERS[number]
export type ThreadFilter = typeof THREAD_FILTERS[number]
interface Paged { offset?: number; limit?: number }
/** Whether a context update was already injected into the main Session or is still pending delivery. */
type Delivery = 'injected' | 'pending'
/**
 * What a confirmed batch close did: the tickets it closed; those it left alone, because each ended or left its group between the
 * preview and the confirm; and the Inputs the ends let go.
 */
export interface CloseBatchResult {
  outcome: CloseOutcome
  closed: string[]
  skipped: { id: string; reason: 'ended' | 'moved' }[]
  unreadDropped: number
}

export interface Api {
  'GET state': { response: StateView }
  /** The task dock above the main Session's composer: the open tickets with their progress. */
  'GET tasks': { response: TasksView }
  /** Asks the main Session a question about one ticket from the task canvas; the answer arrives in that Session. */
  'POST tasks/:id/ask': { body: { question: string; files?: string[] }; response: { delivered: 'queued' } }
  /** Says something to the main Session with no ticket behind it, such as a task the operator states from the canvas. */
  'POST session/say': { body: { text: string; files?: string[] }; response: { delivered: 'queued' } }
  /** Writes one file the operator attached in a task view under the state directory, and reports where it went. */
  'POST uploads': { body: { name: string; data: string }; response: { path: string; name: string; bytes: number } }
  'GET overview': { response: OverviewView }
  'GET search': { query: { q: string }; response: SearchView }
  'GET sources': { response: SourceStatusView[] }
  'GET settings': { response: SettingsView }
  'POST sources/:id/labels': { response: { added: string[] } }
  'GET threads': { query?: Paged & { filter?: ThreadFilter }; response: ThreadListView }
  'GET threads/:key': { query?: { limit?: number; before?: string; around?: string }; response: ThreadDetailView }
  'POST threads/:key/unsubscribe': { response: { removed: boolean; thread: string; context_delivery: Delivery } }
  'POST triggers/:id/requeue': { response: { queued: boolean } }
  'GET decisions': { query?: Paged & { kind?: string; window?: '24h' }; response: DecisionListView }
  'POST decisions/:id/dismiss': { response: { dismissed: true } }
  'GET tickets': { query?: Paged & { state?: TicketFilter }; response: TicketListView }
  'GET tickets/:id': { response: TicketPageView }
  'POST tickets/:id/retry': { response: { retried: true } }
  'POST tickets/:id/stop': { response: { stopped: true } }
  'POST tickets/:id/dismiss': { response: { dismissed: true } }
  /**
   * Closes one open ticket on a person's word, as its work being done, nothing being left to do, or the person stopping it; the
   * record stays in the history. `unreadDropped` counts the Inputs its worker never received, which the end let go. A ticket that
   * ended already is left as it ended: `closed` is false and `outcome` is the one it ended with, which a Thread's close may have set.
   */
  'POST tickets/close': { body: { ticket_id: string; outcome: CloseOutcome; reason?: string }; response: { closed: boolean; outcome: TicketOutcome; unreadDropped: number } }
  /**
   * What closing every ticket of the groups named would do, which a person reads before confirming: the tickets, the Inputs their
   * ends let go, and a token that confirms it once, within a few minutes, for that list and no other.
   */
  'POST tickets/close/preview': { body: { buckets: TaskBucket[] }; response: BatchClosePreview & { token: string } }
  /** Closes each ticket its preview listed that is still open and still in its group, and says which it left alone. */
  'POST tickets/close/confirm': { body: { token: string }; response: CloseBatchResult }
  /**
   * Whether a worker Session can be archived to Notion from this machine now: the skill's script is where the configuration
   * says, and `ntn` is logged in. Nothing is logged in on a person's behalf; what is missing is named.
   */
  'GET archive/status': { response: ArchiveStatus }
  /**
   * Renders the worker Sessions of the tickets and scans them, and shows what a person reads before confirming: the pages, their
   * bytes, and what they hold. A credential-shaped line stops it here — `blocked`, with nothing to confirm and nothing sent.
   */
  'POST tickets/archive/preview': { body: { ticketIds: string[] }; response: ArchivePreview }
  /**
   * Pushes the pages its preview showed and hides each Session once all of them are up. The first page that fails ends the
   * batch, as `failed-gated` when the skill's own gate stopped it; a Session with a page not up is never hidden.
   */
  'POST tickets/archive/confirm': { body: { token: string }; response: ArchiveBatchResult }
  /** Brings the worker Session of a ticket back into the lists; its pages stay in Notion. */
  'POST tickets/unarchive': { body: { ticket_id: string }; response: { ticket_id: string; restored: boolean } }
  'POST executor/pause': { body: { paused: boolean }; response: { paused: boolean } }
  'PUT settings/:block': { body: { value: unknown; revision: number }; response: { revision: number; restarting: boolean } }
  'GET policy/history': { response: HistoryView }
  'POST policy-sync/:id': { response: { policy: unknown } }
  'POST setup/check': { response: { restarting: true } }
  'GET models': { response: ModelCatalog }
  'GET prompts': { query?: { revision?: number; offset?: number }; response: PromptsView }
  'PUT prompts': { body: { config: PromptConfig; baseRevision: number }; response: { revision: number; context_delivery: Delivery } }
  'POST prompts/preview': { body: PromptConfig; response: ReturnType<Prompts['preview']> }
}
type Path<K> = K extends `${string} ${infer P}` ? P : never
type Params<P> = P extends `${string}:${infer Name}/${infer Rest}` ? Record<Name, string> & Params<Rest>
  : P extends `${string}:${infer Name}` ? Record<Name, string> : unknown
export type RouteParams<K extends keyof Api> = Params<Path<K>>
export type ApiRequest<K extends keyof Api> = RouteParams<K> & Omit<Api[K], 'response'>
export type ApiResponse<K extends keyof Api> = Api[K]['response']
