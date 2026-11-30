/** Loopback-only management HTTP routes with same-origin enforcement for the web panel. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { randomBytes } from 'node:crypto'
import { z } from 'zod'
import { THREAD_FILTERS, TICKET_FILTERS, type Api, type ApiResponse, type CloseBatchResult, type RouteParams } from './api.ts'
import { sourceSkills } from './context.ts'
import type { ModelCatalog } from '@deepseek-ai/dsh-api-session-controller/types'
import type { TowerView } from './tower.ts'
import { PromptConflict, SKILL_NAME, SKILL_PREFIX, TEAM_SECTIONS, builtInBase, builtInParts, defaultPrompts, savePrompts, type Prompts }
  from './prompts.ts'
import { policyVersion } from '../policy.ts'
import { SettingsConflict, type Settings } from './settings.ts'
import { SetupError, type SetupProblem } from '../setup.ts'
import { UploadError, UPLOAD_MAX, filesNote, saveUpload, uploadedOnly } from './uploads.ts'
import { UserError, liveTicket, type EngineForPeople, type Ticket } from '../core/index.ts'
import type { CloseOutcome } from '../core/tickets.ts'
import type { Deployment, Machine } from '../deployment.ts'
import type { DshExecutor } from '../executor/dsh.ts'
import type { Health } from '../sources/host.ts'
import type { SourceRegistry } from '../sources/registry.ts'
import type { Sessions } from './sessions.ts'
import type { Store } from './store.ts'
import type { TextCache } from './cache.ts'
import type { LinkTarget, ViewHost } from './views/records.ts'
import type { Variable } from './execution-environment.ts'
import { policyHistory } from './settings-history.ts'
import { overview } from './views/overview.ts'
import { settingsView } from './views/settings.ts'
import { sourcesStatus, type SetupState } from './views/sources.ts'
import { decisionList, search, threadDetail, threadList } from './views/threads.ts'
import { executorLoad, ticketDetail, ticketList } from './views/tickets.ts'
import { ASK_MAX, BATCH_OUTCOME, TASK_BUCKETS, archiveRefusal, batchCloseView, operatorQuestion, tasksView, type BatchBucket, type TasksHost } from './views/tasks.ts'
import {
  ARCHIVE_MAX_TICKETS, ARCHIVE_PREVIEW_MS, archiveStatus, archiveTarget, confirmArchive, planTicket, unarchiveTicket,
  type ArchiveHost, type ArchivePlan, type ArchiveSkip,
} from './archive.ts'

export interface HttpHost {
  readonly store: Store
  /** Archives a ticket's worker Session to Notion and hides it; see `archive.ts`. */
  readonly archive: ArchiveHost
  /** Feishu message links resolved since startup, used by search to match AppLink URLs. */
  readonly sourceLinks: Pick<TextCache, 'entries'>
  readonly sources: SourceRegistry
  readonly prompts: Pick<Prompts, 'current' | 'version' | 'history' | 'preview' | 'save' | 'defaultChanged'>
  readonly sessions: Pick<Sessions, 'status' | 'notify' | 'delivery' | 'todoList' | 'ask' | 'say' | 'conversation' | 'active' | 'toolNow' | 'children'
    | 'waiting'>
  readonly settings: Pick<Settings, 'view' | 'save' | 'pause' | 'sync' | 'refreshLabels'>
  readonly engine: EngineForPeople
  readonly executor: Pick<DshExecutor, 'activeCount' | 'running'>
  readonly health: Record<string, Health>
  readonly machine: Machine
  readonly masterId: string
  /** Resolves once startup finishes or setup determines what is still missing. */
  readonly ready: Promise<void>
  /** Resolved deployment; throws if read while waiting for setup (`!configured()`). */
  readonly deployment: Deployment
  readonly setupProblem?: SetupProblem | undefined
  readonly feishuProblem?: SetupProblem | undefined
  configured(): boolean
  links(): LinkTarget
  ticketEnvironment(ticket: Ticket): Variable[]
  checkSetup(): void
  requestPass(): void
  models(): Promise<ModelCatalog>
  /** The workspace's tower missions, or undefined when no tower ran in it. */
  tower(): Promise<TowerView | undefined>
}
/**
 * Represents a client-facing 400 or 404 error raised during management route parsing or lookup.
 * Route handlers throw it when request bodies are malformed or target records are missing, and registerHttp serializes its status and message in the HTTP response.
 */
class RouteError extends Error { constructor(readonly status: 400 | 404, message: string) { super(message) } }
async function readBody(req: IncomingMessage, maxBytes = 128 * 1024): Promise<unknown> {
  let size = 0; const chunks: Buffer[] = []
  for await (const chunk of req) {
    const bytes = Buffer.from(chunk); size += bytes.length
    if (size > maxBytes) throw new RouteError(400, `Request exceeds ${maxBytes} bytes`)
    chunks.push(bytes)
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown }
  catch { throw new RouteError(400, 'The request body is not JSON') }
}
function json(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }); res.end(JSON.stringify(value))
}
export function sameOrigin(req: Pick<IncomingMessage, 'headers'>, port: number): boolean {
  const host = req.headers.host
  if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return false
  return req.headers['x-orchestrator-request'] === '1' && (req.headers.origin === undefined || req.headers.origin === `http://${host}`)
}
/** Maps errors to HTTP status codes and structured payloads that the panel localizes in the interface language. */
function failure(error: unknown): [number, Record<string, unknown>] {
  if (error instanceof z.ZodError) {
    const issues = error.issues.map(issue => ({ path: issue.path.join('.'), message: issue.message }))
    return [400, { error: `Invalid settings: ${issues.map(issue => issue.path).join(', ')}`, issues }]
  }
  if (error instanceof SetupError) return [400, { error: error.message, setup: error.problem }]
  if (error instanceof RouteError) return [error.status, { error: error.message }]
  if (error instanceof UploadError) return [400, { error: error.message, code: error.code }]
  if (error instanceof UserError) return [error.missing ? 404 : 400, { error: error.message, code: error.code, values: error.values }]
  if (error instanceof SettingsConflict || error instanceof PromptConflict) return [409, { error: error.message }]
  return [500, { error: error instanceof Error ? error.message : String(error) }]
}

function machineView({ stateDir, promptMaxChars, admissionContextMaxPages, admissionContextTimeoutMs }: Machine) {
  return { stateDir, promptMaxChars: promptMaxChars.get(), admissionContextMaxPages: admissionContextMaxPages.get(),
    admissionContextTimeoutMs: admissionContextTimeoutMs.get() }
}
function setupView(runtime: HttpHost) {
  const resolved = runtime.configured() ? runtime.deployment : undefined
  return {
    machine: machineView(runtime.machine), problem: runtime.setupProblem ?? null, feishuProblem: runtime.feishuProblem ?? null,
    accounts: resolved ? { repository: resolved.repository, agent: resolved.github.login, feishu: resolved.feishu ? { appId: resolved.feishu.appId, brand: resolved.feishu.brand, botId: resolved.feishu.botId, name: resolved.feishu.name } : null } : null,
  }
}
/** Build the `/orchestrator/api/state` response consumed by the management panel and `scripts/dsh-superagent status` (`docs/006-deployment.md`). */
export function stateView(runtime: HttpHost) {
  const settings = runtime.store.settings()
  return { setup: setupView(runtime), load: { ...executorLoad(runtime.store, runtime.executor.activeCount()),
    maxWorkers: settings.executor.maxWorkers },
    masterId: runtime.masterId, paused: settings.paused, health: runtime.health }
}
const views = (runtime: HttpHost): ViewHost => ({ store: runtime.store, sources: runtime.sources, links: runtime.links() })
const setupState = (runtime: HttpHost): SetupState => ({ deployment: runtime.configured() ? runtime.deployment : undefined,
  problem: runtime.setupProblem, feishuProblem: runtime.feishuProblem })
export type StateView = ReturnType<typeof stateView>
/** Builds a ticket's detail view; `environment` is empty while waiting for setup because it requires the resolved deployment. */
function ticketPage(runtime: HttpHost, id: string) {
  const detail = ticketDetail(views(runtime), id), ticket = runtime.store.tickets.get(id)
  if (!detail || !ticket) throw new RouteError(404, 'Ticket not found')
  return { ...detail, environment: runtime.configured() ? runtime.ticketEnvironment(ticket) : [] }
}
export type TicketPageView = ReturnType<typeof ticketPage>
function promptsView(runtime: HttpHost, revision: number | undefined, offset: number) {
  const current = runtime.prompts.current()
  const shown = revision === undefined || revision === current.revision ? current : runtime.prompts.version(revision)
  // Each built-in part with the key of its text, which an override records as its base, and for the overrides shown whose
  // built-in text changed since, the text they were edited from when known.
  const parts = Object.entries(builtInParts()).map(([key, part]) => ({ key, ...part, base: builtInBase(part.text) }))
  return { masterId: runtime.masterId, current: shown, defaults: defaultPrompts(), sections: TEAM_SECTIONS, skillName: SKILL_NAME.source,
    builtin: Object.keys(sourceSkills), skillPrefix: SKILL_PREFIX, parts, defaultChanged: runtime.prompts.defaultChanged(shown.config),
    ...runtime.sessions.status(), ...runtime.prompts.history(offset) }
}
export type PromptsView = ReturnType<typeof promptsView>

interface Input<K extends keyof Api> {
  params: RouteParams<K>; query: Record<string, string>; body: (maxBytes?: number) => Promise<unknown>
}
type Routes = { [K in keyof Api]: (input: Input<K>) => ApiResponse<K> | Promise<ApiResponse<K>> }
const offset = z.coerce.number().int().nonnegative().catch(0)
const limit = (fallback: number, max: number) => z.coerce.number().int().positive().catch(fallback).transform(value => Math.min(max, value))
const TicketsQuery = z.object({ state: z.enum(TICKET_FILTERS).catch('open'), offset, limit: limit(20, 1000) })
const ThreadsQuery = z.object({ filter: z.enum(THREAD_FILTERS).catch('subscribed'), offset, limit: limit(20, 1000) })
const ThreadQuery = z.object({ limit: limit(50, 100), before: z.string().optional(), around: z.string().optional() })
const DecisionsQuery = z.object({ kind: z.string().default(''), window: z.literal('24h').optional().catch(undefined), offset,
  limit: limit(30, 200) })
const count = z.coerce.number().int().nonnegative()
const PromptsQuery = z.object({ revision: count.optional(), offset: count.default(0) })
const SourceBlock = z.templateLiteral(['source:', z.string().regex(/^[a-z][a-z0-9-]*$/)])
const SettingsBlockSchema = z.union([z.enum(['policy', 'eval', 'executor']), SourceBlock])
const SaveRequest = z.object({ value: z.unknown(), revision: z.number().int().nonnegative() })
/** The outcomes a person closes a ticket as, which the engine knows as `CloseOutcome`. */
const CLOSE_OUTCOMES = ['completed', 'dropped', 'stopped'] as const satisfies readonly CloseOutcome[]
const CloseBody = z.object({ ticket_id: z.string().min(1), outcome: z.enum(CLOSE_OUTCOMES), reason: z.string().trim().min(1).max(200).optional() }).strict()
const ClosePreviewBody = z.object({ buckets: z.array(z.enum(TASK_BUCKETS)).min(1) }).strict()
const CloseConfirmBody = z.object({ token: z.string().min(1) }).strict()
/** How long a batch close's preview stays confirmable: the list it showed is the list that closes, and a stale list misleads. */
const CLOSE_PREVIEW_TTL = 5 * 60 * 1000
const ArchivePreviewBody = z.object({ ticketIds: z.array(z.string().min(1)).min(1).max(ARCHIVE_MAX_TICKETS) }).strict()
const ArchiveConfirmBody = z.object({ token: z.string().min(1) }).strict()
const UnarchiveBody = z.object({ ticket_id: z.string().min(1) }).strict()
/** How long the answer on whether Notion can be reached stands: `ntn` is asked again after it, and at every preview whatever it said. */
const ARCHIVE_STATUS_TTL = 60 * 1000

/**
 * The tower missions of this workspace, folded into the task list only when a tower actually ran in it. A canvas that cannot read
 * a tower's plan still has to draw the tickets, so a Host without this reader — or a state file that fails mid-read — costs the
 * missions and nothing else.
 */
async function towerOf(runtime: HttpHost): Promise<{ tower?: TowerView }> {
  try {
    const tower = await runtime.tower?.()
    return tower === undefined ? {} : { tower }
  } catch {
    return {}
  }
}

/** What the task views read from the runtime: the open tickets, the main Session's state, and each managed Session's live state. */
function taskHost(runtime: HttpHost): TasksHost {
  return { masterId: runtime.masterId, active: runtime.sessions.active(runtime.masterId), paused: runtime.store.settings().paused,
    maxWorkers: runtime.store.settings().executor.maxWorkers, openTickets: () => runtime.store.tickets.open(),
    live: ticket => runtime.executor.running(ticket), waiting: sessionId => runtime.sessions.waiting(sessionId),
    todos: sessionId => runtime.sessions.todoList(sessionId), tool: sessionId => runtime.sessions.toolNow(sessionId),
    children: () => runtime.sessions.children(), conversation: () => runtime.sessions.conversation(),
    archived: sessionId => runtime.archive.archivedSessionIds().includes(sessionId) }
}

function routes(runtime: HttpHost): Routes {
  const { store } = runtime
  const ticket = (id: string) => { if (!store.tickets.get(id)) throw new RouteError(404, 'Ticket not found'); return id }
  const promptBody = (input: { body: (maxBytes?: number) => Promise<unknown> }) => input.body(4 * runtime.machine.promptMaxChars.get() + 4096)
  // Each batch close's preview by its token: the tickets it showed, the groups they were in, the outcome, and until when it may be
  // confirmed. A confirm takes its token, so it confirms once; what expired is forgotten as the next preview or confirm comes.
  const previews = new Map<string, { outcome: CloseOutcome; buckets: Set<string>; ids: string[]; expires: number }>()
  // Each archive preview by its token, under the same rules: the pages it showed stay in memory — a page with a
  // credential-shaped line is never written anywhere — and until when it may be confirmed.
  const archivePreviews = new Map<string, { plan: ArchivePlan; expires: number }>()
  const livePreviews = () => {
    const now = Date.now()
    for (const table of [previews, archivePreviews]) for (const [token, preview] of table) if (preview.expires <= now) table.delete(token)
    return previews
  }
  const liveArchives = () => { livePreviews(); return archivePreviews }
  // What `ntn` last said, for a moment: the dock asks as a card's menu opens, and `ntn` is not run more often than that. A
  // preview asks anew.
  let reachable: { at: number; answer: Promise<Awaited<ReturnType<typeof archiveStatus>>> } | undefined
  const archiveReachable = (fresh: boolean) => {
    if (fresh || !reachable || Date.now() - reachable.at > ARCHIVE_STATUS_TTL) reachable = { at: Date.now(), answer: archiveStatus(runtime.archive) }
    return reachable.answer
  }
  return {
    'GET state': () => stateView(runtime),
    'GET tasks': async () => ({ ...tasksView(taskHost(runtime)), ...await towerOf(runtime) }),
    // The question reaches the main Session as a relay, which is ordered and retried until delivered. A file it attached first
    // went through `POST uploads`: only a path this Host wrote may be named, so a browser cannot point the main Session at a file
    // of its choosing.
    'POST tasks/:id/ask': async ({ params, body }) => {
      const id = ticket(params.id)
      const { question, files } = z.object({ question: z.string().trim().min(1).max(ASK_MAX),
        files: z.array(z.string().min(1)).max(UPLOAD_PER_MESSAGE).optional() }).parse(await body(UPLOAD_BODY))
      // A message with no file never looks at the state directory: only a path that was handed on is checked.
      const names = files === undefined || files.length === 0 ? [] : uploadedOnly(runtime.machine.stateDir, files)
      runtime.sessions.ask(`ask:${id}:${Date.now()}`, withFiles(operatorQuestion(id, store.tickets.get(id)!.title, question), names), question, names)
      return { delivered: 'queued' }
    },
    // No ticket behind it: the operator is stating something, and the main Session decides what to open.
    'POST session/say': async ({ body }) => {
      const { text, files } = z.object({ text: z.string().trim().min(1).max(ASK_MAX),
        files: z.array(z.string().min(1)).max(UPLOAD_PER_MESSAGE).optional() }).parse(await body(UPLOAD_BODY))
      // A message with no file never looks at the state directory: only a path that was handed on is checked.
      const names = files === undefined || files.length === 0 ? [] : uploadedOnly(runtime.machine.stateDir, files)
      runtime.sessions.say(`say:${Date.now()}`, withFiles(text, names), text, names)
      return { delivered: 'queued' }
    },
    // The bytes arrive as base64 JSON: a body large enough for one capped file, refused beyond that by `readBody`.
    'POST uploads': async ({ body }) => {
      const { name, data } = z.object({ name: z.string().min(1).max(256), data: z.string().min(1) }).parse(await body(UPLOAD_BODY))
      return saveUpload(runtime.machine.stateDir, { name, data })
    },
    'GET overview': () => overview(views(runtime), runtime.health, policyVersion(store.settings()),
      executorLoad(store, runtime.executor.activeCount()), runtime.setupProblem ?? runtime.feishuProblem),
    'GET search': ({ query }) => search(views(runtime), query.q ?? '', runtime.sourceLinks),
    'GET sources': () => sourcesStatus(views(runtime), runtime.health, setupState(runtime)),
    'GET settings': () => settingsView(store, runtime.sources, runtime.health, setupState(runtime), runtime.machine.stateDir),
    'POST sources/:id/labels': ({ params }) => runtime.settings.refreshLabels(params.id),
    'GET threads': ({ query }) => {
      const { filter, offset, limit } = ThreadsQuery.parse(query)
      return threadList(views(runtime), filter, offset, limit)
    },
    'GET threads/:key': ({ params, query }) => {
      const { limit, before, around } = ThreadQuery.parse(query)
      const detail = threadDetail(views(runtime), params.key, before, limit, around)
      if (!detail) throw new RouteError(404, 'Thread not found')
      return detail
    },
    'POST threads/:key/unsubscribe': async ({ params }) => {
      const removed = runtime.engine.unsubscribe(params.key)
      return { removed, thread: params.key, context_delivery: await runtime.sessions.delivery(`subscription:${params.key}`) }
    },
    'POST triggers/:id/requeue': ({ params }) => {
      const queued = runtime.engine.reevaluate(params.id)
      runtime.requestPass()
      return { queued }
    },
    'GET decisions': ({ query }) => {
      const { kind, window, offset, limit } = DecisionsQuery.parse(query)
      const since = window ? new Date(Date.now() - 86_400_000).toISOString() : ''
      return decisionList(views(runtime), kind.split(',').filter(Boolean), offset, limit, since)
    },
    'POST decisions/:id/dismiss': ({ params }) => { runtime.engine.dismiss(params.id); return { dismissed: true } },
    'GET tickets': ({ query }) => {
      const { state, offset, limit } = TicketsQuery.parse(query)
      return ticketList(views(runtime), state, offset, limit)
    },
    'GET tickets/:id': ({ params }) => ticketPage(runtime, params.id),
    'POST tickets/:id/retry': ({ params }) => { const id = ticket(params.id); runtime.engine.retryTicket(id); return { retried: true } },
    'POST tickets/:id/stop': ({ params }) => { const id = ticket(params.id); runtime.engine.stopTicket(id); return { stopped: true } },
    'POST tickets/:id/dismiss': ({ params }) => { const id = ticket(params.id); runtime.engine.dismissTicket(id); return { dismissed: true } },
    // One ticket, closed as a person says it ended; the record stays. The count is read first because the end clears it. A ticket
    // that ended already is left as it ended, and the answer says so rather than repeating what was asked.
    'POST tickets/close': async ({ body }) => {
      const request = CloseBody.parse(await body())
      const id = ticket(request.ticket_id)
      const before = store.tickets.get(id)!
      const open = liveTicket(before)
      const unreadDropped = open ? before.undelivered.length : 0
      const ended = runtime.engine.closeTicket(id, request.outcome, request.reason)
      if (open) runtime.requestPass()
      return { closed: open, outcome: ended.ended?.outcome ?? request.outcome, unreadDropped }
    },
    // The first step of a batch: say what it would do, and hold that list under a token. Nothing ends here.
    'POST tickets/close/preview': async ({ body }) => {
      const { buckets } = ClosePreviewBody.parse(await body())
      const refused = buckets.filter(bucket => !(bucket in BATCH_OUTCOME))
      if (refused.length) throw new RouteError(400, `The ${refused.join(', ')} group${refused.length > 1 ? 's are' : ' is'} not closed in bulk: each of its tickets takes a person's own judgement. Close them one at a time with POST tickets/close.`)
      const taken = [...new Set(buckets)] as BatchBucket[]
      const outcome = BATCH_OUTCOME[taken[0]!]
      if (taken.some(bucket => BATCH_OUTCOME[bucket] !== outcome)) {
        throw new RouteError(400, 'Close each group on its own: review ends as completed, and queued and idle end as dropped.')
      }
      const preview = batchCloseView(taskHost(runtime), taken)
      const token = randomBytes(16).toString('hex')
      livePreviews().set(token, { outcome, buckets: new Set(taken), ids: preview.tickets.map(item => item.id), expires: Date.now() + CLOSE_PREVIEW_TTL })
      return { token, ...preview }
    },
    // The second step: the token names the list, and only that list closes. A ticket of it that ended or left its group since the
    // preview is left alone and named, since the person confirmed what the preview showed, not what the list turned into.
    'POST tickets/close/confirm': async ({ body }) => {
      const { token } = CloseConfirmBody.parse(await body())
      const preview = livePreviews().get(token)
      // Unknown, expired, or confirmed already read the same: once a token is spent it is nobody's.
      if (!preview) throw new RouteError(400, 'This preview expired or was confirmed already. Preview the group again.')
      livePreviews().delete(token)
      const now = new Map(tasksView(taskHost(runtime)).tasks.map(task => [task.id, task.bucket]))
      const result: CloseBatchResult = { outcome: preview.outcome, closed: [], skipped: [], unreadDropped: 0 }
      for (const id of preview.ids) {
        const bucket = now.get(id)
        if (!bucket) result.skipped.push({ id, reason: 'ended' })
        else if (!preview.buckets.has(bucket)) result.skipped.push({ id, reason: 'moved' })
        else {
          result.unreadDropped += store.tickets.get(id)!.undelivered.length
          runtime.engine.closeTicket(id, preview.outcome)
          result.closed.push(id)
        }
      }
      if (result.closed.length) runtime.requestPass()
      return result
    },
    'GET archive/status': () => archiveReachable(false),
    // The first step of an archive: render each ticket's worker Session, scan it here, and hold the pages under a token. Nothing
    // is written and nothing leaves the machine. The main Session is never a target, nor anything that is not a ticket's worker.
    'POST tickets/archive/preview': async ({ body }) => {
      const { ticketIds } = ArchivePreviewBody.parse(await body())
      for (const id of ticketIds) archiveTarget(id, runtime.masterId)
      const tickets = [...new Set(ticketIds)].map(id => store.tickets.get(ticket(id))!)
      const status = await archiveReachable(true)
      if (!status.available) throw new UserError('archiveUnavailable', { problem: status.problem })
      const planned = tickets.map(item => planTicket(runtime.archive, item, runtime.executor.running(item), new Date()))
      const shown = planned.map(item => item.view)
      // A credential-shaped line is where it stops: the person sees which lines, and gets nothing to confirm. There is no
      // "send anyway", and no other way out.
      if (shown.some(item => item.warnings.some(warning => warning.kind === 'secret'))) return { state: 'blocked', tickets: shown }
      const token = randomBytes(16).toString('hex')
      liveArchives().set(token, { plan: { tickets: planned.map(item => item.plan) }, expires: Date.now() + ARCHIVE_PREVIEW_MS })
      return { state: 'ready', token, expires: Date.now() + ARCHIVE_PREVIEW_MS, tickets: shown }
    },
    // The second step: the token names the pages that were shown, and only those are pushed. A ticket whose worker came to run
    // or to report again since is left alone and named, since the person confirmed what stood still, not what it turned into.
    'POST tickets/archive/confirm': async ({ body }) => {
      const { token } = ArchiveConfirmBody.parse(await body())
      const preview = liveArchives().get(token)
      if (!preview) throw new UserError('archivePreviewExpired')
      archivePreviews.delete(token)
      return confirmArchive(runtime.archive, preview.plan, () => new Date(), (id, archived) => {
        const current = store.tickets.get(id)
        if (current) store.tickets.save({ ...current, archived, updatedAt: archived.at })
      }, id => {
        const current = store.tickets.get(id)
        if (!current) return 'gone'
        const refusal = archiveRefusal(current, runtime.executor.running(current))
        return refusal === undefined ? undefined : refusal === 'live' ? 'running' : 'unsettled'
      })
    },
    // A person changes their mind: the worker Session is back in the lists, and what was archived moves to the ticket's history.
    'POST tickets/unarchive': async ({ body }) => {
      const { ticket_id } = UnarchiveBody.parse(await body())
      const sessionId = archiveTarget(ticket_id, runtime.masterId)
      const current = store.tickets.get(ticket_id)
      if (!current) throw new RouteError(404, 'Ticket not found')
      if (!current.archived && !runtime.archive.archivedSessionIds().includes(sessionId)) throw new UserError('archiveNotArchived', { ticket: ticket_id })
      store.tickets.save(await unarchiveTicket(runtime.archive, current, new Date()))
      return { ticket_id, restored: true }
    },
    'POST executor/pause': async ({ body }) => runtime.settings.pause(z.object({ paused: z.boolean() }).parse(await body()).paused, 'panel'),
    'PUT settings/:block': async ({ params, body }) => {
      const block = SettingsBlockSchema.parse(params.block)
      const known = !block.startsWith('source:') || runtime.sources.instances().some(instance => `source:${instance.id}` === block)
      if (!known) throw new RouteError(404, 'Source not found')
      const request = SaveRequest.parse(await body())
      return runtime.settings.save(block, request.value, request.revision, 'panel')
    },
    'GET policy/history': () => policyHistory(store, runtime.sources, policyVersion(store.settings())),
    'POST policy-sync/:id': async ({ params }) => ({ policy: await runtime.settings.sync(params.id) }),
    'POST setup/check': () => { runtime.checkSetup(); return { restarting: true } },
    'GET models': () => runtime.models(),
    'GET prompts': ({ query }) => { const { revision, offset } = PromptsQuery.parse(query); return promptsView(runtime, revision, offset) },
    'PUT prompts': async input => {
      const request = z.object({ config: z.unknown(), baseRevision: z.number().int().nonnegative() }).parse(await promptBody(input))
      return savePrompts(runtime, request.config, request.baseRevision, 'panel')
    },
    'POST prompts/preview': async input => runtime.prompts.preview(await promptBody(input)),
  }
}
function decoded(segment: string): string {
  try { return decodeURIComponent(segment) } catch { throw new RouteError(400, 'A path segment has a malformed escape') }
}
function match(table: Routes, method: string, segments: string[]) {
  for (const [route, run] of Object.entries(table)) {
    const [verb, path] = route.split(' ') as [string, string]
    const pattern = path.split('/')
    const fits = pattern.length === segments.length && pattern.every((part, index) => part.startsWith(':') || part === segments[index])
    if (verb !== method || !fits) continue
    const params: Record<string, string> = {}
    pattern.forEach((part, index) => { if (part.startsWith(':')) params[part.slice(1)] = decoded(segments[index]!) })
    return { run: run as (input: Input<keyof Api>) => unknown, params }
  }
  return undefined
}
/** How many files one message may carry; a browser that sends more is refused rather than silently cut. */
export const UPLOAD_PER_MESSAGE = 8
/**
 * The body room one upload gets: the file cap in base64 (four bytes per three, plus padding) and the JSON around it. `readBody`
 * refuses past this before a byte is written.
 */
export const UPLOAD_BODY = Math.ceil(UPLOAD_MAX * 4 / 3) + 64 * 1024

/** The operator's message with the files they attached named after it, or the message alone when there are none. */
export const withFiles = (text: string, paths: readonly string[]): string => {
  const note = filesNote(paths)
  return note === '' ? text : `${text}\n\n${note}`
}

export function registerHttp(ctx: Context, runtime: HttpHost): () => void {
  if (ctx.webServer.host !== '127.0.0.1') throw new Error('Orchestrator management requires a loopback Web server')
  const table = routes(runtime)
  const disposers = [
    ctx.webServer.register({ kind: 'prefix', path: '/orchestrator', handler: async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://localhost')
      if (!url.pathname.startsWith('/orchestrator/api/')) { res.writeHead(404); res.end(); return }
      if (!sameOrigin(req, ctx.webServer.port)) { json(res, 403, { error: 'Same-origin management request required' }); return }
      try {
        await runtime.ready
        const route = match(table, req.method ?? 'GET', url.pathname.slice('/orchestrator/api/'.length).split('/'))
        if (!route) throw new RouteError(404, 'Unknown operation')
        const query = Object.fromEntries(url.searchParams)
        json(res, 200, await route.run({ params: route.params as never, query, body: maxBytes => readBody(req, maxBytes) }))
      } catch (error) { json(res, ...failure(error)) }
    } })]
  return () => { for (const dispose of disposers) dispose() }
}
