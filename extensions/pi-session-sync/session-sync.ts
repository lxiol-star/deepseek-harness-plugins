// session-sync for pi: stream the session to Notion as a living document.
//
// The Notion side is owned by the session-sync skill (~/.agents/skills/session-sync); this
// extension is only the pi adapter. pi's transcript lives on disk as a JSONL tree, so no
// rendering happens here: sync.py reads it with its PiReader. This file only decides WHEN.
//
//   agent_end        → `sync.py sync`  (a run finished: all assistant turns and tool results
//                                       are committed to the session file by now)
//   session_shutdown → `sync.py close` (quit / new / resume / fork replaced this session)
//
// Everything is fail-open: a sync failure is logged to stderr, never thrown into pi.

import { spawn } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'

const SKILL = process.env.SESSION_SYNC_SCRIPT || join(homedir(), '.agents', 'skills', 'session-sync', 'scripts', 'sync.py')
const PYTHON = process.env.SESSION_SYNC_PYTHON || 'python3'
const TIMEOUT_MS = 90_000

function say(message: string) {
  try { process.stderr.write(`session-sync: ${message}\n`) } catch { /* stderr may be gone */ }
}

function run(args: string[]): Promise<void> {
  return new Promise((resolve) => {
    const env = { ...process.env, PYTHONDONTWRITEBYTECODE: '1', PYTHONUNBUFFERED: '1' }
    // ntn keychain is the sole credential owner; ambient overrides must not pick another token.
    delete env.NOTION_API_TOKEN
    delete env.NOTION_API_BASE_URL
    delete env.NOTION_WORKSPACE_ID
    let child
    try {
      child = spawn(PYTHON, ['-B', SKILL, ...args], { env, stdio: ['ignore', 'ignore', 'pipe'] })
    } catch (error) {
      say(`cannot start ${PYTHON}: ${(error as Error).message}`)
      resolve()
      return
    }
    let stderr = ''
    child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString() })
    const timer = setTimeout(() => { child.kill('SIGTERM'); say(`timeout: ${args.join(' ')}`) }, TIMEOUT_MS)
    timer.unref?.()
    child.on('error', (error) => { clearTimeout(timer); say(`failed: ${error.message}`); resolve() })
    child.on('close', (code) => {
      clearTimeout(timer)
      // 4 = the secret scan refused this content. It must be said, not hidden.
      if (code === 4) say(`NOT synced: content matched the credential scan. ${stderr.trim().slice(0, 200)}`)
      else if (code !== 0) say(`exit ${code}: ${stderr.trim().slice(0, 200)}`)
      resolve()
    })
  })
}

export default function (pi: any) {
  const inflight = new Set<string>()

  const sync = async (ctx: any, action: 'sync' | 'close') => {
    const sessionId: string | undefined = ctx?.sessionManager?.getSessionId?.()
    if (!sessionId) return
    if (inflight.has(sessionId)) return // a sync for this session is still running
    inflight.add(sessionId)
    try {
      await run([action, '--tool', 'pi', '--session', sessionId])
    } finally {
      inflight.delete(sessionId)
    }
  }

  pi.on('session_start', (_event: any, ctx: any) => { void sync(ctx, 'sync') })
  pi.on('agent_end', (_event: any, ctx: any) => { void sync(ctx, 'sync') })
  pi.on('session_shutdown', (_event: any, ctx: any) => {
    const reason = _event?.reason
    // 'quit' is the only reason that ends the session for good; new/resume/fork just switch
    // away from it, and the file remains continuable.
    void (reason === 'quit' ? sync(ctx, 'close') : sync(ctx, 'sync'))
  })
}
