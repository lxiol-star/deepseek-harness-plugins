/**
 * Archiving a ticket's worker Session to Notion, then hiding it: the page and its heading, the credential scan that stops a
 * preview, the push through the skill's script and how its exit 4 ends a batch, the native archive only once every page is up,
 * the restore, and every ticket it refuses. The skill's script never runs here: `Commands` is a spy throughout, and no page
 * reaches anything but a directory of the test's own.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Mandate, ReportState, Ticket } from '../src/core/index.ts'
import { USER_ERRORS } from '../src/core/errors.ts'
import { CliError, type Commands } from '../src/infra/commands.ts'
import {
  ARCHIVE_PREVIEW_MS, ENTRY_BYTES, GATED_EXIT, NTN, PAGE_BYTES, PUSH_MAX_BYTES, PYTHON, SESSION_LOG, SKILL_SCRIPT, archiveStatus, archiveTarget, bytes, clipBytes,
  confirmArchive, findTranscripts, isHidden, planTicket, pushPage, readTranscript, renderSessionMarkdown, restoredTicket, scanSecrets, stamp, unarchiveTicket,
  type ArchiveHost, type ArchivePlan, type Transcript, type TranscriptEvent,
} from '../src/app/archive.ts'
import { archiveRefusal } from '../src/app/views/tasks.ts'
import { registerHttp, type HttpHost } from '../src/app/http.ts'

// The page's times are the Host's local time; fixed here so the headings can be read.
process.env.TZ = 'UTC'

const at = (minute: number) => `2026-11-30T10:${String(minute).padStart(2, '0')}:00.000Z`
/** A ticket whose worker started and reported `report`, as the store holds it. */
function ticket(id: string, report: ReportState = 'ready', fields: Partial<Ticket> = {}): Ticket {
  return { id, title: `Ticket ${id}`, decisionId: '', mandate: { strength: 'explicit' } as Mandate, channels: [], inputs: [], undelivered: [],
    createdAt: at(0), updatedAt: at(1), origin: { triggerId: '', triggerIds: [] },
    assignments: [{ id: 'a1', state: 'running', createdAt: at(2), startedAt: at(3), report: { state: report, summary: 'changed two files', at: at(4) } }],
    ...fields }
}
/** A ticket id as the engine makes them: 32 hexadecimal characters. */
const hex = (id: string): string => id.padEnd(32, '0')
/** The Session of that ticket's worker, as the executor names it. */
const session = (id: string): string => `worker-${hex(id)}`

// A stored Session log, as DSH writes it: a first line that names the Session, then one event a line.
const T0 = Date.UTC(2026, 10, 30, 12, 0, 0)
let seq = 0
/** One event a second, in sequence. */
function event(type: string, data: unknown): string { return JSON.stringify({ type, seq, time: T0 + seq++ * 1000, data }) }
/**
 * The events of a short turn: a person's message, the assistant's reasoning, words and tool call, the tool's result, and the
 * assistant's last words. `USER`, `SAID`, `CALL`, `RESULT` and `REPLY` are where each stands in it.
 */
function turn(text = '把 README 的安装步骤补全。'): string[] {
  seq = 0
  return [
    event('permission/preset', { preset: 'workspace-write' }),
    event('turn/start', { turn: 1 }),
    event('user/message', { content: [{ type: 'text', text }] }),
    event('step/start', { turn: 1, step: 1 }),
    event('request/header', { header: { config: { provider: 'gw', model: 'auto' } }, reason: 'initial' }),
    event('assistant/message', { turn: 1, step: 1, message: { role: 'assistant', content: [
      { type: 'reasoning', text: 'The user wants the README fixed; I will read it first.' },
      { type: 'text', text: '我先读一下 README。' },
      { type: 'tool-call', id: 'call-1', name: 'read', arguments: '{"path":"README.md"}' }] } }),
    event('tool/call', { turn: 1, step: 1, callId: 'call-1', name: 'read', arguments: '{"path":"README.md"}' }),
    event('tool/result', { turn: 1, step: 1, message: { role: 'tool', toolCallId: 'call-1', content: [{ type: 'text', text: '# dsh-superagent\n\n一个作为 DSH Bundle 运行的主动式 Agent。' }] } }),
    event('assistant/message', { turn: 1, step: 2, message: { role: 'assistant', content: [{ type: 'text', text: '已补全。' }] } }),
    event('turn/end', { turn: 1, reason: { kind: 'completed' } }),
  ]
}
const [PRESET, START, USER, STEP, HEADER, SAID, CALL, RESULT, REPLY, END] = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9] as const
function log(events: readonly string[], sessionId: string, header: Record<string, unknown> = {}): string {
  return [JSON.stringify({ type: 'session', version: 4, id: sessionId, createdAt: T0, cwd: '/work/project-x', isSeeded: false, ...header }),
    ...events].join('\n') + '\n'
}
const decoded = (lines: readonly string[]): TranscriptEvent[] => lines.map(line => JSON.parse(line) as TranscriptEvent)
/** The events of one more turn, numbered as a log numbers them: the Nth turn of a Session is turn N. */
function aTurn(index: number, text?: string): TranscriptEvent[] {
  return decoded(turn(text)).map(item => item.type === 'turn/start' ? { ...item, data: { turn: index + 1 } } : item)
}
/** The first line of a page, which the skill's script reads the title and the slug from. */
const firstLine = (page: string): string => page.split('\n')[0]!
/** What one entry of a page holds, under its heading. */
const body = (entry: string): string => entry.slice(entry.indexOf('\n') + 1)
/** The entries of a page, each from its heading to the next one's. */
const entries = (page: string): string[] => page.slice(page.indexOf('\n---\n') + 5).replace(/^\n/, '').split('\n\n').map(text => text.replace(/\n$/, '')).filter(text => text.trim())

type Handler = (req: unknown, res: unknown) => Promise<void>
interface Answer { status: number; body: Record<string, unknown> & { error?: string; code?: string; values?: Record<string, string>; state?: string } }
/** Mount management HTTP routes on a fake web server, as `tests/http.spec.ts` does, and return a request helper. */
function serve(runtime: Partial<Record<keyof HttpHost, unknown>>) {
  let handler: Handler = async () => {}
  const ctx = { webServer: { host: '127.0.0.1', port: 3082, register: (route: { handler: Handler }) => { handler = route.handler; return () => {} } } }
  registerHttp(ctx as never, { ready: Promise.resolve(), ...runtime } as unknown as HttpHost)
  return async (method: string, path: string, body?: unknown): Promise<Answer> => {
    let status = 0, text = ''
    const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body))]
    const req = { method, url: `/orchestrator/api/${path}`, headers: { host: '127.0.0.1:3082', 'x-orchestrator-request': '1' },
      async *[Symbol.asyncIterator]() { yield* chunks } }
    await handler(req, { writeHead: (code: number) => { status = code }, end: (data: string) => { text = data } })
    return { status, body: JSON.parse(text) as Answer['body'] }
  }
}
/** Stores a Session log under a project directory of the sessions root, compressed as DSH stores it. */
function stored(root: string, text: string, sessionId: string, project = '--work-project-x--'): string {
  mkdirSync(join(root, 'sessions', project, sessionId), { recursive: true })
  const path = join(root, 'sessions', project, sessionId, SESSION_LOG)
  writeFileSync(path, zstdCompressSync(Buffer.from(text, 'utf8')))
  return path
}
const directories: string[] = []
afterEach(() => { for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true }) })

/**
 * The Host the routes read, around tickets `items`: the store in a map, DSH's archive in a set, the skill as an empty script,
 * `Commands` as a spy, and whether each worker runs now in a set the test may change under a preview.
 */
function rig(items: Ticket[], options: { live?: string[]; skill?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'superagent-archive-')), pages = mkdtempSync(join(tmpdir(), 'superagent-archive-pages-'))
  directories.push(root, pages)
  const skill = join(root, 'skill')
  if (options.skill !== false) { mkdirSync(join(skill, 'scripts'), { recursive: true }); writeFileSync(join(skill, SKILL_SCRIPT), '#!/usr/bin/env python3\n') }
  const store = new Map(items.map(item => [item.id, structuredClone(item)]))
  const hidden = new Set<string>(), live = new Set(options.live ?? [])
  const commands = { run: vi.fn<Commands['run']>(async program => program === NTN ? 'a-token-the-test-never-reads\n' : '') }
  const archiveSession = vi.fn(async (id: string) => { hidden.add(id) })
  const unarchiveSession = vi.fn(async (id: string) => { hidden.delete(id) })
  const archive: ArchiveHost = { commands, sessionsRoot: join(root, 'sessions'), tmpDir: pages, skillDir: skill,
    archiveSession, unarchiveSession, archivedSessionIds: () => [...hidden] }
  const call = serve({ archive, masterId: 'master', executor: { running: (item: Ticket) => live.has(item.id) },
    store: { tickets: { get: (id: string) => store.get(id), save: (item: Ticket) => { store.set(item.id, item) } } } })
  /** What the skill's script was run on, page by page. */
  const pushed = (): string[] => commands.run.mock.calls.filter(call => call[0] === PYTHON).map(call => call[1]!.at(-1)!)
  return { call, commands, archiveSession, unarchiveSession, hidden, live, store, archive, pages, skill, root, pushed }
}

describe('the page', () => {
  const id = session('1')
  const lines = turn()
  const events = decoded(lines)
  const transcript: Transcript = { id, cwd: '/work/project-x', createdAt: T0, path: `/home/o/.dsh/sessions/--work-project-x--/${id}/${SESSION_LOG}`, unreadable: 0, events }
  const archivedAt = new Date('2026-11-30T12:30:00Z')
  const render = (of: Transcript = transcript, project = 'project-x'): string[] => renderSessionMarkdown(of, { project, archivedAt }).pages
  const page = render()[0]!
  const time = (at: number): string => stamp(events[at]!.time)

  it('opens with the heading the skill\'s script reads, and the four lines it reads the properties from', () => {
    expect(firstLine(page)).toBe(`# 会话原文 · dsh · ${id}`)
    expect(page.split('\n').slice(2, 6)).toEqual([`- 工具：dsh / 项目：project-x`, `- 来源：${transcript.path}`,
      '- 归档时间：2026-11-30 12:30:00', '- 渲染口径：仅对话与工具调用摘要；控制记录/快照/思考流未收录'])
    // Then a rule, a blank line, and the entries a blank line apart.
    expect(page.split('\n').slice(6, 10)).toEqual(['', '---', '', `## 👤 用户 · ${stamp(events[USER]!.time)}`])
    expect(page.endsWith('\n')).toBe(true)
    // A Session whose log names no directory is archived under none.
    expect(render({ ...transcript, cwd: undefined }, '')[0]).toContain('- 工具：dsh / 项目：无')
  })

  it('shows what the person said, the assistant\'s words, and each tool call with its result, each under its own time', () => {
    expect(entries(page)).toEqual([
      `## 👤 用户 · ${time(USER)}\n把 README 的安装步骤补全。`,
      `## 🤖 助手 · ${time(SAID)}\n我先读一下 README。`,
      `## 🛠 工具 · ${time(CALL)}\nread {"path":"README.md"}\n结果：# dsh-superagent 一个作为 DSH Bundle 运行的主动式 Agent。`,
      `## 🤖 助手 · ${time(REPLY)}\n已补全。`,
    ])
    // A Session that said nothing has one page, its heading alone.
    expect(render({ ...transcript, events: [] })).toHaveLength(1)
    expect(entries(render({ ...transcript, events: [] })[0]!)).toEqual([])
  })

  it('leaves out the control records, the snapshots, and the reasoning', () => {
    for (const gone of ['permission/preset', 'workspace-write', 'request/header', 'turn/start', 'step/start', '"gw"', 'auto', 'reasoning',
      'README fixed', 'turn/end', 'completed', 'tool-call', 'call-1', 'toolCallId']) expect(page).not.toContain(gone)
    // A part that is not text is named where it stood, and a result that is an error says so.
    const mixed = render({ ...transcript, events: [
      { type: 'user/message', seq: 1, time: T0, data: { content: [{ type: 'image', source: 'x' }, { type: 'text', text: '看这张图' }] } },
      { type: 'tool/result', seq: 2, time: T0 + 1, data: { message: { toolCallId: 'late', content: [{ type: 'text', text: 'no such file' }] }, error: { name: 'ENOENT' } } },
    ] })
    expect(entries(mixed[0]!)).toEqual([`## 👤 用户 · ${stamp(T0)}\n［image］\n看这张图`, `## 🛠 工具 · ${stamp(T0 + 1)}\n（本页开始前的调用）\n⚠ 结果：no such file`])
  })

  it('cuts each entry to its size in bytes, on a character boundary, and counts what it cut', () => {
    const long = '中'.repeat(2000), path = 'x'.repeat(500)
    const full: Transcript = { ...transcript, events: [
      { type: 'user/message', seq: 1, time: T0, data: { content: [{ type: 'text', text: long }] } },
      { type: 'assistant/message', seq: 2, time: T0 + 1, data: { message: { content: [{ type: 'text', text: long }] } } },
      { type: 'tool/call', seq: 3, time: T0 + 2, data: { callId: 'c', name: 'bash', arguments: JSON.stringify({ command: `cat ${path}` }) } },
      { type: 'tool/result', seq: 4, time: T0 + 3, data: { message: { toolCallId: 'c', content: [{ type: 'text', text: long }], isError: true } } },
    ] }
    const { pages, clipped } = renderSessionMarkdown(full, { project: 'project-x', archivedAt })
    // The call and its result are one entry, so three entries were cut.
    expect(clipped).toBe(3)
    const [user, said, tool] = entries(pages[0]!).map(body) as [string, string, string]
    // Three bytes a character: 265 of them and the mark are what 800 bytes hold, 182 what 550 hold.
    expect(user).toBe('中'.repeat(265) + '…')
    expect(said).toBe('中'.repeat(182) + '…')
    // A command summary is its name and arguments to 70 bytes; a result to 100.
    expect(tool.split('\n')).toEqual([`bash {"command":"cat ${'x'.repeat(46)}…`, `⚠ 结果：${'中'.repeat(32)}…`])
    const [command, result] = tool.split('\n') as [string, string]
    for (const [text, limit] of [[user, ENTRY_BYTES.user], [said, ENTRY_BYTES.assistant], [command, ENTRY_BYTES.tool],
      [result.slice('⚠ 结果：'.length), ENTRY_BYTES.result]] as const) {
      expect(bytes(text)).toBeLessThanOrEqual(limit)
      expect(text.endsWith('…')).toBe(true)
    }
    // What fits is left alone, and a limit too small for the mark cuts without it, never past the limit.
    expect(clipBytes('ab', 2)).toBe('ab')
    expect(clipBytes('ab', 1)).toBe('a')
    expect(clipBytes('abcd', 3)).toBe('abc')
    expect(clipBytes('abcde', 4)).toBe('a…')
    expect(clipBytes('😀', 4)).toBe('😀')
  })

  it('splits what is over a page between turns, each page with its heading and under the script\'s limit', () => {
    const many: TranscriptEvent[] = []
    for (let index = 0; index < 600; index++) many.push(...aTurn(index))
    const pages = render({ ...transcript, events: many })
    expect(pages.length).toBeGreaterThan(1)
    // Every entry is on exactly one page, in order, and the newest conclusions are the last page — not what a script would cut.
    expect(pages.reduce((sum, text) => sum + entries(text).length, 0)).toBe(2400)
    expect(pages.at(-1)).toContain('已补全。')
    pages.forEach((text, index) => {
      expect(bytes(text)).toBeLessThanOrEqual(PAGE_BYTES)
      expect(bytes(text)).toBeLessThanOrEqual(PUSH_MAX_BYTES)
      expect(firstLine(text)).toBe(`# 会话原文 · dsh · ${id}${index ? `-p${index + 1}` : ''}`)
      expect(text).toContain('- 归档时间：2026-11-30 12:30:00')
      if (index) expect(text).toContain(`- 分页：第 ${index + 1} / ${pages.length} 页`)
    })
    // A turn goes whole: every page after the first opens with a person's message, where a turn opens.
    for (const text of pages.slice(1)) expect(entries(text)[0]).toMatch(/^## 👤 用户 · /)
  })

  it('cuts between the entries of a turn that is over a page on its own', () => {
    const opened = decoded(turn())
    const one: TranscriptEvent[] = [opened[START]!, opened[USER]!]
    for (let index = 0; index < 3000; index++) {
      one.push({ type: 'tool/call', seq: 10 + index * 2, time: T0 + (10 + index * 2) * 1000, data: { callId: `c${index}`, name: 'bash', arguments: '"ls"' } },
        { type: 'tool/result', seq: 11 + index * 2, time: T0 + (11 + index * 2) * 1000, data: { message: { toolCallId: `c${index}`, content: [{ type: 'text', text: `out ${index}` }] } } })
    }
    const rendered = renderSessionMarkdown({ ...transcript, events: one }, { project: 'project-x', archivedAt })
    expect(rendered.pages.length).toBeGreaterThan(1)
    expect(rendered.pages.flatMap(text => entries(text)).filter(entry => entry.startsWith('## 🛠 工具'))).toHaveLength(3000)
    // Between its entries is not inside one: nothing was cut for the page.
    expect(rendered.clipped).toBe(0)
    for (const page of rendered.pages) expect(bytes(page)).toBeLessThanOrEqual(PAGE_BYTES)
  })
})

describe('the stored log', () => {
  const root = mkdtempSync(join(tmpdir(), 'superagent-archive-'))
  directories.push(root)

  it('is found by the Session\'s name under any project directory, the newest copy first, and read as DSH wrote it', () => {
    const id = session('2')
    const older = stored(root, log(turn(), id), id, '--one--')
    const newer = stored(root, log(turn(), id, { cwd: '/work/second' }), id, '--two--')
    stored(root, log(turn(), 'worker-other'), 'worker-other', '--one--')
    const past = new Date('2026-01-01T00:00:00Z')
    utimesSync(older, past, past)
    expect(findTranscripts(join(root, 'sessions'), id)).toEqual([newer, older])
    const read = readTranscript(newer)
    expect(read).toMatchObject({ id, cwd: '/work/second', path: newer, unreadable: 0 })
    expect(read.events.slice(0, 3).map(item => [item.type, item.seq, item.time])).toEqual([
      ['permission/preset', 0, T0], ['turn/start', 1, T0 + 1000], ['user/message', 2, T0 + 2000]])
    // A Session id is a directory name, never a path; a root DSH has no logs under is no error.
    expect(findTranscripts(join(root, 'sessions'), '../etc')).toEqual([])
    expect(findTranscripts(join(root, 'sessions'), '.')).toEqual([])
    expect(findTranscripts(join(root, 'sessions'), '')).toEqual([])
    expect(findTranscripts(join(root, 'nowhere'), id)).toEqual([])
  })

  it('is refused when its first line names another Session, and counts what did not parse', () => {
    const id = session('3')
    expect(() => readTranscript(stored(root, log(turn(), session('4')), id))).toThrow('the first line does not name this Session')
    const torn = stored(root, log(turn(), id).trimEnd() + '\n{"type":"tool/result","seq":99,"time":', id)
    expect(readTranscript(torn).unreadable).toBe(1)
    expect(readTranscript(torn).events).toHaveLength(10)
    mkdirSync(join(root, 'sessions', '--empty--', session('5')), { recursive: true })
    writeFileSync(join(root, 'sessions', '--empty--', session('5'), SESSION_LOG), 'not compressed at all')
    expect(() => readTranscript(join(root, 'sessions', '--empty--', session('5'), SESSION_LOG))).toThrow('could not decode')
  })
})

describe('the credential scan', () => {
  // Shapes are built here so that no file holds a key, or a key's likeness, as text.
  const key = 'sk-' + 'FAKE'.repeat(5)
  const github = 'ghp_' + 'a'.repeat(36)

  it('finds what the skill\'s script finds, by line and rule, and never the text itself', () => {
    const hits = scanSecrets(['all fine here', `token = "${key}"`, github, 'password: "not-a-real-one-123"', 'API_KEY=\'AAAAAAAAAAAA1111\'',
      '-----BEGIN RSA PRIVATE KEY-----'].join('\n'))
    expect(hits).toEqual([
      { line: 2, name: 'openai/deepseek sk-', kind: 'high' },
      { line: 3, name: 'github token', kind: 'high' },
      { line: 4, name: 'assignment:password', kind: 'generic' },
      { line: 5, name: 'assignment:api_key', kind: 'generic' },
      { line: 6, name: 'private key', kind: 'high' },
    ])
    // A line the script counts with CRLF ends is the same line, and a hit a line holds twice is one by its rule.
    expect(scanSecrets('a\r\npassword: "not-a-real-one-123"\r\n')).toEqual([{ line: 2, name: 'assignment:password', kind: 'generic' }])
    expect(scanSecrets(`${key} ${key}`)).toEqual([{ line: 1, name: 'openai/deepseek sk-', kind: 'high' }])
    expect(scanSecrets('')).toEqual([])
    expect(scanSecrets('nothing to see')).toEqual([])
    // The rule names are all the answer holds.
    expect(JSON.stringify(hits)).not.toContain('FAKE')
    expect(JSON.stringify(hits)).not.toContain('aaaa')
  })

  it('lets an example through, as the script does, and nowhere a key too short to be one', () => {
    const examples = ['API_KEY="your-key-here-xxxx"', 'password: "<redacted>"', 'access_token = "${NOTION_TOKEN}"', 'secret: "example-secret-value"',
      'passwd: "fake-pass-123456"', 'pwd = "占位密码占位密码占位"', 'sk-short', 'sk-ant-123', 'password: "short"', 'password: 12345678901234']
    expect(scanSecrets(examples.join('\n'))).toEqual([])
    // Two assignments on one line are two findings, of which an example is dropped; a value too short is none.
    expect(scanSecrets('password: "xxxxxxxxxxxxxxx1" apikey = "yyyyyyyyyyyyyyy" password: "zz"')).toEqual([
      { line: 1, name: 'assignment:apikey', kind: 'generic' }])
    // The patterns themselves, as this module holds them in text, match nothing.
    expect(scanSecrets(readFileSync(new URL('../src/app/archive.ts', import.meta.url), 'utf8')).filter(hit => hit.kind === 'high')).toEqual([])
  })

  it('reads a word boundary and whitespace as the script\'s Python does, over all of Unicode, so it stops exactly what the script stops', () => {
    const long = 'a'.repeat(18)
    // A key written right after a Chinese character has no word boundary before it in Python, and so is no hit; the same key
    // after a space or a dash is one.
    expect(scanSecrets(`密钥是sk-${long}`)).toEqual([])
    expect(scanSecrets(`sk-${long}`)).toEqual([{ line: 1, name: 'openai/deepseek sk-', kind: 'high' }])
    expect(scanSecrets(`-sk-${long}`)).toEqual([{ line: 1, name: 'openai/deepseek sk-', kind: 'high' }])
    // A token that runs on into a Chinese character has no boundary after it either.
    expect(scanSecrets(`ghp_${'a'.repeat(30)}中`)).toEqual([])
    expect(scanSecrets(`ghp_${'a'.repeat(30)}!`)).toEqual([{ line: 1, name: 'github token', kind: 'high' }])
    // The name of an assignment ends at a word boundary too, and Python's whitespace is wider than ASCII's.
    expect(scanSecrets(`中password = "${long}1"`)).toEqual([])
    expect(scanSecrets(`password中 = "${long}1"`)).toEqual([])
    expect(scanSecrets(`password\u00a0=\u00a0"${long}1"`)).toEqual([{ line: 1, name: 'assignment:password', kind: 'generic' }])
    expect(scanSecrets(`pwd\u001f= "${long}1"`)).toEqual([{ line: 1, name: 'assignment:pwd', kind: 'generic' }])
    expect(scanSecrets(`secret =\u3000"${long}1"`)).toEqual([{ line: 1, name: 'assignment:secret', kind: 'generic' }])
    // Checked against the script's own `scan()` line by line on some four hundred shapes like these: the same hits, in the same order.
  })
})

describe('what a ticket may be archived', () => {
  it('is one whose worker has a Session, is not writing it, and ended its turn with a report a person acts on', () => {
    for (const report of ['ready', 'dropped', 'blocked', 'failed'] as const) expect(archiveRefusal(ticket('a', report), false)).toBeUndefined()
    for (const report of ['progress', 'waiting'] as const) expect(archiveRefusal(ticket('a', report), false)).toBe('report')
    // A worker that still writes is never archived, whatever it reported.
    expect(archiveRefusal(ticket('a', 'ready'), true)).toBe('live')
    expect(archiveRefusal(ticket('a', 'progress'), true)).toBe('live')
    // A ticket whose worker never started has no Session to archive, neither before a slot nor ever.
    expect(archiveRefusal({ ...ticket('a'), assignments: [{ id: 'a1', state: 'pending', createdAt: at(2) }] }, false)).toBe('none')
    expect(archiveRefusal({ ...ticket('a'), assignments: [] }, false)).toBe('none')
    // The latest report is what counts: a later Assignment that reported progress unsettles the ticket again, while one that has
    // not reported yet leaves the last report standing.
    const later = (report?: { state: ReportState; summary: string; at: string }) => ({ ...ticket('a'), assignments: [...ticket('a').assignments,
      { id: 'a2', state: 'running' as const, createdAt: at(5), startedAt: at(5), ...report ? { report } : {} }] })
    expect(archiveRefusal(later({ state: 'progress', summary: 'again', at: at(6) }), false)).toBe('report')
    expect(archiveRefusal(later(), false)).toBeUndefined()
    expect(archiveRefusal(later({ state: 'failed', summary: 'broke', at: at(6) }), false)).toBeUndefined()
  })

  it('is never the main Session, nor anything that does not start as a worker\'s', () => {
    expect(archiveTarget('abc', 'master')).toBe('worker-abc')
    expect(() => archiveTarget('master', 'master')).toThrow(USER_ERRORS.archiveMainSession[1])
    expect(() => archiveTarget('x', 'worker-x')).toThrow('never the main Session')
    expect(isHidden({ archivedSessionIds: () => ['worker-abc'] }, { id: 'abc' })).toBe(true)
    expect(isHidden({ archivedSessionIds: () => ['worker-abd'] }, { id: 'abc' })).toBe(false)
  })
})

describe('what the skill needs', () => {
  const root = mkdtempSync(join(tmpdir(), 'superagent-archive-'))
  directories.push(root)
  const skill = join(root, 'skill')
  const install = (): string => { mkdirSync(join(skill, 'scripts'), { recursive: true }); writeFileSync(join(skill, SKILL_SCRIPT), ''); return skill }

  it('is the skill\'s script where the configuration says, and an `ntn` that is logged in; nobody is logged in for a person', async () => {
    const commands = { run: vi.fn<Commands['run']>(async () => 'a-token\n') }
    expect(await archiveStatus({ commands, skillDir: skill })).toMatchObject({ available: false, problem: 'skill-missing' })
    expect(commands.run).not.toHaveBeenCalled()
    install()
    expect(await archiveStatus({ commands, skillDir: skill })).toEqual({ available: true, skill })
    // `ntn` is asked for its token, which stays in the call; `login` is never run.
    expect(commands.run.mock.calls).toEqual([[NTN, ['auth', 'token']]])
    commands.run.mockRejectedValueOnce(new CliError('not logged in', undefined, 1))
    expect(await archiveStatus({ commands, skillDir: skill })).toMatchObject({ available: false, problem: 'ntn-logged-out', detail: 'not logged in' })
    commands.run.mockRejectedValueOnce(new CliError('ntn could not run: ENOENT', undefined, undefined))
    expect(await archiveStatus({ commands, skillDir: skill })).toMatchObject({ available: false, problem: 'ntn-missing' })
    expect(commands.run.mock.calls.every(call => call[0] === NTN && call[1]![0] === 'auth')).toBe(true)
  })

  it('is the script, run on a page written for it under its name and removed after, whatever it answered', async () => {
    const pages = mkdtempSync(join(tmpdir(), 'superagent-archive-pages-'))
    directories.push(pages)
    install()
    const run = vi.fn<Commands['run']>(async () => '内容超限，已截断\n✅ 更新: https://www.notion.so/page-2\n')
    const first = await pushPage({ run }, skill, pages, 'worker-abc', 2, 3, `# 会话原文 · dsh · worker-abc-p2\n\n正文\n`)
    expect(first).toEqual({ url: 'https://www.notion.so/page-2', created: false })
    expect(run.mock.calls).toEqual([[PYTHON, [join(skill, SKILL_SCRIPT), join(pages, 'notion-session-worker-abc-2.md')]]])
    // The page was there for the script alone, and is gone.
    expect(readdirSync(pages)).toEqual([])
    run.mockImplementation(async (_program, args) => { expect(existsSync(args![0]!)).toBe(true); return '✅ 创建: https://www.notion.so/page-1\n' })
    expect(await pushPage({ run }, skill, pages, 'worker-abc', 1, 1, '# 会话原文 · dsh · worker-abc\n')).toEqual({ url: 'https://www.notion.so/page-1', created: true })
    expect(readdirSync(pages)).toEqual([])
    run.mockImplementation(async () => '✅ done: https://example.invalid/nothing')
    await expect(pushPage({ run }, skill, pages, 'worker-abc', 1, 1, 'x')).rejects.toMatchObject({ failure: { code: 'error', detail: 'the skill\'s script printed no page address' } })
  })

  it('is the authority: its exit 4 is a gated page that names the lines it stopped on', async () => {
    const pages = mkdtempSync(join(tmpdir(), 'superagent-archive-pages-'))
    directories.push(pages)
    const run = vi.fn<Commands['run']>(async () => { throw new CliError(`python3 exited with code ${GATED_EXIT}`, undefined, GATED_EXIT,
      '⛔ 阻断：2 处疑似凭据，未推送：\n  L12 [high/github token]\n  L40 [generic/assignment:password]') })
    await expect(pushPage({ run }, skill, pages, 'worker-abc', 1, 1, 'x')).rejects.toMatchObject({ failure: { code: 'gated',
      hits: [{ line: 12, name: 'high/github token' }, { line: 40, name: 'generic/assignment:password' }] } })
    expect(readdirSync(pages)).toEqual([])
    // Anything else is an ordinary failure, with what the script said, and no retry.
    run.mockRejectedValueOnce(new CliError('⛔ ntn 未登录：先 `ntn login`', undefined, 1))
    await expect(pushPage({ run }, skill, pages, 'worker-abc', 1, 1, 'x')).rejects.toMatchObject({ failure: { code: 'error', detail: '⛔ ntn 未登录：先 `ntn login`' } })
    run.mockRejectedValueOnce(new Error('the operation was aborted'))
    await expect(pushPage({ run }, skill, pages, 'worker-abc', 1, 1, 'x')).rejects.toMatchObject({ failure: { code: 'error', detail: 'the operation was aborted' } })
    expect(run).toHaveBeenCalledTimes(3)
    expect(readdirSync(pages)).toEqual([])
  })
})

describe('the routes', () => {
  it('preview what the pages hold under a token that confirms once, then push and hide, and record it on the ticket', async () => {
    const id = session('a')
    const r = rig([ticket(hex('a'))])
    stored(r.root, log(turn(), id), id)
    r.commands.run.mockImplementation(async program => program === NTN ? 'a-token\n' : '✅ 创建: https://www.notion.so/page-a1\n')
    const preview = await r.call('POST', 'tickets/archive/preview', { ticketIds: [hex('a')] })
    expect(preview.status).toBe(200)
    expect(preview.body).toMatchObject({ state: 'ready', expires: expect.any(Number), tickets: [{ id: hex('a'), title: `Ticket ${hex('a')}`, sessionId: id, pages: 1, warnings: [] }] })
    expect((preview.body as { bytes: number; tickets: { bytes: number }[] }).tickets[0]!.bytes).toBeGreaterThan(300)
    const token = (preview.body as { token: string }).token
    expect(token).toMatch(/^[0-9a-f]{32}$/)
    // Nothing left the machine, and nothing was written, before the confirm: `ntn` alone was asked.
    expect(r.pushed()).toEqual([])
    expect(r.archiveSession).not.toHaveBeenCalled()
    expect(readdirSync(r.pages)).toEqual([])
    const confirmed = await r.call('POST', 'tickets/archive/confirm', { token })
    expect(confirmed.status).toBe(200)
    expect(confirmed.body).toEqual({ state: 'archived', tickets: [{ id: hex('a'), state: 'archived', pages: 1, hidden: true, notion: ['https://www.notion.so/page-a1'] }] })
    // The script ran on the page under the Session's name, DSH's own archive took the Session, and the ticket says where its pages are.
    expect(r.pushed()).toEqual([join(r.pages, `notion-session-${id}.md`)])
    expect(r.archiveSession).toHaveBeenCalledExactlyOnceWith(id)
    expect(r.store.get(hex('a'))!.archived).toEqual({ at: expect.any(String), pages: 1, notion: ['https://www.notion.so/page-a1'] })
    expect(r.store.get(hex('a'))!.updatedAt).toBe(r.store.get(hex('a'))!.archived!.at)
    expect([...r.hidden]).toEqual([id])
    expect(readdirSync(r.pages)).toEqual([])
    // A token confirms once, and what is archived and hidden stays so when asked again.
    const again = await r.call('POST', 'tickets/archive/confirm', { token })
    expect(again.status).toBe(400)
    expect(again.body.code).toBe('archivePreviewExpired')
    expect(r.pushed()).toHaveLength(1)
  })

  it('stops at the preview on a credential-shaped line: nothing is sent, nothing written, and there is nothing to confirm with', async () => {
    const id = session('b')
    const r = rig([ticket(hex('b'))])
    const key = 'sk-' + 'FAKE'.repeat(5)
    seq = 0
    const lines = turn('部署吧。')
    lines.splice(END, 0, event('user/message', { content: [{ type: 'text', text: `用这把钥匙：${key}` }] }))
    const path = stored(r.root, log(lines, id), id)
    const preview = await r.call('POST', 'tickets/archive/preview', { ticketIds: [hex('b')] })
    expect(preview.status).toBe(200)
    expect(preview.body).not.toHaveProperty('token')
    const shown = preview.body as unknown as { state: string; tickets: { pages: number; warnings: { kind: string; page: number; line: number; name: string }[] }[] }
    expect(shown.state).toBe('blocked')
    // The line is the one the script would name on the page, and the page's text is nowhere in the answer.
    const page = renderSessionMarkdown(readTranscript(path), { project: 'project-x', archivedAt: new Date() }).pages[0]!
    const line = page.slice(0, page.indexOf(key)).split('\n').length
    expect(line).toBeGreaterThan(9)
    expect(shown.tickets[0]!.warnings).toEqual([{ kind: 'secret', page: 1, line, name: 'openai/deepseek sk-' }])
    expect(JSON.stringify(preview.body)).not.toContain('FAKE')
    expect(JSON.stringify(preview.body)).not.toContain('部署')
    // The script never ran, nothing was archived, written or recorded.
    expect(r.pushed()).toEqual([])
    expect(r.archiveSession).not.toHaveBeenCalled()
    expect(readdirSync(r.pages)).toEqual([])
    expect(r.store.get(hex('b'))).not.toHaveProperty('archived')
    expect((await r.call('POST', 'tickets/archive/confirm', { token: 'nothing-was-issued' })).body.code).toBe('archivePreviewExpired')
    expect(r.pushed()).toEqual([])
  })

  it('reports what else the pages hold — addresses, paths, cuts, pages, copies — without stopping', async () => {
    const address = (parts: number[]): string => parts.join('.')
    const intranet = [address([192, 168, 1, 20]), address([10, 0, 0, 5])]
    const id = session('c')
    const r = rig([ticket(hex('c'))])
    stored(r.root, log([event('user/message', { content: [{ type: 'text', text: `在 ${intranet[0]} 和 ${intranet[1]} 上看 /Users/annie/notes 和 ~/wiki` }] }),
      event('turn/end', { turn: 1, reason: { kind: 'completed' } })], id).trimEnd() + '\nnot json at all\n', id)
    const preview = await r.call('POST', 'tickets/archive/preview', { ticketIds: [hex('c')] })
    expect(preview.body.state).toBe('ready')
    const shown = preview.body as unknown as { tickets: { bytes: number; warnings: { kind: string; count?: number }[] }[] }
    // Two addresses, two paths, and the line of the log that did not parse.
    expect(shown.tickets[0]!.warnings).toEqual([{ kind: 'intranet', count: 2 }, { kind: 'path', count: 2 }, { kind: 'log', count: 1 }])
    expect(r.pushed()).toEqual([])
  })

  it('counts a page that was cut and one that was split, and a second stored copy', async () => {
    const id = session('c')
    const r = rig([ticket(hex('c'))])
    seq = 0
    const many: string[] = []
    for (let index = 0; index < 150; index++) many.push(...turn('中'.repeat(600)))
    stored(r.root, log(many, id), id)
    const preview = await r.call('POST', 'tickets/archive/preview', { ticketIds: [hex('c')] })
    const kinds = (preview.body as unknown as { tickets: { pages: number; warnings: { kind: string; count: number }[] }[] }).tickets[0]!
    expect(kinds.pages).toBeGreaterThan(1)
    expect(kinds.warnings.map(warning => warning.kind)).toEqual(['clipped', 'split'])
    stored(r.root, log(turn(), id), id, '--a-second-project--')
    const copied = await r.call('POST', 'tickets/archive/preview', { ticketIds: [hex('c')] })
    expect((copied.body as unknown as { tickets: { warnings: { kind: string; count: number }[] }[] }).tickets[0]!.warnings.at(-1)).toEqual({ kind: 'copies', count: 2 })
  })

  it('ends the whole batch as failed-gated when the script exits 4, and hides nothing', async () => {
    const one = session('d'), two = session('e')
    const r = rig([ticket(hex('d')), ticket(hex('e'))])
    stored(r.root, log(turn(), one), one)
    stored(r.root, log(turn(), two), two)
    r.commands.run.mockImplementation(async program => {
      if (program === NTN) return 'a-token\n'
      throw new CliError(`python3 exited with code ${GATED_EXIT}`, undefined, GATED_EXIT, '⛔ 阻断：1 处疑似凭据，未推送：\n  L12 [high/github token]')
    })
    const { body } = await r.call('POST', 'tickets/archive/preview', { ticketIds: [hex('d'), hex('e')] })
    const confirmed = await r.call('POST', 'tickets/archive/confirm', { token: (body as { token: string }).token })
    expect(confirmed.status).toBe(200)
    expect(confirmed.body).toEqual({ state: 'failed-gated', tickets: [
      { id: hex('d'), state: 'failed-gated', pages: 0, notion: [], hidden: false, reason: 'page 1 stopped by the skill\'s gate',
        gated: [{ page: 1, line: 12, name: 'high/github token' }] },
      { id: hex('e'), state: 'skipped', pages: 0, notion: [], hidden: false, skipped: 'batch-stopped' },
    ] })
    // The script ran for the gated page alone; nothing of it stayed, and no ticket records an archive.
    expect(r.pushed()).toHaveLength(1)
    expect(readdirSync(r.pages)).toEqual([])
    expect(r.archiveSession).not.toHaveBeenCalled()
    expect(r.store.get(hex('d'))).not.toHaveProperty('archived')
    expect(r.store.get(hex('e'))).not.toHaveProperty('archived')
  })

  it('keeps the pages that went up when a later one fails, fails the batch, and hides nothing', async () => {
    const id = session('f')
    const r = rig([ticket(hex('f'))])
    const many: string[] = []
    for (let index = 0; index < 600; index++) many.push(...aTurn(index).map(item => JSON.stringify(item)))
    stored(r.root, log(many, id), id)
    r.commands.run.mockImplementation(async (program, args) => {
      if (program === NTN) return 'a-token\n'
      // The second page is the one the network drops.
      if (args!.at(-1)!.endsWith('-2.md')) throw new CliError('⛔ 网络不可达 api.notion.com', undefined, 1)
      return '✅ 创建: https://www.notion.so/page-f1\n'
    })
    const { body } = await r.call('POST', 'tickets/archive/preview', { ticketIds: [hex('f')] })
    expect((body as unknown as { tickets: { pages: number }[] }).tickets[0]!.pages).toBeGreaterThan(1)
    const confirmed = await r.call('POST', 'tickets/archive/confirm', { token: (body as { token: string }).token })
    expect(confirmed.status).toBe(200)
    expect(confirmed.body.state).toBe('failed')
    expect((confirmed.body as { tickets: Record<string, unknown>[] }).tickets[0]).toMatchObject({ id: hex('f'), state: 'failed', pages: 1,
      notion: ['https://www.notion.so/page-f1'], hidden: false, reason: 'page 2: ⛔ 网络不可达 api.notion.com' })
    // The first page stays in Notion, to be pushed again in place; no page stayed on disk, and nothing was hidden or recorded.
    expect(r.pushed().map(path => /-\d+\.md$/.exec(path)?.[0])).toEqual(['-1.md', '-2.md'])
    expect(readdirSync(r.pages)).toEqual([])
    expect(r.archiveSession).not.toHaveBeenCalled()
    expect(r.store.get(hex('f'))).not.toHaveProperty('archived')
  })

  it('leaves alone, and names, a ticket that came to run or to report again since its preview', async () => {
    const one = session('g'), two = session('h')
    const r = rig([ticket(hex('g')), ticket(hex('h'))])
    stored(r.root, log(turn(), one), one)
    stored(r.root, log(turn(), two), two)
    r.commands.run.mockImplementation(async program => program === NTN ? 'a-token\n' : '✅ 创建: https://www.notion.so/page-x\n')
    const { body } = await r.call('POST', 'tickets/archive/preview', { ticketIds: [hex('g'), hex('h')] })
    // The first ticket's worker woke up meanwhile, and the second's reported progress since.
    r.live.add(hex('g'))
    r.store.set(hex('h'), ticket(hex('h'), 'progress'))
    const confirmed = await r.call('POST', 'tickets/archive/confirm', { token: (body as { token: string }).token })
    expect(confirmed.body).toEqual({ state: 'archived', tickets: [
      { id: hex('g'), state: 'skipped', pages: 0, notion: [], hidden: false, skipped: 'running' },
      { id: hex('h'), state: 'skipped', pages: 0, notion: [], hidden: false, skipped: 'unsettled' },
    ] })
    expect(r.pushed()).toEqual([])
    expect(r.archiveSession).not.toHaveBeenCalled()
  })

  it('refuses, by code, a ticket whose worker still runs, has not settled its turn, or has no Session — and the main Session', async () => {
    const id = session('i')
    const r = rig([ticket(hex('i')), ticket(hex('j')), ticket(hex('k'), 'progress'), ticket(hex('l'), 'ready', { assignments: [] })], { live: [hex('j')] })
    stored(r.root, log(turn(), id), id)
    const refused = async (ids: string[]): Promise<Answer['body']> => {
      const answer = await r.call('POST', 'tickets/archive/preview', { ticketIds: ids })
      expect(answer.status).toBe(400)
      expect(answer.body.code).toBeDefined()
      return answer.body
    }
    expect(await refused([hex('j')])).toMatchObject({ code: 'archiveLive', values: { ticket: hex('j') } })
    expect(await refused([hex('k')])).toMatchObject({ code: 'archiveUnsettled', values: { ticket: hex('k') } })
    expect(await refused([hex('l')])).toMatchObject({ code: 'archiveNoWorker', values: { ticket: hex('l') } })
    // One refused ticket refuses the batch, naming the first of them; none is read past the main Session.
    expect(await refused([hex('i'), hex('k')])).toMatchObject({ code: 'archiveUnsettled', values: { ticket: hex('k') } })
    expect(await refused([hex('i'), 'master'])).toMatchObject({ code: 'archiveMainSession' })
    expect(await refused(['master'])).toMatchObject({ code: 'archiveMainSession' })
    // A ticket nobody opened is not found, which is not a refusal.
    expect(await r.call('POST', 'tickets/archive/preview', { ticketIds: [hex('m')] })).toMatchObject({ status: 404, body: { error: 'Ticket not found' } })
    // A malformed list is refused before any ticket is read.
    expect((await r.call('POST', 'tickets/archive/preview', { ticketIds: [] })).status).toBe(400)
    expect((await r.call('POST', 'tickets/archive/preview', { ticketIds: ['a'], extra: 1 })).status).toBe(400)
    // Each was refused before the skill was asked anything.
    expect(r.pushed()).toEqual([])
    expect(r.archiveSession).not.toHaveBeenCalled()
  })

  it('refuses a ticket whose worker Session DSH has no log of, or one it cannot read', async () => {
    const r = rig([ticket(hex('n'))])
    expect(await r.call('POST', 'tickets/archive/preview', { ticketIds: [hex('n')] }))
      .toMatchObject({ status: 404, body: { code: 'archiveNoLog', values: { ticket: hex('n') } } })
    const broken = stored(r.root, 'x', session('n'))
    // A zstd frame that ends before it should.
    writeFileSync(broken, Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x24, 0x08, 0x01, 0x00, 0x00]))
    expect(await r.call('POST', 'tickets/archive/preview', { ticketIds: [hex('n')] }))
      .toMatchObject({ status: 400, body: { code: 'archiveUnreadable', values: { ticket: hex('n') } } })
    expect(r.pushed()).toEqual([])
  })

  it('says what keeps Notion away, and logs nobody in', async () => {
    const id = session('o')
    const missing = rig([ticket(hex('o'))], { skill: false })
    stored(missing.root, log(turn(), id), id)
    expect(await missing.call('GET', 'archive/status')).toMatchObject({ status: 200, body: { available: false, problem: 'skill-missing' } })
    expect(await missing.call('POST', 'tickets/archive/preview', { ticketIds: [hex('o')] }))
      .toMatchObject({ status: 400, body: { code: 'archiveUnavailable', values: { problem: 'skill-missing' } } })
    expect(missing.commands.run).not.toHaveBeenCalled()
    const out = rig([ticket(hex('o'))])
    stored(out.root, log(turn(), id), id)
    out.commands.run.mockImplementation(async () => { throw new CliError('ntn could not run: ENOENT', undefined, undefined) })
    expect(await out.call('GET', 'archive/status')).toMatchObject({ status: 200, body: { available: false, problem: 'ntn-missing' } })
    expect(await out.call('GET', 'archive/status')).toMatchObject({ status: 200, body: { available: false, problem: 'ntn-missing' } })
    // Asked twice within a minute, `ntn` ran once; a preview asks anew.
    expect(out.commands.run).toHaveBeenCalledTimes(1)
    expect(await out.call('POST', 'tickets/archive/preview', { ticketIds: [hex('o')] }))
      .toMatchObject({ status: 400, body: { code: 'archiveUnavailable', values: { problem: 'ntn-missing' } } })
    expect(out.commands.run).toHaveBeenCalledTimes(2)
    // Nothing was logged in for the person, and no page went anywhere.
    expect(out.commands.run.mock.calls.every(call => call[0] === NTN && call[1]![0] === 'auth')).toBe(true)
    expect(out.pushed()).toEqual([])
    expect(readdirSync(out.pages)).toEqual([])
  })

  it('brings a Session back on request, keeping what was archived in the ticket\'s history', async () => {
    const id = session('p')
    const archived = { at: at(5), pages: 2, notion: ['https://www.notion.so/page-p1', 'https://www.notion.so/page-p2'] }
    const r = rig([ticket(hex('p'), 'ready', { archived }), ticket(hex('q'))])
    r.hidden.add(id)
    expect(await r.call('POST', 'tickets/unarchive', { ticket_id: hex('q') })).toMatchObject({ status: 400, body: { code: 'archiveNotArchived', values: { ticket: hex('q') } } })
    expect(r.unarchiveSession).not.toHaveBeenCalled()
    expect(await r.call('POST', 'tickets/unarchive', { ticket_id: hex('p') })).toMatchObject({ status: 200, body: { ticket_id: hex('p'), restored: true } })
    expect(r.unarchiveSession).toHaveBeenCalledExactlyOnceWith(id)
    expect(r.store.get(hex('p'))).not.toHaveProperty('archived')
    expect(r.store.get(hex('p'))).toMatchObject({ updatedAt: expect.any(String), restored: [{ ...archived, restoredAt: expect.any(String) }] })
    expect([...r.hidden]).toEqual([])
    expect(r.commands.run).not.toHaveBeenCalled()
    // The main Session is never a target here either.
    expect((await r.call('POST', 'tickets/unarchive', { ticket_id: 'master' })).body.code).toBe('archiveMainSession')
    expect(r.unarchiveSession).toHaveBeenCalledTimes(1)
  })

  it('brings back a Session archived from elsewhere, which left no record on the ticket', async () => {
    const r = rig([ticket(hex('r'))])
    r.hidden.add(session('r'))
    expect(await r.call('POST', 'tickets/unarchive', { ticket_id: hex('r') })).toMatchObject({ status: 200, body: { ticket_id: hex('r'), restored: true } })
    expect(r.unarchiveSession).toHaveBeenCalledExactlyOnceWith(session('r'))
    expect(r.store.get(hex('r'))).not.toHaveProperty('restored')
    expect(r.store.get(hex('r'))).not.toHaveProperty('archived')
  })

  it('forgets a preview that expired, as one that was confirmed', async () => {
    const id = session('s')
    const r = rig([ticket(hex('s'))])
    stored(r.root, log(turn(), id), id)
    r.commands.run.mockImplementation(async program => program === NTN ? 'a-token\n' : '✅ 创建: https://www.notion.so/page-s1\n')
    const before = Date.now()
    const now = vi.spyOn(Date, 'now').mockReturnValue(before)
    try {
      const { body } = await r.call('POST', 'tickets/archive/preview', { ticketIds: [hex('s')] })
      // A preview may be confirmed until the moment it expires, and not at it.
      expect((body as { expires: number }).expires).toBe(before + ARCHIVE_PREVIEW_MS)
      now.mockReturnValue(before + ARCHIVE_PREVIEW_MS - 1)
      expect((await r.call('POST', 'tickets/archive/confirm', { token: (body as { token: string }).token })).body.state).toBe('archived')
      const second = await r.call('POST', 'tickets/archive/preview', { ticketIds: [hex('s')] })
      // A preview taken a moment before the first expired lives its own five minutes from then: to the moment before they end.
      now.mockReturnValue(before + 2 * ARCHIVE_PREVIEW_MS - 2)
      expect((await r.call('POST', 'tickets/archive/confirm', { token: (second.body as { token: string }).token })).body.state).toBe('archived')
      const third = await r.call('POST', 'tickets/archive/preview', { ticketIds: [hex('s')] })
      now.mockReturnValue(before + 3 * ARCHIVE_PREVIEW_MS)
      const late = await r.call('POST', 'tickets/archive/confirm', { token: (third.body as { token: string }).token })
      expect(late.body.code).toBe('archivePreviewExpired')
      expect(r.pushed()).toHaveLength(2)
    } finally { now.mockRestore() }
  })

  it('refuses a confirm or a restore whose body is not what it names', async () => {
    const r = rig([])
    expect((await r.call('POST', 'tickets/archive/confirm', {})).status).toBe(400)
    expect((await r.call('POST', 'tickets/archive/confirm', { token: 'x', more: true })).status).toBe(400)
    expect((await r.call('POST', 'tickets/unarchive', {})).status).toBe(400)
    expect((await r.call('POST', 'tickets/unarchive', { ticket_id: 'nope' })).status).toBe(404)
    expect(r.commands.run).not.toHaveBeenCalled()
  })
})

describe('the batch by itself', () => {
  const host = (answers: Record<string, string | Error>): ArchiveHost & { commands: { run: ReturnType<typeof vi.fn<Commands['run']>> } } => {
    const hidden = new Set<string>()
    const pages = mkdtempSync(join(tmpdir(), 'superagent-archive-pages-'))
    directories.push(pages)
    const commands = { run: vi.fn<Commands['run']>(async (_program, args) => {
      const answer = answers[args!.at(-1)!.split('/').at(-1)!]
      if (answer instanceof Error) throw answer
      return answer ?? ''
    }) }
    return { commands, sessionsRoot: '/unused', tmpDir: pages, skillDir: '/unused', archiveSession: async id => { hidden.add(id) },
      unarchiveSession: async id => { hidden.delete(id) }, archivedSessionIds: () => [...hidden] }
  }
  const plan: ArchivePlan = { tickets: [
    { id: 'one', title: 'One', sessionId: 'worker-one', pages: ['page one', 'page one again'] },
    { id: 'two', title: 'Two', sessionId: 'worker-two', pages: ['page two'] },
  ] }
  const PAGE = 'https://www.notion.so/'
  // A Session of two pages names each page by its number; one of a single page has no number to name.
  const up = { 'notion-session-worker-one-1.md': `✅ 创建: ${PAGE}one-1`, 'notion-session-worker-one-2.md': `✅ 更新: ${PAGE}one-2`,
    'notion-session-worker-two.md': `✅ 创建: ${PAGE}two-1` }

  it('hides each Session once all of its pages are up, and records the archive', async () => {
    const archive = host(up)
    const record = vi.fn()
    const result = await confirmArchive(archive, plan, () => new Date('2026-11-30T13:00:00Z'), record)
    expect(result).toEqual({ state: 'archived', tickets: [
      { id: 'one', state: 'archived', pages: 2, notion: [`${PAGE}one-1`, `${PAGE}one-2`], hidden: true },
      { id: 'two', state: 'archived', pages: 1, notion: [`${PAGE}two-1`], hidden: true } ] })
    expect(record.mock.calls).toEqual([['one', { at: '2026-11-30T13:00:00.000Z', pages: 2, notion: [`${PAGE}one-1`, `${PAGE}one-2`] }],
      ['two', { at: '2026-11-30T13:00:00.000Z', pages: 1, notion: [`${PAGE}two-1`] }]])
    expect(archive.commands.run.mock.calls.map(call => String(call[1]!.at(-1)).split('/').at(-1))).toEqual(['notion-session-worker-one-1.md',
      'notion-session-worker-one-2.md', 'notion-session-worker-two.md'])
    // A Session already in DSH's archive set is left as it is, and its ticket still records its pages; the other is hidden.
    const pre = host(up)
    await pre.archiveSession('worker-one')
    const spy = vi.spyOn(pre, 'archiveSession')
    const again = await confirmArchive(pre, plan, () => new Date('2026-11-30T13:05:00Z'), record)
    expect(again.state).toBe('archived')
    expect(again.tickets.map(item => item.hidden)).toEqual([true, true])
    expect(spy.mock.calls).toEqual([['worker-two']])
  })

  it('stops at the first page that fails: nothing later is tried, what went up stays named, and nothing is hidden', async () => {
    const record = vi.fn()
    const gated = host({ ...up, 'notion-session-worker-one-2.md': new CliError('exited with code 4', undefined, GATED_EXIT,
      '⛔ 阻断：1 处疑似凭据，未推送：\n  L3 [high/jwt]') })
    expect(await confirmArchive(gated, plan, () => new Date(), record)).toEqual({ state: 'failed-gated', tickets: [
      { id: 'one', state: 'failed-gated', pages: 1, notion: [`${PAGE}one-1`], hidden: false, reason: 'page 2 stopped by the skill\'s gate',
        gated: [{ page: 2, line: 3, name: 'high/jwt' }] },
      { id: 'two', state: 'skipped', pages: 0, notion: [], hidden: false, skipped: 'batch-stopped' } ] })
    expect(gated.archivedSessionIds()).toEqual([])
    expect(record).not.toHaveBeenCalled()
    expect(gated.commands.run).toHaveBeenCalledTimes(2)
    // Without a line the script named, the page alone is said.
    const bare = host({ ...up, 'notion-session-worker-one-1.md': new CliError('exited with code 4', undefined, GATED_EXIT) })
    expect((await confirmArchive(bare, plan, () => new Date(), record)).tickets[0]).toMatchObject({ state: 'failed-gated', pages: 0, gated: [] })
    const dropped = host({ ...up, 'notion-session-worker-one-2.md': new CliError('⛔ 网络不可达 api.notion.com', undefined, 1) })
    expect(await confirmArchive(dropped, plan, () => new Date(), record)).toMatchObject({ state: 'failed', tickets: [
      { id: 'one', state: 'failed', pages: 1, notion: [`${PAGE}one-1`], reason: 'page 2: ⛔ 网络不可达 api.notion.com' },
      { id: 'two', state: 'skipped', skipped: 'batch-stopped' }] })
    expect(dropped.archivedSessionIds()).toEqual([])
  })

  it('goes on past a ticket its check refuses, and stops when DSH refuses to hide a Session', async () => {
    const record = vi.fn()
    const fine = host(up)
    const skipped = await confirmArchive(fine, plan, () => new Date(), record, id => id === 'one' ? 'running' : undefined)
    expect(skipped.tickets.map(item => [item.id, item.state, item.skipped])).toEqual([['one', 'skipped', 'running'], ['two', 'archived', undefined]])
    expect(skipped.state).toBe('archived')
    expect(fine.commands.run.mock.calls.some(call => call[1]!.at(-1)!.includes('worker-one'))).toBe(false)
    expect(record.mock.calls.map(call => call[0])).toEqual(['two'])
    const busy = { ...fine, archiveSession: vi.fn(async () => { throw new Error('a job still runs in it') }) }
    const refused = await confirmArchive(busy, plan, () => new Date(), record)
    expect(refused).toMatchObject({ state: 'failed', tickets: [{ id: 'one', state: 'failed', pages: 2, hidden: false, reason: 'a job still runs in it' },
      { id: 'two', state: 'skipped', skipped: 'batch-stopped' }] })
  })

  it('plans a ticket from its stored log, or says which of the four things is missing', () => {
    const id = session('t')
    const root = mkdtempSync(join(tmpdir(), 'superagent-archive-'))
    directories.push(root)
    const address = [192, 168, 0, 1].join('.')
    seq = 0
    stored(root, log(turn(`看 ${address}`), id), id)
    const sessionsRoot = join(root, 'sessions')
    const planned = planTicket({ sessionsRoot }, ticket(hex('t')), false, new Date('2026-11-30T12:00:00Z'))
    expect(planned.plan).toMatchObject({ id: hex('t'), title: `Ticket ${hex('t')}`, sessionId: id, pages: [expect.stringContaining(`# 会话原文 · dsh · ${id}`)] })
    expect(planned.view).toMatchObject({ pages: 1, warnings: [{ kind: 'intranet', count: 1 }] })
    expect(planned.view.bytes).toBe(bytes(planned.plan.pages[0]!))
    expect(() => planTicket({ sessionsRoot }, ticket(hex('t')), true, new Date())).toThrow('still runs')
    expect(() => planTicket({ sessionsRoot }, ticket(hex('t'), 'waiting'), false, new Date())).toThrow('has not finished')
    expect(() => planTicket({ sessionsRoot }, ticket(hex('t'), 'ready', { assignments: [] }), false, new Date())).toThrow('no worker Session yet')
    expect(() => planTicket({ sessionsRoot }, ticket(hex('u')), false, new Date())).toThrow('was not found')
  })
})

describe('the restored ticket', () => {
  const archived = { at: at(5), pages: 1, notion: ['https://www.notion.so/page-1'] }

  it('keeps what was archived at the end of its history, and is the same ticket when nothing was', () => {
    const earlier = { at: at(1), pages: 1, notion: ['https://www.notion.so/page-0'], restoredAt: at(2) }
    const item = ticket('v', 'ready', { archived, restored: [earlier] })
    expect(restoredTicket(item, new Date('2026-11-30T13:00:00Z'))).toEqual({ ...item, archived: undefined, updatedAt: '2026-11-30T13:00:00.000Z',
      restored: [earlier, { ...archived, restoredAt: '2026-11-30T13:00:00.000Z' }] })
    expect(item).toHaveProperty('archived', archived)
    const untouched = ticket('w')
    expect(restoredTicket(untouched, new Date())).toBe(untouched)
  })

  it('is taken out of DSH\'s archive set only when it is in it', async () => {
    const item = ticket('v', 'ready', { archived })
    const shown = { archivedSessionIds: () => ['worker-v'], unarchiveSession: vi.fn(async () => {}) }
    const restored = await unarchiveTicket(shown, item, new Date('2026-11-30T13:00:00Z'))
    expect(shown.unarchiveSession).toHaveBeenCalledExactlyOnceWith('worker-v')
    expect(restored.archived).toBeUndefined()
    expect(restored.restored).toEqual([{ ...archived, restoredAt: '2026-11-30T13:00:00.000Z' }])
    const elsewhere = { archivedSessionIds: () => [] as string[], unarchiveSession: vi.fn(async () => {}) }
    expect(await unarchiveTicket(elsewhere, item, new Date('2026-11-30T13:00:00Z'))).toEqual(restored)
    expect(elsewhere.unarchiveSession).not.toHaveBeenCalled()
  })
})
