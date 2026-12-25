import type { Kept, StoredPane } from '../types'
import type { Pane } from './register'
import type { Terminal } from './terminals'

// The tag the followed agents are kept under. Change it when StoredPane's fields change: it
// declines what an earlier version of the mod kept.
const SHAPE = 'panes-1'
export const wrap = (value: Kept) => ({ shape: SHAPE, value })
export const unwrap = (found?: { shape: string; value: Kept }) => (found?.shape === SHAPE ? found.value : undefined)

// The plain data of a followed agent: a copy, with no field that is undefined.
export const toStored = (pane: Pane): StoredPane => {
  const {
    id, title, pane: shown, spawnedAt, status, gaveUp, told, asked, kept, since, log, inbox, handled, root, home, after, lastText, doneAt,
    groups, tokens, out, name, spawn, queued, typed, images, where,
  } = pane

  return JSON.parse(JSON.stringify({
    id, title, pane: shown, spawnedAt, status, gaveUp, told, asked, kept, since, log, inbox, handled, root, home, after, lastText, doneAt,
    // The prompt is in the log already, and may be long.
    groups, tokens, out, name, spawn: { ...spawn, prompt: '' }, queued, typed, images, where,
  }))
}

// The agent again, with nothing under way: a step or a call in progress is the old copy's.
export const fromStored = (stored: StoredPane, terminal: Terminal): Pane => ({
  ...(JSON.parse(JSON.stringify(stored)) as StoredPane), terminal, tail: '', running: 0, notes: [],
})
