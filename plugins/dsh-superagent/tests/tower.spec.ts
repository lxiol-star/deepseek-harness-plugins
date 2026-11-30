/**
 * The tower plan a workspace runs, read from the tower's own state file: the missions the canvas shows beside the tickets.
 */
import { describe, expect, it } from 'vitest'
import { readTowerMissions, towerMissions } from '../src/app/tower.ts'

const live = (sessionId: string) => sessionId === 'session-running'

function state(missions: unknown[], agents: unknown[] = []): unknown {
  return { version: 1, base: 'main', mode: 'branch', createdAt: '2026-11-30T00:00:00.000Z',
    roster: { agents }, missions }
}

describe('tower missions', () => {
  it('shows every mission with its progress, and the Session its worker runs in', () => {
    const view = towerMissions(state([
      { id: 'M1', title: 'fix the parser', status: 'active', kind: 'build', branch: 'feat/parser', owner: 'agent-1',
        tasks: [{ text: 'read', done: true }, { text: 'fix', done: false }], blockers: [] },
      { id: 'M2', title: 'survey the router', status: 'completed', kind: 'survey', branch: 'feat/router', tasks: [],
        blockers: ['needs a decision'] },
    ], [{ name: 'agent-1', agentId: 'a1', sessionId: 'session-running', kind: 'worker', missionId: 'M1' }]), live)
    expect(view).toEqual([
      { id: 'M1', title: 'fix the parser', status: 'active', kind: 'build', branch: 'feat/parser', owner: 'agent-1',
        sessionId: 'session-running', live: true, tasks: { done: 1, total: 2 }, blockers: 0 },
      // A mission nobody spawned yet still shows: the plan exists before the worker does.
      { id: 'M2', title: 'survey the router', status: 'completed', kind: 'survey', branch: 'feat/router', live: false,
        tasks: { done: 0, total: 0 }, blockers: 1 },
    ])
  })

  it('ignores roster entries that belong to another mission, and missions without an id or title', () => {
    const view = towerMissions(state([
      { id: 'M1', title: 'kept', status: 'active', tasks: [] },
      { id: 'M2', title: 'also kept', status: 'planned', tasks: [] },
      { title: 'no id', status: 'planned' },
    ], [
      { name: 'w1', agentId: 'a1', sessionId: 's1', kind: 'worker', missionId: 'M1' },
      { name: 'reviewer', agentId: 'a2', sessionId: 's2', kind: 'reviewer', missionId: 'M9' },
    ]), () => false)
    expect(view?.map(mission => mission.id)).toEqual(['M1', 'M2'])
    expect(view?.[0]?.sessionId).toBe('s1')
    expect(view?.[1]?.sessionId).toBeUndefined()
  })

  it('reads nothing from a workspace without a tower, and nothing from a state file it does not understand', async () => {
    expect(await readTowerMissions(undefined, live)).toBeUndefined()
    expect(await readTowerMissions('/nowhere', live, async () => { throw new Error('ENOENT') })).toBeUndefined()
    expect(await readTowerMissions('/nowhere', live, async () => 'not json')).toBeUndefined()
    expect(await readTowerMissions('/nowhere', live, async () => JSON.stringify({ hello: 'world' }))).toBeUndefined()
  })

  it('reports the workspace it read, so the canvas says which tower this is', async () => {
    const read = async (path: string) => {
      expect(path).toBe('/workspace/.tower/comms/state.json')
      return JSON.stringify(state([{ id: 'M1', title: 'only', status: 'active', tasks: [] }]))
    }
    expect(await readTowerMissions('/workspace', live, read)).toEqual({ workspace: '/workspace', missions: [
      { id: 'M1', title: 'only', status: 'active', kind: 'build', branch: '', live: false, tasks: { done: 0, total: 0 },
        blockers: 0 },
    ] })
  })
})
