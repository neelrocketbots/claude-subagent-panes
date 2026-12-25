// The mod's contract: what it keeps in $.state, so its panes outlive a reload of its code.

// A teammate between turns is idle: shown finished, closed like a completed pane, and given a fresh one when a message wakes it.
// Ended: the engine dropped it, and how it ended was not heard.
export type Status = 'completed' | 'failed' | 'stopped' | 'idle' | 'ended'

// What an agent is followed from.
export type Spawned = { agentId: string; title: string; model: string; prompt: string; name: string; spawnedAt: number; teammate?: boolean; after?: string; startedAt?: number }

// A message typed in the pane, from its send until the agent reads it. `shown`: its lines are in
// the log; `read`: the agent read it before they were.
export type Typed = { id: string; text: string; shown?: boolean; read?: boolean }

// The part of a followed agent that is plain data. Its log is written from the spawn on; its pane
// (a terminal's id for it) comes later, from the queue, and may never come.
export type StoredPane = {
  id: string
  title: string
  pane?: string
  // Counts spawns and reports in one order: a finished pane is a slot only for an agent spawned after its report.
  spawnedAt: number
  status?: Status
  // The pane could not be opened, or the person closed it: its files go when the agent reports.
  gaveUp?: boolean
  // Its log has the line saying how it ended.
  told?: boolean
  // Opened by /panes open: it opens and stays with panes off.
  asked?: boolean
  // Reopened for a finished agent: no 20 s timer, and no slot for another. It closes by hand or with the session.
  kept?: boolean
  // Set where /panes open gave the pane, which did not see the agent start: when it started, in
  // seconds since the epoch, or '?' where the engine does not say.
  since?: number | '?'
  log: string
  inbox: string
  // How many lines of the inbox were taken, blank ones included.
  handled: number
  root: string
  home: string
  // The uuid of the last message of the agent read, and the last text shown from it.
  after?: string
  lastText: string
  // When the agent reported completed or stopped (a count): the pane is a slot the next pane may take, oldest first. A failed pane has none.
  doneAt?: number
  // How many group lines the log has: each has an id of its own.
  groups: number
  // The last token figure sent to the viewer, and the output tokens of the steps so far.
  tokens: number
  out: number
  // The word the input line is addressed to: the agent's name, else its type, else none.
  name: string
  // What it was followed from: a teammate woken from idle is followed again from it.
  spawn: Spawned
  // Messages typed in the pane that the agent has not read yet, oldest first, and how many were typed.
  queued: Typed[]
  typed: number
  // The images pasted in the pane and handed to the agent: files beside the inbox, removed with it.
  images: string[]
  // The footer last sent to the viewer (branch, changes, directory); undefined until the first.
  where?: string
}

// The followed agents, and the copy of the mod that kept them: each reload starts one, whose number
// is above those before it.
export type Kept = { copy: number; panes: StoredPane[] }

// A subagent of the session as the mod remembers it, followed or not: the engine forgets one soon
// after its end. Its status is as the engine last said, or as its report did.
export type Known = {
  id: string
  title: string
  name: string
  type: string
  model: string
  // Milliseconds since the epoch.
  startTime: number
  teammate: boolean
  // A teammate in a terminal pane of its own.
  own: boolean
  status: 'pending' | 'running' | 'waiting' | 'idle' | 'completed' | 'failed' | 'killed' | 'ended'
}

// What a pane Claude Code draws itself shows of an agent's log. A row with an id is replaced by the
// next line that has it.
export type LogRow = { text: string; id?: string }
export type LogView = { rows: LogRow[]; tokens: number; where: string }

declare module 'claude-code' {
  interface PluginState {
    // isOn: what /panes on or off said over the panes option, absent until the command sets it and
    // null once the session it was said in has ended. logs: one for each pane Claude Code draws, by
    // the pane's id, null once it has closed. roster: the session's subagents, null once it has ended.
    'subagent-panes': { panes: Shaped<Kept>; isOn: boolean | null; roster: Shaped<Known[]> | null; logs: StateFamily<Shaped<LogView | null>> }
  }
}
