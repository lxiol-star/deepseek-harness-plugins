/** The task views of the main Session: the ticket line, the buckets and the ranking, the list, the todo and reply readers, and the routes that read and ask. */
import { expect, it, vi } from 'vitest'
import { registerHttp, type HttpHost } from '../src/app/http.ts'
import type { ChildSession } from '../src/app/views/tasks.ts'
import { EXCHANGES, replyText, todosOf } from '../src/app/sessions.ts'
import { ticketLine } from '../src/core/questions.ts'
import type { Mandate, Ticket } from '../src/core/index.ts'
import { BATCH_OUTCOME, DOCK_TASKS, TASK_BUCKETS, batchCloseView, operatorQuestion, taskRank, tasksView, ticketBucket, type TasksHost } from '../src/app/views/tasks.ts'

const at = (minute: number) => `2026-11-24T10:${String(minute).padStart(2, '0')}:00.000Z`
/** An open ticket as the store holds it, with whatever the test adds. */
function ticket(id: string, fields: Partial<Ticket> = {}): Ticket {
  return { id, title: `Ticket ${id}`, decisionId: '', mandate: { strength: 'explicit' } as Mandate, channels: [], assignments: [],
    inputs: [], undelivered: [], createdAt: at(0), updatedAt: at(1), origin: { triggerId: '', triggerIds: [] }, ...fields }
}
const started = { id: 'a1', state: 'running' as const, createdAt: at(4), startedAt: at(5),
  report: { state: 'progress' as const, summary: 'changed two files', at: at(6) } }
const review = { id: 'a1', state: 'running' as const, createdAt: at(4), startedAt: at(5),
  report: { state: 'ready' as const, summary: 'ready for review', at: at(6) } }
const waiting = { id: 'a1', state: 'ended' as const, createdAt: at(4), startedAt: at(5), endedAt: at(7),
  report: { state: 'waiting' as const, summary: 'waits for CI', at: at(6) } }
const running: Ticket[] = [
  ticket('run', { title: '修复回归', assignments: [started] }),
  ticket('review', { title: '待验收', updatedAt: at(2), assignments: [review] }),
  ticket('queue', { title: '排队中' }),
  ticket('idle', { title: '等待触发', assignments: [waiting] }),
  ticket('answer', { title: '待回答', updatedAt: at(3), assignments: [started],
    attention: { id: 'q1', question: '用哪种蓝？' } as unknown as Ticket['attention'] }),
  ticket('gone', { title: '已清除', assignments: [started], dismissed: true }),
]
const live = new Set(['run', 'review'])
const todos = new Map([['worker-run', { done: 1, total: 3, current: '补测试' }]])
const conversation = [{ at: at(9), role: 'operator' as const, text: '到哪一步了？' }, { at: at(10), role: 'orchestrator' as const, text: '在补测试。' }]
const runningTool = new Map([['worker-run', { name: 'read', since: at(9) }]])
const children: ChildSession[] = [{ id: 'child-a', parentId: 'master', title: '读者', origin: 'subagent', live: true }]
const host = (tickets: Ticket[], overrides: Partial<TasksHost> = {}): TasksHost => ({ masterId: 'master', active: true, paused: false,
  maxWorkers: 2, openTickets: () => tickets, live: item => live.has(item.id), todos: sessionId => todos.get(sessionId),
  tool: sessionId => runningTool.get(sessionId), waiting: () => false,
  children: () => children, conversation: () => conversation, ...overrides })

it('puts a ticket in one of six groups by who waits for what: a review is not a question, and a question is not a failure', () => {
  // What needs handling: a failed or blocked worker, or an input that never reached it.
  for (const action of ['failed', 'blocked', 'delivery'] as const) expect(ticketBucket({ stage: 'person', action })).toBe('failed')
  // A worker asking inside its turn, and a worker that finished and reported ready: both wait for a person, not for the same thing.
  expect(ticketBucket({ stage: 'person', action: 'answer' })).toBe('answer')
  expect(ticketBucket({ stage: 'person', action: 'review' })).toBe('review')
  // A worker that holds a slot, and one that waits for a slot.
  expect(ticketBucket({ stage: 'working' })).toBe('running')
  expect(ticketBucket({ stage: 'working', action: 'queued' })).toBe('queued')
  // A worker between turns, waiting for a Trigger.
  expect(ticketBucket({ stage: 'idle' })).toBe('idle')
  // A person's stage this version has no name for is something to handle, not something to sit on.
  expect(ticketBucket({ stage: 'person', action: 'escalated' })).toBe('failed')
  // The groups read from what needs handling to what waits for a Trigger.
  expect(TASK_BUCKETS.map(bucket => taskRank({ bucket }))).toEqual([0, 1, 2, 3, 4, 5])
})

it('lists the open tickets that are not dismissed by who waits for what, newest first within a group, each with its group and the counts of them all', () => {
  const failed = ticket('failed', { title: '登录仍报错', assignments: [{ ...started,
    report: { state: 'failed' as const, summary: 'LlmError: 429', at: at(6) } }] })
  const view = tasksView(host([...running, failed], { tool: sessionId => sessionId === 'master' ? { name: 'bash', since: at(11) } : runningTool.get(sessionId) }))
  expect(view.masterTool).toEqual({ name: 'bash', since: at(11) })
  // A child the main Session started itself is carried beside the tickets, not among them.
  expect(view.children).toEqual([{ id: 'child-a', parentId: 'master', title: '读者', origin: 'subagent', live: true }])
  // A failure to handle, a question to answer, a report to review, the worker that runs, the queue, then a ticket waiting for a Trigger.
  expect(view.tasks.map(task => task.id)).toEqual(['failed', 'answer', 'review', 'run', 'queue', 'idle'])
  expect(view.tasks.map(task => task.bucket)).toEqual(['failed', 'answer', 'review', 'running', 'queued', 'idle'])
  // Every group is counted, and the six add up to the list.
  expect(view.buckets).toEqual({ failed: 1, answer: 1, review: 1, running: 1, queued: 1, idle: 1 })
  expect(Object.values(view.buckets).reduce((sum, count) => sum + count, 0)).toBe(view.tasks.length)
  expect(view).toMatchObject({ masterId: 'master', active: true, paused: false, maxWorkers: 2, running: 1, awaiting: 3, queued: 1,
    total: 6, conversation })
  // A worker that runs keeps its start, its latest report and the todo list it last wrote; the panel's own fields stay with the panel.
  expect(view.tasks[3]).toEqual({ id: 'run', title: '修复回归', stage: 'working', bucket: 'running', summary: 'changed two files', sessionId: 'worker-run',
    createdAt: at(0), startedAt: at(5), updatedAt: at(1), live: true, todos: { done: 1, total: 3, current: '补测试' },
    tool: { name: 'read', since: at(9) } })
  // No Session, no tool: a ticket still waiting for a worker says nothing about what runs.
  expect('tool' in view.tasks[4]!).toBe(false)
  // A ticket still waiting for a worker has no Session and no start.
  expect(view.tasks[4]).toMatchObject({ id: 'queue', stage: 'working', action: 'queued', bucket: 'queued', sessionId: '', summary: '', live: false })
  expect('startedAt' in view.tasks[4]!).toBe(false)
  // What waits for the person says what they must do.
  expect(view.tasks[1]).toMatchObject({ id: 'answer', stage: 'person', action: 'answer', bucket: 'answer', note: { text: '用哪种蓝？', error: false } })
  expect(view.tasks[0]).toMatchObject({ id: 'failed', stage: 'person', action: 'failed', bucket: 'failed', note: { text: 'LlmError: 429', error: true } })
})

it('counts a group with no ticket as zero, and nothing else', () => {
  // Tickets waiting for a worker alone: every other group is empty, and still named.
  const many = Array.from({ length: 3 }, (_, index) => ticket(`t${index}`))
  expect(tasksView(host(many)).buckets).toEqual({ failed: 0, answer: 0, review: 0, running: 0, queued: 3, idle: 0 })
  expect(tasksView(host([])).buckets).toEqual({ failed: 0, answer: 0, review: 0, running: 0, queued: 0, idle: 0 })
})

it('says what closing a group would do: its tickets in the list\'s order, each with the messages its end lets go, under the one outcome of the group', () => {
  const unread = ticket('review2', { title: '还有一条待验收', updatedAt: at(8), assignments: [review], undelivered: ['input:1', 'input:2'] })
  // Each ticket has a worker Session of its own, so both review tickets bring their todo list.
  const view = batchCloseView(host([...running, unread], { todos: sessionId => sessionId.startsWith('worker-review')
    ? { done: 8, total: 8, current: '' } : todos.get(sessionId) }), ['review'])
  // Work left for review is done: the outcome is the group's, not a choice the caller makes.
  expect(view.outcome).toBe('completed')
  // Only the group's tickets, newest first as the task list has them, with what tells one from another and what its end lets go.
  expect(view.tickets).toEqual([{ id: 'review2', title: '还有一条待验收', bucket: 'review', progress: '8/8', unread: 2 },
    { id: 'review', title: '待验收', bucket: 'review', progress: '8/8', unread: 0 }])
  expect(view.unreadWillDrop).toBe(2)
  // The queue and the idle tickets close together as dropped, and nothing of any other group is in that list.
  const others = batchCloseView(host([...running, ticket('queue2', { title: '排队 2' })]), ['queued', 'idle'])
  expect(others).toEqual({ outcome: 'dropped', unreadWillDrop: 0, tickets: [{ id: 'queue', title: '排队中', bucket: 'queued', unread: 0 },
    { id: 'queue2', title: '排队 2', bucket: 'queued', unread: 0 }, { id: 'idle', title: '等待触发', bucket: 'idle', unread: 0 }] })
  expect(batchCloseView(host([]), ['review'])).toEqual({ outcome: 'completed', tickets: [], unreadWillDrop: 0 })
  // The groups a batch takes, and the outcome of each; the failed, the questions, and the work that runs are not among them.
  expect(BATCH_OUTCOME).toEqual({ review: 'completed', queued: 'dropped', idle: 'dropped' })
})

it('carries what a worker\'s Session says beyond the ticket: that it waits for the operator inside its turn', () => {
  // It is not the ticket's to know: to it the worker is working. It comes from the worker's own Session, by its id.
  const view = tasksView(host(running, { waiting: sessionId => sessionId === 'worker-run' }))
  const byId = Object.fromEntries(view.tasks.map(task => [task.id, task]))
  // A worker that runs and waits for the operator keeps saying it runs.
  expect(byId.run).toMatchObject({ id: 'run', stage: 'working', live: true, waiting: true })
  // Nothing to say is said by leaving the field out, for every other worker and for a ticket with no worker yet.
  for (const id of ['answer', 'review', 'queue', 'idle']) expect('waiting' in byId[id]!).toBe(false)
})

it('returns every open ticket, however many there are, and reads the main Session as idle when it is', () => {
  // The canvas shows them all; the composer dock lists the first few and counts the rest.
  const many = Array.from({ length: DOCK_TASKS + 3 }, (_, index) => ticket(`t${index}`, { updatedAt: at(index + 2) }))
  const view = tasksView(host(many, { active: false }))
  expect(view).toMatchObject({ active: false, total: DOCK_TASKS + 3 })
  expect(view).not.toHaveProperty('omitted')
  expect(view.tasks).toHaveLength(DOCK_TASKS + 3)
  // Newest first within a rank.
  expect(view.tasks[0]!.id).toBe(`t${DOCK_TASKS + 2}`)
})

it('writes the ticket line without the characters that would close or break it', () => {
  expect(ticketLine('abc', '修复登录')).toBe('[ticket abc · 修复登录]')
  // One run of such characters becomes one space.
  expect(ticketLine('abc', '修复[登录]\n跳转')).toBe('[ticket abc · 修复 登录 跳转]')
  expect(operatorQuestion('abc', '修复登录', '到哪一步了？')).toBe(
    'The operator asks from the Superagent task canvas; answer here.\n[ticket abc · 修复登录]\n到哪一步了？')
})

it('reads a todo list and the reply that ended a turn, and nothing else', () => {
  expect(todosOf({ todos: [{ content: 'a', status: 'completed' }, { content: 'b', status: 'in_progress' }, { content: 'c', status: 'pending' }] }))
    .toEqual({ done: 1, total: 3, current: 'b' })
  expect(todosOf({ todos: [{ content: 'a', status: 'pending' }] })).toEqual({ done: 0, total: 1, current: '' })
  expect(todosOf({ todos: [] })).toEqual({ done: 0, total: 0, current: '' })
  expect(todosOf({ todos: 'none' })).toBeUndefined()
  expect(todosOf(undefined)).toBeUndefined()
  const message = (content: unknown) => ({ type: 'assistant/message', data: { message: { role: 'assistant', content } } })
  expect(replyText(message([{ type: 'text', text: '在补测试。' }]))).toBe('在补测试。')
  expect(replyText(message([{ type: 'reasoning', text: 'thinking' }, { type: 'text', text: '第一段' }, { type: 'text', text: '第二段' }])))
    .toBe('第一段\n\n第二段')
  // A step that calls tools goes on: its text is not the reply.
  expect(replyText(message([{ type: 'text', text: '先看一眼' }, { type: 'tool-call', id: 'c1', name: 'bash' }]))).toBeUndefined()
  expect(replyText(message([{ type: 'tool-call', id: 'c1', name: 'bash' }]))).toBeUndefined()
  expect(replyText(message([]))).toBeUndefined()
  expect(replyText({ type: 'user/message', data: { content: [{ type: 'text', text: 'hi' }] } })).toBeUndefined()
  expect(EXCHANGES).toBeGreaterThan(4)
})

type Handler = (req: unknown, res: unknown) => Promise<void>
/** Mount management HTTP routes on a fake web server, as `tests/http.spec.ts` does, and return a request helper. */
function serve(runtime: Partial<Record<keyof HttpHost, unknown>>) {
  let handler: Handler = async () => {}
  const ctx = { webServer: { host: '127.0.0.1', port: 3082, register: (route: { handler: Handler }) => { handler = route.handler; return () => {} } } }
  registerHttp(ctx as never, { ready: Promise.resolve(), ...runtime } as unknown as HttpHost)
  return async (method: string, path: string, body?: unknown) => {
    let status = 0, text = ''
    const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body))]
    const req = { method, url: `/orchestrator/api/${path}`, headers: { host: '127.0.0.1:3082', 'x-orchestrator-request': '1' },
      async *[Symbol.asyncIterator]() { yield* chunks } }
    await handler(req, { writeHead: (code: number) => { status = code }, end: (data: string) => { text = data } })
    return { status, body: JSON.parse(text) as Record<string, unknown> }
  }
}

it('carries the workspace tower missions with the tickets, and still answers when the tower cannot be read', async () => {
  const missions = [{ id: 'M1', title: 'fix the parser', status: 'active', kind: 'build', branch: 'feat/parser', live: true,
    tasks: { done: 1, total: 2 }, blockers: 0 }]
  // The route reads the main Session through seven readers besides the tickets, so the host stands in for all of them.
  const base = { masterId: 'master', store: { tickets: { open: () => [] }, settings: () => ({ paused: false,
    executor: { maxWorkers: 2 } }) }, sessions: { active: () => false, waiting: () => false, todoList: () => undefined,
    toolNow: () => undefined, children: () => [], conversation: () => [] }, executor: { running: () => false },
    archive: { archivedSessionIds: () => [] } }
  const withTower = await serve({ ...base, tower: async () => ({ workspace: '/workspace', missions }) })('GET', 'tasks')
  expect(withTower.body.tower).toEqual({ workspace: '/workspace', missions })
  // A tower whose state cannot be read costs the missions, never the ticket list.
  const broken = await serve({ ...base, tower: async () => { throw new Error('EACCES') } })('GET', 'tasks')
  expect(broken.status).toBe(200)
  expect(broken.body.tower).toBeUndefined()
  expect(broken.body.tasks).toEqual([])
})

it('answers the task list from the store, the executor and the sessions, and carries a question to the main Session', async () => {
  const ask = vi.fn(), stored = ticket('abc', { title: '修复登录', assignments: [started] }),
    left = ticket('def', { title: '补测试', assignments: [review] })
  const call = serve({ masterId: 'master', store: { tickets: { open: () => [stored, left], get: (id: string) => id === 'abc' ? stored : undefined },
    settings: () => ({ paused: true, executor: { maxWorkers: 3 } }) },
    executor: { running: (item: Ticket) => item.id === 'abc' },
    sessions: { active: () => false, todoList: () => undefined, toolNow: (id: string) => id === 'worker-abc' ? { name: 'bash', since: 'now' } : undefined,
      waiting: (id: string) => id === 'worker-abc',
      children: () => [{ id: 'child-a', parentId: 'master', title: '读者', origin: 'subagent', live: true }],
      conversation: () => [], ask },
    archive: { archivedSessionIds: () => [] } })
  const read = await call('GET', 'tasks')
  expect(read.status).toBe(200)
  // What the worker's Session says comes from the sessions, as its running state comes from the executor.
  expect(read.body).toMatchObject({ masterId: 'master', active: false, paused: true, maxWorkers: 3, running: 1, awaiting: 1, total: 2,
    // The report left for review reads before the worker that runs, each in its group; its worker is idle and settled its turn,
    // so the dock may archive its Session, which the running worker's may not be.
    tasks: [{ id: 'def', title: '补测试', bucket: 'review', live: false, sessionId: 'worker-def', canArchive: true },
      { id: 'abc', title: '修复登录', bucket: 'running', live: true, sessionId: 'worker-abc', tool: { name: 'bash', since: 'now' }, waiting: true }],
    children: [{ id: 'child-a', parentId: 'master', title: '读者', origin: 'subagent', live: true }], conversation: [] })
  expect((read.body.tasks as { canArchive?: true }[])[1]).not.toHaveProperty('canArchive')
  // The groups are counted as the list is grouped: each count is the number of tasks of that group, an empty group included.
  expect(read.body.buckets).toEqual({ failed: 0, answer: 0, review: 1, running: 1, queued: 0, idle: 0 })
  const tasks = read.body.tasks as { bucket: string }[]
  for (const [bucket, count] of Object.entries(read.body.buckets as Record<string, number>)) {
    expect(tasks.filter(task => task.bucket === bucket)).toHaveLength(count)
  }
  const asked = await call('POST', 'tasks/abc/ask', { question: '  到哪一步了？ ' })
  expect(asked).toEqual({ status: 200, body: { delivered: 'queued' } })
  expect(ask).toHaveBeenCalledOnce()
  const [requestId, text, question] = ask.mock.calls[0]! as [string, string, string]
  expect(requestId).toMatch(/^ask:abc:\d+$/)
  expect(text).toBe(operatorQuestion('abc', '修复登录', '到哪一步了？'))
  expect(question).toBe('到哪一步了？')
  // An unknown ticket, a blank question and a body that is not the question's are refused, and carry nothing.
  expect((await call('POST', 'tasks/zzz/ask', { question: 'hi' })).status).toBe(404)
  expect((await call('POST', 'tasks/abc/ask', { question: '   ' })).status).toBe(400)
  expect((await call('POST', 'tasks/abc/ask', { text: 'hi' })).status).toBe(400)
  expect(ask).toHaveBeenCalledOnce()
})
