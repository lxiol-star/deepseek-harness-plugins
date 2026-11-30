// @vitest-environment jsdom
/** The task dock above the main Session's composer. */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { beforeEach, expect, it, vi } from 'vitest'
import type { TaskBucket } from '../src/app/views/tasks.ts'
import { ticketBucket } from '../src/app/views/tasks.ts'
import type { ArchivePreview, ArchivePreviewTicket, TaskView, TasksView } from '../src/client/api.ts'
import {
  archiveBlocked, askThroughComposer, dockDot, dockGroups, outcomeText, problemText, readCollapsed, readFolded, sizeText, TaskDock, taskProgress, taskQuestion,
  warningText, type DockInput, type DockInputActions, type UseInput,
} from '../src/client/dock.tsx'
import { zh } from '../src/client/locales.ts'
import { all, click, find, settle, tab, translator, type as typeInto, composerHook } from './fixtures/panel.tsx'
import { server, usePanelServer } from './fixtures/panel-server.ts'

/** An open ticket as the host lists it, in the bucket its stage puts it in unless the test says otherwise. */
const task = (id: string, fields: Partial<TaskView> = {}): TaskView => {
  const stage = fields.stage ?? 'working'
  return { id, title: `任务 ${id}`, stage, bucket: ticketBucket({ stage, action: fields.action }), summary: '',
    sessionId: `worker-${id}`, createdAt: '2026-11-24T10:00:00.000Z', startedAt: '2026-11-24T10:05:00.000Z', updatedAt: '2026-11-24T10:06:00.000Z',
    live: false, ...fields }
}
/** The bucket counts the host sends with the list: every bucket, each counting the tickets of it in the list. */
const buckets = (tasks: TaskView[]): Record<TaskBucket, number> =>
  tasks.reduce((counts, task) => ({ ...counts, [task.bucket]: counts[task.bucket]! + 1 }), { failed: 0, answer: 0, review: 0, running: 0, queued: 0, idle: 0 })
const snapshot = (tasks: TaskView[], fields: Partial<TasksView> = {}): TasksView => ({ masterId: 'master', active: false, paused: false,
  maxWorkers: 2, running: tasks.filter(item => item.live).length, awaiting: tasks.filter(item => item.stage === 'person').length,
  queued: tasks.filter(item => item.action === 'queued').length, total: tasks.length, buckets: buckets(tasks), tasks, children: [], conversation: [], ...fields })
const running = (id: string) => task(id, { live: true, summary: '已改两个文件', todos: { done: 1, total: 3, current: '补测试' } })
const review = (id: string) => task(id, { stage: 'person', action: 'review', note: { text: 'PR #42 待验收', error: false } })
const answer = (id: string) => task(id, { stage: 'person', action: 'answer', note: { text: '用哪种蓝？', error: false } })
const failed = (id: string) => task(id, { stage: 'person', action: 'failed', note: { text: 'LlmError: 429', error: true } })
const noSession = (id: string) => ({ ...failed(id), sessionId: '' })
const queued = (id: string) => task(id, { action: 'queued', sessionId: '' })
const idle = (id: string) => task(id, { stage: 'idle', summary: '等待 CI', sessionId: '' })
/** The group headers of the list, in order. */
const headers = () => all('.dt-dock-list .dt-dock-group .dt-dock-toggle')
const cards = () => all('.dt-dock-list .dt-dock-card')
/** The words of every button of a card. */
const words = (card: Element) => [...card.querySelectorAll('button')].map(button => button.textContent)

// jsdom gives an opaque origin no storage: a Map stands in for it, so the dock remembers what the operator collapsed and folded.
const stored = new Map<string, string>()
// The fake server unstubs every global after each test, so the storage is stubbed again before each one.
beforeEach(() => {
  stored.clear()
  vi.stubGlobal('localStorage', { getItem: (name: string) => stored.get(name) ?? null, setItem: (name: string, value: string) => { stored.set(name, value) } })
})
beforeEach(() => stored.clear())

interface Mount { sessionId?: string; input?: DockInput; inputActions?: DockInputActions; useInput?: UseInput
  openSession?: (id: string) => Promise<void>; openPanel?: () => void }
let root: Root | undefined, container: HTMLElement | undefined
const opened = vi.fn(async (_id: string) => {}), openPanel = vi.fn()
function unmount() { act(() => { root?.unmount() }); root = undefined; container?.remove() }
async function mount(overrides: Mount = {}) {
  unmount()
  container = document.createElement('div'); document.body.append(container)
  root = createRoot(container)
  await act(async () => { root!.render(<TaskDock t={translator(zh)} intervalMs={60000} sessionId="master" openSession={opened} openPanel={openPanel} {...overrides} />) })
  await settle()
}
usePanelServer(unmount)

it('renders nothing in another Session, and nothing while no ticket is open', async () => {
  server.tasks = snapshot([running('a')])
  await mount({ sessionId: 'other' })
  expect(document.querySelector('.dt-dock')).toBeNull()
  expect(all('.dt-dock-card')).toEqual([])
  server.tasks = snapshot([])
  await mount()
  expect(document.querySelector('.dt-dock')).toBeNull()
})

it('lists the main Session\'s open tickets by group, each headed by its name and its number, with the stage and progress of every card', async () => {
  // The host ranks the list, what waits for a person before what runs; the dock keeps that order.
  server.tasks = snapshot([review('b'), running('a'), queued('c')], { running: 1, awaiting: 1, queued: 1, total: 3 })
  await mount()
  expect(headers().map(header => header.textContent)).toEqual(['待你审阅 (1)', '执行中 (1)', '其他 (1)'])
  // The others wait for nobody: the dock folds them until the operator opens them, and lists none of them.
  expect(cards().map(card => card.dataset.bucket)).toEqual(['review', 'running'])
  expect(document.querySelector('.dt-dock-count')?.textContent).toBe('3')
  expect(document.querySelector('.dt-dock-summary')?.textContent).toBe('1 个执行中1 个待你处理1 个排队')
  // Each group counts itself, so the dock counts nothing beyond what it lists.
  expect(document.querySelector('.dt-dock')?.textContent).not.toContain('还有')
  // What waits for the person says what for, and the cards are numbered on across the groups.
  expect(cards()[0]!.querySelector('.dt-dock-name')?.textContent).toBe('1. 任务 b')
  expect(cards()[0]!.querySelector('.dt-stage')?.textContent).toBe('待验收')
  expect(cards()[0]!.querySelector('.dt-dock-ellipsis')?.textContent).toBe('PR #42 待验收')
  // A running worker: its checklist, its report and that it runs now.
  expect(cards()[1]!.querySelector('.dt-dock-name')?.textContent).toBe('2. 任务 a')
  expect(cards()[1]!.querySelector('.dt-dock-ratio')?.textContent).toBe('1/3')
  expect(cards()[1]!.querySelector('.dt-dock-ellipsis')?.textContent).toBe('补测试')
  expect(cards()[1]!.querySelector('.dt-dock-live')?.textContent).toBe('执行器运行中')
  expect(cards()[1]!.querySelector('.dt-stage')?.textContent).toBe('执行中')
  // A ticket still waiting for a worker says nothing about one.
  expect(headers()[2]!.getAttribute('aria-expanded')).toBe('false')
  // A ticket left for review opens its worker's Session by its own action (see the test of that), so it has no second link;
  // every other card with a worker offers its Session, and every card the tick that selects it.
  expect(cards().map(card => card.querySelector('.dt-dock-open')?.textContent ?? null)).toEqual([null, '执行器会话'])
  expect(all('.dt-dock-check')).toHaveLength(2)
  expect(document.querySelector('.dt-dock-ask')).toBeNull()
  // Opening the others lists them, under a header that still counts them.
  await click('其他 (1)')
  expect(headers()[2]!.textContent).toBe('其他 (1)')
  expect(cards().map(card => card.dataset.bucket)).toEqual(['review', 'running', 'queued'])
  expect(cards()[2]!.querySelector('.dt-dock-name')?.textContent).toBe('3. 任务 c')
  expect(cards()[2]!.querySelector('.dt-stage')?.textContent).toBe('排队中')
  expect(cards()[2]!.querySelector('.dt-dock-meta')?.textContent).not.toContain('执行器')
  expect(cards()[2]!.querySelector('.dt-dock-open')).toBeNull()
  expect(all('.dt-dock-check')).toHaveLength(3)
})

it('folds the others until the operator opens them and remembers that, while a group of theirs folded on request is open again on the next mount', async () => {
  // Nothing stored yet: the others alone are folded.
  expect(readFolded()).toBe(true)
  server.tasks = snapshot([failed('f'), answer('q'), review('r'), running('a'), queued('c'), idle('i')])
  await mount()
  expect(headers().map(header => [header.textContent, header.getAttribute('aria-expanded'), header.title]))
    .toEqual([['需处理 (1)', 'true', '收起「需处理」'], ['等你回答 (1)', 'true', '收起「等你回答」'], ['待你审阅 (1)', 'true', '收起「待你审阅」'],
      ['执行中 (1)', 'true', '收起「执行中」'], ['其他 (2)', 'false', '展开「其他」']])
  // A folded group lists none of its tickets and takes nothing from the cards the others may list.
  expect(cards().map(card => card.dataset.bucket)).toEqual(['failed', 'answer', 'review', 'running'])
  await click('其他 (2)')
  expect(stored.get('dsh-superagent.dock.folded')).toBe('0')
  expect(readFolded()).toBe(false)
  // The queue comes before the idle tickets, as the host ranks them.
  expect(cards().map(card => card.dataset.bucket)).toEqual(['failed', 'answer', 'review', 'running', 'queued', 'idle'])
  // A group the operator chooses to fold folds too, for this mount only: nothing of theirs is written down, so a ticket that
  // comes later is never hidden by an old choice.
  await click('待你审阅 (1)')
  expect(headers()[2]!.title).toBe('展开「待你审阅」')
  expect(cards().map(card => card.dataset.bucket)).toEqual(['failed', 'answer', 'running', 'queued', 'idle'])
  // A ticket ticked before its group was folded stays the one the question is about.
  await click(all('.dt-dock-check')[0]!)
  await click('需处理 (1)')
  expect(document.querySelector('.dt-dock-target')?.textContent).toBe('就「任务 f」提问')
  expect(stored.get('dsh-superagent.dock.folded')).toBe('0')
  await mount()
  // A new mount, as a reload or another opening of the Session makes, finds the others as the operator left them, and every
  // group of theirs open.
  expect(headers().map(header => header.getAttribute('aria-expanded'))).toEqual(['true', 'true', 'true', 'true', 'true'])
  await click('其他 (2)')
  expect(stored.get('dsh-superagent.dock.folded')).toBe('1')
  await mount()
  expect(headers().map(header => header.getAttribute('aria-expanded'))).toEqual(['true', 'true', 'true', 'true', 'false'])
  expect(cards().map(card => card.dataset.bucket)).toEqual(['failed', 'answer', 'review', 'running'])
  // Anything but the operator's own opening folds the others: a value that is not a flag, or a storage that cannot be read.
  stored.set('dsh-superagent.dock.folded', '["review"]')
  expect(readFolded()).toBe(true)
  stored.delete('dsh-superagent.dock.folded')
  expect(readFolded()).toBe(true)
  expect(readFolded({ getItem: () => { throw new Error('denied') } })).toBe(true)
  expect(readFolded({ getItem: () => '0' })).toBe(false)
})

it('shares its cards among the open groups from the first on, and counts every group whole', () => {
  const many = Array.from({ length: 15 }, (_, index) => running(`r${index}`))
  const tasks = [...many, review('b'), queued('c'), idle('i')]
  const shape = (groups: ReturnType<typeof dockGroups>) => groups.map(group => [group.group, group.total, group.folded, group.tasks.map(task => task.id)])
  // Fifteen running tickets take the dock's cards; the review after them still shows its one, and the others are folded.
  expect(shape(dockGroups(tasks, ['other']))).toEqual([['running', 15, false, many.slice(0, 12).map(task => task.id)], ['review', 1, false, ['b']], ['other', 2, true, []]])
  // A smaller budget cuts the first group and nothing else it reaches.
  expect(shape(dockGroups(tasks, ['other'], 3))).toEqual([['running', 15, false, ['r0', 'r1', 'r2']], ['review', 1, false, ['b']], ['other', 2, true, []]])
  // A folded group takes nothing from the budget, and an open one onto an exhausted budget still shows its first ticket.
  expect(shape(dockGroups(tasks, ['review']))).toEqual([['running', 15, false, many.slice(0, 12).map(task => task.id)], ['review', 1, true, []], ['other', 2, false, ['c']]])
  // With nothing folded, the default of the function, every group is open.
  expect(dockGroups(tasks).map(group => group.folded)).toEqual([false, false, false])
  // A group with no ticket has no header.
  expect(dockGroups([review('b')]).map(group => group.group)).toEqual(['review'])
  // A ticket whose bucket this build has no header for is one of the others, not a header of a name nobody gave it.
  const stray = task('s', { bucket: 'paused' as TaskView['bucket'] }), nameless = { ...task('n'), bucket: undefined } as unknown as TaskView
  expect(dockGroups([review('b'), stray, nameless]).map(group => [group.group, group.tasks.map(task => task.id)])).toEqual([['review', ['b']], ['other', ['s', 'n']]])
})

it('offers a ticket left for review its report to read first, and the close of it as a control of its own', async () => {
  server.tasks = snapshot([review('b'), running('a'), answer('q')])
  await mount()
  const [left] = cards()
  expect(left!.dataset.bucket).toBe('review')
  // The report button opens the worker's Session where the report is, and does nothing else: there is no second link to that
  // Session. Closing is behind the `⋯` beside it, its own control, which opens the ticket's menu and tells the host nothing
  // yet, so one is never pressed for the other; how the ticket ends is decided in the dialog the menu opens, after reading.
  expect(words(left!)).toEqual(['查看报告', '⋯'])
  expect(left!.querySelector('.dt-dock-open')).toBeNull()
  await click('查看报告')
  expect(opened).toHaveBeenCalledOnce()
  expect(opened).toHaveBeenCalledWith('worker-b')
  // The other groups keep the link to the worker's Session, beside the menu every card has, which sits on the card's first row.
  expect(cards().slice(1).map(card => words(card))).toEqual([['⋯', '执行器会话'], ['⋯', '执行器会话']])
})

const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')
const menu = () => document.querySelector<HTMLElement>('[role="menu"]')
/** The `⋯` of a card, which opens that ticket's menu. */
const more = (card: HTMLElement) => card.querySelector<HTMLElement>('.dt-dock-more')!
/** Opens a card's menu and chooses closing from it: the way to the close dialog, since the menu holds more than closing. */
const openClose = async (card: HTMLElement) => { await click(more(card)); await click(find('关闭工单…')) }
const pickedOutcome = () => all('[role="tab"][aria-selected="true"]').map(tab => tab.textContent)
const sent = (path: string) => server.requests.filter(request => request.method === 'POST' && request.path === path)
/** What the dock says with no ticket ticked, where its notices go. */
const said = () => document.querySelector('.dt-dock-head [role="status"]')?.textContent ?? null

it('closes one ticket as the operator picks, after a dialog that says what will happen, and tells the host once', async () => {
  server.tasks = snapshot([review('b'), running('a')])
  server.closeUnread = 2
  await mount()
  // The spy is the file's, so what earlier tests opened is counted apart from what this one does.
  const sessionsOpened = opened.mock.calls.length
  const button = more(cards()[0]!)
  // The `⋯` names the ticket and says it opens a menu, not a dialog; the menu lists what can be done to the ticket, and its
  // close item is the one that opens a dialog. Focus comes to the first item as the menu opens, the arrows move between the
  // items and wrap round, and Escape closes the menu with focus back on the button, nothing sent.
  expect(button.getAttribute('aria-haspopup')).toBe('menu')
  expect(button.getAttribute('aria-label')).toBe(zh['dock.menu'].replace('{title}', '任务 b'))
  button.focus()
  await click(button)
  expect(button.getAttribute('aria-expanded')).toBe('true')
  const close = find('关闭工单…')
  expect(close.getAttribute('aria-haspopup')).toBe('dialog')
  expect(all('[role="menuitem"]').map(item => item.textContent)).toEqual([zh['dock.closeMenu'], zh['dock.archiveMenu']])
  expect(document.activeElement).toBe(close)
  const archive = find(zh['dock.archiveMenu'])
  await act(async () => { close.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })) })
  expect(document.activeElement).toBe(archive)
  await act(async () => { archive.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })) })
  expect(document.activeElement).toBe(close)
  await act(async () => { close.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
  await settle()
  expect(menu()).toBeNull()
  expect(button.getAttribute('aria-expanded')).toBeNull()
  expect(document.activeElement).toBe(button)
  expect(server.requests.filter(request => request.method === 'POST')).toEqual([])
  await click(button)
  await click(find('关闭工单…'))
  // The dialog names the ticket and offers the outcome the group suggests — work left for review is done — with its reason in words.
  expect(dialog()!.textContent).toContain(zh['dock.closeOneLead'].replace('{title}', '任务 b'))
  expect(pickedOutcome()).toEqual(['已完成'])
  expect(dialog()!.textContent).toContain(zh['dock.closeHint.completed'])
  expect(dialog()!.textContent).toContain(zh['dock.closeUnreadHint'])
  expect(sent('tickets/close')).toEqual([])
  // Focus came into the dialog, and Escape gives it back to the button that opened it, with nothing sent.
  expect(document.activeElement).toBe(dialog())
  await act(async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
  await settle()
  expect(dialog()).toBeNull()
  expect(document.activeElement).toBe(button)
  expect(sent('tickets/close')).toEqual([])
  await click(button)
  await click(find('关闭工单…'))
  await click(tab('人工停止'))
  expect(pickedOutcome()).toEqual(['人工停止'])
  expect(dialog()!.textContent).toContain(zh['dock.closeHint.stopped'])
  await typeInto(document.querySelector<HTMLInputElement>('[role="dialog"] input')!, '方向变了')
  await click('确认关闭')
  // One request, with the outcome picked and the reason typed; the dialog goes, and the dock says what became of the ticket.
  expect(server.closes).toEqual([{ ticket_id: 'b', outcome: 'stopped', reason: '方向变了' }])
  expect(dialog()).toBeNull()
  expect(said()).toBe(zh['dock.closedOne'].replace('{title}', '任务 b') + zh['dock.closedUnread'].replace('{count}', '2'))
  // The `⋯` is its own control: closing never opened the worker's Session.
  expect(opened.mock.calls.length).toBe(sessionsOpened)
})

it('closes a ticket without a reason when none is typed, as the outcome the group suggested', async () => {
  server.tasks = snapshot([running('a')])
  await mount()
  await openClose(cards()[0]!)
  // Work that runs is stopped by closing it, which is the outcome offered first.
  expect(pickedOutcome()).toEqual(['人工停止'])
  await click('确认关闭')
  expect(server.closes).toEqual([{ ticket_id: 'a', outcome: 'stopped' }])
  expect(said()).toBe(zh['dock.closedOne'].replace('{title}', '任务 a'))
})

it('offers a batch only where one outcome fits the whole group, and closes the review group as completed after the host\'s preview', async () => {
  server.closePreview = { token: 'tok-1', outcome: 'completed', unreadWillDrop: 2, tickets: [
    { id: 'b', title: '任务 b', bucket: 'review', progress: '8/8', unread: 2 }, { id: 'c', title: '任务 c', bucket: 'review', unread: 0 }] }
  server.closeResult = { outcome: 'completed', closed: ['b', 'c'], skipped: [], unreadDropped: 2 }
  server.tasks = snapshot([failed('f'), review('b'), answer('q'), running('a'), review('c')])
  await mount()
  // The failed, the questions, and the work that runs have no batch: each of their tickets takes a person's own judgement.
  expect(all('.dt-dock-batch').map(button => [button.dataset.group, button.textContent])).toEqual([['review', '全部标记完成']])
  await click('全部标记完成')
  // The host is asked what would end for that group alone, and the dialog is its list: the tickets, their progress, and what
  // each end lets go. The running ticket and the rest are not in it.
  expect(server.closePreviews).toEqual([['review']])
  expect(sent('tickets/close')).toEqual([])
  expect(all('[data-ticket]').map(item => [item.dataset.ticket, item.textContent])).toEqual([
    ['b', '任务 b8/82 条未读'], ['c', '任务 c']])
  expect(dialog()!.textContent).toContain(zh['dock.closeBatchLead'].replace('{count}', '2'))
  expect(dialog()!.querySelector('[role="alert"]')?.textContent).toBe(zh['dock.closeUnreadMany'].replace('{count}', '2'))
  // A batch has the one outcome of its group, said and not offered: nothing in the list takes another.
  expect(dialog()!.textContent).toContain(zh['dock.closeOutcome'] + zh['outcome.completed'])
  expect(pickedOutcome()).toEqual([])
  await click('确认关闭')
  // One request, carrying the token of that list and nothing else: what closes is what was shown.
  expect(server.closeConfirms).toEqual(['tok-1'])
  expect(sent('tickets/close')).toEqual([])
  expect(dialog()).toBeNull()
  expect(said()).toBe(zh['dock.closedBatch'].replace('{count}', '2'))
})

it('closes the queue and the idle tickets together as dropped, from their header, without unfolding them', async () => {
  server.closePreview = { token: 'tok-2', outcome: 'dropped', unreadWillDrop: 0, tickets: [
    { id: 'q', title: '任务 q', bucket: 'queued', unread: 0 }, { id: 'i', title: '任务 i', bucket: 'idle', unread: 0 }] }
  server.tasks = snapshot([queued('q'), idle('i')])
  await mount()
  expect(cards()).toEqual([])
  expect(all('.dt-dock-batch').map(button => [button.dataset.group, button.textContent])).toEqual([['other', '全部关闭（无需处理）']])
  await click('全部关闭（无需处理）')
  expect(server.closePreviews).toEqual([['queued', 'idle']])
  expect(all('[data-ticket]').map(item => item.dataset.ticket)).toEqual(['q', 'i'])
  // Nothing is dropped unread here, and the dialog says so as plainly as it would have warned.
  expect(dialog()!.querySelector('[role="alert"]')).toBeNull()
  expect(dialog()!.textContent).toContain(zh['dock.closeUnreadNone'])
  await click('取消')
  expect(dialog()).toBeNull()
  expect(server.closeConfirms).toEqual([])
})

it('reports what a confirm left alone, and refuses to confirm twice', async () => {
  server.closePreview = { token: 'tok-3', outcome: 'completed', unreadWillDrop: 0, tickets: [{ id: 'b', title: '任务 b', bucket: 'review', unread: 0 },
    { id: 'c', title: '任务 c', bucket: 'review', unread: 0 }] }
  server.closeResult = { outcome: 'completed', closed: ['b'], skipped: [{ id: 'c', reason: 'ended' }], unreadDropped: 0 }
  server.tasks = snapshot([review('b'), review('c')])
  await mount()
  await click('全部标记完成')
  await click('确认关闭')
  expect(server.closeConfirms).toEqual(['tok-3'])
  // A ticket that ended on its own between the preview and the confirm is named in the count, not closed nor forgotten.
  expect(said()).toBe(zh['dock.closedBatch'].replace('{count}', '1') + zh['dock.closedSkipped'].replace('{count}', '1'))
  // The token is spent: a second confirm would need a second preview, and the dock sends none.
  expect(server.closeConfirms).toHaveLength(1)
})

it('says when the host refuses a preview or a confirm, and sends no close of its own', async () => {
  server.tasks = snapshot([review('b')])
  server.closeRefused = 'The review group is not closed in bulk: each of its tickets takes a person\'s own judgement.'
  await mount()
  await click('全部标记完成')
  expect(dialog()).toBeNull()
  expect(said()).toBe(server.closeRefused)
  expect(server.closeConfirms).toEqual([])
  // A confirm the host refuses — a preview that expired — closes the dialog: its list is no longer what the host would close.
  server.closeRefused = undefined
  server.closePreview = { token: 'tok-4', outcome: 'completed', unreadWillDrop: 0, tickets: [{ id: 'b', title: '任务 b', bucket: 'review', unread: 0 }] }
  server.closeConfirmRefused = 'This preview expired or was confirmed already. Preview the group again.'
  await click('全部标记完成')
  expect(dialog()).not.toBeNull()
  await click('确认关闭')
  expect(dialog()).toBeNull()
  expect(said()).toBe(server.closeConfirmRefused)
  expect(sent('tickets/close')).toEqual([])
})

it('says a group has nothing to close instead of asking for a confirm of an empty list', async () => {
  server.closePreview = { token: 'tok-5', outcome: 'completed', unreadWillDrop: 0, tickets: [] }
  server.tasks = snapshot([review('b')])
  await mount()
  await click('全部标记完成')
  expect(dialog()).toBeNull()
  expect(said()).toBe(zh['dock.closeEmpty'])
  expect(server.closeConfirms).toEqual([])
})

it('collapses to its pill, remembers that, and expands again', async () => {
  server.tasks = snapshot([running('a')], { running: 1 })
  await mount()
  expect(readCollapsed()).toBe(false)
  await click('收起任务列表')
  expect(document.querySelector('.dt-dock')?.hasAttribute('data-collapsed')).toBe(true)
  expect(document.querySelector('.dt-dock-list')).toBeNull()
  expect(document.querySelector('.dt-dock-count')?.textContent).toBe('1')
  expect(readCollapsed()).toBe(true)
  await mount()
  // A new mount, as a reload or another opening of the Session makes, finds it as the operator left it.
  expect(document.querySelector('.dt-dock')?.hasAttribute('data-collapsed')).toBe(true)
  await click('展开任务列表')
  expect(document.querySelector('.dt-dock')?.hasAttribute('data-collapsed')).toBe(false)
  expect(all('.dt-dock-card')).toHaveLength(1)
  expect(readCollapsed()).toBe(false)
})

it('asks the main Session about the ticked ticket through its composer', async () => {
  server.tasks = snapshot([running('a'), review('b')])
  const actions = { captureInsertion: vi.fn(() => 'span'), insertText: vi.fn(() => true), submit: vi.fn() }
  await mount({ input: { draft: '', attachmentIds: [], phase: 'plain' }, inputActions: actions })
  await click(all('.dt-dock-check')[1]!)
  expect(document.querySelector('.dt-dock-target')?.textContent).toBe('就「任务 b」提问')
  expect(boxes().map(box => box.checked)).toEqual([false, true])
  // Nothing to send until there is a question.
  expect(findAsk().disabled).toBe(true)
  await typeInto(document.querySelector<HTMLInputElement>('.dt-dock-question input')!, '现在可以合并吗？')
  expect(findAsk().disabled).toBe(false)
  await click(findAsk())
  expect(actions.insertText).toHaveBeenCalledWith(taskQuestion('b', '任务 b', '现在可以合并吗？'), 'span')
  expect(actions.submit).toHaveBeenCalledOnce()
  // Asked: the tick and the question are gone.
  expect(document.querySelector('.dt-dock-ask')).toBeNull()
  expect(boxes().map(box => box.checked)).toEqual([false, false])
})

it('keeps the operator\'s own draft and attachments out of the question, and says why it did not ask', async () => {
  server.tasks = snapshot([running('a')])
  const actions = { captureInsertion: vi.fn(() => 'span'), insertText: vi.fn(() => true), submit: vi.fn() }
  await mount({ input: { draft: '还没写完的话', attachmentIds: [], phase: 'plain' }, inputActions: actions })
  await ask('a', '到哪一步了？')
  expect(actions.submit).not.toHaveBeenCalled()
  expect(document.querySelector('.dt-dock-notice')?.textContent).toBe(zh['dock.draftBusy'])
  await mount({ input: { draft: '', attachmentIds: ['file-1'], phase: 'plain' }, inputActions: actions })
  await ask('a', '到哪一步了？')
  expect(actions.submit).not.toHaveBeenCalled()
  expect(document.querySelector('.dt-dock-notice')?.textContent).toBe(zh['dock.draftBusy'])
  await mount({ input: { draft: '', attachmentIds: [], phase: 'sending' }, inputActions: actions })
  await ask('a', '到哪一步了？')
  expect(actions.submit).not.toHaveBeenCalled()
  expect(document.querySelector('.dt-dock-notice')?.textContent).toBe(zh['dock.sending'])
  // A composer that changed between the question and the insert asks for another press.
  await mount({ input: { draft: '', attachmentIds: [], phase: 'plain' }, inputActions: { ...actions, insertText: vi.fn(() => false) } })
  await ask('a', '到哪一步了？')
  expect(actions.submit).not.toHaveBeenCalled()
  expect(document.querySelector('.dt-dock-notice')?.textContent).toBe(zh['dock.changed'])
  expect(document.querySelector('.dt-dock-ask')).not.toBeNull()
  // Cancelling drops the tick.
  await click('取消')
  expect(document.querySelector('.dt-dock-ask')).toBeNull()
})

it('says when the host passes no composer actions, and opens the canvas and a worker\'s Session', async () => {
  server.tasks = snapshot([running('a')])
  await mount()
  await ask('a', '到哪一步了？')
  expect(document.querySelector('.dt-dock-notice')?.textContent).toBe(zh['dock.unsupported'])
  await click('打开画布')
  expect(openPanel).toHaveBeenCalledOnce()
  await click('执行器会话')
  expect(opened).toHaveBeenCalledWith('worker-a')
})

const boxes = () => all('.dt-dock-check') as HTMLInputElement[]
const findAsk = () => all('button').find(button => button.textContent?.trim() === '提问') as HTMLButtonElement
async function ask(id: string, question: string) {
  const index = all('.dt-dock-card').findIndex(card => card.textContent?.includes(`任务 ${id}`))
  await click(boxes()[index]!)
  await typeInto(document.querySelector<HTMLInputElement>('.dt-dock-question input')!, question)
  await click(findAsk())
  await settle()
}

it('writes a question into the composer only where it is safe to', () => {
  const idle = { draft: '', attachmentIds: [], phase: 'plain' }
  const span = vi.fn(() => 'span'), insert = vi.fn(() => true), submit = vi.fn()
  expect(askThroughComposer(idle, { captureInsertion: span, insertText: insert, submit }, 'hi')).toBe('sent')
  expect(insert).toHaveBeenCalledWith('hi', 'span')
  expect(submit).toHaveBeenCalledOnce()
  // Without a guarded insert, the draft is replaced; without either, nothing can be asked.
  const setDraft = vi.fn()
  expect(askThroughComposer(idle, { setDraft, submit }, 'hi')).toBe('sent')
  expect(setDraft).toHaveBeenCalledWith('hi')
  expect(askThroughComposer(idle, undefined, 'hi')).toBe('unsupported')
  expect(askThroughComposer(idle, { setDraft }, 'hi')).toBe('unsupported')
  // A composer whose state cannot be read may hold a draft: nothing is written into it.
  const draftsBefore = setDraft.mock.calls.length, submittedBefore = submit.mock.calls.length
  expect(askThroughComposer(undefined, { setDraft, submit }, 'hi')).toBe('unknown')
  expect(setDraft.mock.calls.length).toBe(draftsBefore)
  expect(submit.mock.calls.length).toBe(submittedBefore)
  // A command the operator typed is being handled: not a submission in flight, but not theirs to write over either.
  const settled = submit.mock.calls.length
  expect(askThroughComposer({ ...idle, phase: 'adjudicating' }, { captureInsertion: span, insertText: insert, submit }, 'hi')).toBe('busy')
  expect(askThroughComposer({ ...idle, phase: 'claimed' }, { captureInsertion: span, insertText: insert, submit }, 'hi')).toBe('busy')
  expect(askThroughComposer({ ...idle, phase: 'submitting' }, { captureInsertion: span, insertText: insert, submit }, 'hi')).toBe('sending')
  expect(askThroughComposer({ ...idle, phase: 'sending' }, { captureInsertion: span, insertText: insert, submit }, 'hi')).toBe('sending')
  expect(submit.mock.calls.length).toBe(settled)
  expect(insert.mock.calls.length).toBe(1)
})

it('says what the worker is doing right now, not only what it reported', async () => {
  server.tasks = snapshot([task('a', { live: true, tool: { name: 'read', since: '2026-11-24T10:06:00.000Z' } }),
    task('b', { tool: { name: 'bash', since: '2026-11-24T10:06:00.000Z' } })])
  await mount()
  const lines = [...document.querySelectorAll('.dt-dock-tool')].map(node => node.textContent)
  expect(lines).toEqual([zh['dock.toolNow'].replace('{tool}', zh['tool.read']), zh['dock.toolNow'].replace('{tool}', zh['tool.bash'])])
  // A tool the copy does not name is shown as the Host names it, so a new tool still reads.
  server.tasks = snapshot([task('c', { tool: { name: 'some_new_tool', since: '2026-11-24T10:06:00.000Z' } })])
  await mount()
  expect(document.querySelector('.dt-dock-tool')?.textContent).toContain('some_new_tool')
})

it('reads the composer as it is when asking, not as it was when the dock rendered', async () => {
  server.tasks = snapshot([running('a')])
  const actions = { captureInsertion: vi.fn(() => 'span'), insertText: vi.fn(() => true), submit: vi.fn() }
  // The slot's snapshot says the composer is empty; the live hook says the operator is typing.
  const empty: DockInput = { draft: '', attachmentIds: [], phase: 'plain' }
  const typing: DockInput = { draft: '写到一半的话', attachmentIds: [], phase: 'plain' }
  await mount({ input: empty, inputActions: actions, useInput: composerHook(typing) })
  await ask('a', '到哪一步了？')
  expect(actions.submit).not.toHaveBeenCalled()
  expect(actions.insertText).not.toHaveBeenCalled()
  expect(document.querySelector('.dt-dock-notice')?.textContent).toBe(zh['dock.draftBusy'])
  // The draft is sent: now the live hook agrees with the snapshot, and the question goes.
  await mount({ input: empty, inputActions: actions, useInput: composerHook(empty) })
  await ask('a', '到哪一步了？')
  expect(actions.submit).toHaveBeenCalledOnce()
  expect(document.querySelector('.dt-dock-notice')).toBeNull()
})

it('says why it did not ask, and confirms when it did', async () => {
  server.tasks = snapshot([running('a')])
  const actions = { captureInsertion: vi.fn(() => 'span'), insertText: vi.fn(() => true), submit: vi.fn() }
  await mount({ inputActions: actions })
  await ask('a', '到哪一步了？')
  expect(document.querySelector('.dt-dock-notice')?.textContent).toBe(zh['dock.unknown'])
  // A ticket is ticked now, and the ask form names it: the instruction to tick one is gone rather than repeated.
  expect(document.querySelector('.dt-dock-hint')).toBeNull()
  expect(document.querySelector('.dt-dock-target')?.textContent).toContain(zh['dock.askAbout'].replace('{title}', '任务 a'))
})

it('summarizes a task list with one dot and names what a task is doing', () => {
  expect(dockDot([])).toBe('idle')
  expect(dockDot([queued('a')])).toBe('idle')
  expect(dockDot([task('a')])).toBe('ongoing')
  expect(dockDot([review('a'), running('b')])).toBe('warning')
  expect(dockDot([task('a', { stage: 'person', action: 'failed' })])).toBe('error')
  expect(taskProgress(translator(zh), running('a'))).toEqual({ ratio: '1/3', text: '补测试' })
  expect(taskProgress(translator(zh), task('a', { summary: '已改两个文件' }))).toEqual({ text: '已改两个文件' })
  expect(taskProgress(translator(zh), review('a'))).toEqual({ text: 'PR #42 待验收' })
  expect(taskProgress(translator(zh), task('a', { todos: { done: 2, total: 2, current: '' } }))).toEqual({ ratio: '2/2', text: '' })
  expect(taskQuestion('a', '任务 a', '到哪一步了？')).toBe('[ticket a · 任务 a]\n到哪一步了？')
})

// Archiving a worker Session to Notion from the card's menu, and from the close dialog's box.
/** A ticket the dock may archive now, as the Host says of a worker that settled its turn. */
const settled = (id: string): TaskView => ({ ...review(id), canArchive: true })
/** What the Host answered an archive preview, for the tickets named. */
const previewOf = (tickets: ArchivePreviewTicket[]): { state: 'ready'; token: string; expires: number; tickets: ArchivePreviewTicket[] } =>
  ({ state: 'ready', token: 'archive-token', expires: Date.now() + 300_000, tickets })
const shown = (id: string, warnings: ArchivePreview['tickets'][number]['warnings'] = []): ArchivePreviewTicket =>
  ({ id, title: `任务 ${id}`, sessionId: `worker-${id}`, pages: 1, bytes: 2048, warnings })
/** Opens a card's menu and chooses archiving from it. */
const openArchive = async (card: HTMLElement) => { await click(more(card)); await click(zh['dock.archiveMenu']) }
/** The card of ticket `id`. */
const cardOf = (id: string): HTMLElement => cards().find(card => card.querySelector('.dt-dock-name')!.textContent!.includes(`任务 ${id}`))!
/** The item of the open menu by its words. */
const item = (name: string): HTMLElement => all('[role="menuitem"]').find(entry => entry.textContent === name)!
const box = () => document.querySelector<HTMLInputElement>('[role="dialog"] input[type="checkbox"]')!

it('offers, behind the `⋯`, to archive the worker Session of a ticket that may be, and words why another\'s may not', async () => {
  server.tasks = snapshot([settled('b'), running('a'), answer('q'), noSession('f')])
  await mount()
  // Notion was asked of once, as the dock came to show tickets.
  expect(server.requests.filter(request => request.path === 'archive/status')).toHaveLength(1)
  await click(more(cardOf('b')))
  expect(item(zh['dock.archiveMenu']).getAttribute('aria-disabled')).toBeNull()
  await click(more(cardOf('a')))
  // A worker that still runs, one that has not finished its turn, and a ticket with no Session yet: each says why, before it is clicked.
  expect(item(zh['dock.archiveMenu']).getAttribute('aria-disabled')).toBe('true')
  expect(item(zh['dock.archiveMenu']).title).toBe(zh['dock.archiveBlocked.live'])
  await click(more(cardOf('q')))
  expect(item(zh['dock.archiveMenu']).title).toBe(zh['dock.archiveBlocked.report'])
  await click(more(cardOf('f')))
  expect(item(zh['dock.archiveMenu']).title).toBe(zh['dock.archiveBlocked.none'])
  // A press outside the menu closes it, with nothing asked of the Host, and so does focus leaving it.
  await act(async () => { document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })) })
  await settle()
  expect(menu()).toBeNull()
  await click(more(cardOf('b')))
  expect(menu()).not.toBeNull()
  await act(async () => { item(zh['dock.closeMenu']).dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: document.body })) })
  await settle()
  expect(menu()).toBeNull()
  expect(server.archivePreviews).toEqual([])
})

it('greys the archive out, saying what keeps Notion away, and sends nothing when it is pressed anyway', async () => {
  server.archiveStatus = { available: false, problem: 'ntn-logged-out', detail: 'ntn auth token exited 1' }
  server.tasks = snapshot([settled('b')])
  await mount()
  await click(more(cards()[0]!))
  const away = item(zh['dock.archiveMenu'])
  expect(away.getAttribute('aria-disabled')).toBe('true')
  expect(away.title).toBe(zh['dock.archiveBlocked.unavailable'].replace('{problem}', zh['archiveProblem.ntn-logged-out']))
  // Pressed anyway, it does nothing: the menu stays, nothing is asked, and no dialog opens.
  await click(away)
  expect(menu()).not.toBeNull()
  expect(dialog()).toBeNull()
  expect(server.archivePreviews).toEqual([])
  // A missing skill reads as itself, and a problem the dock has no words for as the Host words it.
  const t = translator(zh)
  expect(problemText(t, 'skill-missing')).toBe(zh['archiveProblem.skill-missing'])
  expect(problemText(t, 'ntn-missing')).toBe(zh['archiveProblem.ntn-missing'])
  expect(problemText(t, 'something-new', 'the Host said this')).toBe('the Host said this')
  expect(problemText(t, 'something-new')).toBe('something-new')
})

it('archives from the menu after the Host\'s preview: the confirm sends the token back, and the card then says where the pages are', async () => {
  server.archivePreview = previewOf([shown('b', [{ kind: 'intranet', count: 2 }, { kind: 'split', count: 3 }, { kind: 'clipped', count: 4 }])])
  server.archiveResult = { state: 'archived', tickets: [{ id: 'b', state: 'archived', pages: 3, hidden: true,
    notion: ['https://www.notion.so/b-1', 'https://www.notion.so/b-2', 'https://www.notion.so/b-3'] }] }
  server.tasks = snapshot([settled('b')])
  await mount()
  await openArchive(cards()[0]!)
  // The Host is asked to render and scan that ticket alone; the dialog is what the pages hold, and nothing is confirmed yet.
  expect(server.archivePreviews).toEqual([['b']])
  expect(dialog()!.textContent).toContain(zh['dock.archiveLead'])
  expect(dialog()!.textContent).toContain(zh['dock.archiveTicketLine'].replace('{title}', '任务 b').replace('{pages}', '1').replace('{bytes}', '2K'))
  expect(dialog()!.textContent).toContain(zh['dock.archiveWarning.intranet'].replace('{count}', '2'))
  expect(dialog()!.textContent).toContain(zh['dock.archiveWarning.split'].replace('{count}', '3'))
  expect(dialog()!.textContent).toContain(zh['dock.archiveWarning.clipped'].replace('{count}', '4'))
  expect(server.archiveConfirms).toEqual([])
  await click(zh['dock.archiveConfirm'])
  // The token alone goes back, once; the result is the dialog's, with a link to every page, and the dock's notice says the same.
  expect(server.archiveConfirms).toEqual(['archive-token'])
  expect(dialog()!.textContent).toContain(zh['dock.archiveResult.archived'].replace('{title}', '任务 b').replace('{pages}', '3'))
  expect(all('[role="dialog"] a').map(link => [link.textContent, link.getAttribute('href')])).toEqual([
    ['Notion 第 1 页', 'https://www.notion.so/b-1'], ['Notion 第 2 页', 'https://www.notion.so/b-2'], ['Notion 第 3 页', 'https://www.notion.so/b-3']])
  expect(said()).toContain(zh['dock.archiveResult.archived'].replace('{title}', '任务 b').replace('{pages}', '3'))
  await click(zh['close'])
  expect(dialog()).toBeNull()
})

it('stops at the preview on a credential-shaped line, and offers nothing to confirm', async () => {
  server.archivePreview = { state: 'blocked', tickets: [shown('b', [{ kind: 'secret', page: 1, line: 12, name: 'high/github token' }])] }
  server.tasks = snapshot([settled('b')])
  await mount()
  await openArchive(cards()[0]!)
  expect(dialog()!.textContent).toContain(zh['dock.archiveBlockedLead'])
  expect(dialog()!.textContent).toContain(zh['dock.archiveWarning.secret'].replace('{page}', '1').replace('{line}', '12').replace('{name}', 'high/github token'))
  // Its footer offers to close the dialog, and nothing else: there is no confirm to press.
  expect(all('[role="dialog"] .dt-modal-footer button').map(button => button.textContent)).toEqual([zh['close']])
  await click(zh['close'])
  expect(dialog()).toBeNull()
  expect(server.archiveConfirms).toEqual([])
})

it('says when the skill\'s gate stopped a page at the confirm, or a page failed, and that nothing was hidden', async () => {
  server.archivePreview = previewOf([shown('b')])
  server.archiveResult = { state: 'failed-gated', tickets: [{ id: 'b', state: 'failed-gated', pages: 0, notion: [], hidden: false,
    reason: 'page 1 stopped by the skill\'s gate', gated: [{ page: 1, line: 12, name: 'high/github token' }] }] }
  server.tasks = snapshot([settled('b')])
  await mount()
  await openArchive(cards()[0]!)
  await click(zh['dock.archiveConfirm'])
  expect(dialog()!.textContent).toContain(zh['dock.archiveResult.failed-gated'].replace('{title}', '任务 b')
    .replace('{where}', zh['dock.archiveGatedAt'].replace('{page}', '1').replace('{line}', '12').replace('{name}', 'high/github token')))
  expect(said()).toBe(zh['dock.archiveResult.failed-gated'].replace('{title}', '任务 b')
    .replace('{where}', zh['dock.archiveGatedAt'].replace('{page}', '1').replace('{line}', '12').replace('{name}', 'high/github token')))
  await click(zh['close'])
  // An ordinary failure says what the Host said of the page, and keeps the link to what went up before it.
  server.archiveResult = { state: 'failed', tickets: [{ id: 'b', state: 'failed', pages: 1, notion: ['https://www.notion.so/b-1'], hidden: false, reason: 'page 2: ⛔ 网络不可达' }] }
  await openArchive(cards()[0]!)
  await click(zh['dock.archiveConfirm'])
  expect(dialog()!.textContent).toContain(zh['dock.archiveResult.failed'].replace('{title}', '任务 b').replace('{reason}', 'page 2: ⛔ 网络不可达'))
  expect(all('[role="dialog"] a').map(link => link.getAttribute('href'))).toEqual(['https://www.notion.so/b-1'])
  // A preview the Host refuses is said and ends the dialog's asking; a confirm that expired too.
  server.archiveResult = undefined
  server.archiveConfirmRefused = zh['userError.archivePreviewExpired']
  await click(zh['close'])
  await openArchive(cards()[0]!)
  await click(zh['dock.archiveConfirm'])
  expect(dialog()!.textContent).toContain(zh['userError.archivePreviewExpired'])
  expect(dialog()!.textContent).not.toContain(zh['dock.archiveConfirm'])
})

it('closes with the box ticked: the archive comes first, under its own preview, and the close follows it', async () => {
  server.archivePreview = previewOf([shown('b')])
  server.archiveResult = { state: 'archived', tickets: [{ id: 'b', state: 'archived', pages: 1, hidden: true, notion: ['https://www.notion.so/b-1'] }] }
  server.tasks = snapshot([settled('b')])
  await mount()
  await openClose(cards()[0]!)
  // The box is offered for a ticket whose worker settled its turn, and nothing happens for it until the confirm.
  expect(box().closest('label')!.textContent).toBe(zh['dock.alsoArchive'])
  expect(box().disabled).toBe(false)
  expect(box().checked).toBe(false)
  await click(box())
  expect(box().checked).toBe(true)
  await click(zh['dock.closeConfirm'])
  // The Host is asked what the pages hold; the dialog turns to them, and nothing is closed yet.
  expect(server.archivePreviews).toEqual([['b']])
  expect(server.closes).toEqual([])
  expect(dialog()!.querySelector('.dt-modal-description')!.textContent).toBe(zh['dock.archiveTitle'])
  await click(zh['dock.archiveAndClose'])
  // The archive confirmed, then the ticket closed as the dialog had it, with no reason typed; the notice says both.
  expect(server.archiveConfirms).toEqual(['archive-token'])
  expect(server.closes).toEqual([{ ticket_id: 'b', outcome: 'completed' }])
  expect(dialog()).toBeNull()
  expect(said()).toBe(zh['dock.closedOne'].replace('{title}', '任务 b') + zh['dock.closeArchived'].replace('{title}', '任务 b'))
})

it('leaves the close to the person when the archive stops, and closes without it when the box is cleared', async () => {
  server.archivePreview = { state: 'blocked', tickets: [shown('b', [{ kind: 'secret', page: 2, line: 30, name: 'assignment:password' }])] }
  server.tasks = snapshot([settled('b')])
  await mount()
  await openClose(cards()[0]!)
  await click(box())
  await click(zh['dock.closeConfirm'])
  expect(dialog()!.textContent).toContain(zh['dock.archiveBlockedLead'])
  expect(server.closes).toEqual([])
  expect(server.archiveConfirms).toEqual([])
  // Back to the close, where the box is still ticked: clearing it closes the ticket alone.
  await click(zh['dock.back'])
  expect(pickedOutcome()).toEqual(['已完成'])
  expect(box().checked).toBe(true)
  await click(box())
  await click(zh['dock.closeConfirm'])
  expect(server.closes).toEqual([{ ticket_id: 'b', outcome: 'completed' }])
  // A preview the Host refused offers the close alone, or the way back to the dialog.
  server.archiveRefused = zh['userError.archiveUnavailable'].replace('{problem}', zh['archiveProblem.ntn-missing'])
  server.tasks = snapshot([settled('c')])
  await mount()
  await openClose(cardOf('c'))
  await click(box())
  await click(zh['dock.closeConfirm'])
  expect(dialog()!.textContent).toContain(zh['userError.archiveUnavailable'].replace('{problem}', zh['archiveProblem.ntn-missing']))
  await click(zh['dock.closeOnly'])
  expect(server.closes.at(-1)).toEqual({ ticket_id: 'c', outcome: 'completed' })
  expect(dialog()).toBeNull()
})

it('offers no box for a ticket whose worker still runs, and none to tick while Notion is away', async () => {
  server.tasks = snapshot([running('a'), settled('b')])
  await mount()
  await openClose(cardOf('a'))
  expect(document.querySelector('[role="dialog"] input[type="checkbox"]')).toBeNull()
  await click(zh['cancel'])
  server.archiveStatus = { available: false, problem: 'skill-missing', detail: 'no scripts/session_push.py under /skills' }
  await mount()
  await openClose(cardOf('b'))
  expect(box().disabled).toBe(true)
  expect(box().closest('label')!.title).toBe(zh['dock.archiveBlocked.unavailable'].replace('{problem}', zh['archiveProblem.skill-missing']))
})

it('shows an archived Session\'s pages on its card, and brings the Session back on request', async () => {
  server.tasks = snapshot([{ ...review('b'), archived: { at: '2026-11-30T10:06:00.000Z', pages: 2, notion: ['https://www.notion.so/b-1', 'https://www.notion.so/b-2'] } },
    task('h', { hidden: true })])
  await mount()
  const [archived, hidden] = cards()
  expect(archived!.querySelector('.dt-dock-archive')!.textContent).toBe(zh['dock.archivedBadge'] + zh['dock.notionLink'].replace('{page}', '1') + zh['dock.notionLink'].replace('{page}', '2'))
  expect([...archived!.querySelectorAll('a')].map(link => [link.textContent, link.target, link.rel])).toEqual([
    ['Notion 第 1 页', '_blank', 'noopener noreferrer'], ['Notion 第 2 页', '_blank', 'noopener noreferrer']])
  // A Session hidden without pages in Notion says so, and no link goes with it.
  expect(hidden!.querySelector('[data-hidden]')!.textContent).toContain(zh['dock.hiddenBadge'])
  expect(hidden!.querySelectorAll('a')).toHaveLength(0)
  // Either is brought back from its menu, with the Host told once, and nothing archived again.
  await click(more(archived!))
  expect(all('[role="menuitem"]').map(entry => entry.textContent)).toEqual([zh['dock.closeMenu'], zh['dock.unarchiveMenu']])
  await click(zh['dock.unarchiveMenu'])
  expect(server.unarchives).toEqual(['b'])
  expect(said()).toBe(zh['dock.unarchived'].replace('{title}', '任务 b'))
  await click(more(hidden!))
  await click(zh['dock.unarchiveMenu'])
  expect(server.unarchives).toEqual(['b', 'h'])
  expect(server.archivePreviews).toEqual([])
})

it('words a blocked archive, a warning, an outcome and a size from what the Host says', () => {
  const t = translator(zh)
  expect(archiveBlocked(t, settled('a'), { available: true, skill: '/s' })).toBeUndefined()
  expect(archiveBlocked(t, settled('a'), undefined)).toBe(zh['dock.archiveBlocked.checking'])
  expect(archiveBlocked(t, settled('a'), { available: false, problem: 'skill-missing', detail: '' })).toBe(zh['dock.archiveBlocked.unavailable'].replace('{problem}', zh['archiveProblem.skill-missing']))
  expect(archiveBlocked(t, running('a'), { available: true, skill: '/s' })).toBe(zh['dock.archiveBlocked.live'])
  expect(archiveBlocked(t, review('a'), { available: true, skill: '/s' })).toBe(zh['dock.archiveBlocked.report'])
  expect(archiveBlocked(t, queued('a'), { available: true, skill: '/s' })).toBe(zh['dock.archiveBlocked.none'])
  expect(sizeText(999)).toBe('999')
  expect(sizeText(1000)).toBe('1K')
  expect(sizeText(150_000)).toBe('150K')
  expect(warningText(t, { kind: 'path', count: 3 })).toBe(zh['dock.archiveWarning.path'].replace('{count}', '3'))
  expect(warningText(t, { kind: 'secret', page: 2, line: 5, name: 'high/jwt' })).toBe(zh['dock.archiveWarning.secret'].replace('{page}', '2').replace('{line}', '5').replace('{name}', 'high/jwt'))
  const where = zh['dock.archiveGatedAt'].replace('{page}', '2').replace('{line}', '3').replace('{name}', 'high/jwt')
  expect(outcomeText(t, { id: 'a', state: 'failed-gated', pages: 1, notion: [], hidden: false, gated: [{ page: 2, line: 3, name: 'high/jwt' }] }, '任务 a'))
    .toBe(zh['dock.archiveResult.failed-gated'].replace('{title}', '任务 a').replace('{where}', where))
  // A gate that named no line is placed by its page alone, which is the one after the last that went up.
  expect(outcomeText(t, { id: 'a', state: 'failed-gated', pages: 1, notion: [], hidden: false }, '任务 a'))
    .toBe(zh['dock.archiveResult.failed-gated'].replace('{title}', '任务 a').replace('{where}', zh['dock.archiveNoGateLine'].replace('{page}', '2')))
  for (const skip of ['running', 'unsettled', 'gone', 'batch-stopped'] as const) {
    expect(outcomeText(t, { id: 'a', state: 'skipped', pages: 0, notion: [], hidden: false, skipped: skip }, '任务 a')).toBe(zh[`dock.archiveResult.skipped.${skip}`].replace('{title}', '任务 a'))
  }
  expect(outcomeText(t, { id: 'a', state: 'skipped', pages: 0, notion: [], hidden: false }, '任务 a')).toBe(zh['dock.archiveResult.skipped.batch-stopped'].replace('{title}', '任务 a'))
})
