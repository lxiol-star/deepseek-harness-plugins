/**
 * Shared panel React contexts, state polling, restart detection, action runner hook, and the Web UI's Session status that the
 * canvas reads a worker's unread turn from.
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { caller, usePoll, type ApiMessages, type Call, type SetupView, type StateView } from './api.ts'
import type { Route } from './route.ts'
import STYLES from './client.css?raw'
import { errorText, setupText, valueLabel, type T } from './text.ts'

/**
 * Where the canvas reads that a worker's turn ended and nobody has looked at it since: the Web UI's own Session status, the
 * one snapshot the sidebar reads (`UiSession.sessionStatus`: per Session, whether it runs, what waits for the operator, and
 * whether a turn ended outside the main view and still needs acknowledgement). One source for both surfaces is one notion of
 * "read" — opening the Session is it — so the canvas keeps no state of its own, and what the sidebar stopped saying when its
 * worker rows were hidden is said here, by the same rule.
 *
 * The package that types that service is not one this plugin depends on, so the handle is looked up by service name and every
 * field is narrowed here at run time. Whatever is missing, or shaped otherwise than the Host shapes it today, reads as
 * "nothing says unread": never an error, and never a canvas that stops drawing.
 */
/** The name the Host registers its Session UI service under, the one the sidebar reads its Session status from. */
export const UI_SESSION = 'uiSession'

/** What a store of Session status must be able to do, which is what `useSyncExternalStore` needs of a store. */
export interface SessionStatusStore {
  /** Is told whenever the snapshot changes, and returns what releases the telling. */
  subscribe(listener: () => void): unknown
  /** The snapshot as it is now: the same value until it changes. */
  getSnapshot(): unknown
}

/** The field `name` of `value`, when `value` is an object that has it; undefined for anything else. */
function field(value: unknown, name: string): unknown {
  return typeof value === 'object' && value !== null && name in value ? (value as Record<string, unknown>)[name] : undefined
}

/**
 * The Host's Session status store, or undefined where the Host offers none: the `sessionStatus` of the service named
 * `uiSession` in the Client context, when that is an object with both functions a store has, and both of them work. It is
 * tried before it is trusted — one subscription taken and released, one snapshot asked for — because a store that cannot be
 * subscribed to would leave a tag up for good, and one that cannot answer is no store. A context that cannot answer the
 * lookup is a Host without the service.
 */
export function sessionStatusStore(ctx: { get(name: string): unknown }): SessionStatusStore | undefined {
  let service: unknown
  try { service = ctx.get(UI_SESSION) } catch { return undefined }
  const status = field(service, 'sessionStatus')
  const subscribe = field(status, 'subscribe'), getSnapshot = field(status, 'getSnapshot')
  if (typeof subscribe !== 'function' || typeof getSnapshot !== 'function') return undefined
  try {
    const release = subscribe(() => {})
    if (typeof release !== 'function') return undefined
    getSnapshot()
    release()
  } catch { return undefined }
  return {
    subscribe: (listener: () => void): unknown => subscribe(listener),
    getSnapshot: (): unknown => getSnapshot(),
  }
}

/** The store's snapshot as it is now; undefined where there is no store, where it has nothing to give, or where it cannot give it. */
function snapshotOf(store: SessionStatusStore | undefined): unknown {
  if (!store) return undefined
  try { return store.getSnapshot() ?? undefined } catch { return undefined }
}

/**
 * Whether the Host says Session `sessionId` ended a turn that nobody has looked at since: its `completionUnread`, which it sets
 * when a Session stops outside the main view and clears when the Session runs again or the operator opens it. False when the
 * snapshot is not the map the Host keeps, has no entry for the Session, or says anything but true.
 */
export function completionUnread(snapshot: unknown, sessionId: string): boolean {
  return snapshot instanceof Map && field(snapshot.get(sessionId), 'completionUnread') === true
}

/**
 * The Host's Session status, subscribed to once while the component is mounted and released when it unmounts; undefined where
 * the Host offers none. Should the subscription fail after all, the canvas stops reading that store rather than keep a word
 * that would never be taken back, and the component that asked goes on drawing.
 */
export function useSessionStatus(store: SessionStatusStore | undefined): unknown {
  const current = useRef(store)
  current.current = store
  /** Set when the store could not be subscribed to, which makes every later read say nothing. */
  const failed = useRef(false)
  const subscribe = useCallback((listener: () => void) => {
    const source = current.current
    if (!source) return () => {}
    let release: unknown
    try { release = source.subscribe(listener) } catch { release = undefined }
    if (typeof release !== 'function') { failed.current = true; listener(); return () => {} }
    return () => { release() }
  }, [])
  const getSnapshot = useCallback(() => failed.current ? undefined : snapshotOf(current.current), [])
  return useSyncExternalStore(subscribe, getSnapshot)
}

export interface PanelContext {
  t: T
  call: Call
  navigate: (route: Route, replace?: boolean) => void
  back: () => void
  backLabel: string
  openSession: (sessionId: string) => Promise<void>
  /**
   * Archive a Session in the Web UI, which is what writes the Host's `archivedSessionIds`. A Host without the service leaves it
   * undefined and the canvas offers no archive action rather than a button that does nothing.
   */
  archiveSession?: (sessionId: string) => Promise<void>
  notify: (text: string) => void
  restart: () => void
  /** The Web UI's own Session status (see `sessionStatusStore`): what the canvas reads a worker's unread turn from. */
  sessionStatus?: SessionStatusStore
}
export interface PanelData {
  state: StateView | undefined
  error: Error | undefined
  reload: () => Promise<void>
  setup: SetupView | undefined
  /** Executor Sessions in an active turn, which a restart of `dsh-superagent` interrupts. */
  running: number
  /** Incremented each time dsh-superagent recovers from a restart so dependent views refetch. */
  restarts: number
}
const Panel = createContext<PanelContext | undefined>(undefined)
const PanelState = createContext<PanelData | undefined>(undefined)
export function usePanel(): PanelContext {
  const value = useContext(Panel)
  if (!value) throw new Error('dsh-superagent page rendered outside its panel')
  return value
}
export function usePanelData(): PanelData {
  const value = useContext(PanelState)
  if (!value) throw new Error('dsh-superagent page rendered outside its panel')
  return value
}
/** Wrap an async action with re-entrancy protection, busy state, optional reload, and error toast reporting. */
export function useAction<A extends unknown[]>(action: (...args: A) => Promise<unknown>,
  { reload }: { reload?: () => Promise<unknown> } = {}) {
  const { notify } = usePanel()
  const [busy, setBusy] = useState(false)
  const running = useRef(false)
  const run = async (...args: A): Promise<boolean> => {
    if (running.current) return false
    running.current = true
    setBusy(true)
    try { await action(...args); await reload?.(); return true }
    catch (failure) { notify(errorText(failure)); return false }
    finally { running.current = false; setBusy(false) }
  }
  return { run, busy }
}

/** Localized failure messages for the management API, which every caller of it resolves on each request. */
export const messages = (t: T): ApiMessages => ({
  offline: t('offline'), notRunning: t('hostNotRunning'), serverError: status => t('serverError', { status }),
    requestFailed: status => t('requestFailed', { status }),
  setup: problem => problem.values.output ? `${setupText(t, problem)}\n${problem.values.output}` : setupText(t, problem),
  // A refusal names a prompt part by its label, and what keeps Notion away in its own words.
  user: ({ code, values }) => {
    const named = { ...values }
    if (values.part) named.part = valueLabel(t, 'promptPart', values.part)
    if (code === 'archiveUnavailable' && values.problem) named.problem = valueLabel(t, 'archiveProblem', values.problem)
    return t(`userError.${code}`, named)
  },
})
function Toast({ text, onDone, holdMs = 3000 }: { text: string; onDone: () => void; holdMs?: number }) {
  const done = useRef(onDone)
  done.current = onDone
  useEffect(() => { const timer = setTimeout(() => done.current(), holdMs + 1000); return () => clearTimeout(timer) }, [holdMs])
  return createPortal(<div className="dt-toast" role="status" style={{ ['--dt-toast-hold' as string]: `${holdMs}ms` }}>{text}</div>,
    document.body)
}
const stay = () => {}
const noSession = async () => {}
export function PanelProvider({ t, interval = 5000, openSession = noSession, archiveSession, navigate = stay, back = stay, backLabel = '',
  sessionStatus, children }: {
  t: T; interval?: number; openSession?: (sessionId: string) => Promise<void>
  archiveSession?: (sessionId: string) => Promise<void>
  navigate?: PanelContext['navigate']; back?: () => void
  backLabel?: string
  /** The Host's Session status store (see `sessionStatusStore`); a panel without one draws no unread worker. */
  sessionStatus?: SessionStatusStore
  children: ReactNode
}) {
  // Read the current translator via ref so locale changes do not recreate `call` and restart polling.
  const copy = useRef(t)
  copy.current = t
  const call = useMemo(() => caller(() => messages(copy.current)), [])
  const [toast, setToast] = useState<{ text: string; id: number }>()
  const notify = useCallback((text: string) => setToast({ text, id: Date.now() }), [])
  // Poll at 1s during a restart until the server goes down and answers again, or time out after 30s if the restart completed between polls.
  const [restarting, setRestarting] = useState<{ down: boolean }>()
  const [restarts, setRestarts] = useState(0)
  const restart = useCallback(() => setRestarting({ down: false }), [])
  const { data: state, error, reload } = usePoll(() => call('GET state'), [call], restarting ? 1000 : interval)
  if (restarting && !!error !== restarting.down) {
    setRestarting(error ? { down: true } : undefined)
    if (!error) setRestarts(restarts + 1)
  }
  useEffect(() => {
    if (!restarting) return
    const timer = setTimeout(() => setRestarting(undefined), 30_000)
    return () => clearTimeout(timer)
  }, [restarting])
  const context = useMemo(() => ({ t, call, navigate, back, backLabel, openSession, archiveSession, notify, restart, sessionStatus }),
    [t, call, navigate, back, backLabel, openSession, archiveSession, notify, restart, sessionStatus])
  const data = useMemo(() => ({ state, error, reload, setup: state?.setup, running: state?.load.running ?? 0, restarts }), [state, error,
    reload, restarts])
  return <Panel.Provider value={context}><PanelState.Provider value={data}>
    <style>{STYLES}</style>
    {children}
    {toast && <Toast key={toast.id} text={toast.text} onDone={() => setToast(undefined)} />}
  </PanelState.Provider></Panel.Provider>
}
