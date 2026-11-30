/** Lifecycle, prompt/tool/skill decoration, message delivery, and budget retry tracking for orchestrator and worker DSH sessions. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { MessageId } from '@deepseek-ai/dsh-llm'
import { scopeOf, scopeParentOf } from '@deepseek-ai/dsh-scope'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { dirname } from 'node:path'
import { z } from 'zod'
import { key, liveTicket, type Ticket } from '../core/index.ts'
import { WORKER_PREFIX, mandateInstructions, ticketOfSession } from '../executor/dsh.ts'
import { restoredTicket } from './archive.ts'
import type { HealthEntry } from '../infra/health.ts'
import { AgentDelivery, messageId } from './delivery.ts'
import type { Effects } from './effects.ts'
import type { Variable } from './execution-environment.ts'
import { RetryHealth } from './retry-health.ts'
import { initializeRoleModel } from './role-models.ts'
import { bundledSkills } from './skill-files.ts'
import { SKILL_PREFIX, type PromptVersion, type Prompts } from './prompts.ts'
import type { Store } from './store.ts'
import { KV } from '../kv.ts'
import type { RegisterTool, Tool } from './tools/tool.ts'
import type { ChildSession } from './views/tasks.ts'

/**
 * The mode a relay takes. `steer` reaches the turn that is running; it is not a wake-up call, so a message relayed to an idle
 * Session would wait for a turn that never starts. `queue` is the follow-up that starts one.
 */
const relayMode = (running: boolean): 'steer' | 'queue' => running ? 'steer' : 'queue'

/** Host dependencies used by `Sessions`. */
export interface SessionsHost {
  /** DSH Cordis context: sessions, agents, persistence, and their events. */
  readonly context: Context
  readonly store: Pick<Store, 'tickets' | 'settings' | 'get' | 'set' | 'keys'>
  readonly prompts: Pick<Prompts, 'current' | 'version' | 'compose' | 'skills'>
  readonly effects: Pick<Effects, 'enqueue' | 'handle' | 'idle' | 'pending'>
  /** The `models` health entry, which reports managed sessions waiting on a model-budget retry. */
  readonly health: HealthEntry
  readonly masterId: string
  readonly lifetime: AbortSignal
  closing(): boolean
  /** Execution environment variables for `ticket`, rendered into its worker's system prompt. */
  environment(ticket: Ticket): Variable[]
  /** Tools to register on the main Session (`ticket === undefined`) or on `ticket`'s worker Session. */
  tools(agent: Agent, ticket?: Ticket): Tool[]
}

/**
 * What Sessions registered for an agent it decorated: the releases of its prompt section, tools and skill scope, the scope
 * its skills are registered in, and the skills of one prompt revision; for a worker's subagent, only its tool limits.
 */
interface SessionBinding { disposers: (() => void)[]; scope?: Context; skills?: { revision: number; dispose: () => void }; subagent?: true }

/** A Session's todo list as it last wrote it: how many items are done, how many there are, and the one in hand. */
export interface Todos { done: number; total: number; current: string }
/** Reads the list of one `todo/write` event; a list that is not an array is not a todo list. */
export function todosOf(data: unknown): Todos | undefined {
  const list = (data as { todos?: unknown } | null | undefined)?.todos
  if (!Array.isArray(list)) return undefined
  const items = list.filter((item): item is { content?: unknown; status?: unknown } => typeof item === 'object' && item !== null)
  const inHand = items.find(item => item.status === 'in_progress')
  return { done: items.filter(item => item.status === 'completed').length, total: items.length,
    current: typeof inHand?.content === 'string' ? inHand.content : '' }
}
/** One entry of the main Session's conversation as the task canvas shows it: a question the operator asked, or the reply that ended a turn. */
export interface Exchange { at: string; role: 'operator' | 'orchestrator'; text: string; /** The files the operator attached, by absolute path. */ files?: string[] }
/** How many of the main Session's latest exchanges the task canvas keeps. */
export const EXCHANGES = 12
/**
 * The text of the assistant message that ended a turn: it says something and calls no tool. A step that calls tools says
 * nothing here, whatever text it carries, because its turn goes on.
 */
export function replyText(event: { type?: string; data?: unknown }): string | undefined {
  if (event.type !== 'assistant/message') return undefined
  const content = (event.data as { message?: { content?: unknown } } | null | undefined)?.message?.content
  if (!Array.isArray(content)) return undefined
  const blocks = content.filter((block): block is { type?: unknown; text?: unknown } => typeof block === 'object' && block !== null)
  if (blocks.some(block => block.type === 'tool-call')) return undefined
  const text = blocks.filter(block => block.type === 'text' && typeof block.text === 'string').map(block => block.text as string)
    .join('\n\n').trim()
  return text || undefined
}

/** The agent presets Executor Sessions and the main Session are created with, which the bundle's patch defines. */
export const WORKER_PRESET = 'dsh-superagent-worker', ROUTER_PRESET = 'dsh-superagent-router'
declare module '@deepseek-ai/cordis' {
  interface Events {
    /** DSH's agent preset registry selected `agentPreset` for a Session. */
    'agent-preset/selected'(sessionId: string, agentPreset: string): void
  }
}
/**
 * The DSH tools an Executor Session works with: files, search, the shell and its jobs, the web, skills, its todo list and
 * subagents. It gets no other tool the profile has, whenever it was registered: none that asks or shows a person something,
 * changes the profile, schedules work or starts goals outside the worker slots, the pause and a person's hold, starts or
 * messages other Sessions, or edits documents.
 */
/**
 * The tower protocol's tools. A worker runs in a workspace of its own, and tower mode is a main agent's mode there, so the
 * worker may orchestrate inside it — the names are allowed here and only the ones the Host registers ever exist.
 */
const TOWER_TOOLS = ['tower_activate', 'tower_init', 'tower_plan', 'tower_mission', 'tower_spawn', 'tower_send',
  'tower_status', 'tower_inbox', 'tower_finding', 'tower_review', 'tower_merge', 'tower_rebase', 'tower_teardown',
  'tower_complete'] as const
const WORK_TOOLS = ['read', 'write', 'edit', 'read_image', 'glob', 'grep', 'bash', 'pwsh', 'job_output', 'job_list', 'job_kill', 'web_search',
  'web_fetch', 'skill', 'todo_write', 'subagent', 'list_subagent_models', 'send_message', 'list_agents', 'interrupt_agent']
/** The tools without which an executor cannot do its work at all: a restriction that names none of them is not applied. */
const CORE_TOOLS = ['read', 'write', 'edit', 'bash', 'grep']
/** What a worker Session may call: the work tools, plus the tower protocol when this Host offers it. */
const WORK_ALLOWED: readonly string[] = [...WORK_TOOLS, ...TOWER_TOOLS]
/** The Host's tool that puts a question to the operator and waits; a Session inside a call of it waits for an answer. */
const ASK_USER_QUESTION = 'ask_user_question'
/** What the main Session is told when it would wait: what it waits for comes to it, and a waiting step holds back the next. */
const NO_WAIT = 'Reports, follow_up notices, new candidates and a background job\'s end with its output arrive by themselves as messages; '
  + 'end the turn instead of waiting for them.'
/** What the main Session is told when it would wait on an agent of its own: that agent's message arrives by itself too. */
const NO_WAIT_AGENT = 'A teammate or subagent reports by itself as a message; end the turn instead of waiting for it.'
/**
 * Tools that hold the turn until other agents finish. A profile can register them in the Session's own scope, which
 * `tools.restrict` does not cover (it only filters inherited globals), so the guard refuses them by name for the main Session.
 */
const WAITING_TOOLS: ReadonlySet<string> = new Set(['wait_agent', 'subagent', 'subagent_fork', 'ralph', 'workflow'])
/** What a main Session under `standard` is told when its command would wait the shell's default. */
const DEFAULT_WAIT = 'This shell waits up to 60 seconds by default: pass timeoutMs of at most 30000, or run_in_background, '
  + 'as a waiting step holds back new candidates.'
/** `sleep` at a command position: the start, after ; & | ( { ! ` or a newline, or after a keyword or a command that runs it. */
const SLEEP = /(?:^|[;&|({!`\n]|\b(?:do|then|else|elif|if|while|until|time|exec|nohup|command|env)\s)\s*(?:\S*\/)?sleep\b/
/**
 * The main Session's guard: it refuses a bash command that runs sleep or asks to hold the step longer than 30 seconds, and a
 * job wait longer than 5 seconds. Under `standard`, as a main Session created before the router preset runs, the shell holds
 * a command 60 seconds and a job wait lasts 30 seconds by default, so a command needs a timeout or the background, and a
 * job wait its timeout; the router preset ends both after 5 seconds.
 */
function noWait({ name, arguments: input }: { name: string; arguments: unknown }, routed: () => boolean): string | undefined {
  if (WAITING_TOOLS.has(name)) return NO_WAIT_AGENT
  const args = (input ?? {}) as { command?: unknown; timeoutMs?: unknown; run_in_background?: unknown; wait?: unknown; timeout_ms?: unknown }
  if (name === 'bash') {
    const sleeps = typeof args.command === 'string' && SLEEP.test(args.command)
    if (sleeps || typeof args.timeoutMs === 'number' && args.timeoutMs > 30_000) return NO_WAIT
    if (args.timeoutMs === undefined && args.run_in_background !== true && !routed()) return DEFAULT_WAIT
  }
  if (name === 'job_output' && args.wait === true && (typeof args.timeout_ms === 'number' ? args.timeout_ms > 5_000 : !routed())) return NO_WAIT
  return undefined
}

/**
 * Creates and decorates orchestrator and worker DSH `Agent` sessions with role models, system prompt sections from `Prompts`, runtime skills, and restricted tool sets.
 * `Runtime`, `DshExecutor`, `MasterAssessor`, `Settings`, and management routes/tools use it to ensure sessions, deliver deduplicated messages via `AgentDelivery`, and process ordered `relay` and `notice` effects.
 * Feeds session events into `RetryHealth` to report model budget waits on the `models` `HealthEntry`, and durably records which prompt revisions each session has worked under in `Store` (`KV.sessions.prompts`) to authorize prompt version reads.
 */
export class Sessions {
  private readonly agentDelivery: AgentDelivery
  /** Decorated agents mapped to their registered disposers and skill scope until the agent is disposed or `Sessions.dispose()` runs. */
  private readonly bindings = new Map<Agent, SessionBinding>()
  private readonly retryHealth = new RetryHealth()
  /** Each managed Session's last todo list: a derived cache of its `todo/write` events, empty after a restart until the next write. */
  private readonly todos = new Map<string, Todos>()
  /** The main Session's latest exchanges, oldest first: a derived cache of its log that this process holds (docs/007). */
  private readonly exchanges: Exchange[] = []
  /**
   * The tool each Session runs at this moment, with the moment it started: what a task view shows while a worker works, which
   * a todo list or a report can only say after the fact.
   */
  private readonly runningTools = new Map<string, { name: string; since: string; calls: number }>()
  /**
   * The approvals each loaded Session asked for that nobody has decided, by request id: an `approval/asked` of its log whose
   * `approval/decided` has not followed. A derived cache like the todo lists, empty after a restart until the next ask.
   */
  private readonly approvals = new Map<string, Set<string>>()
  /** Every Session this plugin has decorated, which is how it knows the main Session's children without a service lookup. */
  private readonly known = new Set<Agent>()
  private readonly ctx: Context
  /** Registers ordered `relay` and `notice` effect handlers that deliver to the main Session. */
  constructor(private readonly host: SessionsHost) {
    this.ctx = host.context
    this.agentDelivery = new AgentDelivery(host.context)
    // Deliver relays and notices to the main Session in the order they were queued.
    host.effects.handle('relay', ({ text }, requestId) =>
      this.prompt(host.masterId, requestId, text, relayMode(this.active(host.masterId))), { ordered: true })
    host.effects.handle('notice', ({ value, summary }, name) => this.inject(name, value, summary), { ordered: true })
  }
  /** Subscribes to host agent and session events so newly created sessions are decorated and model-budget retries are reflected in health. Call once at startup. */
  install(): void {
    const ctx = this.ctx
    ctx.on('agent/disposed', ({ agent }) => {
      this.release(agent); this.known.delete(agent)
      this.retryHealth.clear(agent.id); this.todos.delete(agent.id); this.runningTools.delete(agent.id); this.approvals.delete(agent.id)
      this.updateModelHealth()
    })
    ctx.on('session/event', (session, event) => {
      const agent = ctx.agents.get(session.id)
      if (!agent) return
      const written = event as { type?: string; time?: number; data?: { name?: unknown; id?: unknown } | unknown }
      this.observeTool(agent.id, written)
      this.observeApproval(agent.id, written)
      const binding = agent.session === session ? this.bindings.get(agent) : undefined
      if (!binding || binding.subagent) return
      this.retryHealth.observe(agent.id, event)
      if (written.type === 'todo/write') {
        const list = todosOf(written.data)
        if (list) this.todos.set(agent.id, list); else this.todos.delete(agent.id)
      }
      if (agent.id === this.host.masterId) {
        const reply = replyText(written)
        if (reply) this.record({ at: new Date().toISOString(), role: 'orchestrator', text: reply })
      }
      this.updateModelHealth()
    })
    ctx.on('agent/created', async ({ agent }) => { await this.decorate(agent); return undefined })
    // Opening a Session in DSH's Web UI before its first turn may select the default preset for it: select ours again. After
    // its first turn DSH refuses any selection, which leaves it as it is.
    ctx.inject(['agentPresets'], child => {
      child.on('agent-preset/selected', (sessionId, preset) => {
        const ticketId = ticketOfSession(sessionId), agent = ctx.agents.get(sessionId as SessionId)
        const ours = sessionId === this.host.masterId ? ROUTER_PRESET : ticketId && this.host.store.tickets.get(ticketId) ? WORKER_PRESET : undefined
        if (!ours || preset === ours || !agent) return
        const presets = child.get('agentPresets') as { select(agent: Agent, preset: string): Promise<string> }
        presets.select(agent, ours).catch(() => {})
      })
    })
    ctx.on('agent/status', ({ agent, status }) => {
      if (status === 'idle' && !this.host.closing()) { this.retryHealth.clear(agent.id); this.updateModelHealth() }
    })
  }
  /** Resolves or creates session `id` in workspace `cwd`, initializes its role model, decorates it with prompts/skills/tools, sets `danger-full-access` permissions, and renames it to `title`. */
  async ensure(id: string, cwd: string, title: string, role: 'orchestrator' | 'worker'): Promise<Agent> {
    const ctx = this.ctx
    let result = await ctx.sessionController.resolveAgent(id as SessionId)
    if ('error' in result && result.error.code === 'session/not-found') {
      const workspace = await ctx.workspaceRegistry.create(cwd)
      // A Session keeps the preset it was created with, one of the bundle's own (cordis.patch.yml).
      await ctx.sessionController.create({ sessionId: id as SessionId, workspaceId: workspace.id,
        agentPreset: role === 'worker' ? WORKER_PRESET : ROUTER_PRESET })
      result = await ctx.sessionController.resolveAgent(id as SessionId)
    }
    if ('error' in result) throw result.error
    await this.restore(id, role)
    const settings = this.host.store.settings()
    await initializeRoleModel(ctx, result.agent, role === 'orchestrator' ? settings.eval.model : settings.executor.model)
    await this.decorate(result.agent)
    ctx.permissionPresets.set(result.agent.session, 'danger-full-access')
    await ctx.sessionController.rename({ sessionId: id as SessionId, title })
    return result.agent
  }
  /**
   * Brings a worker Session back before it is used again. DSH keeps an archived Session, and its subagents, from running a step
   * until it is restored, so a worker whose Session was archived — by the dock, with its pages in Notion — and then woken by a new
   * Input or a retry would end every turn blocked, and stay hidden. The host's archive set decides, not the ticket's record: a
   * Session archived from anywhere is restored, and the ticket's `archived` moves to its `restored`, so the pages in Notion are not
   * forgotten. The main Session is left as a person put it, and said of in the log.
   */
  private async restore(sessionId: string, role: 'orchestrator' | 'worker'): Promise<void> {
    const registry = this.ctx.workspaceRegistry
    if (!registry.archivedSessionIds.some(id => String(id) === sessionId)) return
    if (role !== 'worker' || !sessionId.startsWith(WORKER_PREFIX)) {
      this.ctx.logger.warn('dsh-superagent: Session %s is archived and is left so; DSH blocks its steps until a person restores it', sessionId)
      return
    }
    await registry.unarchiveSession(sessionId as SessionId)
    const ticketId = ticketOfSession(sessionId), ticket = ticketId ? this.host.store.tickets.get(ticketId) : undefined
    if (ticket?.archived) this.host.store.tickets.save(restoredTicket(ticket, new Date()))
  }
  /** Returns whether `sessionId` already holds the message delivered under `requestId`, or `false` if the session does not exist. */
  async holds(sessionId: string, requestId: string): Promise<boolean> {
    const result = await this.ctx.sessionController.resolveAgent(sessionId as SessionId)
    return !('error' in result) && await this.agentDelivery.holds(result.agent, key(requestId))
  }
  /** Deliver a message once per request id: to the next turn, the current one, or `inject`ed with its label without waking the agent. */
  async prompt(sessionId: string, requestId: string, text: string, mode: 'queue' | 'steer' | { inject: string }, authorize?: () => void,
    accepted?: () => void): Promise<void> {
    const result = await this.ctx.sessionController.resolveAgent(sessionId as SessionId)
    if ('error' in result) throw result.error
    await this.agentDelivery.send(result.agent, key(requestId), text, mode, this.host.lifetime, authorize, accepted)
  }
  /** The id of the message `prompt` delivers under `requestId`, which DSH's inbox events name it by. */
  promptedId(requestId: string): MessageId { return messageId(key(requestId)) }
  /** Enqueues a steering relay to the main Session; relays are durable and retried by `Effects` until delivered, at most once per `requestId`. */
  relay(requestId: string, text: string): void { this.host.effects.enqueue('relay', requestId, { text }) }
  /** Enqueues a durable background notice for injection into the main Session; a new notice with the same `name` replaces a still-waiting notice of that `name`. */
  notify(name: string, value: Record<string, unknown>, summary: string): void { this.host.effects.enqueue('notice', name, { value, summary }) }
  /** Waits for currently runnable `notice` effects to settle and returns `'injected'` if notice `name` has reached the main Session or `'pending'` if it is still queued. */
  async delivery(name: string): Promise<'injected' | 'pending'> {
    await this.host.effects.idle('notice')
    return this.host.effects.pending('notice', name) ? 'pending' : 'injected'
  }
  /** Injects a notice into the main Session without waking it; no-op if the main Session does not exist yet. */
  private async inject(name: string, value: Record<string, unknown>, summary: string): Promise<void> {
    const resolved = await this.ctx.sessionController.resolveAgent(this.host.masterId as SessionId)
    if ('error' in resolved) return
    // Deduplicate by notice name and payload hash so retries are idempotent while updated payloads still deliver.
    const text = JSON.stringify(value)
    await this.agentDelivery.send(resolved.agent, `notice:${name}:${key(text)}`, text, { inject: summary }, this.host.lifetime)
  }
  /** Returns the current prompt revision, the active prompt revision of each loaded Session, and whether the main Session still has a pending `'prompts'` notice. */
  status() {
    const { store, prompts, effects } = this.host
    const sessions = store.keys(KV.sessions.prompts).flatMap(name => {
      const sessionId = name.slice(KV.sessions.prompts.prefix.length), revision = store.get(name)?.at(-1)
      return this.ctx.agents.get(sessionId as SessionId) && revision !== undefined ? [{ sessionId, revision }] : []
    })
    return { revision: prompts.current().revision, sessions, notificationPending: effects.pending('notice', 'prompts') }
  }
  /** Returns the prompt version a Session runs under (the one bound on its latest model request, or the current version). */
  promptVersion(sessionId: string): PromptVersion {
    const revision = this.host.store.get(KV.sessions.prompts(sessionId))?.at(-1)
    return revision === undefined ? this.host.prompts.current() : this.host.prompts.version(revision)
  }
  /** Whether a Session is authorized to read `revision` (its active revision or any revision it previously ran under). */
  mayRead(sessionId: string, revision: number): boolean {
    return revision === this.promptVersion(sessionId).revision || (this.host.store.get(KV.sessions.prompts(sessionId)) ?? []).includes(revision)
  }
  /** Returns a tool registrar for `agent` that renders tool output as JSON text and attaches `output.image` as an image when present. */
  private registerTool(agent: Agent, binding: SessionBinding): RegisterTool {
    return (name, description, schema, execute) => {
      binding.disposers.push(agent.ctx.tools.register({ name, description, parameters: z.toJSONSchema(schema),
        output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => {
          const text = { type: 'text' as const, text: JSON.stringify(value) }
          const image = value && typeof value === 'object' && 'image' in value ? (value as { image: never }).image : undefined
          return image ? [text, { type: 'image' as const, attachment: image }] : [text]
        } },
        execute: (args, execution) => execute(schema.parse(args), execution.signal) }))
    }
  }
  /** Returns `sessionId`'s active model-budget retry state (`{ model_retry }`) for status listings, or `{}` when not waiting on one. */
  modelRetry(sessionId: string | undefined) {
    const retry = sessionId ? this.retryHealth.get(sessionId) : undefined
    return retry ? { model_retry: retry } : {}
  }
  /** The todo list a managed Session last wrote, or undefined when it wrote none since this process started. */
  todoList(sessionId: string | undefined): Todos | undefined {
    return sessionId ? this.todos.get(sessionId) : undefined
  }
  /** Keeps the newest `EXCHANGES` exchanges of the main Session's conversation. */
  private record(exchange: Exchange): void {
    this.exchanges.push(exchange)
    if (this.exchanges.length > EXCHANGES) this.exchanges.splice(0, this.exchanges.length - EXCHANGES)
  }
  /**
   * Carries the operator's question about a ticket to the main Session as a relay, which `Effects` orders and retries until
   * delivered at most once under `requestId`, and shows the question in the conversation the task canvas keeps.
   */
  ask(requestId: string, text: string, question: string, files: readonly string[] = []): void {
    this.record({ at: new Date().toISOString(), role: 'operator', text: question, files: [...files] })
    this.relay(requestId, text)
  }
  /**
   * Says something to the main Session with no ticket behind it, as the operator would in that Session's own composer: it is a
   * message like any other, so the main Session decides whether it opens a ticket.
   */
  say(requestId: string, text: string, said: string, files: readonly string[] = []): void {
    this.record({ at: new Date().toISOString(), role: 'operator', text: said, files: [...files] })
    this.relay(requestId, text)
  }
  /** The main Session's latest exchanges, oldest first, as far back as this process remembers. */
  conversation(): readonly Exchange[] { return [...this.exchanges] }
  /** The tool `sessionId` runs now, with the moment it started, or undefined when it runs none. */
  toolNow(sessionId: string): { name: string; since: string } | undefined {
    const running = this.runningTools.get(sessionId)
    return running === undefined ? undefined : { name: running.name, since: running.since }
  }
  /**
   * Whether the Session waits for a person inside its turn: an approval it asked for that nobody decided, a question it is
   * asking now, or one it asked that is still open to an answer. Read from the Session's log and from the Host's
   * `userQuestions` projection, which folds the `ask_user_question` calls (a plan put to review and a permission prompt put
   * as a question are both of them); false for a Session that is not loaded, and for a question on a Host without that
   * projection.
   */
  waiting(sessionId: string): boolean {
    if (this.approvals.has(sessionId) || this.runningTools.get(sessionId)?.name === ASK_USER_QUESTION) return true
    const session = this.ctx.agents.get(sessionId as SessionId)?.session
    if (!session) return false
    try {
      const state = this.projected(session, 'userQuestions') as { questions?: { active?: unknown } } | undefined
      return Array.isArray(state?.questions?.active) && state.questions.active.length > 0
    } catch { return false }
  }
  /**
   * Tracks the tool a Session runs from its log: `tool/call` names it and stamps when, `tool/result` ends one. A step may run
   * several calls at once and a result names no call, so the count is what decides when the Session is doing nothing.
   */
  private observeTool(sessionId: string, event: { type?: string; time?: number; data?: unknown }): void {
    // A step or a turn cannot end with a call still in flight, so either one reconciles a result that never arrived: a Session
    // killed mid-call would otherwise keep claiming a tool it no longer runs.
    if (event.type === 'step/end' || event.type === 'turn/end') { this.runningTools.delete(sessionId); return }
    if (event.type !== 'tool/call' && event.type !== 'tool/result') return
    const running = this.runningTools.get(sessionId)
    if (event.type === 'tool/result') {
      if (running === undefined) return
      if (running.calls <= 1) this.runningTools.delete(sessionId)
      else this.runningTools.set(sessionId, { ...running, calls: running.calls - 1 })
      return
    }
    const name = (event.data as { name?: unknown } | undefined)?.name
    if (typeof name !== 'string') return
    const since = new Date(event.time ?? Date.now()).toISOString()
    this.runningTools.set(sessionId, { name, since, calls: (running?.calls ?? 0) + 1 })
  }
  /**
   * Tracks the approvals a Session waits on from its log: `approval/asked` opens one under its id and `approval/decided`
   * closes that id. A turn cannot end with a question still open — the Host pairs the two inside the turn — so a `turn/end`
   * forgets any the process never saw decided, as a Session killed mid-ask would otherwise keep waiting for good.
   */
  private observeApproval(sessionId: string, event: { type?: string; data?: unknown }): void {
    const id = (event.data as { id?: unknown } | undefined)?.id
    if (event.type === 'turn/end') { this.approvals.delete(sessionId); return }
    if (typeof id !== 'string') return
    if (event.type === 'approval/asked') {
      const open = this.approvals.get(sessionId) ?? new Set<string>()
      open.add(id)
      this.approvals.set(sessionId, open)
    } else if (event.type === 'approval/decided') {
      const open = this.approvals.get(sessionId)
      if (!open) return
      open.delete(id)
      if (!open.size) this.approvals.delete(sessionId)
    }
  }
  /**
   * The Sessions the main Session started for itself — a subagent, a teammate, a tower child — which no ticket owns. Read from
   * the loaded agents, because a child is only worth drawing while it exists; a ticket's executor is not one of them, since a
   * ticket runs its own top-level Session rather than a child of the main one.
   */
  children(): ChildSession[] {
    const sessionOf = (agent: Agent) => agent.session as { header?: { parentSession?: string; title?: string; origin?: string } }
    return [...this.known]
      .filter(agent => sessionOf(agent).header?.parentSession !== undefined)
      .map((agent): ChildSession => {
        const header = sessionOf(agent).header!
        const tool = this.toolNow(agent.id)
        return { id: agent.id, parentId: header.parentSession!, ...header.title ? { title: header.title } : {},
          ...header.origin ? { origin: header.origin } : {}, live: agent.status === 'running',
          ...this.waiting(agent.id) ? { waiting: true } : {}, ...tool === undefined ? {} : { tool }}
      })
      .sort((one, other) => Number(other.live) - Number(one.live) || one.id.localeCompare(other.id))
  }
  /** Whether the Session's turn runs now; false for a Session that is not loaded. */
  active(sessionId: string): boolean { return this.ctx.agents.get(sessionId as SessionId)?.status === 'running' }
  private updateModelHealth(): void {
    const retries = this.retryHealth.list()
    this.host.health.set(retries.length
      ? { state: 'error', detail: retries.slice(0, 5).map(item => `${item.sessionId}: ${item.provider} is over its model budget; retried ${item.attempts} times, waiting since ${item.since}; the model and retry policy are unchanged`).join('; ') + (retries.length > 5 ? `; ${retries.length - 5} more Sessions` : ''), at: retries.at(-1)!.lastAt }
      : { state: 'ready', detail: 'No managed Session is waiting on a model budget retry' })
  }
  private ticketOf(agent: Agent): Ticket | undefined {
    const ticketId = ticketOfSession(agent.id)
    return ticketId === undefined ? undefined : this.host.store.tickets.get(ticketId)
  }
  private async decorate(agent: Agent): Promise<void> {
    // Recorded before the role decides anything, so a child of the main Session is known even when no ticket owns it.
    this.known.add(agent)
    if (this.bindings.has(agent)) return
    const host = this.host
    const master = agent.id === host.masterId
    const ticket = master ? undefined : this.ticketOf(agent)
    if (!master && !ticket) { this.limitSubagent(agent); return }
    const binding: SessionBinding = { disposers: [] }
    this.bindings.set(agent, binding)
    this.retryHealth.restore(agent.id, agent.session.snapshotEvents())
    if (agent.status === 'idle') this.retryHealth.clear(agent.id)
    this.updateModelHealth()
    // Disable variable interpolation so literal ${{ ... }} expressions in team prompts are preserved.
    binding.disposers.push(agent.ctx.systemPrompt.section({ name: 'dsh-superagent-policy', order: 9999, interpolate: false, text: context => {
      const version = this.promptFor(agent, context.signal !== undefined)
      const current = ticket && host.store.tickets.get(ticket.id)
      const composed = host.prompts.compose(version.config, master ? 'orchestrator' : 'worker', current ? host.environment(current) : undefined)
      return `[dsh-superagent prompt revision ${version.revision}]\n${composed}\n${current ? mandateInstructions(current.mandate) : ''}`
    }, ...(master ? { complete: true } : {}) }))
    // A recreated skill scope (e.g. after the skills service restarts) starts empty, so reset `binding.skills` before rebinding.
    const skillScope = agent.ctx.inject(['skills'], scope => {
      binding.scope = scope
      binding.skills = undefined
      this.bindSkills(binding, host.prompts.current())
    })
    binding.disposers.push(() => { skillScope.dispose().catch((error: unknown) => { this.ctx.logger.warn('dsh-superagent could not release a skill scope: %s', String(error)) }) })
    await skillScope
    // Bail out if the agent was disposed while awaiting the skill scope.
    if (this.bindings.get(agent) !== binding) return
    const register = this.registerTool(agent, binding)
    for (const tool of host.tools(agent, ticket)) register(tool.name, tool.description, tool.schema, tool.execute)
    if (master) {
      // `restrict` refuses a name the Session did not inherit, so keep only the tools this profile actually provides —
      // the same filter `workOnly` applies. A profile without a shell of the wanted name (Windows `pwsh`, a preset
      // without `read_image`) would otherwise fail to create the main Session at all.
      const allow = ['skill', process.platform === 'win32' ? 'pwsh' : 'bash', 'read', 'read_image', 'job_output', 'job_list', 'job_kill']
        .filter(name => agent.ctx.tools.get(name, scopeParentOf(agent)))
      binding.disposers.push(agent.ctx.tools.restrict({ allow }),
        agent.ctx.tools.guard(execution => noWait(execution, () => this.routed(agent))))
    } else {
      // An Executor Session keeps the profile's work tools it has, which DSH requires to be known; its own tools are not masked.
      binding.disposers.push(...this.workOnly(agent, ticket!.id))
    }
  }
  /**
   * Whether a Session runs the router preset: as DSH's preset registry last selected it, read through the session projection
   * on a DSH whose registry has no `presetForSession`, else as it was created; `standard`, the safer caps, when unreadable.
   */
  private routed(agent: Agent): boolean {
    try {
      const presets = this.ctx.get('agentPresets') as { presetForSession?: (session: Agent['session']) => string | null } | undefined
      const selected = typeof presets?.presetForSession === 'function' ? presets.presetForSession(agent.session)
        : this.projected(agent.session, 'agentPreset')
      return (selected ?? agent.session.header.agentPreset) === ROUTER_PRESET
    } catch { return false }
  }
  /**
   * A projection the Host folds over a Session's log, read where the Host still offers the reader by key: undefined on a
   * Host without the service or the projection. That reader is marked deprecated in the Host and the domain services offer
   * no other for a Session's open questions, so only what the log cannot say comes from it — a question left answerable
   * after its call returned — and it is no wait at all on a Host without it.
   */
  private projected(session: Agent['session'], key: string): unknown {
    const projections = this.ctx.get('sessionProjections') as { stateOf?: (session: Agent['session'], key: string) => unknown } | undefined
    return projections?.stateOf?.(session, key)
  }
  /**
   * An Executor Session's tools: only the profile's work tools, which DSH requires to be known, and none once its ticket
   * ended. A failed or blocked worker keeps its tools, so a person may continue it in its Session; only automated input waits
   * (see the executor). Read inherited tools through the parent scope, which includes the preset's tools. The global view
   * misses preset tools; the agent's own view also includes local tools such as subagent, which restrict refuses to name.
   */
  private workOnly(agent: Agent, ticketId: string): (() => void)[] {
    const store = this.host.store
    /** Refuses a worker its tools once its ticket ended; the same check serves both the restriction and the fallback guard. */
    const ended = (): string | undefined => {
      const current = store.tickets.get(ticketId)
      return !current || !liveTicket(current) ? 'Ticket ended; new work needs a new authorized ticket' : undefined
    }
    /**
     * The names `restrict` accepts: the tools this Session inherits, which are the ones a restriction can hide. Read from the
     * parent scope first, because a preset's own tools are exempt and naming one is an error; the Session's own view is the
     * second reading, and an empty list from both is not "no restriction" but a lookup that found nothing, which must not be
     * handed over as an empty allow-list: that hides every tool and leaves an executor unable to read, write or run anything.
     */
    const parent = scopeParentOf(agent)
    const candidates = [
      WORK_ALLOWED.filter(name => agent.ctx.tools.get(name, parent) !== undefined),
      WORK_ALLOWED.filter(name => agent.ctx.tools.get(name, agent) !== undefined),
    ]
    /**
     * A restriction may only be handed a list that still leaves the everyday work tools: an allow-list missing them is the
     * symptom of a lookup that read the wrong scope, and applying it would hide the very tools the worker needs. Measured on a
     * live Host: adding the global `tower_*` names made the list non-empty but held none of these, and every executor lost
     * bash, read and write.
     */
    const keepsWorking = (allow: readonly string[]): boolean => CORE_TOOLS.some(name => allow.includes(name))
    const restrictors: (() => void)[] = []
    for (const allow of candidates) {
      if (!keepsWorking(allow)) continue
      try { restrictors.push(agent.ctx.tools.restrict({ allow })); break } catch { /* the next reading may name only inherited tools */ }
    }
    // Whatever no restriction could hide is refused by name when it is called, so an executor works with its prescribed set even
    // where the filter named none.
    const allowed = new Set(WORK_ALLOWED)
    return [...restrictors, agent.ctx.tools.guard(exec => {
      const denied = ended()
      if (denied !== undefined) return denied
      const name = (exec as { name?: string } | undefined)?.name
      return name === undefined || allowed.has(name) ? undefined : `An executor Session works with its ticket's tools only, not "${name}"`
    })]
  }
  /**
   * A subagent of an Executor Session, or of one of its subagents, which runs under DSH's `standard` preset with the worker's
   * permissions, gets the same work tools as the worker, and none once the worker's ticket ended. Any other agent is left as
   * it is.
   */
  private limitSubagent(agent: Agent): void {
    let parent = agent.session.header.parentSession
    // Up the subagents' parents to the worker, which are loaded while their subagents run.
    for (let depth = 0; parent !== undefined && ticketOfSession(parent) === undefined && depth < 8; depth++) {
      parent = this.ctx.agents.get(parent)?.session.header.parentSession
    }
    const ticketId = parent === undefined ? undefined : ticketOfSession(parent)
    if (ticketId === undefined || !this.host.store.tickets.get(ticketId)) return
    this.bindings.set(agent, { disposers: this.workOnly(agent, ticketId), subagent: true })
  }
  /** Register the skills of a prompt version in the agent's skill scope, in place of an earlier version's. */
  private bindSkills(binding: SessionBinding, version: PromptVersion): void {
    const { scope, skills: previous } = binding
    if (!scope || previous?.revision === version.revision) return
    previous?.dispose()
    const disposers: (() => void)[] = []
    for (const [name, content] of this.host.prompts.skills(version.config)) {
      const bundled = name === 'feishu' || name === 'github' ? bundledSkills[name] : undefined
      const body = version.config.skills[name] ?? ''
      const description = bundled?.description ?? (body.replace(/\s+/g, ' ').slice(0, 120) || 'Custom dsh-superagent operational skill.')
      disposers.push(scope.skills.register({ name: `${SKILL_PREFIX}${name}`, description, content, source: 'runtime',
        ...(bundled ? { resourceBase: { kind: 'directory' as const, path: dirname(bundled.path) } } : {}) }))
    }
    binding.skills = { revision: version.revision, dispose: () => { disposers.forEach(dispose => dispose()) } }
  }
  /** Return the current prompt version, updating the agent's skills and recording the revision in Store when bound to a model request. */
  private promptFor(agent: Agent, bind: boolean): PromptVersion {
    const version = this.host.prompts.current()
    if (!bind) return version
    const binding = this.bindings.get(agent)
    if (binding) this.bindSkills(binding, version)
    const { store } = this.host
    const revisions = store.get(KV.sessions.prompts(agent.id)) ?? []
    const bound = [...revisions.filter(revision => revision !== version.revision), version.revision]
    if (revisions.at(-1) !== version.revision) store.set(KV.sessions.prompts(agent.id), bound)
    return version
  }
  /** Releases registrations for `agent` in reverse order (LIFO); disposing its skill scope releases its skills as well. */
  private release(agent: Agent): void {
    const binding = this.bindings.get(agent)
    if (!binding) return
    this.bindings.delete(agent)
    binding.skills?.dispose()
    for (const dispose of binding.disposers.splice(0).reverse()) {
      try { dispose() } catch (error) { this.ctx.logger.warn('dsh-superagent could not release what it registered for a Session: %s', String(error)) }
    }
  }
  /** Releases prompt sections, skills, and tools registered by `Sessions` across all decorated agents. */
  dispose(): void {
    for (const agent of [...this.bindings.keys()]) this.release(agent)
    // The derived caches outlive a release otherwise, and a reload would report Sessions and tools it no longer owns.
    this.known.clear(); this.runningTools.clear()
  }
}
