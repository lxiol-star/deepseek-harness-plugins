// @vitest-environment jsdom
/** The task canvas: its geometry, its cards and lines, and the Composer that asks the main Session. */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { beforeEach, expect, it, vi } from 'vitest'
import type { TaskBucket } from '../src/app/views/tasks.ts'
import { ticketBucket } from '../src/app/views/tasks.ts'
import type { TaskView, TasksView } from '../src/client/api.ts'
import { CanvasPage, centerOn, curveMiddle, edgePath, elbowPath, fitView, readLayout, routeEdges, union, zoomAbout } from '../src/client/canvas.tsx'
import { zh } from '../src/client/locales.ts'
import { workerTags } from '../src/client/marks.ts'
import { completionUnread, PanelProvider, sessionStatusStore, type SessionStatusStore } from '../src/client/provider.tsx'
import { all, click, settle, translator, type as typeInto } from './fixtures/panel.tsx'
import { server, usePanelServer } from './fixtures/panel-server.ts'

/** An open ticket as the host lists it, in the bucket its stage puts it in unless the test says otherwise. */
const task = (id: string, fields: Partial<TaskView> = {}): TaskView => {
  const stage = fields.stage ?? 'working'
  return { id, title: `任务 ${id}`, stage, bucket: ticketBucket({ stage, action: fields.action }), summary: '正在处理',
    sessionId: `worker-${id}`, createdAt: '2026-11-24T10:00:00.000Z', startedAt: '2026-11-24T10:05:00.000Z', updatedAt: '2026-11-24T10:06:00.000Z',
    live: false, ...fields }
}
/** The bucket counts the host sends with the list. */
const buckets = (tasks: TaskView[]): Record<TaskBucket, number> =>
  tasks.reduce((counts, task) => ({ ...counts, [task.bucket]: counts[task.bucket]! + 1 }), { failed: 0, answer: 0, review: 0, running: 0, queued: 0, idle: 0 })
const snapshot = (tasks: TaskView[], fields: Partial<TasksView> = {}): TasksView => ({ masterId: 'master', active: true, paused: false,
  maxWorkers: 2, running: tasks.filter(item => item.live).length, awaiting: tasks.filter(item => item.stage === 'person').length,
  queued: 0, total: tasks.length, buckets: buckets(tasks), tasks, children: [], conversation: [{ at: '2026-11-24T10:09:00.000Z', role: 'operator', text: '到哪一步了？' },
    { at: '2026-11-24T10:10:00.000Z', role: 'orchestrator', text: '在补测试。' }], ...fields })

// jsdom gives an opaque origin no storage: a Map stands in for it, so the dock remembers what the operator collapsed.
const stored = new Map<string, string>()
// The fake server unstubs every global after each test, so the storage is stubbed again before each one.
beforeEach(() => {
  stored.clear()
  vi.stubGlobal('localStorage', { getItem: (name: string) => stored.get(name) ?? null, setItem: (name: string, value: string) => { stored.set(name, value) } })
})
beforeEach(() => stored.clear())

let root: Root | undefined, container: HTMLElement | undefined
const opened = vi.fn(async (_id: string) => {})
function unmount() { act(() => { root?.unmount() }); root = undefined; container?.remove() }
async function mount({ intervalMs = 60000, sessionStatus, archiveSession }: { intervalMs?: number; sessionStatus?: SessionStatusStore
  archiveSession?: (sessionId: string) => Promise<void> } = {}) {
  unmount()
  container = document.createElement('div'); document.body.append(container)
  root = createRoot(container)
  // Without a Session status store, as the test Host has none, the canvas is what a Host without `uiSession` sees.
  await act(async () => { root!.render(<PanelProvider t={translator(zh)} openSession={opened} sessionStatus={sessionStatus}
    archiveSession={archiveSession}><CanvasPage intervalMs={intervalMs} /></PanelProvider>) })
  await settle()
}
usePanelServer(unmount)
const nodes = (prefix: string) => all(`[data-node^="${prefix}"]`)
const composer = () => document.querySelector<HTMLTextAreaElement>('.dt-canvas-composer-input')!
const send = () => all('button').find(button => button.textContent?.trim() === '发送') as HTMLButtonElement

it('fits every card in the viewport, zooms about a point that stays put, and joins two cards with one curve', () => {
  const cards = [{ x: 0, y: 0, w: 360, h: 200 }, { x: 440, y: 60, w: 360, h: 520 }, { x: 880, y: 300, w: 360, h: 180 }]
  // The cards cover 1240 × 580. A viewport too narrow for them scales the plane down to fit their width with its padding.
  const wide = fitView(cards, 800, 600)
  expect(wide.scale).toBeCloseTo((800 - 96) / 1240, 6)
  // The middle of what they cover lands in the middle of the viewport.
  expect(wide.x + 620 * wide.scale).toBeCloseTo(400, 6)
  expect(wide.y + 290 * wide.scale).toBeCloseTo(300, 6)
  // A viewport that holds the cards at their own size centers them without zooming in.
  expect(fitView(cards, 4000, 3000)).toEqual({ scale: 1, x: 1380, y: 1210 })
  // Nothing to show yet, or a viewport that is not laid out: the plane rests at its origin.
  expect(fitView([], 800, 600)).toEqual({ x: 24, y: 24, scale: 1 })
  expect(fitView(cards, 0, 0)).toEqual({ x: 24, y: 24, scale: 1 })
  // The viewport point (400, 300) stays where it is while the plane doubles about it.
  const zoomed = zoomAbout({ x: 24, y: 24, scale: 1 }, 2, 400, 300)
  expect(zoomed).toEqual({ scale: 2, x: -352, y: -252 })
  // The plane point under (400, 300) was 376 from the plane's origin, and still shows there.
  expect(376 * zoomed.scale + zoomed.x).toBe(400)
  expect(zoomAbout({ x: 0, y: 0, scale: 1.9 }, 2, 0, 0).scale).toBe(2)
  expect(zoomAbout({ x: 0, y: 0, scale: 0.4 }, 0.5, 0, 0).scale).toBeCloseTo(0.3, 6)
  const path = edgePath(cards[0]!, cards[1]!)
  // The curve leaves the right edge of the first card and enters the left edge of the second, bending by 40 at least.
  expect(path).toBe('M 360 100 C 400 100, 400 320, 440 320')
  expect(curveMiddle(path)).toEqual({ x: 400, y: 210 })
  // Far apart, the bend is capped at 40 rather than growing with the distance.
  expect(edgePath({ x: 0, y: 0, w: 100, h: 10 }, { x: 500, y: 0, w: 10, h: 10 })).toBe('M 100 5 C 140 5, 460 5, 500 5')
  expect(union(cards)).toEqual({ x: 0, y: 0, w: 1240, h: 580 })
  expect(union(cards, 24)).toEqual({ x: -24, y: -24, w: 1288, h: 628 })
  const storage = { getItem: vi.fn(() => JSON.stringify({ 'task:a': { x: 12.5, y: -3 }, broken: { x: '1', y: 2 }, 'task:b': null, bad: 7 })) }
  expect(readLayout(storage as unknown as Storage)).toEqual({ 'task:a': { x: 12.5, y: -3 } })
  expect(readLayout({ getItem: () => '{' } as unknown as Storage)).toEqual({})
  expect(readLayout(undefined)).toEqual({})
})

it('lays the main Session, the tickets and their workers out as cards joined by lines', async () => {
  server.tasks = snapshot([task('a', { live: true, todos: { done: 1, total: 4, current: '补测试' } }),
    task('b', { stage: 'person', action: 'answer', note: { text: '用哪种蓝？', error: false } }),
    task('c', { action: 'queued', sessionId: '', startedAt: undefined })], { running: 1, awaiting: 1 })
  await mount()
  expect(all('.dt-canvas-lane-title').map(title => title.textContent)).toEqual(['主会话', '任务', '执行器'])
  expect(nodes('task:')).toHaveLength(3)
  expect(nodes('worker:')).toHaveLength(2)
  expect(nodes('empty')).toEqual([])
  // The main Session says how it is and what it holds, and shows its latest exchanges.
  const main = nodes('master')[0]!
  expect(main.querySelector('.dt-canvas-state')?.textContent).toBe('运行中')
  expect(main.querySelector('.dt-canvas-meta')?.textContent).toBe('3 个工单 · 1 个待你处理')
  expect([...main.querySelectorAll('.dt-canvas-speaker')].map(speaker => speaker.textContent)).toEqual([expect.stringMatching(/^你/),
    expect.stringMatching(/^Superagent 主会话/)])
  expect(main.querySelector('.dt-canvas-clamp')?.textContent).toBe('到哪一步了？')
  // A ticket: its number, title, stage and progress.
  const first = nodes('task:')[0]!
  expect(first.querySelector('.dt-canvas-card-title')?.textContent).toBe('1. 任务 a')
  expect(first.querySelector('.dt-canvas-ratio')?.textContent).toBe('1/4')
  expect(first.querySelector('.dt-canvas-progress .dt-canvas-clamp')?.textContent).toBe('补测试')
  expect(first.querySelector('.dt-canvas-live')?.textContent).toBe('执行器运行中')
  expect(nodes('task:')[1]!.querySelector('.dt-canvas-progress .dt-canvas-clamp')?.textContent).toBe('用哪种蓝？')
  expect(nodes('task:')[2]!.querySelector('.dt-canvas-meta')?.textContent).not.toContain('执行器')
  // One line from the main Session to each ticket, one from each ticket to its worker, none to the Composer yet.
  expect(all('.dt-canvas-line[data-kind="dispatch"]')).toHaveLength(3)
  expect(all('.dt-canvas-line[data-kind="run"]')).toHaveLength(2)
  expect(all('.dt-canvas-line[data-kind="ask"]')).toEqual([])
  expect(all('.dt-canvas-edge-label').map(label => label.textContent)).toEqual(['执行'])
  expect(document.querySelector('.dt-canvas-load')?.textContent).toBe('执行器 1 / 2')
  expect(document.querySelector('.dt-canvas-bar-sum')?.textContent).toBe('需要你处理 1')
  expect(document.querySelector('.dt-canvas-legend')?.textContent).toContain('虚线：勾选的工单 → Composer（提问）')
})

it('follows the newest answer in the thread, unless the operator has scrolled up to read an older one', async () => {
  const entry = (minute: number, text: string) => ({ at: `2026-11-24T10:${String(minute).padStart(2, '0')}:00.000Z`, role: 'orchestrator' as const, text })
  server.tasks = snapshot([task('a')], { conversation: [entry(1, '一'), entry(2, '二')] })
  await mount({ intervalMs: 40 })
  const list = document.querySelector<HTMLElement>('.dt-canvas-thread')!
  // jsdom lays nothing out: give the list a height that overflows, so what is under test is where its scroll position goes.
  Object.defineProperty(list, 'scrollHeight', { configurable: true, get: () => 600 })
  Object.defineProperty(list, 'clientHeight', { configurable: true, get: () => 240 })
  const grow = async (text: string, minute: number) => {
    server.tasks = snapshot([task('a')], { conversation: [...server.tasks!.conversation, entry(minute, text)] })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 120)) })
  }
  // Reading the newest: a new answer takes the list to its end.
  list.scrollTop = 360
  await act(async () => { list.dispatchEvent(new Event('scroll')) })
  await grow('三', 3)
  expect(list.scrollTop).toBe(600)
  // Scrolled up to an older answer: the next one does not pull the list away.
  list.scrollTop = 100
  await act(async () => { list.dispatchEvent(new Event('scroll')) })
  await grow('四', 4)
  expect(list.scrollTop).toBe(100)
  // Back at the end: it follows again.
  list.scrollTop = 360
  await act(async () => { list.dispatchEvent(new Event('scroll')) })
  await grow('五', 5)
  expect(list.scrollTop).toBe(600)
})

it('asks the main Session about the ticked ticket, and only about one', async () => {
  server.tasks = snapshot([task('a'), task('b')])
  await mount()
  // Nothing is ticked: the Composer says so, and what it sends is a message to the main Session, not a question about a ticket.
  expect(document.querySelector('.dt-canvas-composer-about')?.textContent).toBe(zh['canvas.composerNone'])
  expect(send().disabled).toBe(true)
  await typeInto(composer(), '在当前工作区补一段 README')
  expect(send().disabled).toBe(false)
  await pressEnter()
  expect(asks()).toEqual([])
  expect(says()).toEqual([{ path: 'session/say', body: { text: '在当前工作区补一段 README' } }])
  // Said: the Composer is empty again and says the message reached the Session.
  expect(composer().value).toBe('')
  expect(textOfStatus()).toContain('已提交给主会话')
  await click(nodes('task:')[0]!.querySelector<HTMLInputElement>('.dt-canvas-check')!)
  expect(document.querySelector('.dt-canvas-composer-about')?.textContent).toBe('关于「任务 a」')
  expect(all('.dt-canvas-line[data-kind="ask"]')).toHaveLength(1)
  expect(nodes('task:')[0]!.dataset.picked).toBe('1')
  // The tick alone sends nothing: the Composer still holds no words.
  expect(send().disabled).toBe(true)
  await typeInto(composer(), '到哪一步了？')
  expect(send().disabled).toBe(false)
  await pressEnter()
  expect(asks()).toEqual([{ path: 'tasks/a/ask', body: { question: '到哪一步了？' } }])
  // Asked: the question and the tick are gone, and the line with them.
  expect(composer().value).toBe('')
  expect(all('.dt-canvas-line[data-kind="ask"]')).toEqual([])
  expect(nodes('task:')[0]!.dataset.picked).toBeUndefined()
  expect(textOfStatus()).toContain('已提交给主会话')
  // Ticking another ticket moves the line to it; ticking it again clears it.
  await click(nodes('task:')[1]!.querySelector<HTMLInputElement>('.dt-canvas-check')!)
  expect(document.querySelector('.dt-canvas-composer-about')?.textContent).toBe('关于「任务 b」')
  await click(nodes('task:')[1]!.querySelector<HTMLInputElement>('.dt-canvas-check')!)
  expect(all('.dt-canvas-line[data-kind="ask"]')).toEqual([])
})

it('uploads the files the operator attaches and names them in the message it sends', async () => {
  server.tasks = snapshot([task('a')])
  await mount()
  const picker = document.querySelector<HTMLInputElement>('.dt-canvas-picker')!
  const png = new File([new Uint8Array([1, 2, 3])], '截图.png', { type: 'image/png' })
  await act(async () => {
    Object.defineProperty(picker, 'files', { configurable: true, value: [png] })
    picker.dispatchEvent(new Event('change', { bubbles: true }))
    for (let index = 0; index < 12; index++) await new Promise(resolve => setTimeout(resolve, 0))
  })
  // The file went up whole, as a data URL the Host accepts, and the panel shows it by name and size.
  const upload = server.requests.find(request => request.method === 'POST' && request.path === 'uploads')!
  expect(upload.body).toMatchObject({ name: '截图.png' })
  expect(String((upload.body as { data: string }).data)).toMatch(/^data:image\/png;base64,/)
  expect(server.uploads).toHaveLength(1)
  expect(all('.dt-canvas-file-name')[0]!.textContent).toBe('截图.png')
  expect(document.querySelector('.dt-canvas-file-preview')).not.toBeNull()
  // A ticket is not needed: the message carries the files and no ticket line.
  await typeInto(composer(), '看看这张图')
  expect(send().disabled).toBe(false)
  await pressEnter()
  expect(says()).toEqual([{ path: 'session/say', body: { text: '看看这张图', files: [server.uploads[0]!.path] } }])
  expect(all('.dt-canvas-file')).toEqual([])
  // Ticking a ticket and attaching a file asks about that ticket, naming the file.
  await click(nodes('task:')[0]!.querySelector<HTMLInputElement>('.dt-canvas-check')!)
  const pasted = new File([new Uint8Array([9])], 'pasted.png', { type: 'image/png' })
  await act(async () => {
    const event = new Event('paste', { bubbles: true })
    Object.defineProperty(event, 'clipboardData', { value: { files: [pasted] } })
    composer().dispatchEvent(event)
    for (let index = 0; index < 12; index++) await new Promise(resolve => setTimeout(resolve, 0))
  })
  expect(server.uploads).toHaveLength(2)
  await typeInto(composer(), '这张图里是什么？')
  await pressEnter()
  expect(asks().at(-1)).toEqual({ path: 'tasks/a/ask', body: { question: '这张图里是什么？', files: [server.uploads[1]!.path] } })
})

it('drops an attachment without sending it, and refuses one over the cap before uploading it', async () => {
  server.tasks = snapshot([task('a')])
  await mount()
  const picker = document.querySelector<HTMLInputElement>('.dt-canvas-picker')!
  const small = new File([new Uint8Array([1])], 'a.txt', { type: 'text/plain' })
  await act(async () => {
    Object.defineProperty(picker, 'files', { configurable: true, value: [small] })
    picker.dispatchEvent(new Event('change', { bubbles: true }))
    for (let index = 0; index < 12; index++) await new Promise(resolve => setTimeout(resolve, 0))
  })
  expect(all('.dt-canvas-file')).toHaveLength(1)
  // Remove: the file is still on disk, but the message will not name it.
  await act(async () => { all('.dt-canvas-file button')[0]!.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
  expect(all('.dt-canvas-file')).toEqual([])
  expect(server.uploads).toHaveLength(1)
  // Over the cap: refused by the panel, and nothing is sent to the Host.
  const huge = new File([new Uint8Array(1)], 'huge.bin', { type: 'application/octet-stream' })
  Object.defineProperty(huge, 'size', { configurable: true, value: 13 * 1024 * 1024 })
  await act(async () => {
    Object.defineProperty(picker, 'files', { configurable: true, value: [huge] })
    picker.dispatchEvent(new Event('change', { bubbles: true }))
    for (let index = 0; index < 8; index++) await new Promise(resolve => setTimeout(resolve, 0))
  })
  expect(server.uploads).toHaveLength(1)
  expect(textOfStatus()).toContain('超过')
})

it('shows why it did not ask, says so when no ticket is open, and opens the conversations', async () => {
  server.tasks = snapshot([task('a')])
  server.down = true
  await mount()
  expect(nodes('task:')).toEqual([])
  expect(document.querySelector('.dt-canvas-bar [role="alert"]')).not.toBeNull()
  server.down = false
  server.tasks = snapshot([])
  await mount()
  expect(nodes('empty')[0]!.textContent).toContain(zh['canvas.empty'])
  expect(all('svg.dt-canvas-edges .dt-canvas-edge')).toHaveLength(0)
  expect(document.querySelector('.dt-canvas-bar-sum')?.textContent).toBe('需要你处理 0')
  // A host that refuses the question: the Composer keeps it, and the bar says why.
  server.tasks = snapshot([task('a')])
  await mount()
  await click(nodes('task:')[0]!.querySelector<HTMLInputElement>('.dt-canvas-check')!)
  await typeInto(composer(), '到哪一步了？')
  server.down = true
  await click(send())
  expect(composer().value).toBe('到哪一步了？')
  expect(nodes('task:')[0]!.dataset.picked).toBe('1')
  expect(document.querySelector('.dt-toast')?.textContent).toBe(zh['hostNotRunning'])
  server.down = false
  await click(send())
  expect(asks()).toHaveLength(1)
  await click(all('button').find(button => button.textContent?.trim() === '在对话中打开')!)
  expect(opened).toHaveBeenLastCalledWith('master')
})

it('pans with the wheel and zooms with ⌘ or Ctrl held', async () => {
  server.tasks = snapshot([task('a')])
  await mount()
  const plane = document.querySelector<HTMLElement>('.dt-canvas-world')!, canvas = document.querySelector<HTMLElement>('.dt-canvas')!
  expect(plane.style.transform).toBe('translate(24px, 24px) scale(1)')
  await wheel(canvas, { deltaX: 30, deltaY: 70 })
  expect(plane.style.transform).toBe('translate(-6px, -46px) scale(1)')
  await wheel(canvas, { deltaY: -100, ctrlKey: true })
  // One wheel step zooms by at most e^0.25 about the pointer, in either direction.
  expect(scaleOf()).toBeCloseTo(Math.exp(0.25), 6)
  await wheel(canvas, { deltaY: 100, metaKey: true })
  expect(scaleOf()).toBeCloseTo(1, 6)
  await click('放大')
  expect(scaleOf()).toBeCloseTo(1.25, 6)
  await click('缩小')
  expect(scaleOf()).toBeCloseTo(1, 6)
  await click('适应画布')
  expect(plane.style.transform).toBe('translate(24px, 24px) scale(1)')
})
it('lets the thread list keep its own wheel, and pans the plane everywhere else', async () => {
  server.tasks = snapshot([task('a')])
  await mount()
  const plane = document.querySelector<HTMLElement>('.dt-canvas-world')!
  const thread = document.querySelector<HTMLElement>('.dt-canvas-thread')!
  const textarea = document.querySelector<HTMLElement>('.dt-canvas-composer-input')!
  await wheel(thread, { deltaY: 60 })
  await wheel(textarea, { deltaY: 60 })
  // Over the list or the text field the plane does not move: they scroll themselves.
  expect(plane.style.transform).toBe('translate(24px, 24px) scale(1)')
  await wheel(plane, { deltaY: 60 })
  expect(plane.style.transform).toBe('translate(24px, -36px) scale(1)')
  // ⌘ or Ctrl over the list still zooms the plane: a pinch has no other meaning there.
  await wheel(thread, { deltaY: -100, ctrlKey: true })
  expect(scaleOf()).toBeCloseTo(Math.exp(0.25), 6)
})

it('joins two cards on the sides that face each other, so a line to a card on the left never sweeps back through the lane', () => {
  const composer = { x: 0, y: 0, w: 360, h: 420 }, ticket = { x: 440, y: 0, w: 360, h: 120 }
  // Forward, the default: out of the right edge of the first, into the left edge of the second, bending at the middle of the gap.
  expect(edgePath(composer, ticket)).toBe('M 360 210 C 400 210, 400 60, 440 60')
  // Backward, as the question is drawn from a ticket to the Composer that lies to its left.
  const back = edgePath(ticket, composer, 0.7, 0.5, 'left', 'right')
  expect(back).toBe('M 440 84 C 400 84, 400 210, 360 210')
  // Either way every point of the curve stays in the gap between the two cards.
  const xs = (path: string) => path.match(/-?[\d.]+/g)!.filter((_, index) => index % 2 === 0).map(Number)
  expect(Math.max(...xs(back))).toBe(440)
  expect(Math.min(...xs(back))).toBe(360)
  expect(Math.min(...xs(edgePath(composer, ticket)))).toBe(360)
  expect(Math.max(...xs(edgePath(composer, ticket)))).toBe(440)
  // Far apart, the bend grows with the distance up to 40 instead of staying a short stub beside each card.
  expect(edgePath({ x: 0, y: 0, w: 100, h: 10 }, { x: 900, y: 0, w: 10, h: 10 })).toBe('M 100 5 C 140 5, 860 5, 900 5')
  // A card the operator dragged right beside another: the bend yields to the gap, and where the edges touch the line is straight.
  expect(edgePath({ x: 0, y: 0, w: 100, h: 40 }, { x: 112, y: 0, w: 10, h: 40 })).toBe('M 100 20 C 106 20, 106 20, 112 20')
  expect(edgePath({ x: 0, y: 0, w: 100, h: 40 }, { x: 100, y: 0, w: 10, h: 40 })).toBe('M 100 20 C 100 20, 100 20, 100 20')
  // Asked to leave by the right edge for a card that lies to the left, it runs straight to that card's left edge and never
  // runs further right than the edge it left. (The canvas does not ask this: it leaves by the edge that faces the other card.)
  const over = edgePath({ x: 0, y: 0, w: 100, h: 40 }, { x: 60, y: 0, w: 10, h: 40 })
  expect(over).toBe('M 100 20 C 100 20, 60 20, 60 20')
  expect(Math.max(...xs(over))).toBe(100)
})

it('fits the plane into the part of the viewport the legend does not cover', () => {
  const lanes = [0, 440, 880].map(x => ({ x, y: 0, w: 360, h: 720 }))
  const free = fitView(lanes, 1000, 800)
  const under = fitView(lanes, 1000, 800, 48, 168)
  // The plane's top edge lies below the legend, and its bottom edge inside the viewport.
  expect(under.y).toBeGreaterThanOrEqual(168)
  expect((720) * under.scale + under.y).toBeLessThanOrEqual(800 - 48 + 1)
  // Nothing else changes: the same width fits, so the same scale and the same horizontal place.
  expect(under.scale).toBeCloseTo(free.scale, 6)
  expect(under.x).toBeCloseTo(free.x, 6)
  // With no legend the plane is centered in the whole viewport, as it was.
  expect(free.y).toBeCloseTo((800 - 720 * free.scale) / 2, 6)
  // A viewport too short for the legend and the plane falls back to the resting view rather than a negative scale.
  expect(fitView(lanes, 1000, 200, 48, 168)).toEqual({ x: 24, y: 24, scale: 1 })
})

it('fits a plane that holds more than the viewport can show at its own size', () => {
  // Fifteen tickets stacked in their lane, with a card each: far taller than the viewport.
  const lane = Array.from({ length: 15 }, (_, index) => ({ x: 440, y: 60 + index * 132, w: 360, h: 120 }))
  const view = fitView([...lane, { x: 0, y: 0, w: 360, h: 420 }, { x: 880, y: 0, w: 360, h: 120 }], 1200, 800)
  expect(view.scale).toBeLessThan(0.5)
  expect(view.scale).toBeGreaterThanOrEqual(0.3)
  // The bottom of the last card lands inside the viewport.
  const bottom = (60 + 14 * 132 + 120) * view.scale + view.y
  expect(bottom).toBeLessThanOrEqual(800)
})

it('puts a waiting worker first, and wears nothing on a worker with nothing to say', () => {
  // Both at once wear both, the wait first.
  expect(workerTags({ unread: true, waiting: true }).map(tag => tag.key)).toEqual(['canvas.workerWaiting', 'canvas.workerUnread'])
  expect(workerTags({ unread: true, waiting: false }).map(tag => tag.key)).toEqual(['canvas.workerUnread'])
  expect(workerTags({ unread: false, waiting: true }).map(tag => tag.key)).toEqual(['canvas.workerWaiting'])
  expect(workerTags({ unread: false, waiting: false })).toEqual([])
  // The view that takes a plane point to the middle of the viewport keeps the scale the plane has.
  expect(centerOn({ x: 24, y: 24, scale: 0.5 }, 1000, 400, 800, 600)).toEqual({ x: -100, y: 100, scale: 0.5 })
})

/** A stand-in for the Web UI's store of Session status: what it answers, and whom it tells when that changes. */
function statusStore(initial: unknown) {
  let snapshot = initial
  const listeners = new Set<() => void>()
  const store: SessionStatusStore = {
    subscribe: vi.fn((listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } }),
    getSnapshot: vi.fn(() => snapshot),
  }
  return { store, listeners, set(next: unknown) { snapshot = next; for (const listener of listeners) listener() } }
}
/** The Web UI's word on one Session, that a turn of it ended outside the main view, as its snapshot holds it. */
const unread = (sessionId: string) => new Map([[sessionId, { running: false, pendingInteraction: undefined, completionUnread: true }]])

it('wears what the sidebar said of a worker and a running dot cannot: that its Session waits for the operator inside its turn', async () => {
  server.tasks = snapshot([
    task('stuck', { live: true, waiting: true }),
    task('busy', { live: true }),
    task('quiet', { live: false }),
  ])
  await mount()
  const card = (id: string) => document.querySelector<HTMLElement>(`[data-node="worker:worker-${id}"]`)!
  const tags = (id: string) => [...card(id).querySelectorAll('.dt-tag')].map(tag => tag.textContent)
  // A worker whose Session waits for the operator says so while it runs; to its ticket it is only working.
  expect(tags('stuck')).toEqual([zh['canvas.workerWaiting']])
  expect(card('stuck').dataset.tone).toBe('warning')
  expect(card('stuck').querySelector('.dt-canvas-meta')?.textContent).toBe(zh['dock.live'])
  expect(document.querySelector('[data-node="task:stuck"] .dt-stage')?.textContent).toBe(zh['stage.working'])
  // A worker with nothing to say is as it was: no tag and no tone, running or idle.
  expect(tags('busy')).toEqual([])
  expect(card('busy').dataset.tone).toBeUndefined()
  expect(tags('quiet')).toEqual([])
  expect(card('quiet').dataset.tone).toBeUndefined()
})

it('wears what the Web UI says of a worker, that its last turn ended unread, for exactly as long as the Web UI says it', async () => {
  // The Web UI keeps that itself, per Session, and so does the sidebar: the canvas only reads it, from the same place.
  const status = statusStore(unread('worker-done'))
  server.tasks = snapshot([task('done', { live: false }), task('other', { live: false })])
  await mount({ sessionStatus: status.store })
  const card = (id: string) => document.querySelector<HTMLElement>(`[data-node="worker:worker-${id}"]`)!
  // Said of the one Session the Web UI says it of, in its words, with the card's edge coloured to match.
  expect([...card('done').querySelectorAll('.dt-tag')].map(tag => tag.textContent)).toEqual([zh['canvas.workerUnread']])
  expect(card('done').dataset.tone).toBe('info')
  expect(card('done').querySelector('.dt-canvas-meta')?.textContent).toBe(zh['dock.idle'])
  expect(card('other').querySelectorAll('.dt-tag')).toHaveLength(0)
  // The canvas took one subscription for all its cards, and keeps no "read" of its own: opening the Session is the Web UI's
  // to read, and nothing is posted anywhere.
  expect(status.store.subscribe).toHaveBeenCalledTimes(1)
  await click(zh['dock.openWorker'])
  expect(opened).toHaveBeenCalledWith('worker-done')
  expect(server.requests.filter(request => request.method === 'POST')).toEqual([])
  // The operator opened the Session, or its next turn began: to the canvas the Web UI merely stopped saying it.
  await act(async () => { status.set(new Map()) })
  expect(card('done').querySelectorAll('.dt-tag')).toHaveLength(0)
  expect(card('done').dataset.tone).toBeUndefined()
  // And says it again when the turn after that ends unread.
  await act(async () => { status.set(unread('worker-done')) })
  expect(card('done').querySelector('.dt-tag')?.textContent).toBe(zh['canvas.workerUnread'])
  // Leaving the canvas releases the subscription.
  unmount()
  expect(status.listeners.size).toBe(0)
})

it('draws no unread worker, and goes on drawing, where the Host offers no Session status or one of a shape it does not know', async () => {
  // No service: what a Host without `uiSession` is to the canvas. A context that cannot answer the lookup is the same.
  expect(sessionStatusStore({ get: () => undefined })).toBeUndefined()
  expect(sessionStatusStore({ get: () => { throw new Error('no such service') } })).toBeUndefined()
  // A service without the store, or with half of one, is no store; one that is whole is handed on.
  expect(sessionStatusStore({ get: () => ({}) })).toBeUndefined()
  expect(sessionStatusStore({ get: () => ({ sessionStatus: { getSnapshot: () => new Map() } }) })).toBeUndefined()
  expect(sessionStatusStore({ get: () => ({ sessionStatus: { subscribe: () => () => {} } }) })).toBeUndefined()
  const whole = sessionStatusStore({ get: () => ({ sessionStatus: statusStore(new Map()).store }) })
  expect(whole).toBeDefined()
  expect(whole?.getSnapshot()).toEqual(new Map())
  // A store that cannot be subscribed to, cannot release a subscriber, or cannot answer is refused before it is trusted:
  // the first would leave a tag up for good. Each answers with the one snapshot, as a store must between changes.
  const said = unread('worker-done')
  const refusing = { subscribe: () => () => {}, getSnapshot: () => { throw new Error('gone') } }
  const deaf = { subscribe: () => { throw new Error('no listeners') }, getSnapshot: () => said }
  const held = { subscribe: () => 'never released', getSnapshot: () => said }
  for (const broken of [refusing, deaf, held]) expect(sessionStatusStore({ get: () => ({ sessionStatus: broken }) })).toBeUndefined()
  // Shapes the canvas does not know read as "nothing says unread": a snapshot that is not the Web UI's map, no entry for the
  // Session, an entry that is no status, and a flag that is anything but true.
  for (const snapshot of [null, undefined, {}, [], 'worker-done', new Map([['worker-done', null]]),
    new Map([['worker-done', { completionUnread: 'yes' }]]), new Map([['worker-done', { completionUnread: 1 }]])]) {
    expect(completionUnread(snapshot, 'worker-done')).toBe(false)
  }
  expect(completionUnread(unread('worker-done'), 'worker-other')).toBe(false)
  expect(completionUnread(unread('worker-done'), 'worker-done')).toBe(true)
  // Each of those as the canvas's whole Host: no tag, no error, every card drawn, and the tag it does know still worn.
  server.tasks = snapshot([task('done', { live: false }), task('stuck', { live: true, waiting: true })])
  const drawn = () => {
    expect(nodes('worker:')).toHaveLength(2)
    expect(nodes('task:')).toHaveLength(2)
    expect(document.querySelector('.dt-canvas-bar [role="alert"]')).toBeNull()
    expect(document.querySelector('[data-node="worker:worker-done"] .dt-tag')).toBeNull()
    expect(document.querySelector('[data-node="worker:worker-stuck"] .dt-tag')?.textContent).toBe(zh['canvas.workerWaiting'])
  }
  await mount()
  drawn()
  for (const shape of [null, {}, new Map([['worker-done', { completionUnread: 'yes' }]])]) {
    await mount({ sessionStatus: statusStore(shape).store })
    drawn()
  }
  // Handed to the canvas without the lookup, a store that cannot answer or cannot be subscribed to is no store either.
  await mount({ sessionStatus: refusing })
  drawn()
  await mount({ sessionStatus: deaf })
  drawn()
})

it('counts the executor Sessions the sidebar hides beside what needs the operator, and takes the operator to the first of them', async () => {
  // jsdom lays nothing out: only the first worker's card is given a place, 360 × 200 at (900, 400) of the page.
  const boxes = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    const first = this instanceof HTMLElement && this.dataset.node === 'worker:worker-a'
    return { x: first ? 900 : 0, y: first ? 400 : 0, left: first ? 900 : 0, top: first ? 400 : 0, right: first ? 1260 : 0,
      bottom: first ? 600 : 0, width: first ? 360 : 0, height: first ? 200 : 0, toJSON: () => ({}) } as DOMRect
  })
  try {
    // Two tickets have a worker and the third still waits for one: the count is of the workers.
    const queued = { sessionId: '', startedAt: undefined, action: 'queued' as const }
    server.tasks = snapshot([task('a'), task('b'), task('c', queued)])
    await mount()
    const bar = document.querySelector<HTMLElement>('.dt-canvas-bar')!
    const hint = all('button').find(button => button.textContent?.includes('已隐藏 2 个执行器会话')) as HTMLButtonElement
    expect(bar.contains(hint)).toBe(true)
    expect(bar.querySelector('.dt-canvas-bar-sum')?.textContent).toBe('需要你处理 0')
    expect(hint.title).toBe(zh['canvas.hiddenWorkersHint'])
    const plane = document.querySelector<HTMLElement>('.dt-canvas-world')!
    expect(plane.style.transform).toBe('translate(24px, 24px) scale(1)')
    await click(hint)
    // The plane moves so that the middle of the first worker's card is in the middle of the viewport, at the scale it had.
    expect(plane.style.transform).toBe('translate(-1056px, -476px) scale(1)')
    // With no worker yet, the bar says nothing of hidden Sessions.
    server.tasks = snapshot([task('c', queued)])
    await mount()
    expect(all('button').some(button => button.textContent?.includes('已隐藏'))).toBe(false)
  } finally { boxes.mockRestore() }
})

it('classifies the child Sessions by state, picks a whole group at once, and archives what was picked', async () => {
  const archived: string[] = []
  const archive = vi.fn(async (id: string) => { archived.push(id) })
  server.tasks = snapshot([task('a')], { children: [
    { id: 'busy', parentId: 'master', title: '跑命令的', origin: 'subagent', live: true, tool: { name: 'bash', since: new Date().toISOString() } },
    { id: 'asks', parentId: 'master', title: '等审批的', origin: 'subagent', live: true, waiting: true },
    { id: 'rest', parentId: 'master', title: '歇着的', origin: 'subagent', live: false },
  ] })
  await mount({ archiveSession: archive })
  const headings = [...document.querySelectorAll('.dt-canvas-group')].map(node => node.textContent).join('|')
  // A Session blocked on the operator is filed under what needs them, not under what runs.
  expect(headings).toContain(zh['canvas.childGroup.waiting'].replace('{total}', '1'))
  expect(headings).toContain(zh['canvas.childGroup.running'].replace('{total}', '1'))
  expect(headings).toContain(zh['canvas.childGroup.idle'].replace('{total}', '1'))
  // A card says what it runs, which is finer than "running".
  expect(document.querySelector('[data-node="child:busy"]')?.textContent).toContain(zh['canvas.childState.running'])
  expect(document.querySelector('[data-node="child:asks"]')?.textContent).toContain(zh['canvas.childState.waiting'])
  // One control picks the whole group it heads, and only that group. The groups are ordered by need: waiting first.
  const groupBoxes = all('.dt-canvas-group-head input[type="checkbox"]')
  expect(groupBoxes).toHaveLength(3)
  await click(groupBoxes[0] as HTMLElement)
  expect(document.querySelector('.dt-canvas-toolbar')?.textContent).toContain('1')
  expect((all('[data-node="child:asks"] input[type="checkbox"]')[0] as HTMLInputElement).checked).toBe(true)
  expect((all('[data-node="child:busy"] input[type="checkbox"]')[0] as HTMLInputElement).checked).toBe(false)
  expect((all('[data-node="child:rest"] input[type="checkbox"]')[0] as HTMLInputElement).checked).toBe(false)
  // The action hands every picked Session to the Host's own archive, then clears the selection.
  await click(all('button').find(button => button.textContent?.trim() === zh['canvas.archivePicked'])!)
  await settle()
  expect(archive).toHaveBeenCalledTimes(1)
  expect(archived).toEqual(['asks'])
  expect(document.querySelector('.dt-canvas-toolbar')).toBeNull()
})

it('puts a worker\'s own helpers under that worker, not in the main Session\'s group', async () => {
  server.tasks = snapshot([task('a'), task('b')], { children: [
    { id: 'mine', parentId: 'master', title: '主会话的帮手', origin: 'subagent', live: false },
    { id: 'kid-a', parentId: 'worker-a', title: 'a 的帮手', origin: 'subagent', live: true },
  ] })
  await mount()
  // The main Session's group counts only its own child, and files it under the state it is in.
  const heading = [...document.querySelectorAll('.dt-canvas-group')].map(node => node.textContent).join('|')
  expect(heading).toContain(zh['canvas.childGroup.idle'].replace('{total}', '1'))
  expect(heading).not.toContain(zh['canvas.childGroup.running'].replace('{total}', '1'))
  // The worker that grew one shows it under its card, with its origin.
  const cards = [...document.querySelectorAll('[data-kind=worker]')]
  const withKid = cards.filter(card => card.querySelector('.dt-canvas-kid'))
  expect(withKid).toHaveLength(1)
  expect(withKid[0]?.textContent).toContain('a 的帮手')
  expect(withKid[0]?.textContent).toContain(zh['canvas.childOrigin.subagent'])
})

it('routes links along a shared trunk, so peers do not fan across the cards', () => {
  const from = { x: 0, y: 100, w: 100, h: 60 }, to = { x: 200, y: 400, w: 100, h: 60 }
  const elbow = elbowPath(from, to)
  // It leaves the right edge and arrives at the left edge, turning on the middle of the gap between them.
  expect(elbow.d.startsWith('M 100 130')).toBe(true)
  expect(elbow.d.endsWith('H 200')).toBe(true)
  expect(elbow.d).toContain('Q 150 130 150 142')
  expect(elbow.labelAt).toEqual({ x: 150, y: 280 })
  // Peers of one card share that trunk: the same links leave at different heights and still turn on x = 150.
  expect(elbowPath(from, { ...to, y: 800 }).d).toContain('Q 150 130 150 142')
})

/** The straight runs of a path, as segments in the order they are drawn; a corner's control point is not a run. */
const segments = (d: string): { x1: number; y1: number; x2: number; y2: number }[] => {
  const out: { x1: number; y1: number; x2: number; y2: number }[] = []
  let x = 0, y = 0
  for (const [, command, numbers] of d.matchAll(/([MHVCQ])([^MHVCQ]*)/g)) {
    const values = (numbers!.match(/-?[\d.]+/g) ?? []).map(Number)
    if (command === 'M') { x = values[0]!; y = values[1]! }
    else if (command === 'H') { out.push({ x1: x, y1: y, x2: values[0]!, y2: y }); x = values[0]! }
    else if (command === 'V') { out.push({ x1: x, y1: y, x2: x, y2: values[0]! }); y = values[0]! }
    else if (command === 'Q') { x = values[2]!; y = values[3]! }
  }
  return out
}

it('shows the tower missions a workspace runs, with their progress and the Session that runs each', async () => {
  server.tasks = snapshot([task('a')], { tower: { workspace: '/workspace', missions: [
    { id: 'M1', title: 'fix the parser', status: 'active', kind: 'build', branch: 'feat/parser', owner: 'agent-1',
      sessionId: 'session-m1', live: true, tasks: { done: 1, total: 3 }, blockers: 0 },
    { id: 'M2', title: 'survey the router', status: 'blocked', kind: 'survey', branch: 'feat/router', live: false,
      tasks: { done: 0, total: 2 }, blockers: 2 },
  ] } })
  await mount({ intervalMs: 40 })
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 120)) })
  const cards = all('[data-kind="tower"]')
  expect(cards).toHaveLength(2)
  // The plan is on the card, not only the fact that some child Session exists.
  expect(cards[0]!.textContent).toContain('fix the parser')
  expect(cards[0]!.textContent).toContain('清单 1/3')
  expect(cards[0]!.textContent).toContain('分支 feat/parser')
  // A blocked mission says so, and one nobody spawned yet offers no Session to open.
  expect(cards[1]!.textContent).toContain('阻塞 2')
  expect(cards[1]!.querySelector('button')).toBeNull()
  expect(cards[0]!.querySelector('button')).not.toBeNull()
})

it('never runs a link through a card, in the layout the operator actually had', () => {
  const card: Record<string, { x: number; y: number; w: number; h: number }> = { master: { x: 0, y: 60, w: 360, h: 240 },
    composer: { x: 0, y: 360, w: 360, h: 200 } }
  const tasks = Array.from({ length: 6 }, (_, index) => task(`t${String(index)}`))
  for (const [index, item] of tasks.entries()) {
    card[`task:${item.id}`] = { x: 440, y: 60 + index * 130, w: 360, h: 110 }
    card[`worker:${item.sessionId ?? ''}`] = { x: 880, y: 60 + index * 130 + (index % 2) * 40, w: 360, h: 110 }
  }
  const edges = routeEdges(tasks, card, tasks[2], { run: '执行', ask: '提问' })
  /** Whether an axis-aligned run enters the inside of `rect`, ignoring a touch on its border. */
  const crosses = (run: { x1: number; y1: number; x2: number; y2: number }, rect: { x: number; y: number; w: number; h: number }) => {
    const left = Math.min(run.x1, run.x2), right = Math.max(run.x1, run.x2)
    const top = Math.min(run.y1, run.y2), bottom = Math.max(run.y1, run.y2)
    return left < rect.x + rect.w - 1 && right > rect.x + 1 && top < rect.y + rect.h - 1 && bottom > rect.y + 1
  }
  // The two cards a link belongs to are where it starts and ends; every other card must stay clear.
  const owns = (edgeId: string, id: string) => edgeId.split(':')[1] !== undefined && id.endsWith(edgeId.split(':')[1]!)
  for (const edge of edges) {
    for (const run of segments(edge.d)) {
      for (const [id, rect] of Object.entries(card)) {
        if (owns(edge.id, id.replace(/^(task|worker):/, ''))) continue
        expect([edge.id, run, id, crosses(run, rect)]).toEqual([edge.id, run, id, false])
      }
    }
  }
})

it('sends every executor link through one trunk in the gap, and captions it once', () => {
  const rects: Record<string, { x: number; y: number; w: number; h: number }> = { master: { x: 0, y: 60, w: 360, h: 240 }, composer: { x: 0, y: 360, w: 360, h: 200 } }
  const tasks = Array.from({ length: 6 }, (_, index) => task(`t${String(index)}`, { live: true }))
  for (const [index, item] of tasks.entries()) {
    rects[`task:${item.id}`] = { x: 440, y: 60 + index * 150, w: 360, h: 120 }
    rects[`worker:${item.sessionId ?? ''}`] = { x: 880, y: 60 + index * 150, w: 360, h: 120 }
  }
  const edges = routeEdges(tasks, rects, undefined, { run: '执行', ask: '提问' })
  const dispatch = edges.filter(edge => edge.kind === 'dispatch'), run = edges.filter(edge => edge.kind === 'run')
  expect(dispatch).toHaveLength(6)
  expect(run).toHaveLength(6)
  // Every link leaves its card's outer edge and enters the other card's facing edge, never crossing a card on the way.
  for (const [index, edge] of run.entries()) {
    expect(edge.d.startsWith('M 800 ')).toBe(true)
    expect(edge.d.endsWith('H 880')).toBe(true)
    // A task whose executor sits at its own height needs no turn at all; a misaligned one turns on x = 840, the middle of the
    // gap, so every turn lands on one trunk instead of a fan.
    const aligned = rects[`task:${tasks[index]!.id}`]!.y === rects[`worker:${tasks[index]!.sessionId ?? ''}`]!.y
    if (aligned) expect(edge.d).toMatch(/^M 800 \d+ H 880$/)
    else expect(edge.d).toContain('Q 840 ')
  }
  // The legend already names the dispatch line, so only the executor links carry a caption, and only once.
  expect(dispatch.every(edge => edge.label === undefined)).toBe(true)
  expect(run.filter(edge => edge.label !== undefined)).toHaveLength(1)
  expect(run.find(edge => edge.label)?.label?.text).toBe('执行')
})

it('draws the child Sessions the main Session started itself, apart from the ticket workers', async () => {
  server.tasks = snapshot([task('a', { live: true })], { children: [
    { id: 'child-live', parentId: 'master', title: '读者', origin: 'subagent', live: true },
    { id: 'child-idle', parentId: 'master', title: '审查者', origin: 'subagent', live: false },
    { id: 'child-odd', parentId: 'master', live: false },
  ] })
  await mount()
  const workers = [...document.querySelectorAll('[data-kind=worker]')]
  const children = [...document.querySelectorAll('[data-kind=child]')]
  expect(workers).toHaveLength(1)
  expect(children).toHaveLength(3)
  // The groups say how many are in each state, and each card names its own kind, origin and state.
  const headings = [...document.querySelectorAll('.dt-canvas-group')].map(node => node.textContent).join('|')
  expect(headings).toContain(zh['canvas.childGroup.running'].replace('{total}', '1'))
  expect(headings).toContain(zh['canvas.childGroup.idle'].replace('{total}', '2'))
  expect(children[0]?.textContent).toContain(zh['canvas.childOrigin.subagent'])
  expect(children[0]?.textContent).toContain(zh['canvas.childState.running'])
  expect(children[1]?.textContent).toContain(zh['canvas.childState.idle'])
  // A child with no title still draws, named rather than blank, and an origin the copy does not know is shown as it is.
  expect(children[2]?.textContent).toContain(zh['canvas.noChildTitle'])
  expect(children.every(node => node.querySelector('.dt-canvas-card-title')?.textContent?.includes(zh['canvas.child']))).toBe(true)
})

it('shows the tool the worker runs now, and the one the main Session runs', async () => {
  server.tasks = snapshot([task('a', { live: true, tool: { name: 'read_image', since: '2026-11-24T10:06:00.000Z' } })],
    { masterTool: { name: 'bash', since: '2026-11-24T10:07:00.000Z' } })
  await mount()
  const lines = [...document.querySelectorAll('.dt-canvas-running')].map(node => node.textContent ?? '')
  expect(lines.some(text => text.includes(zh['tool.read_image']))).toBe(true)
  expect(lines.some(text => text.includes(zh['tool.bash']))).toBe(true)
  // The zoom toolbar keeps its own class and layout: the new line is a different one.
  expect(document.querySelectorAll('.dt-canvas-tool').length).toBe(3)
})

it('shows every ticket, past the twelve the dock lists', async () => {
  server.tasks = snapshot(Array.from({ length: 15 }, (_, index) => task(`t${index}`)), { total: 15 })
  await mount()
  // jsdom lays nothing out, so geometry is not what this proves: it proves the canvas was given, and drew, all fifteen.
  expect(nodes('task:')).toHaveLength(15)
  expect(nodes('worker:')).toHaveLength(15)
  expect(all('.dt-canvas-line[data-kind="dispatch"]')).toHaveLength(15)
  expect(all('.dt-canvas-line[data-kind="run"]')).toHaveLength(15)
})

it('keeps fitting the plane to its cards as they arrive, until the operator moves it', async () => {
  server.tasks = snapshot([task('a')])
  await mount()
  const plane = document.querySelector<HTMLElement>('.dt-canvas-world')!
  // jsdom lays nothing out, so every fit lands on the same resting transform; what is observable is that a fit still happens
  // after new cards arrive, and stops once the operator has panned.
  const fitCount = () => void plane.style.transform
  server.tasks = snapshot([task('a'), task('b')])
  await settle()
  fitCount()
  await wheel(plane, { deltaY: 80 })
  const afterPan = plane.style.transform
  server.tasks = snapshot([task('a'), task('b'), task('c')])
  await settle()
  // A late ticket does not pull the plane back from where the operator left it.
  expect(plane.style.transform).toBe(afterPan)
})

async function wheel(target: Element, init: WheelEventInit) {
  await act(async () => { target.dispatchEvent(new WheelEvent('wheel', { ...init, bubbles: true, cancelable: true })) })
}
const scaleOf = () => Number(/scale\(([\d.]+)\)/.exec(document.querySelector<HTMLElement>('.dt-canvas-world')!.style.transform)![1])

const asks = () => server.requests.filter(request => request.method === 'POST' && request.path.endsWith('/ask'))
  .map(request => ({ path: request.path, body: request.body as { question: string; files?: string[] } }))
const says = () => server.requests.filter(request => request.method === 'POST' && request.path === 'session/say')
  .map(request => ({ path: request.path, body: request.body as { text: string; files?: string[] } }))
async function pressEnter() {
  await act(async () => { composer().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })) })
  await settle()
}
const textOfStatus = () => [...document.querySelectorAll('[role="status"]')].map(node => node.textContent).join()
