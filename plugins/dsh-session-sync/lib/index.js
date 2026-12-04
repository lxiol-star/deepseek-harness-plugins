/**
 * dsh-session-sync: stream every DSH session to Notion as a living document.
 *
 * The Notion page is owned by the session-sync skill (~/.agents/skills/session-sync); this
 * plugin is only the DSH adapter: it renders a session's events into the unified turn shape
 * and pipes them to `sync.py push --stdin`. Everything that can fail (missing python, ntn
 * logged out, Notion down, secret-scan rejection) is caught and logged, never thrown into
 * the host. Syncing must not be able to break a session.
 *
 * Why a separate plugin from dsh-notion-session: that one is an explicit "archive on demand"
 * tool whose design lists continuous upload as a non-goal.
 */

import { execFile } from 'node:child_process'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { renderTurns, titleFromEvents } from './render.js'

const execFileAsync = promisify(execFile)
const PACKAGE_DIR = dirname(dirname(fileURLToPath(import.meta.url)))
const DEFAULT_SYNC = join(homedir(), '.agents', 'skills', 'session-sync', 'scripts', 'sync.py')

export const name = 'dsh-session-sync'
export const inject = ['sessionQuery', 'agents']

export const Config = {
  '~standard': {
    version: 1,
    vendor: 'dsh-session-sync',
    validate(input) {
      const value = input === undefined || input === null ? {} : input
      if (typeof value !== 'object' || Array.isArray(value)) {
        return { issues: [{ path: ['config'], message: 'must be an object' }] }
      }
      const issues = []
      const output = { enabled: value.enabled !== false }
      for (const key of ['python', 'syncScript', 'ntnPath']) {
        if (value[key] !== undefined && typeof value[key] !== 'string') issues.push({ path: [key], message: 'must be a string' })
        else if (value[key] !== undefined) output[key] = value[key].trim()
      }
      if (value.enabled !== undefined && typeof value.enabled !== 'boolean') issues.push({ path: ['enabled'], message: 'must be a boolean' })
      return issues.length ? { issues } : { value: output }
    },
  },
}

const DEFAULTS = Object.freeze({
  enabled: true,
  // The host process has a minimal PATH, so interpreters are named by absolute path.
  python: process.platform === 'win32' ? 'python' : '/usr/bin/python3',
  syncScript: DEFAULT_SYNC,
  ntnPath: '',
})

function sessionIdOf(session) {
  return String(session?.id ?? session?.header?.id ?? session?.sessionId ?? '')
}

function describeError(error) {
  const stderr = String(error?.stderr ?? '').trim()
  const message = String(error?.message ?? error ?? 'unknown error')
  // sync.py prints a one-line JSON error on stderr; surface that, bounded.
  return clip(stderr || message, 400)
}

function clip(text, max) {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`
}

export function apply(ctx, rawConfig) {
  const validated = Config['~standard'].validate(rawConfig)
  if (validated.issues) throw new Error(`Invalid dsh-session-sync config: ${JSON.stringify(validated.issues)}`)
  const config = { ...DEFAULTS, ...validated.value }
  const log = (level, message) => {
    try { ctx.logger?.[level]?.(`dsh-session-sync: ${message}`) } catch { /* logging is best-effort */ }
  }
  if (!config.enabled) return () => {}
  // Boot diagnostics: a silent plugin is indistinguishable from one that never activated.
  log('info', `loaded (python=${config.python}, script=${config.syncScript})`)

  const inflight = new Map() // sessionId → promise
  const dirty = new Set() // sessions that changed while a sync was already running

  const env = () => {
    const copy = { ...process.env, PYTHONUNBUFFERED: '1', PYTHONDONTWRITEBYTECODE: '1' }
    // ntn keychain is the sole credential owner; ambient overrides must not select another token.
    delete copy.NOTION_API_TOKEN
    delete copy.NOTION_API_BASE_URL
    delete copy.NOTION_WORKSPACE_ID
    return copy
  }

  const runSync = (args, stdin) => new Promise((resolve, reject) => {
    const child = execFile(config.python, ['-B', config.syncScript, ...args], { env: env(), maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) {
        error.stderr = stderr
        reject(error)
      } else resolve(stdout)
    })
    child.stdin?.end(stdin ?? '')
  })

  /** Read the committed transcript from the host and push it. Never throws. */
  const syncNow = sessionId => {
    if (!sessionId) return Promise.resolve()
    if (inflight.has(sessionId)) {
      // A sync is already reading this session: remember that it changed again rather than
      // starting a second read of the same transcript.
      dirty.add(sessionId)
      return inflight.get(sessionId)
    }
    const job = (async () => {
      try {
        const observation = await ctx.sessionQuery.readSession(sessionId)
        const events = observation?.events ?? []
        if (!Array.isArray(events) || events.length === 0) return
        const turns = renderTurns(events)
        if (!turns.length) return
        const agent = ctx.agents?.get?.(sessionId)
        const cwd = agent?.project?.cwd ?? observation.session?.cwd ?? ''
        let title = ''
        try {
          const titled = await ctx.sessionQuery.readTitleSnapshot(sessionId, AbortSignal.timeout(10_000))
          title = titled?.title?.title ?? ''
        } catch { /* the transcript is still syncable without a title projection */ }
        if (!title) title = titleFromEvents(events)
        const payload = JSON.stringify({
          sessionId, title, cwd,
          parentSessionId: agent?.parent?.id ?? agent?.parentSessionId ?? null,
          turns,
        })
        await runSync(['push', '--tool', 'dsh'], payload)
      } catch (error) {
        // exit code 4 = the secret scan refused this content; it must be said, not hidden.
        const refused = error?.code === 4
        // During shutdown the injected services are gone before the last flush finishes; that is
        // the host tearing down, not a sync problem, so it stays quiet.
        const shuttingDown = /inactive context|required service/.test(String(error?.message ?? ''))
        log(refused ? 'warn' : shuttingDown ? 'debug' : 'error', refused
          ? `session ${sessionId} was NOT synced: its content matched the credential scan`
          : `sync failed for ${sessionId}: ${describeError(error)}`)
      }
    })().finally(() => {
      inflight.delete(sessionId)
      // Something changed while this was running: run once more, immediately. No timer: the
      // host process can exit right after a turn (dsh headless), and a delayed sync never fires.
      if (dirty.delete(sessionId)) void syncNow(sessionId)
    })
    inflight.set(sessionId, job)
    return job
  }

  const disposers = []
  const on = (event, listener) => {
    try {
      const dispose = ctx.on(event, listener)
      if (typeof dispose === 'function') disposers.push(dispose)
    } catch (error) {
      log('warn', `cannot subscribe to ${event}: ${describeError(error)}`)
    }
  }

  on('session/event', (session, event) => {
    if (event?.type !== 'turn/end') return
    void syncNow(sessionIdOf(session))
  })
  on('agent/disposed', ({ agent }) => {
    // The last turn may never emit turn/end (the session was closed mid-turn): flush, then close.
    const id = String(agent?.session?.id ?? agent?.id ?? '')
    if (!id) return
    dirty.delete(id)
    void syncNow(id).then(() => runSync(['close', '--tool', 'dsh', '--session', id]).catch(error => {
      log('warn', `close failed for ${id}: ${describeError(error)}`)
    }))
  })

  return () => {
    dirty.clear()
    for (const dispose of disposers) {
      try { dispose() } catch { /* already gone */ }
    }
  }
}
