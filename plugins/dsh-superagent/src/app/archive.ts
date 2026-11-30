/**
 * Archiving a ticket's worker Session to Notion, then hiding it: the dock's way to keep a finished worker's conversation
 * readable without keeping its Session in every list of ongoing ones. The `notion-current-session` skill does the sending. Its
 * script renders nothing and decides nothing: it gates a page on credential-shaped lines (exit 4) and pushes what passes. This
 * module is everything around that script.
 *
 * What it will not do is the point. The Session log is DSH's (`session.v4.jsonl.zstd`) and is read, never written. A preview
 * scans every page here first, with the script's own patterns copied rather than called, so a credential-shaped line stops the
 * archive before a byte leaves the machine — and before the page is written anywhere: there is no "send anyway". At confirm the
 * script's gate is the authority, and its exit 4 ends the whole batch as `failed-gated`. Only a ticket whose every page is up is
 * hidden, through DSH's own archive, and only the worker Session of a ticket is ever touched: never the main Session, never a
 * Session whose worker still writes.
 */
import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'
import { UserError, type Ticket } from '../core/index.ts'
import { WORKER_PREFIX, workerSessionId } from '../executor/dsh.ts'
import { CliError, type Commands } from '../infra/commands.ts'
import { archiveRefusal } from './views/tasks.ts'

/** What the pages call the tool the Session ran in; the skill reads it from the page's first meta line. */
export const TOOL = 'dsh'
/** What an error says, as a line of an answer may quote it. */
const messageOf = (error: unknown): string => error instanceof Error ? error.message : String(error)
/** The skill's limit on one page, in bytes, beyond which its script cuts the end off: the newest conclusions. */
export const PUSH_MAX_BYTES = 240_000
/** What a page is kept under, so that never happens. */
export const PAGE_BYTES = 150_000
/**
 * What one entry of a page may take, in bytes: a person's message, the assistant's reply, a tool call's description and its
 * result. UTF-8 counts, so a Chinese character is three.
 */
export const ENTRY_BYTES = { user: 800, assistant: 550, tool: 70, result: 100 } as const
/** How long a preview may be confirmed after it was shown. */
export const ARCHIVE_PREVIEW_MS = 5 * 60_000
/** The most tickets one archive names, so one confirm stays within what a person read. */
export const ARCHIVE_MAX_TICKETS = 20

/** Where a page waits while the skill's script reads it, and no longer: the `/tmp` the skill names. */
export const PAGE_DIR = '/tmp'
/** What the routes give this module: the two subprocesses it may run, where a Session log and a waiting page live, and DSH's archive. */
export interface ArchiveHost {
  /** Runs the skill's push script and `ntn auth token`; nothing else goes through it. */
  readonly commands: Pick<Commands, 'run'>
  /** Where DSH stores its Session logs, `<DSH home>/sessions`: read only. */
  readonly sessionsRoot: string
  /** Where a page waits while the skill's script reads it, and no longer. */
  readonly tmpDir: string
  /** The `notion-current-session` skill's directory. */
  readonly skillDir: string
  /** Puts a Session into DSH's archive set, as the client's archive does, and takes it out again. */
  archiveSession(sessionId: string): Promise<void>
  unarchiveSession(sessionId: string): Promise<void>
  /** Every Session in DSH's archive set now. */
  archivedSessionIds(): readonly string[]
}

// The skill script's gate, copied from its `session_push.py` (lines 29-40) so a preview can scan here and never runs the script
// to look. Should the script's patterns change, these follow; the script's own gate at confirm stays the authority either way.
// The script is Python, whose `\b` and `\s` know all of Unicode where JavaScript's know ASCII: a key written right after a
// Chinese character (`是sk-…`) is no hit there, so it is none here — the lookarounds and the class below are Python's sets.
const WORD = String.raw`[\p{L}\p{N}_]`
const SPACE = String.raw`[ \t\n\v\f\r\x1c-\x1f\x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]`
const HIGH_PATTERNS: readonly (readonly [string, RegExp])[] = [
  ['openai/deepseek sk-', new RegExp(String.raw`(?<!${WORD})sk-(?:ant-)?[A-Za-z0-9_-]{16,}`, 'u')],
  ['github token', new RegExp(String.raw`(?<!${WORD})(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}(?!${WORD})|(?<!${WORD})github_pat_[A-Za-z0-9_]{40,}`, 'u')],
  ['gitlab token', new RegExp(String.raw`(?<!${WORD})glpat-[A-Za-z0-9_-]{18,}`, 'u')],
  ['slack token', new RegExp(String.raw`(?<!${WORD})xox[baprs]-[A-Za-z0-9-]{10,}`, 'u')],
  ['aws key id', new RegExp(String.raw`(?<!${WORD})(?:AKIA|ASIA)[0-9A-Z]{16}(?!${WORD})`, 'u')],
  ['deploy dpat_', new RegExp(String.raw`(?<!${WORD})dpat_[A-Za-z0-9]{16,}`, 'u')],
  ['jwt', new RegExp(String.raw`(?<!${WORD})eyJ[A-Za-z0-9_-]{15,}\.eyJ[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{10,}`, 'u')],
  ['private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
]
const GENERIC = new RegExp(String.raw`(?<!${WORD})(api[_-]?key|apikey|access[_-]?token|secret|passwd|password|pwd)(?!${WORD})["']?${SPACE}*[:=]${SPACE}*["']([^"'\n]{10,})["']`, 'giu')
/** What a value the generic pattern caught may say and still be an example rather than a credential. */
const PLACEHOLDERS: readonly string[] = ['xxxx', 'your', '<', '${', '{{', 'example', '...', '…', 'redacted', '脱敏', '占位', 'fake', 'xxx']

/** A line the skill's gate would stop a page for: where it is and which rule it matched, never what it matched. */
export interface SecretHit { line: number; name: string; kind: 'high' | 'generic' }

/** The lines of `text` as Python's `str.splitlines()` counts them, since the script reports a hit by its line. */
function linesOf(text: string): string[] {
  const lines: string[] = []
  let start = 0
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index)
    if (code === 13) { if (text.charCodeAt(index + 1) === 10) index++ }
    else if (code !== 10 && code !== 11 && code !== 12 && (code < 28 || code > 30) && code !== 133 && code !== 0x2028 && code !== 0x2029) continue
    lines.push(text.slice(start, index)); start = index + 1
  }
  if (start < text.length) lines.push(text.slice(start))
  return lines
}

/**
 * Scans `text` as the skill's script does, line by line: every high-confidence pattern once per line, then each assignment of a
 * secret-looking name to a quoted value that is no placeholder. The hits name lines and rules only, so they can be shown and
 * logged; what a line holds stays in the page.
 */
export function scanSecrets(text: string): SecretHit[] {
  const hits: SecretHit[] = []
  linesOf(text).forEach((line, index) => {
    for (const [name, pattern] of HIGH_PATTERNS) if (pattern.test(line)) hits.push({ line: index + 1, name, kind: 'high' })
    for (const match of line.matchAll(GENERIC)) {
      const value = match[2]!.toLowerCase()
      if (!PLACEHOLDERS.some(mark => value.includes(mark))) hits.push({ line: index + 1, name: `assignment:${match[1]!.toLowerCase()}`, kind: 'generic' })
    }
  })
  return hits
}

// Addresses and paths a person may not want in a wiki: reported at the preview, never a reason to stop, since the skill gates
// credentials alone.
const INTRANET = /\b(?:10|127)\.\d{1,3}\.\d{1,3}\.\d{1,3}\b|\b172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}\b|\b192\.168\.\d{1,3}\.\d{1,3}\b|\b169\.254\.\d{1,3}\.\d{1,3}\b/g
const ABSOLUTE = /(?<![\w./])\/(?:Users|home|etc|var|usr|opt|private|tmp|root|srv|mnt|data)\/[^\s"'`)<>,，。；]+|~\/[^\s"'`)<>,，。；]*/g
const unique = (text: string, pattern: RegExp): number => new Set(text.match(pattern) ?? []).size

export const bytes = (text: string): number => Buffer.byteLength(text, 'utf8')
/**
 * `text` cut to at most `max` UTF-8 bytes on a character boundary, `…` marking a cut; unchanged when it already fits.
 */
export function clipBytes(text: string, max: number): string {
  if (bytes(text) <= max) return text
  // The mark is three bytes itself; a limit that could not hold it cuts without one.
  const mark = max >= 4 ? '…' : ''
  const room = max - bytes(mark)
  let low = 0, high = text.length
  while (low < high) {
    const middle = Math.ceil((low + high) / 2)
    if (bytes(text.slice(0, middle)) <= room) low = middle; else high = middle - 1
  }
  // A lone high surrogate would be written as a replacement character.
  if (low < text.length && text.charCodeAt(low - 1) >= 0xd800 && text.charCodeAt(low - 1) <= 0xdbff) low--
  return text.slice(0, low) + mark
}
const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim()
const pad = (value: number): string => String(value).padStart(2, '0')
/** A moment in the Host's local time, as the skill writes its archive time and each entry's heading. */
export function stamp(time: number): string {
  const date = new Date(time)
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

export const SESSION_LOG = 'session.v4.jsonl.zstd'
/** Where DSH stores its Session logs: `<DSH home>/sessions`, read and never written. */
export const sessionsRoot = (): string => join(process.env.DSH_HOME?.trim() || join(homedir(), '.dsh'), 'sessions')
/** A Session id as a directory name: never a path, never a dot. */
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

/** One event of a stored Session log: its type, its position, and when DSH wrote it. */
export interface TranscriptEvent { type: string; seq: number; time: number; data: unknown }
/** A Session's stored log, decoded: what its first line says of it and every event after it that parsed. */
export interface Transcript {
  id: string
  /** The directory the Session was created in, as its first line says. */
  cwd?: string
  createdAt?: number
  events: TranscriptEvent[]
  /** The file this was read from. */
  path: string
  /** Lines after the first that did not parse, as the torn last line of a crash does not. */
  unreadable: number
}
/** The log is not one this build can render. */
export class TranscriptError extends Error {}

/**
 * The stored logs DSH keeps of Session `sessionId`, newest first. DSH files a Session under its project's directory, so the
 * directory named as the Session is tells it whatever project it ran in; nothing is read here.
 */
export function findTranscripts(root: string, sessionId: string): string[] {
  if (!SAFE_ID.test(sessionId)) return []
  let projects: string[]
  try { projects = readdirSync(root) } catch { return [] }
  const mtime = (path: string): number => { try { return statSync(path).mtimeMs } catch { return 0 } }
  return projects.flatMap(project => { const path = join(root, project, sessionId, SESSION_LOG); return existsSync(path) ? [path] : [] })
    .sort((one, other) => mtime(other) - mtime(one))
}

function parse(line: string): unknown { try { return JSON.parse(line) } catch { return undefined } }

/** Reads a Session log the way DSH wrote it: a first line that says which Session it is, then one event a line. */
export function readTranscript(path: string): Transcript {
  let text: string
  try { text = zstdDecompressSync(readFileSync(path)).toString('utf8') }
  catch (error) { throw new TranscriptError(`could not decode ${SESSION_LOG}`, { cause: error }) }
  const lines = text.split('\n')
  const header = parse(lines[0] ?? '') as { type?: unknown; version?: unknown; id?: unknown; createdAt?: unknown; cwd?: unknown } | null
  if (!header || header.type !== 'session' || header.version !== 4 || typeof header.id !== 'string' || header.id !== basename(dirname(path))) {
    throw new TranscriptError('the first line does not name this Session')
  }
  const events: TranscriptEvent[] = []
  let unreadable = 0
  for (const line of lines.slice(1)) {
    if (!line) continue
    const event = parse(line) as { type?: unknown; seq?: unknown; time?: unknown; data?: unknown } | null
    if (!event || typeof event.type !== 'string' || !Number.isSafeInteger(event.seq) || typeof event.time !== 'number') { unreadable++; continue }
    events.push(event as TranscriptEvent)
  }
  return { id: header.id, ...typeof header.cwd === 'string' ? { cwd: header.cwd } : {},
    ...typeof header.createdAt === 'number' ? { createdAt: header.createdAt } : {}, events, path, unreadable }
}

/** The text of a message's content, a part a line; a part that is not text is named, not dropped. */
function textOf(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.flatMap(part => {
    const piece = part as { type?: unknown; text?: unknown } | null
    if (piece?.type === 'text' && typeof piece.text === 'string') return [piece.text]
    return typeof piece?.type === 'string' ? [`［${piece.type}］`] : []
  }).join('\n')
}
/** Only the words of a message's content: its text parts, nothing of its reasoning or the tool calls it asked for. */
function wordsOf(content: unknown): string {
  if (!Array.isArray(content)) return typeof content === 'string' ? content : ''
  return content.flatMap(part => { const piece = part as { type?: unknown; text?: unknown } | null; return piece?.type === 'text' && typeof piece.text === 'string' ? [piece.text] : [] }).join('\n')
}

/** One entry of a page: a heading and what it holds, ready to be placed; whether a byte limit cut it. */
interface Entry { turn: number; text: string; clipped: boolean }
/** A tool call as the log records it, waiting for the result it is paired with: its summary, and when and in which turn it ran. */
interface ToolCall { description: string; time: number; turn: number }

/** Everything a page shows of a Session, in the order it happened: what a person said, what the assistant answered, and each tool call with its result. */
function entriesOf(events: readonly TranscriptEvent[]): Entry[] {
  const entries: Entry[] = []
  const calls = new Map<string, ToolCall>()
  let turn = 0
  const add = (time: number, kind: string, body: string, limit: number, current: number) => {
    const kept = clipBytes(body, limit)
    entries.push({ turn: current, text: `## ${kind} · ${stamp(time)}\n${kept}`, clipped: kept !== body })
  }
  for (const event of events) {
    const data = event.data as Record<string, unknown> | null
    if (event.type === 'turn/start' && typeof data?.turn === 'number') turn = data.turn
    else if (event.type === 'user/message') add(event.time, '👤 用户', textOf(data?.content), ENTRY_BYTES.user, turn)
    else if (event.type === 'assistant/message') {
      // The assistant's words: not its reasoning, which the skill leaves out, and not the tool calls it asked for, which stand
      // with their results below.
      const message = data?.message as { content?: unknown } | null
      const said = wordsOf(message?.content)
      if (said) add(event.time, '🤖 助手', said, ENTRY_BYTES.assistant, turn)
    } else if (event.type === 'tool/call' && typeof data?.callId === 'string') {
      // The call waits here for its result; its summary is its name and what it was asked, on one line.
      const name = typeof data.name === 'string' ? data.name : 'tool', args = String(data.arguments ?? '').trim()
      calls.set(data.callId, { description: oneLine(args ? `${name} ${args}` : name), time: event.time, turn })
    } else if (event.type === 'tool/result') {
      // Each tool call stands as one entry, paired with its result by the id they share.
      const message = data?.message as { toolCallId?: unknown; content?: unknown; isError?: unknown } | null
      const call = typeof message?.toolCallId === 'string' ? calls.get(message.toolCallId) : undefined
      const failed = message?.isError === true || data?.error !== undefined
      const fullResult = oneLine(textOf(message?.content)), result = clipBytes(fullResult, ENTRY_BYTES.result)
      const description = call ? clipBytes(call.description, ENTRY_BYTES.tool) : '（本页开始前的调用）'
      const time = call?.time ?? event.time
      entries.push({ turn: call?.turn ?? turn,
        text: `## 🛠 工具 · ${stamp(time)}\n${description}\n${failed ? '⚠ ' : ''}结果：${result}`,
        clipped: result !== fullResult || (call !== undefined && description !== call.description) })
    }
  }
  return entries
}

export interface Rendered {
  /** The Session as pages, the first page first, each with the heading the skill's script reads. */
  pages: string[]
  /** How many entries a byte limit cut. */
  clipped: number
}
/** What a page says of the Session beyond its log: the project it ran in, and when it is being archived. */
export interface PageMeta { project: string; archivedAt: Date }

/** The first lines of every page, which the skill's script reads for the page's title, slug and properties. */
function heading(sessionId: string, transcript: Transcript, meta: PageMeta, page: number, of: number): string {
  return [
    // A later page takes a suffix, so each page is its own Notion page, updated in place when pushed again.
    `# 会话原文 · ${TOOL} · ${page === 1 ? sessionId : `${sessionId}-p${page}`}`, '',
    `- 工具：${TOOL} / 项目：${meta.project || '无'}`,
    `- 来源：${clipBytes(transcript.path, 400)}`,
    `- 归档时间：${stamp(meta.archivedAt.getTime())}`,
    '- 渲染口径：仅对话与工具调用摘要；控制记录/快照/思考流未收录',
    ...(of > 1 ? [`- 分页：第 ${page} / ${of} 页`] : []), '', '---', '',
  ].join('\n')
}

/**
 * Renders a Session the way `notion-current-session` expects: a first line naming the tool and the Session, four meta lines,
 * then each person's message, the assistant's reply, and each tool call with its result under a heading with its time. Each entry
 * is cut to its byte limit; what is still over a page is split between turns, so the end of the Session, where its conclusions
 * are, is never what a script cuts. Nothing but the dialogue and the tool summaries is included.
 */
export function renderSessionMarkdown(transcript: Transcript, meta: PageMeta): Rendered {
  const entries = entriesOf(transcript.events)
  const turns: Entry[][] = []
  for (const entry of entries) {
    const last = turns.at(-1)
    if (last && last[0]!.turn === entry.turn) last.push(entry); else turns.push([entry])
  }
  // The heading is short; what it may take is left out of the page's budget before the entries are.
  const budget = PAGE_BYTES - 1024
  const bodies: Entry[][] = []
  let body: Entry[] = [], size = 0
  const flush = () => { if (body.length) bodies.push(body); body = []; size = 0 }
  for (const turn of turns) {
    const cost = (entry: Entry): number => bytes(entry.text) + 2
    const whole = turn.reduce((sum, entry) => sum + cost(entry), 0)
    // A turn goes whole where it fits; alone over a page, it is cut between its entries.
    if (size && size + whole > budget) flush()
    for (const entry of turn) {
      if (size && size + cost(entry) > budget) flush()
      body.push(entry); size += cost(entry)
    }
  }
  flush()
  if (!bodies.length) bodies.push([])
  const of = bodies.length
  return { pages: bodies.map((entries, index) =>
    // The rule of the heading, a blank line, then the entries a blank line apart.
    `${heading(transcript.id, transcript, meta, index + 1, of)}${entries.length ? '\n' : ''}${entries.map(entry => entry.text).join('\n\n')}\n`),
    clipped: entries.filter(entry => entry.clipped).length }
}

// What the skill needs on this machine, and which of it is missing.
export type ArchiveProblem = 'skill-missing' | 'ntn-missing' | 'ntn-logged-out'
export type ArchiveStatus =
  | { available: true; skill: string }
  | { available: false; problem: ArchiveProblem; detail: string }

export const PYTHON = '/usr/bin/python3'
export const NTN = join(homedir(), '.local', 'bin', 'ntn')
export const SKILL_SCRIPT = 'scripts/session_push.py'

/**
 * Whether a page can be pushed now: the skill's script is where the configuration says, and `ntn` is logged in. Asking `ntn`
 * prints the token on success; it is dropped here and never written or logged. Nothing logs in on a person's behalf: a missing
 * login is reported, for the `ntn login` the skill's own instructions name.
 */
export async function archiveStatus(host: Pick<ArchiveHost, 'commands' | 'skillDir'>): Promise<ArchiveStatus> {
  const script = join(host.skillDir, SKILL_SCRIPT)
  if (!existsSync(script)) return { available: false, problem: 'skill-missing', detail: `no ${SKILL_SCRIPT} under ${host.skillDir}` }
  try { await host.commands.run(NTN, ['auth', 'token']) }
  catch (error) {
    const missing = error instanceof CliError && error.message.includes('could not run')
    return { available: false, problem: missing ? 'ntn-missing' : 'ntn-logged-out',
      detail: messageOf(error).slice(0, 300) }
  }
  return { available: true, skill: host.skillDir }
}

/** Why a page did not reach Notion: the skill's gate stopped it, or something else went wrong. */
export type PushFailure = { code: 'gated'; hits: { line: number; name: string }[] } | { code: 'error'; detail: string }
/** How one page's push failed, carrying which of the two it was. */
export class PushError extends Error {
  constructor(readonly failure: PushFailure) { super(failure.code === 'gated' ? 'the skill\'s gate stopped the page' : failure.detail) }
}
/** The script's exit status when its gate stopped a page. */
export const GATED_EXIT = 4
/** What the script prints for a stopped page: up to three lines, each a line number and the rule it matched. */
function gateHits(stdout: string | undefined): { line: number; name: string }[] {
  return [...(stdout ?? '').matchAll(/^\s+L(\d+) \[([^\]\n]+)\]$/gm)].map(([, line, name]) => ({ line: Number(line), name: name! }))
}

export interface Pushed { url: string; created: boolean }

/**
 * Pushes one page through the skill's script. The page is written under the Session's name for the script to read, and removed
 * when the script has returned however it returned. A script that exits 4 — its gate found a credential-shaped line — is a
 * `PushError` of the `gated` kind, and nothing is retried and nothing is sent another way.
 */
export async function pushPage(commands: Pick<Commands, 'run'>, skillDir: string, tmpDir: string, sessionId: string, page: number, of: number,
  text: string): Promise<Pushed> {
  const path = join(tmpDir, `notion-session-${sessionId}${of > 1 ? `-${page}` : ''}.md`)
  writeFileSync(path, text, { mode: 0o600 })
  try {
    const stdout = await commands.run(PYTHON, [join(skillDir, SKILL_SCRIPT), path])
    const pushed = /^✅ (创建|更新):\s*(\S+)/m.exec(stdout)
    if (!pushed) throw new PushError({ code: 'error', detail: 'the skill\'s script printed no page address' })
    return { url: pushed[2]!, created: pushed[1] === '创建' }
  } catch (error) {
    if (error instanceof PushError) throw error
    if (error instanceof CliError && error.exitCode === GATED_EXIT) throw new PushError({ code: 'gated', hits: gateHits(error.stdout) })
    throw new PushError({ code: 'error', detail: messageOf(error).slice(0, 500) })
  } finally { rmSync(path, { force: true }) }
}

/** What a person should know of a page before confirming; none of it is the page's text. */
export interface ArchiveWarning {
  kind: 'secret' | 'intranet' | 'path' | 'clipped' | 'split' | 'log' | 'copies'
  /** The page it is on, from 1, where it is one page's. */
  page?: number
  /** The line on that page, for a credential-shaped one. */
  line?: number
  /** The rule that line matched, for a credential-shaped one. */
  name?: string
  /** How many, for the kinds that count. */
  count?: number
}
/** One ticket as its preview shows it. */
export interface ArchivePreviewTicket {
  id: string
  title: string
  sessionId: string
  pages: number
  /** Every page together, in bytes. */
  bytes: number
  warnings: ArchiveWarning[]
}
/** A preview under the token that confirms exactly the pages shown, once; or one that stopped, with nothing to confirm. */
export type ArchivePreview =
  | { state: 'ready'; token: string; expires: number; tickets: ArchivePreviewTicket[] }
  | { state: 'blocked'; tickets: ArchivePreviewTicket[] }

/** One ticket's pages as a preview rendered them, which its confirm pushes as they are. */
export interface PlannedTicket { id: string; title: string; sessionId: string; pages: string[] }
export interface ArchivePlan { tickets: PlannedTicket[] }

/**
 * Renders the worker Session of `ticket` and scans it: what its preview shows and what its confirm would push. A ticket whose
 * worker has no Session, is writing it, or has not ended its turn with a report a person acts on is refused by code; so is one
 * whose log DSH does not have or cannot read. The project is the Session's own directory, as its log's first line says.
 */
export function planTicket(host: Pick<ArchiveHost, 'sessionsRoot'>, ticket: Ticket, live: boolean, archivedAt: Date): { plan: PlannedTicket; view: ArchivePreviewTicket } {
  const refusal = archiveRefusal(ticket, live)
  if (refusal === 'live') throw new UserError('archiveLive', { ticket: ticket.id })
  if (refusal === 'report') throw new UserError('archiveUnsettled', { ticket: ticket.id })
  if (refusal === 'none') throw new UserError('archiveNoWorker', { ticket: ticket.id })
  const sessionId = workerSessionId(ticket.id)
  const logs = findTranscripts(host.sessionsRoot, sessionId)
  if (!logs.length) throw new UserError('archiveNoLog', { ticket: ticket.id })
  let transcript: Transcript
  try { transcript = readTranscript(logs[0]!) }
  catch { throw new UserError('archiveUnreadable', { ticket: ticket.id }) }
  const { pages, clipped } = renderSessionMarkdown(transcript, { project: transcript.cwd ? basename(transcript.cwd) : '', archivedAt })
  const warnings: ArchiveWarning[] = []
  pages.forEach((page, index) => { for (const hit of scanSecrets(page)) warnings.push({ kind: 'secret', page: index + 1, line: hit.line, name: hit.name }) })
  // What the Session said, not the heading's own line of where the log is.
  const said = pages.map(page => page.slice(page.indexOf('\n---\n') + 5)).join('\n')
  const intranet = unique(said, INTRANET), paths = unique(said, ABSOLUTE)
  if (intranet) warnings.push({ kind: 'intranet', count: intranet })
  if (paths) warnings.push({ kind: 'path', count: paths })
  if (clipped) warnings.push({ kind: 'clipped', count: clipped })
  if (pages.length > 1) warnings.push({ kind: 'split', count: pages.length })
  if (transcript.unreadable) warnings.push({ kind: 'log', count: transcript.unreadable })
  if (logs.length > 1) warnings.push({ kind: 'copies', count: logs.length })
  return { plan: { id: ticket.id, title: ticket.title, sessionId, pages },
    view: { id: ticket.id, title: ticket.title, sessionId, pages: pages.length, bytes: pages.reduce((sum, page) => sum + bytes(page), 0), warnings } }
}

/** Why a ticket of a confirmed archive was not tried: it changed since its preview, is gone, or an earlier ticket ended the batch. */
export type ArchiveSkip = 'running' | 'unsettled' | 'gone' | 'batch-stopped'
/** What became of one ticket of a confirmed archive. */
export interface ArchiveTicketOutcome {
  id: string
  /** `archived`: every page is up and the Session is hidden. `failed-gated`: the skill's gate stopped a page. `failed`: anything else. `skipped`: not tried, as `skipped` says. */
  state: 'archived' | 'failed' | 'failed-gated' | 'skipped'
  /** The pages in Notion so far and where, which stay there whatever became of the rest: the same page pushed again updates in place. */
  pages: number
  notion: string[]
  /** The worker Session is in DSH's archive set now. */
  hidden: boolean
  /** What went wrong, for a failed ticket, in the Host's words: never a page's text. */
  reason?: string
  skipped?: ArchiveSkip
  /** What the skill's gate named, on the page it stopped. */
  gated?: { page: number; line: number; name: string }[]
}
export interface ArchiveBatchResult {
  /** `archived` when every ticket was; otherwise why the batch stopped, which is the first ticket that did. */
  state: 'archived' | 'failed' | 'failed-gated'
  tickets: ArchiveTicketOutcome[]
}

/**
 * The second step: pushes each ticket's pages in turn and hides the Session once all of them are up, then records the archive on
 * the ticket. The first page that fails ends the batch — a gated page as `failed-gated`, anything else as `failed` — and no later
 * ticket is tried; the pages already up stay, since a page pushed again updates in place. A ticket that changed since its preview,
 * as `check` says, is left alone and named, and the batch goes on.
 */
export async function confirmArchive(host: ArchiveHost, plan: ArchivePlan, now: () => Date, record: (id: string, archived: NonNullable<Ticket['archived']>) => void,
  check: (id: string) => Exclude<ArchiveSkip, 'batch-stopped'> | undefined = () => undefined): Promise<ArchiveBatchResult> {
  const result: ArchiveBatchResult = { state: 'archived', tickets: [] }
  let stopped = false
  for (const item of plan.tickets) {
    const outcome: ArchiveTicketOutcome = { id: item.id, state: 'skipped', pages: 0, notion: [], hidden: false }
    result.tickets.push(outcome)
    const skip = check(item.id)
    if (stopped || skip !== undefined) { outcome.skipped = stopped ? 'batch-stopped' : skip; continue }
    for (const [index, text] of item.pages.entries()) {
      try {
        outcome.notion.push((await pushPage(host.commands, host.skillDir, host.tmpDir, item.sessionId, index + 1, item.pages.length, text)).url)
        outcome.pages = index + 1
      } catch (error) {
        stopped = true
        const failure = error instanceof PushError ? error.failure : { code: 'error' as const, detail: messageOf(error).slice(0, 500) }
        outcome.state = failure.code === 'gated' ? 'failed-gated' : 'failed'
        if (failure.code === 'gated') {
          outcome.gated = failure.hits.map(hit => ({ page: index + 1, ...hit }))
          outcome.reason = `page ${index + 1} stopped by the skill's gate`
        } else outcome.reason = `page ${index + 1}: ${failure.detail}`
        result.state = outcome.state
        break
      }
    }
    if (outcome.state === 'skipped') {
      try {
        // DSH's archive is the client's own: a Session in that set leaves every list of ongoing Sessions, and stays there until
        // something restores it. One that is in the set already is left as it is.
        if (!host.archivedSessionIds().includes(item.sessionId)) await host.archiveSession(item.sessionId)
        outcome.hidden = true
        record(item.id, { at: now().toISOString(), pages: outcome.pages, notion: outcome.notion })
        outcome.state = 'archived'
      } catch (error) {
        stopped = true
        outcome.state = 'failed'
        outcome.reason = messageOf(error).slice(0, 500)
        result.state = 'failed'
      }
    }
  }
  return result
}

/**
 * The ticket once its archived worker Session is back: `archived` moves to the end of `restored`, so the pages in Notion are not
 * forgotten with the state.
 */
export function restoredTicket(ticket: Ticket, at: Date): Ticket {
  if (!ticket.archived) return ticket
  const { archived, ...rest } = ticket
  return { ...rest, restored: [...(ticket.restored ?? []), { ...archived, restoredAt: at.toISOString() }], updatedAt: at.toISOString() }
}

/** Whether the worker Session of `ticket` is in DSH's archive set, archived from here or from anywhere else. */
export const isHidden = (host: Pick<ArchiveHost, 'archivedSessionIds'>, ticket: Pick<Ticket, 'id'>): boolean =>
  host.archivedSessionIds().includes(workerSessionId(ticket.id))

/**
 * Brings the worker Session of `ticket` back into the lists: out of DSH's archive set, and its record moved from `archived` to
 * `restored`. The Notion pages stay.
 */
export async function unarchiveTicket(host: Pick<ArchiveHost, 'unarchiveSession' | 'archivedSessionIds'>, ticket: Ticket, at: Date): Promise<Ticket> {
  if (isHidden(host, ticket)) await host.unarchiveSession(workerSessionId(ticket.id))
  return restoredTicket(ticket, at)
}

/**
 * The Session an archive of ticket `ticketId` touches: its worker's and no other's — least of all the main Session's, which a
 * request may name. What comes back always begins as a worker's; were that ever not so, nothing would be archived.
 */
export function archiveTarget(ticketId: string, masterId: string): string {
  if (ticketId === masterId) throw new UserError('archiveMainSession')
  const sessionId = workerSessionId(ticketId)
  if (!sessionId.startsWith(WORKER_PREFIX) || sessionId === masterId) throw new UserError('archiveMainSession')
  return sessionId
}
