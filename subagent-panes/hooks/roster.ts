import type { Known } from '../types'

// The session's subagents as the mod remembers them: the engine's own list drops one some seconds
// after its end. Apart from the engine calls, which register.tsx makes.

// Change the tag when Known's fields change.
const SHAPE = 'roster-1'
export const wrapRoster = (value: Known[]) => ({ shape: SHAPE, value })
export const unwrapRoster = (found?: { shape: string; value: Known[] } | null) => (found?.shape === SHAPE ? found.value : [])

export type Roster = Map<string, Known>
const LIMIT = 100

// Whether it is known how the agent ended.
export const isOver = (status: Known['status']) => status === 'completed' || status === 'failed' || status === 'killed'

// Takes in what the engine lists, asked when `before` were known: of those, one it no longer has and
// whose end was not heard has ended somehow. A row from before a report does not undo it. Answers
// whether anything changed.
export const takeListed = (roster: Roster, listed: Known[], before: string[]) => {
  let isChanged = false
  const put = (one: Known) => {
    if (JSON.stringify(roster.get(one.id)) === JSON.stringify(one)) return
    roster.set(one.id, one)
    isChanged = true
  }
  for (const one of listed) {
    const had = roster.get(one.id)
    if (!had) put(one)
    else {
      put({
        ...had, ...one,
        title: one.title || had.title, name: one.name || had.name, type: one.type || had.type, model: one.model || had.model,
        startTime: one.startTime || had.startTime,
        status: isOver(had.status) && !isOver(one.status) ? had.status : one.status,
      })
    }
  }
  const there = new Set(listed.map(one => one.id))
  for (const id of before) {
    const had = roster.get(id)
    if (had && !there.has(id) && !isOver(had.status)) put({ ...had, status: 'ended' })
  }

  return isChanged
}

// Takes in what another copy of the mod kept, or this one earlier: what is known here stands, save
// that an end heard there is an end here too.
export const takeStored = (roster: Roster, stored: Known[]) => {
  const mine = [...roster.values()]
  roster.clear()
  for (const one of stored) roster.set(one.id, one)
  for (const one of mine) {
    const had = roster.get(one.id)
    roster.set(one.id, had && isOver(had.status) && !isOver(one.status) ? { ...one, status: had.status } : one)
  }
}

export const inStartOrder = (roster: Roster) => [...roster.values()].sort((a, b) => a.startTime - b.startTime)

// Forgets what is over the limit: the oldest that have ended, then the oldest.
export const trim = (roster: Roster) => {
  if (roster.size <= LIMIT) return
  const inOrder = inStartOrder(roster)
  const ended = inOrder.filter(one => isOver(one.status) || one.status === 'ended')
  for (const one of [...ended, ...inOrder.filter(other => !ended.includes(other))].slice(0, roster.size - LIMIT)) roster.delete(one.id)
}
