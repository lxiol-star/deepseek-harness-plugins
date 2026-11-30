/**
 * The tower missions a workspace is running, read from the tower's own state file.
 *
 * A tower fleet is neither a ticket nor a plain child Session: the tower keeps its plan in `.tower/comms/state.json` inside the
 * workspace it was started in, and its workers are ordinary child Sessions of that workspace's main Session. Reading that file
 * is what lets the canvas show the plan the tower is executing instead of a row of anonymous child Sessions — and it costs one
 * small file read per refresh, only when a tower has actually run there.
 *
 * Nothing here imports the tower: a workspace without it has no file, which reads as "no missions" rather than an error, and a
 * state file this version does not understand reads the same way. The canvas is a view, never a dependency.
 */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

/** One mission as the canvas shows it: what it is, how far it got, and which Session runs it. */
export interface TowerMissionView {
  id: string
  title: string
  /** `planned`, `active`, `completed`, `blocked`, `paused`, `merged` or `abandoned`, as the tower names them. */
  status: string
  /** `build`, `survey` or `artifact`. */
  kind: string
  branch: string
  /** The roster name of the worker that owns it, when one was spawned. */
  owner?: string
  /** The Session that worker runs in, which the canvas opens; absent before the mission is spawned. */
  sessionId?: string
  /** That Session's turn runs now. */
  live: boolean
  /** How many of the mission's checklist items are done, out of how many. */
  tasks: { done: number; total: number }
  /** How many blockers the mission records. */
  blockers: number
}

/** Every mission of the workspace's tower, and which workspace it was read from. */
export interface TowerView {
  /** The workspace directory the state came from, shown so the operator knows which tower this is. */
  workspace: string
  missions: TowerMissionView[]
}

/** Where the tower keeps its state, relative to the workspace it was started in. */
const STATE_PATH = ['.tower', 'comms', 'state.json'] as const

/** Reads one file as text; the tests pass a stand-in so they need no directory. */
export type ReadFile = (path: string) => Promise<string>

const readText: ReadFile = path => readFile(path, 'utf8')

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

/**
 * Pick the missions out of a parsed state file.
 * @param state - whatever the file held.
 * @param live - whether a Session's turn runs now.
 * @returns the missions, or undefined when this is not a tower state file at all.
 */
export function towerMissions(state: unknown, live: (sessionId: string) => boolean): TowerMissionView[] | undefined {
  const root = record(state)
  if (root === undefined || !Array.isArray(root.missions)) return undefined
  // A roster entry names the Session a worker runs in; the worker's own entry is the one that carries its mission.
  const sessionOf = new Map<string, string>()
  for (const entry of list(record(root.roster)?.agents)) {
    const agent = record(entry)
    const mission = text(agent?.missionId), session = text(agent?.sessionId)
    if (mission !== undefined && session !== undefined && !sessionOf.has(mission)) sessionOf.set(mission, session)
  }
  return list(root.missions).flatMap((item): TowerMissionView[] => {
    const mission = record(item)
    const id = text(mission?.id), title = text(mission?.title)
    if (id === undefined || title === undefined) return []
    const sessionId = sessionOf.get(id), owner = text(mission?.owner), tasks = list(mission?.tasks)
    return [{ id, title, status: text(mission?.status) ?? 'planned', kind: text(mission?.kind) ?? 'build',
      branch: text(mission?.branch) ?? '', ...owner === undefined ? {} : { owner },
      ...sessionId === undefined ? {} : { sessionId }, live: sessionId !== undefined && live(sessionId),
      tasks: { done: tasks.filter(task => record(task)?.done === true).length, total: tasks.length },
      blockers: list(mission?.blockers).length }]
  })
}

/**
 * Read the tower state of one workspace.
 * @param cwd - the main Session's working directory, which is where a tower keeps `.tower`.
 * @param live - whether a Session's turn runs now.
 * @param read - how to read a file, so a test needs no directory.
 * @returns the missions, or undefined when this workspace never ran a tower.
 */
export async function readTowerMissions(cwd: string | undefined, live: (sessionId: string) => boolean,
  read: ReadFile = readText): Promise<TowerView | undefined> {
  if (cwd === undefined || cwd === '') return undefined
  let raw: string
  try {
    raw = await read(join(cwd, ...STATE_PATH))
  } catch {
    return undefined
  }
  try {
    const missions = towerMissions(JSON.parse(raw), live)
    return missions === undefined ? undefined : { workspace: cwd, missions }
  } catch {
    return undefined
  }
}
