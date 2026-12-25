import { atom, memberOf, read, update } from 'claude-code'
import type { AgentInfo, EngineInterface, Register } from 'claude-code'

import type { Known, LogView, Spawned, Status, StoredPane, Typed } from '../types'
import { listText, parse, pick, USAGE, type Row } from './command'
import { applyLog, closedByPerson, EMPTY, isNativeId, nativeId, NativePane, strip } from './native'
import { inStartOrder, isOver, takeListed, takeStored, trim, unwrapRoster, wrapRoster, type Roster } from './roster'
import { fromStored, toStored, unwrap, wrap } from './stored'
import { lines as readLines, type Lines } from './stream'
import { detect, type PanesLayout, type Sys, type Terminal } from './terminals'

const CLOSE_AFTER_MS = 20000
const POLL_MS = 1000
// Every terminal call, and every process a spawn waits on, is held to this.
const LIMIT = { timeoutMs: 3000 }

// What the pane runs, in one shell so no extra process is needed per spawn: the viewer
// (bin/pane.pl: the log, an input line that appends to the inbox) when perl and the script
// are there, else a plain tail of the log, which cannot be typed into.
const PANE_COMMAND =
  'if command -v perl >/dev/null 2>&1 && [ -f "$1" ]; then exec perl "$1" "$2" "$3" "$4"; else exec tail -n +1 -F "$2"; fi'
// Opening one pane (not counting its wait in the queue) is given up after this.
const OPEN_LIMIT_MS = 5000
const SEND_LIMIT_MS = 3000
// Removes the log and inbox files, and the pasted images, in the session's folder that no tracked pane owns.
const LEFTOVERS =
  'cd "$1" 2>/dev/null || exit 0; shift; for f in *.log *.in *.png; do [ -e "$f" ] || continue; k=0; for n in "$@"; do case "$f" in "$n".*) k=1;; esac; done; [ $k = 0 ] && rm -f "$f"; done; exit 0'
// Every session's folder is under this one, in HOME.
const CACHE = '/.cache/claude-subagent-panes'
// Run on that folder: removes what is older than 14 days in a session's folder (why.txt outlives its session, and a
// crash leaves logs), the folders that emptied, and any left empty for over an hour (a new session's is empty for a
// moment). A removal makes a folder new again, so the first kind go at once. No link is followed.
export const SWEEP =
  'find "$1" -mindepth 2 -maxdepth 2 -type f -mtime +14 -exec sh -c \'rm -f "$1" && rmdir "${1%/*}"\' sh {} ";" 2>/dev/null; find "$1" -mindepth 1 -maxdepth 1 -type d -empty -mmin +60 -delete 2>/dev/null; exit 0'
// Makes a session's folder where it is missing, private to the person, and renews its time: a sweep
// takes only a folder that has been empty for an hour.
const PREPARE = 'mkdir -p -m 700 "$1" && touch "$1"'
const MAX_LINE = 240
const MAX_REPLY_LINES = 12
const MAX_REPLY_CHARS = 1200

// An agent the mod follows: what a reload keeps of it, and what is under way.
export type Pane = StoredPane & {
  // The terminal the session is in; the agent has no pane unless it answers.
  terminal: Terminal
  // The child that hands on the lines typed in the pane, while it runs, and the last one's delivery.
  inboxLines?: Lines
  delivering?: Promise<void>
  // A step of the agent's loop in progress: its reply is read when it ends.
  step?: { done: Promise<void>; end: () => void }
  timer?: { cancel: () => void }
  // What the last thing written was (a tool call's id, or nothing): a result goes under its own call only while that call's line is still the last.
  tail: string
  // Calls started and not yet answered.
  running: number
  // The group line the calls since the last sentence are summed up in (summary detail).
  group?: Group
  // What went wrong in the current opening, written to why.txt when it ends badly or oddly.
  notes: string[]
}

// The tool calls between two sentences, shown as one growing line: parts in order of first use.
type Group = { id: string; parts: Map<string, { name: string; n: number }>; failed: number }

const short = (model?: string) => (model ?? '').replace(/^claude-/, '').replace(/-\d{8}$/, '')

const MAX_SUMMARY = 80
// The viewer wraps and cuts the task to what fits; the mod only bounds what it writes.
const MAX_PROMPT_LINES = 40
// Markers the viewer reads: a group line (id after it) replaces its last version; a status line is never scrolled.
const GROUP = '\x01'
const STATUS = '\x02'
// In an inbox line, before the path of each image pasted with it.
const IMAGE = '\x1f'
const MAX_RESULT_LINES = 3
// What a call carries beside the tool's own arguments.
const ENVELOPE = new Set(['tool', 'tool_use_id', 'agentId', 'parentAgentId', 'consent'])

// What a tool call is shown as: Tool(summary), the summary being what a person would look for.
const callLine = (e: Record<string, unknown>, pane: Pick<Pane, 'root' | 'home'>) => {
  const tool = String(e.tool)
  const first = Object.entries(e).find(([key, value]) => !ENVELOPE.has(key) && typeof value === 'string')?.[1]
  const arg =
    tool === 'Bash' ? e.command
    : ['Read', 'Edit', 'Write', 'NotebookEdit'].includes(tool) ? (e.file_path ?? e.notebook_path ?? first)
    : tool === 'Grep' || tool === 'Glob' ? (e.pattern ?? first)
    : first
  const summary = shorten(String(arg ?? '').replace(/\s+/g, ' ').trim(), pane)

  return '⏺ ' + tool + (summary ? '(' + (summary.length > MAX_SUMMARY ? head(summary, MAX_SUMMARY - 1) + '…' : summary) + ')' : '')
}

// What a call answered, as the lines under it: up to three, then how many more.
const resultLines = (tool: string, result: Record<string, any> | undefined, e: Record<string, any>, pane: Pick<Pane, 'root' | 'home'>): string[] => {
  if (!result) return []
  const text = (typeof result.deny === 'string' ? result.deny : String(result.text ?? ''))
    // The wrapper tags a failed call's text comes in, and the note a write adds.
    .replace(/<\/?[a-z]+(?:[_-][a-z]+)+>/gi, '')
    .replace(/\s*\(file state is current[^)]*\)\s*$/, '')
  const rows = shorten(text, pane).replace(/\r/g, '').split('\n').map(row => row.trimEnd())
  while (rows.length && rows[rows.length - 1] === '') rows.pop()
  while (rows.length && rows[0] === '') rows.shift()
  const failed = typeof result.deny === 'string' || result.isError
  if (!failed && tool === 'Write') {
    const content = String(e.content ?? '')
    const count = content === '' ? 0 : content.replace(/\n$/, '').split('\n').length

    return ['Wrote ' + count + ' lines to ' + shorten(String(e.file_path ?? ''), pane)]
  }
  if (!failed && tool === 'Edit') return ['Updated ' + shorten(String(e.file_path ?? ''), pane)]
  if (failed) {
    const rest = rows.slice(1)

    return ['Error: ' + (rows[0] ?? ''), ...rest.slice(0, 2), ...(rest.length > 2 ? ['… +' + (rest.length - 2) + ' lines'] : [])]
  }
  if (rows.length === 0) return []
  if (tool === 'Read') return ['Read ' + (result.result?.file?.numLines ?? rows.length) + ' lines']
  // wc and the like pad their numbers: drop the indent the shown lines share.
  const shown = rows.slice(0, MAX_RESULT_LINES)
  const indent = Math.min(...shown.filter(row => row.trim() !== '').map(row => (/^ */.exec(row) as RegExpExecArray)[0].length))
  const flush = shown.map(row => row.slice(indent))

  return [...flush, ...(rows.length > MAX_RESULT_LINES ? ['… +' + (rows.length - MAX_RESULT_LINES) + ' lines'] : [])]
}

const plural = (n: number, one: string, many = one + 's') => n + ' ' + (n === 1 ? one : many)

// How a tool's calls add up in a group line, and what makes two tools one part.
const partKey = (tool: string) =>
  tool === 'Grep' || tool === 'Glob' ? 'search' : tool === 'Edit' || tool === 'NotebookEdit' ? 'edit' : tool
const partText = (key: string, name: string, n: number) =>
  key === 'Bash' ? 'ran ' + plural(n, 'shell command')
  : key === 'Read' ? 'read ' + plural(n, 'file')
  : key === 'search' ? 'searched for ' + plural(n, 'pattern')
  : key === 'edit' ? 'edited ' + plural(n, 'file')
  : key === 'Write' ? 'wrote ' + plural(n, 'file')
  : key === 'WebFetch' ? 'fetched ' + plural(n, 'page')
  : key === 'WebSearch' ? 'ran ' + plural(n, 'web search', 'web searches')
  : 'used ' + name + (n === 1 ? '' : ' ' + n + ' times')

const groupText = (g: Group) => {
  const text = [...g.parts].map(([key, part]) => partText(key, part.name, part.n)).join(', ')

  return '  ' + text.charAt(0).toUpperCase() + text.slice(1) + (g.failed ? ' · ' + g.failed + ' failed' : '')
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

// A path under the session's directory is written relative to it, one under HOME as ~/... (the directory itself too).
export const shorten = (text: string, dirs: { root: string; home: string }) => {
  let out = text
  if (dirs.root.length > 1) {
    const root = escape(dirs.root)
    // A cd into the directory the agent is in already: dropped with its separator.
    out = out
      .replace(new RegExp("^\\s*cd\\s+(['\"]?)" + root + '\\1\\s*(?:&&|;)\\s*'), '')
      .replace(new RegExp("\\s*(?:&&|;)\\s*cd\\s+(['\"]?)" + root + '\\1(?=\\s*(?:&&|;|$))', 'g'), '')
      .replace(new RegExp("(['\"])" + root + '\\1/', 'g'), '')
      .replace(new RegExp('(?<![\\w./~-])' + root + '/', 'g'), '')
  }
  if (dirs.home.length > 1) out = out.split(dirs.home + '/').join('~/').replace(new RegExp(escape(dirs.home) + '(?![\\w./-])', 'g'), '~')

  return out
}

// The first n characters, never half of one.
const head = (text: string, n: number) => Array.from(text).slice(0, n).join('')
const length = (text: string) => Array.from(text).length

const cap = (text: string) => (length(text) > MAX_LINE ? head(text, MAX_LINE - 1) + '…' : text)

// The task a subagent was given, at the top of its log: a few lines, each behind a bar.
const promptBlock = (prompt: string, dirs: { root: string; home: string }) => {
  const rows = shorten(strip(String(prompt ?? '')), dirs).split('\n').map(row => row.trimEnd())
  while (rows.length && rows[rows.length - 1] === '') rows.pop()
  while (rows.length && rows[0] === '') rows.shift()
  if (rows.length === 0) return ''
  const shown = rows.slice(0, MAX_PROMPT_LINES).map(row => '┃ ' + cap(row))
  if (rows.length > MAX_PROMPT_LINES) shown.push('┃ … +' + (rows.length - MAX_PROMPT_LINES) + ' lines')

  // A blank row separates the block from the model line.
  return '\n' + shown.join('\n') + '\n'
}

// One word to address the subagent by: stripped, cut at the first space, 30 characters.
const addressee = (text?: string) => head(oneLine(String(text ?? '')).split(' ')[0] ?? '', 30)

// A description on one line.
const oneLine = (text: string) => strip(text).replace(/\s+/g, ' ').trim()

// What a subagent said, kept to a few lines: one blank line at most between others.
const clip = (text: string) => {
  const kept: string[] = []
  for (const raw of text.replace(/\r/g, '').split('\n')) {
    const row = raw.trimEnd()
    if (row === '' && (kept.length === 0 || kept[kept.length - 1] === '')) continue
    kept.push(row)
  }
  while (kept[kept.length - 1] === '') kept.pop()
  let out = kept.slice(0, MAX_REPLY_LINES).join('\n')
  let cut = kept.length > MAX_REPLY_LINES
  if (length(out) > MAX_REPLY_CHARS) {
    out = head(out, MAX_REPLY_CHARS)
    cut = true
  }

  return (cut ? out + '…' : out).split('\n').map(cap).join('\n')
}

// The panes and layout options. Changing one reloads the mod.
let offByOption = false
// What /panes on or off has said over the panes option, for the rest of the session.
let wanted: boolean | undefined
// Whether panes are off now: no new agent is followed or given a pane, save one /panes open names.
const off = () => (wanted === undefined ? offByOption : !wanted)
let layout: PanesLayout = 'split'
// A teammate in a terminal pane of its own runs no loop here: its id is its address.
export const hasOwnPane = (a: { agentId?: string; teammateId?: string }) => a.teammateId !== undefined && a.agentId === a.teammateId

// Module state, which a reload forgets: what it needs of the agents is kept in $.state (save), and taken up again from there (adopt).
const held = new Map<string, Pane>()
// Panes open one at a time, in spawn order, detached: no spawn waits for a terminal.
let placing: Promise<unknown> = Promise.resolve()
// Each session folder's preparation (swept of leftovers), once, shared by every spawn: whether what a
// reload left had been taken up, without which nothing is swept.
const prepared = new Map<string, Promise<boolean>>()
// The session folders whose spawn has started the sweep of old ones.
const swept = new Set<string>()
// The opening in the queue now, and whether the session is ending: nothing opens once it is.
let current: Promise<unknown> | undefined
let ending = false
// Until when the hook of an end runs, at the latest (the host may cut it short), and how many ends
// there have been: work begun before one is not carried on after it.
let leavingUntil = 0
const isLeaving = () => Date.now() < leavingUntil
const END_LIMIT_MS = 10000
let ends = 0
// When an event came: after how many ends, or nothing while one is under way. What it asks for is
// done only while no end has come since, and then begins the next session where one has ended: a
// /clear is followed by no start, and an agent may live on through it.
const moment = () => (isLeaving() ? undefined : ends)
const isCurrent = (at: number | undefined) => at === ends
const begin = () => {
  ending = superseded
}
// Work on observed calls (log lines, the timer): one chain per agent keeps its lines in
// order, and nothing waits for it, so what the mod observes is never held up or failed.
const chains = new Map<string, Promise<unknown>>()
const enqueue = (key: string, fn: () => Promise<unknown>) => {
  const run = (chains.get(key) ?? Promise.resolve()).then(fn).catch(() => undefined)
  chains.set(key, run)

  return run
}
const later = (key: string, fn: () => Promise<unknown>) => void enqueue(key, fn)
// How long a call line waits for the reply of its own step to be read.
const STEP_WAIT_MS = 1500
// How long a call that started beside a running one is held, to be written with its result.
const HOLD_MS = 2000
let poller: { cancel: () => void } | undefined
let clockSeq = 0
// The time as the viewer counts it, in seconds.
const now = () => Math.floor(Date.now() / 1000)

const sysOf = ($: EngineInterface): Sys => ({
  run: (argv, stdin) => $.process.run(argv, stdin === undefined ? LIMIT : { stdin, ...LIMIT }),
})

// Where the followed agents are kept.
const KEPT = { plugin: 'subagent-panes', key: 'panes' } as const
// Where what /panes on or off said is kept.
const IS_ON = { plugin: 'subagent-panes', key: 'isOn' } as const
// Whether what an earlier copy of the mod kept has been taken up: nothing is written over it before.
let adopted = false
// This copy's number: the time it was loaded, or more, so a later copy's is higher (claim).
let copy = Date.now()
// The version the last write left. Each write is made only while it stands: a reload can leave this
// copy running to the end of a hook in progress, and the copy that took over has written since.
let version: number | undefined
let superseded = false
let saving: Promise<unknown> = Promise.resolve()
let nextSave: Promise<boolean> | undefined

// Keeps the followed agents for the copy of the mod a reload starts: one write at a time, each of
// what stands as it begins, so calls that come meanwhile share the next. Answers false only when
// a later copy has taken over; a write that fails changes nothing else.
const save = ($: EngineInterface): Promise<boolean> => {
  if (!adopted) return Promise.resolve(true)
  if (nextSave) return nextSave
  const mine = saving.then(async () => {
    nextSave = undefined
    if (superseded) return false
    const at = version
    // Until a write answers: one that does not may still land, so the next asks for no version.
    version = undefined
    try {
      // An idle teammate whose pane has closed has no files, but a message may still wake it.
      const closed = [...resting.values()].filter(pane => !held.has(pane.id)).map(pane => ({ ...pane, pane: undefined, gaveUp: true }))
      const value = wrap({ copy, panes: [...held.values(), ...closed].map(toStored) })
      let done = await within($, LIMIT.timeoutMs, $.state.set(KEPT, value, at === undefined ? {} : { ifVersion: at }))
      if (done && !done.isSet) {
        // Another write came first. A later copy's (one of another shape is a copy's from after an
        // update) ends this one; else it was an earlier copy's, a late one of this copy's own, or
        // the value was started over, and this write goes over it.
        const found = (await within($, LIMIT.timeoutMs, $.state.get(KEPT)))?.value
        if (found && (unwrap(found)?.copy ?? Infinity) > copy) {
          superseded = true
          // Nor does this copy open anything more.
          ending = true

          return false
        }
        done = await within($, LIMIT.timeoutMs, $.state.set(KEPT, value))
      }
      version = done?.version
    } catch {
      // What the engine did not keep, a reload does not find.
    }

    return true
  })
  nextSave = mine
  saving = mine

  return mine
}

// The session's subagents, and where they are kept for a reload. Fed with panes off too.
const known: Roster = new Map()
const ROSTER = { plugin: 'subagent-panes', key: 'roster' } as const
// The version the last write or read of it left, and the write to come.
let rosterVersion: number | undefined
let nextKeep: Promise<void> | undefined
let keeping: Promise<void> = Promise.resolve()

// Reads what an earlier copy of the mod kept of them. Answers whether it could.
const recall = async ($: EngineInterface) => {
  const at = ends
  const got = await within($, LIMIT.timeoutMs, $.state.get(ROSTER)).catch(() => undefined)
  if (!got || ends !== at) return false
  takeStored(known, unwrapRoster(got.value))
  rosterVersion = got.version

  return true
}

// Keeps them, one write at a time. Nothing waits for it. Where another copy has written since, what
// it wrote is taken in first; a write that fails is made up for by the next.
const keepKnown = ($: EngineInterface) => {
  nextKeep ??= keeping = keeping.then(async () => {
    nextKeep = undefined
    const at = ends
    // Held to its limit whether or not it can be kept.
    trim(known)
    for (let tries = 0; tries < 3 && !superseded; tries++) {
      if (rosterVersion === undefined && !(await recall($))) return
      if (ends !== at) return
      trim(known)
      const ifVersion = rosterVersion
      rosterVersion = undefined
      const done = await within($, LIMIT.timeoutMs, $.state.set(ROSTER, wrapRoster(inStartOrder(known)), { ifVersion })).catch(() => undefined)
      if (!done || ends !== at) return
      if (done.isSet) {
        rosterVersion = done.version

        return
      }
    }
  }).catch(() => undefined)
}

// The engine's list of agents, taken in on the way.
const listAgents = async ($: EngineInterface): Promise<AgentInfo[]> => {
  const at = ends
  const before = [...known.keys()]
  const agents = await $.agent.list()
  if (ends === at && !isLeaving() && takeListed(known, agents.map(knownOf), before)) keepKnown($)

  return agents
}

const knownOf = (info: AgentInfo): Known => ({
  id: info.id, title: oneLine(info.description || info.name || ''), name: oneLine(info.name ?? ''), type: info.type ?? '', model: info.model ?? '',
  startTime: info.startTime || 0, teammate: info.teammateId !== undefined, own: hasOwnPane({ agentId: info.id, teammateId: info.teammateId }), status: info.status,
})

// An agent's turn or run began or ended. One not known, with no spawn (a forked skill), is looked up
// at its end, while the engine still lists it; nothing waits for that.
const heard = ($: EngineInterface, id: string, status: Known['status']) => {
  if (isLeaving()) return
  const at = ends
  const note = () => {
    const one = known.get(id)
    // Only a teammate rests between turns, and not one that has reported.
    if (!one || one.status === status || (status === 'idle' && (!one.teammate || isOver(one.status)))) return
    known.set(id, { ...one, status })
    keepKnown($)
  }
  if (known.has(id)) note()
  else if (status !== 'running') void listAgents($).then(() => (ends === at ? note() : undefined)).catch(() => undefined)
}

// What each pane Claude Code draws shows, by the pane's id.
const LOGS = { plugin: 'subagent-panes', key: 'logs' } as const
// Change the tag when LogView's fields change.
const logs = atom(LOGS, null as LogView | null, { shape: 'log-1' })
// Those of them open now: a line written to the log of one is added to its view.
const drawn = new Set<string>()
// The work on one view runs in order, apart from the agent's chain, which waits for it.
const onView = (pane: string, fn: () => Promise<unknown>) => enqueue('view:' + pane, fn)

const write = async ($: EngineInterface, pane: Pane, raw: string) => {
  const toFile = () => sysOf($).run(['/bin/sh', '-c', 'cat >> "$1"', 'sh', pane.log], raw).catch(() => undefined)
  if (!pane.terminal.drawn) {
    await toFile()

    return
  }
  // The file and the view as one step: a pane opening meanwhile reads the line or is given it, not both.
  const id = nativeId(pane.id)
  await onView(id, async () => {
    await toFile()
    if (drawn.has(id)) await within($, LIMIT.timeoutMs, update($, memberOf(logs, { requestId: id }), view => view && applyLog(view, raw)))
  })
}

// The pane closed: its view is emptied.
const forget = ($: EngineInterface, id: string) =>
  onView(id, async () => {
    drawn.delete(id)
    await within($, LIMIT.timeoutMs, update($, memberOf(logs, { requestId: id }), () => null))
  })

// The panes Claude Code draws itself, where the session is in no terminal the mod knows. There is
// no window to measure, so it is never full.
const native = ($: EngineInterface): Terminal => ({
  drawn: true,
  place: async req => ({ place: { anchor: '', tab: true }, ...(req.slots[0] ? { reuse: req.slots[0] } : {}) }),
  split: async (_place, _label, _argv, agent) => {
    const id = nativeId(agent.id)
    await onView(id, async () => {
      // What was written before there was a pane.
      const raw = (await within($, LIMIT.timeoutMs, $.fs.read(agent.log).catch(() => ''))) ?? ''
      await within($, LIMIT.timeoutMs, update($, memberOf(logs, { requestId: id }), () => applyLog(EMPTY, raw)))
      drawn.add(id)
    })
    try {
      // Without focus. Placed or not: Claude Code keeps it until there is room or the person asks for it.
      await within($, LIMIT.timeoutMs, $.ui.open({ id, title: agent.title }))
    } catch {
      await forget($, id)

      return undefined
    }

    return id
  },
  close: async id => {
    await within($, LIMIT.timeoutMs, $.ui.close({ id })).catch(() => undefined)
    await forget($, id)
  },
  list: async () => (await $.ui.panes()).map(pane => pane.id),
})

const append = async ($: EngineInterface, agentId: string, text: string, tail = '') => {
  const pane = held.get(agentId)
  if (!pane) return
  pane.tail = tail
  const capped = strip(text).split('\n').map(cap).join('\n')
  await write($, pane, capped + '\n')
}

// A line the viewer reads as a marker: only the mod writes the marker byte (append strips it from
// everything else), and what follows it is built from the mod's own words, stripped.
const mark = async ($: EngineInterface, pane: Pane, marker: string, text: string, blank = false) => {
  if (held.get(pane.id) !== pane) return
  pane.tail = ''
  await write($, pane, (blank ? '\n' : '') + marker + strip(text).split('\n').map(cap).join(' ') + '\n')
}

// Counts a call in the agent's current group (a new one after a sentence) and writes the line.
const count = async ($: EngineInterface, pane: Pane, tool: string) => {
  const key = partKey(tool)
  const fresh = !pane.group
  const group = (pane.group ??= { id: 'g' + ++pane.groups, parts: new Map(), failed: 0 })
  const part = group.parts.get(key)
  if (part) part.n++
  else group.parts.set(key, { name: head(oneLine(tool), 40), n: 1 })
  // Its id is never given again, over a reload either: the viewer would replace this line.
  if (fresh) void save($)
  await mark($, pane, GROUP + group.id + ' ', groupText(group), fresh)

  return group
}

const fail = async ($: EngineInterface, pane: Pane, group: Group) => {
  group.failed++
  await mark($, pane, GROUP + group.id + ' ', groupText(group))
}

// The tokens the agent generated (its steps' output, summed), sent to the viewer when they have changed.
const tokens = async ($: EngineInterface, panes: Pane[], finished = false) => {
  for (const pane of panes) {
    if (!(finished || pane.status === undefined) || held.get(pane.id) !== pane) continue
    const n = pane.out
    if (!(n > 0) || n === pane.tokens) continue
    pane.tokens = n
    await mark($, pane, STATUS, 'tokens ' + n)
  }
}

// How many polls pass between two looks at each agent's directory.
const WHERE_EVERY = 5
let whereTick = 0
let locating = false

const tilde = (path: string, home: string) => (home.length > 1 && path === home ? '~' : home.length > 1 && path.startsWith(home + '/') ? '~' + path.slice(home.length) : path)

// The pane's footer, as a statusline would have it: the directory, then the branch (a detached
// head's short hash), how many paths changed and the commits ahead and behind. The viewer colours
// it and cuts the directory first in a narrow pane. A directory under the session's is written
// from it (a worktree's).
export const whereText = (cwd: string, status: string, dirs: { root: string; home: string }) => {
  let branch = ''
  let oid = ''
  let ahead = 0
  let behind = 0
  let changed = 0
  for (const row of status.split('\n')) {
    if (row.startsWith('# branch.head ')) branch = row.slice(14).trim()
    else if (row.startsWith('# branch.oid ')) oid = row.slice(13).trim()
    else if (row.startsWith('# branch.ab ')) {
      const ab = /\+(\d+) -(\d+)/.exec(row)
      ahead = Number(ab?.[1]) || 0
      behind = Number(ab?.[2]) || 0
    } else if (row !== '' && !row.startsWith('#')) changed++
  }
  if (branch === '(detached)') branch = oid.slice(0, 7)
  const git = branch ? ['⎇ ' + branch, changed ? '±' + changed : '', ahead ? '↑' + ahead : '', behind ? '↓' + behind : ''].filter(part => part !== '').join(' ') : ''
  const dir = dirs.root.length > 1 && cwd.startsWith(dirs.root + '/') ? cwd.slice(dirs.root.length + 1) : tilde(cwd, dirs.home)

  return [oneLine(dir), oneLine(git)].filter(part => part !== '').join('  ')
}

// Where each running agent works, sent to its viewer when it has changed: at once for a new
// agent, then every few polls. Detached from the poll, so a slow git holds up no token figure.
const locate = async ($: EngineInterface) => {
  if (locating) return
  const due = whereTick++ % WHERE_EVERY === 0
  const todo = [...held.values()].filter(pane => pane.status === undefined && (due || pane.where === undefined))
  if (todo.length === 0) return
  locating = true
  try {
    const agents = await listAgents($).catch(() => [])
    await Promise.all(
      todo.map(async pane => {
        const cwd = agents.find(agent => agent.id === pane.id)?.cwd || pane.root
        if (!cwd) return
        // No optional locks: the look must never be in the way of the agent's own git.
        const ran = await $.process.run(['git', '--no-optional-locks', '-C', cwd, 'status', '--porcelain=v2', '--branch'], LIMIT).catch(() => undefined)
        // A look that did not answer keeps what is shown.
        if (!ran && pane.where !== undefined) return
        const text = whereText(cwd, ran?.exitCode === 0 ? ran.stdout : '', pane)
        if (text === pane.where || held.get(pane.id) !== pane) return
        pane.where = text
        if (text) await write($, pane, STATUS + 'where ' + cap(text) + '\n')
      }),
    )
  } finally {
    locating = false
  }
}

// The line under a typed message: replaced, as a group line is, when the agent reads it.
const QUEUED = '  (queued)'
const READ = '  (read)'
const UNREAD = '  (not read: the subagent finished first)'

// A row handing the agent what was sent to it while it worked: each typed message its text
// holds, oldest first and once per occurrence, is read from here on.
const took = ($: EngineInterface, agentId: string, text: string) => {
  const pane = held.get(agentId)
  if (!pane || pane.queued.length === 0) return
  let rest = text
  for (const typed of [...pane.queued]) {
    const at = rest.indexOf(typed.text)
    if (at < 0) continue
    rest = rest.slice(0, at) + rest.slice(at + typed.text.length)
    pane.queued.splice(pane.queued.indexOf(typed), 1)
    void save($)
    // In the agent's chain, behind the lines of the message itself.
    later(agentId, async () => {
      if (typed.shown) await mark($, pane, GROUP + typed.id + ' ', READ)
      else typed.read = true
    })
  }
}

// What the agent has said since the last read: each new assistant text, as plain lines.
// Tool calls (the arrow lines cover them), user and tool-result rows, and thinking are left out.
const pull = async ($: EngineInterface, agentId: string) => {
  const pane = held.get(agentId)
  if (!pane) return
  const found = await $.session.messages(pane.after ? { agentId, after: pane.after } : { agentId, last: 4096 })
  if (!Array.isArray(found)) return
  const said: string[] = []
  const from = pane.after
  for (const message of found) {
    if (message.uuid) pane.after = message.uuid
    if (message.role !== 'assistant') continue
    const text = clip(message.text ?? '')
    if (!text) continue
    pane.lastText = message.text.trim()
    // A sentence ends the group of calls before it.
    pane.group = undefined
    // A block: a blank line, then ⏺ and the text, its further lines indented under it.
    said.push('\n⏺ ' + text.split('\n').map(row => (row ? '  ' + row : row)).join('\n').slice(2))
  }
  // Kept before it is shown, so that no two copies of the mod show it.
  if (pane.after !== from && !(await save($))) return
  if (said.length) await append($, agentId, said.join('\n'))
}

// Through the agent's chain, so a line being appended cannot recreate the log after it. It takes
// its place there at once, with the pane's close still going on: a teammate woken meanwhile waits
// for it before it writes a log of the same name. The inbox child ends first: tail would go on
// waiting for a removed file. Every caller has forgotten the agent, which is kept no longer from
// here on; where another copy of the mod has it now, the files are that copy's.
const removeFiles = async ($: EngineInterface, pane: Pick<Pane, 'id' | 'log' | 'inbox' | 'images' | 'inboxLines'>, closing?: Promise<void>) => {
  await enqueue(pane.id, async () => {
    const mine = save($)
    await closing?.catch(() => undefined)
    if (!(await mine)) return
    await unlisten($, pane)
    await sysOf($).run(['/bin/rm', '-f', pane.log, pane.inbox, ...pane.images]).catch(() => undefined)
  })
}

// A wait that never holds longer than ms: the answer, or nothing.
const within = async <T,>($: EngineInterface, ms: number, wait: Promise<T>): Promise<T | undefined> => {
  let timer: { cancel: () => void } | undefined
  const late = new Promise<undefined>(resolve => {
    try {
      timer = $.clock.after(ms, () => resolve(undefined))
    } catch {
      // No clock: the wait is unbounded.
    }
  })
  try {
    return await Promise.race([wait, late])
  } finally {
    timer?.cancel()
  }
}

// One line typed in the pane: sent to the subagent and echoed into the pane as "> ...", or
// answered there when it cannot be delivered.
const deliver = async ($: EngineInterface, pane: Pane, line: string) => {
  // Counted before it is sent, blank or not: a line is never sent twice, and a child started again
  // knows where to go on. So does another copy of the mod, which sends it if it has taken over.
  pane.handled++
  if (!(await save($))) return
  // The viewer puts each pasted image's file after the text, a unit separator before each.
  const [typed = '', ...files] = line.split(IMAGE)
  if (typed.trim() === '') return
  // Only the pane's own image files count, each named by the mark the line still carries.
  const images = files
    .map(path => ({ path, n: new RegExp('^' + escape(pane.inbox.slice(0, -3)) + '\\.img(\\d+)\\.(?:png|jpe?g|gif|webp)$').exec(path)?.[1] }))
    .filter(image => image.n !== undefined && typed.includes('[Image #' + image.n + ']'))
  pane.images.push(...images.map(image => image.path))
  if (pane.status !== undefined) {
    return append($, pane.id, '\n> ' + typed + '\n  (not delivered: the subagent had finished)')
  }
  // A message is plain text: an image goes as its file, which the agent opens itself.
  const text = typed + (images.length ? '\n\n' + images.map(image => '[Image #' + image.n + '] is the file ' + image.path + ' (open it with the Read tool to see it)').join('\n') : '')
  // Delivered means queued for the agent, not read: the message waits from before the send,
  // so a read that comes at once is not missed, and its line says which of the two it is.
  const entry: Typed = { id: 'm' + ++pane.typed, text: text.trim() }
  pane.queued.push(entry)
  const sent = await within($, SEND_LIMIT_MS, $.session.send({ to: { agentId: pane.id }, text }).catch(() => undefined))
  if (!sent?.isDelivered) {
    const at = pane.queued.indexOf(entry)
    if (at >= 0) pane.queued.splice(at, 1)

    return append($, pane.id, '\n> ' + typed + '\n  (not delivered)')
  }
  await enqueue(pane.id, async () => {
    await append($, pane.id, '\n> ' + typed)
    // The calls after it are a new group, under it.
    pane.group = undefined
    entry.shown = true
    void save($)
    await mark($, pane, GROUP + entry.id + ' ', entry.read ? READ : QUEUED)
  })
}

// Prints each line of the inbox from a given one on, as it is written. The inbox is made first:
// tail looks for a missing file only once a second.
const FOLLOW = ': >> "$1"; exec tail -n +"$2" -F "$1"'

// Starts the child that hands on what is typed in the pane, when it has none. Nothing waits for it.
const listen = ($: EngineInterface, pane: Pane) => {
  if (pane.inboxLines || pane.terminal.drawn) return
  // Held before the child has started, so a pane closed meanwhile closes it too.
  const mine: Lines = { close: async () => (await child)?.close() }
  pane.inboxLines = mine
  const child = readLines(
    $,
    ['/bin/sh', '-c', FOLLOW, 'sh', pane.inbox, String(pane.handled + 1)],
    line => (pane.delivering = deliver($, pane, line)),
    () => {
      if (pane.inboxLines === mine) pane.inboxLines = undefined
    },
  )
}

// Ends that child. One that does not answer is waited for no longer than a terminal call.
const unlisten = async ($: EngineInterface, pane: Pick<Pane, 'inboxLines'>) => {
  if (pane.inboxLines) await within($, LIMIT.timeoutMs, pane.inboxLines.close())
}

// The person closed the pane of a subagent still running: a message typed just before may not
// have been handed on yet, so what the child leaves in the inbox is read from there.
const hearLast = async ($: EngineInterface, pane: Pane) => {
  await unlisten($, pane)
  await pane.delivering?.catch(() => undefined)
  const text = await $.fs.read(pane.inbox)
  for (const line of text.split('\n').slice(pane.handled, -1)) await deliver($, pane, line)
}

// Once a second: the footers and token figures, and an inbox child for each open pane whose own has died.
const poll = async ($: EngineInterface) => {
  void locate($).catch(() => undefined)
  for (const pane of held.values()) if (pane.pane) listen($, pane)
  await tokens($, [...held.values()]).catch(() => undefined)
}

// What the session's environment says: whether the mod is off there, and the terminal it is in,
// which tells what goes wrong in its calls to the notes it is given. In none, Claude Code draws the
// panes, where something draws the session at all (nothing does for -p).
const surroundings = async ($: EngineInterface) => {
  const home = await $.env.get('HOME')
  const isOff = !home || (await $.env.get('SUBAGENT_PANES')) === 'off'
  // What a viewer started without a shell must be handed, of what is set here.
  const viewerEnv: Record<string, string> = {}
  for (const [name, value] of [
    ['PATH', await $.env.get('PATH')],
    ['SUBAGENT_PANES_IMAGES', await $.env.get('SUBAGENT_PANES_IMAGES')],
    ['SUBAGENT_PANES_PASTE', await $.env.get('SUBAGENT_PANES_PASTE')],
  ] as const) {
    if (value !== undefined) viewerEnv[name] = value
  }
  const env = {
    TMUX_PANE: await $.env.get('TMUX_PANE'),
    ITERM_SESSION_ID: await $.env.get('ITERM_SESSION_ID'),
    TERM_PROGRAM: await $.env.get('TERM_PROGRAM'),
    REX_BLOCK: await $.env.get('REX_BLOCK'),
    viewerEnv,
  }

  const surfaces = await $.session.surfaces().catch(() => [])

  return {
    home: home ?? '',
    isOff,
    terminal: (notes: string[]) =>
      detect(env, { ...sysOf($), note: line => void notes.push(line) }, layout) ?? (surfaces.length ? native($) : undefined),
  }
}

const startPoller = ($: EngineInterface) => {
  try {
    poller ??= $.clock.every(POLL_MS, () => void poll($))
  } catch {
    // No clock: no footer and no token figures, and an inbox child that dies is not replaced.
  }
}

// The agents whose log is being set up, by id: one is never set up twice at once.
const tracking = new Map<string, Promise<Pane | undefined>>()

// Sets an agent up to be followed; answers nothing to a second asker while that goes on.
const track = ($: EngineInterface, input: Spawned): Promise<Pane | undefined> => {
  const under = tracking.get(input.agentId)
  if (under) return under.then(() => undefined)
  const mine = setUp($, input).finally(() => tracking.delete(input.agentId))
  tracking.set(input.agentId, mine)

  return mine
}

// Starts the agent's log at its spawn, so nothing it does is lost whether or not a pane opens
// for it. Nothing here calls the terminal.
const setUp = async ($: EngineInterface, input: Spawned): Promise<Pane | undefined> => {
  if (isLeaving()) return undefined
  const at = ends
  const sys = sysOf($)
  const { home, isOff, terminal: detected } = await surroundings($)
  const notes: string[] = []
  const terminal = isOff || held.has(input.agentId) ? undefined : detected(notes)
  if (!terminal) return undefined
  const dir = home + CACHE + '/' + (await $.session.id())
  const log = dir + '/' + input.agentId + '.log'
  const inbox = dir + '/' + input.agentId + '.in'
  // Every spawn waits for this before writing its header, so the sweep cannot take a header
  // written by a spawn at the same moment.
  let ready = prepared.get(dir)
  if (!ready) {
    ready = (async () => {
      // Files of agents the mod does not follow, as a crash leaves them. Those a reload left are
      // taken up first; where that has not come to an end, nothing is swept.
      if (!(await caughtUp($))) return false
      const keep = [...held.values()].map(p => p.log.slice(dir.length + 1, -'.log'.length))
      // One that did not run is let go: run at a later spawn, it could take the log of an agent not yet held.
      await sys.run(['/bin/sh', '-c', LEFTOVERS, 'sh', dir, ...keep]).catch(() => undefined)

      return true
    })()
    prepared.set(dir, ready)
    ready.catch(() => prepared.delete(dir))
  }
  const adoptedFirst = await ready
  const title = oneLine(input.title) || 'subagent'
  const root = await $.session.cwd().catch(() => '')
  // The files of its last pane (a teammate's) have the same names: they go first.
  await chains.get(input.agentId)
  if (ends !== at) return undefined
  // Last before the write, with nothing awaited between: the end of a session, or another's sweep,
  // may have removed the folder, or be about to. Only the person may read what the subagents did.
  await sys.run(['/bin/sh', '-c', PREPARE, 'sh', dir])
  await $.fs.write(log, title + '\n' + oneLine(short(input.model)) + '\n' + promptBlock(input.prompt, { root, home }))
  // The session ended meanwhile, and took no notice of this log.
  if (ends !== at) {
    void removeFiles($, { id: input.agentId, log, inbox, images: [] })

    return undefined
  }
  // Other sessions' folders, once this one holds a log and so is not taken for empty. Nothing waits.
  if (adoptedFirst && !swept.has(dir)) {
    swept.add(dir)
    void sys.run(['/bin/sh', '-c', SWEEP, 'sh', home + CACHE]).catch(() => undefined)
  }
  const agent: Pane = {
    id: input.agentId, title, terminal, spawnedAt: input.spawnedAt, log, inbox, handled: 0,
    root, home, lastText: '', tail: '', running: 0, groups: 0, tokens: 0, out: 0, name: input.name, spawn: input, after: input.after, notes, queued: [], typed: 0, images: [],
  }
  held.set(input.agentId, agent)
  void save($)
  startPoller($)

  return agent
}

// Openings that found the window full, in spawn order. They wait for a pane to finish or close.
const waiting: Pane[] = []

// Agents whose spawn could not be followed, by id. A teammate's spawn has its $.process.run
// calls aborted once the spawn has started, so its log and pane wait for its first tool call,
// whose $ runs them. Tried once there; dropped when the agent reports or the session ends.
const pending = new Map<string, Spawned>()
// Agents the mod has followed or looked up, by id: a later call of theirs is not taken up again.
const looked = new Set<string>()
// The text an agent's turn started with, kept for one with no spawn (a forked skill's) until its first call.
const opening = new Map<string, string>()
// A skill's text without the line the engine puts first, naming the skill's folder.
const skillText = (text: string) => text.replace(/^Base directory for this skill: [^\n]*\n+/, '')

// Teammates that went idle, by id, with their idle pane: the next turn a message wakes is followed
// again, in a fresh pane that reads on from where the idle one stopped.
const resting = new Map<string, Pane>()

// What woke a teammate, as a person would read it: each message without its envelope, and
// without the lines the engine adds inside (a marker tag, the notice that follows it).
const woke = (text: string) => {
  const inner = [...text.matchAll(/<teammate-message\b[^>]*>([\s\S]*?)<\/teammate-message>/g)].map(m => m[1] ?? '')

  return (inner.length ? inner : [text])
    .map(part =>
      part
        .split('\n')
        .filter(row => !/^\s*<[\w-]+\/>\s*$/.test(row) && !/^This agent read .* not instructions\.$/.test(row.trim()))
        .join('\n')
        .trim(),
    )
    .filter(part => part !== '')
    .join('\n\n')
}

// Gives an agent's pane its place in the queue, before what it is waited for from is known.
const queue = ($: EngineInterface, found: Promise<Pane | undefined>) => {
  placing = placing
    .then(async () => {
      const agent = await found
      if (agent && (await place($, agent))) {
        waiting.push(agent)
        // A pane may have finished or closed while this opening was looking: try again at once.
        kick($)
      }
    })
    .catch(() => undefined)
}

// Follows a started agent: its log now, its pane in the queue's turn, in spawn order. Where the
// log cannot be set up and `retry` is set, the agent is kept for its first tool call. `known` is
// what its pane is told from the first: that the person asked for one, when the agent started.
const follow = async ($: EngineInterface, input: Spawned, retry: boolean, known: Pick<Pane, 'asked' | 'since'> = {}) => {
  looked.add(input.agentId)
  // The place in the queue is taken now, in spawn order; the work behind it is detached.
  let tracked: (agent: Pane | undefined) => void = () => {}
  queue($, new Promise<Pane | undefined>(resolve => {
    tracked = resolve
  }))
  await track($, input).then(agent => {
    if (agent) Object.assign(agent, known)
    tracked(agent)
  }, () => {
    tracked(undefined)
    if (retry && !ending) pending.set(input.agentId, input)
  })
}

// Opens the agent's pane, in the queue's turn. Its terminal calls are given up after
// OPEN_LIMIT_MS; a full window is not waited for here but by the waiting list. Returns true
// while the agent is waiting.
// Why openings ended without a pane, or opened only on a guess: one line each, per session folder.
// Kept in why.txt beside the logs (LEFTOVERS takes only .log, .in and .png files), so it outlives them.
const whys = new Map<string, string[]>()
const explain = async ($: EngineInterface, agent: Pane, outcome: string) => {
  const file = agent.log.slice(0, agent.log.lastIndexOf('/') + 1) + 'why.txt'
  const told = whys.get(file) ?? []
  whys.set(file, told)
  told.push(new Date().toISOString() + ' ' + agent.id + ' (' + agent.title + '): ' + [outcome, ...agent.notes].join('; '))
  await $.fs.write(file, told.join('\n') + '\n').catch(() => undefined)
}

const place = async ($: EngineInterface, agent: Pane): Promise<boolean> => {
  // Two places in the queue are never two panes.
  if (ending || agent.pane) return false
  if (off() && !agent.asked) {
    giveUp($, agent)

    return false
  }
  agent.notes.length = 0
  const ctl = { over: false }
  let settled = false
  const run = openPane($, agent, agent.title, ctl).catch(() => undefined).finally(() => {
    settled = true
  })
  current = run
  const result = await within($, OPEN_LIMIT_MS, run)
  ctl.over = true
  // Given up: its outstanding terminal call is waited for (it is bounded) before the next opening starts.
  if (!settled) await within($, LIMIT.timeoutMs, run)
  if (result === 'wait' && held.get(agent.id) === agent) {
    // Its viewer will start long after the agent did.
    if (agent.since === undefined) {
      agent.since = agent.spawn.startedAt ?? '?'
      void save($)
    }

    return true
  }
  if (!settled) agent.notes.push('timed out after ' + OPEN_LIMIT_MS + ' ms')
  if (!agent.pane && !agent.asked && off()) agent.notes.push('panes were turned off')
  // An opening the session's end cut short has nothing to explain.
  // One the person closed as soon as it opened has nothing to explain either.
  if (!agent.pane && !agent.gaveUp && !ending) await explain($, agent, 'no pane')
  else if (agent.pane && agent.notes.length) await explain($, agent, 'opened')
  if (!agent.pane) giveUp($, agent)

  return false
}

// Tries the waiting openings, in spawn order, in the queue; stops at the first that still
// finds no room, since the rest would find the same.
const serve = async ($: EngineInterface) => {
  for (const agent of [...waiting]) {
    if (held.get(agent.id) !== agent) {
      waiting.splice(waiting.indexOf(agent), 1)
      continue
    }
    if (await place($, agent)) return
    waiting.splice(waiting.indexOf(agent), 1)
  }
}

// A pane finished or closed: room may have appeared.
const kick = ($: EngineInterface) => {
  if (waiting.length === 0) return
  placing = placing.then(() => serve($)).catch(() => undefined)
}

// The agent has no pane and gets none: its log goes when the agent has reported (now, if it has).
const giveUp = ($: EngineInterface, agent: Pane) => {
  if (held.get(agent.id) !== agent) return
  agent.gaveUp = true
  if (agent.status !== undefined) {
    held.delete(agent.id)
    void removeFiles($, agent)
  } else void save($)
}

// The person closed that pane. An agent still running goes on being logged, with no other pane; one
// that has finished is forgotten. A pane the mod closes is forgotten before its close is asked
// for, so word of that finds nothing here. Answers once what was typed last has been handed on.
const paneGone = async ($: EngineInterface, paneId: string) => {
  const agent = [...held.values()].find(p => p.pane === paneId)
  if (!agent) return
  agent.timer?.cancel()
  // Emptied for the work still to come too: a report being written must not set a timer for it.
  agent.pane = undefined
  const heard = agent.status === undefined && !agent.terminal.drawn ? hearLast($, agent).catch(() => undefined) : undefined
  giveUp($, agent)
  kick($)
  await heard
}

// Whether the terminal says that pane is no longer open: only Rex tells of a close by itself, and
// not over a reload. One that fails to answer, or in time, has not said so.
const isGone = async ($: EngineInterface, agent: Pane, paneId: string) => {
  const open = await within($, LIMIT.timeoutMs, agent.terminal.list().catch(() => undefined))

  return open !== undefined && !open.includes(paneId)
}

// The child that tells of closed panes, one for the session, while it runs.
type Closings = { child?: Promise<Lines | undefined> }
let closings: Closings | undefined

// Starts that child where the terminal has one and none is running; when it dies, the next
// opening starts another. Nothing waits for it.
const heedClosings = ($: EngineInterface, { closings: source }: Terminal) => {
  if (!source || closings) return
  const mine: Closings = {}
  closings = mine
  mine.child = readLines(
    $,
    source.argv,
    line => {
      const pane = source.closed(line)
      if (pane) void paneGone($, pane)
    },
    () => {
      if (closings === mine) closings = undefined
    },
  )
}

// Closes the pane 20 s from now, unless the agent failed: a failed pane is left for the person.
const armClose = ($: EngineInterface, agent: Pane) => {
  // Forgotten while its ending was written (a teammate woken): what is held under its id now is another pane's.
  if (held.get(agent.id) !== agent) return
  if (!agent.pane || agent.timer || agent.kept || agent.status === undefined || agent.status === 'failed') return
  try {
    agent.timer = $.clock.after(CLOSE_AFTER_MS, () => {
      if (held.get(agent.id) === agent) void closeAgent($, agent.id).catch(() => undefined)
    })
  } catch {
    // No clock: the pane stays until the session ends.
  }
}

// Opens the pane: the terminal answers where, then splits; the slot of a pane finished before
// this agent was spawned is taken, and closed at once. Stops at its next step once over.
// Where the split finds its anchor gone (a slot whose timer fired, a pane the person closed),
// the opening is planned once more without it.
const openPane = async ($: EngineInterface, agent: Pane, title: string, ctl: { over: boolean }): Promise<'wait' | undefined> => {
  const gone = new Set<string>()
  for (let round = 0; round < 2; round++) {
    const step = await openOnce($, agent, title, ctl, gone)
    if (step.retry === undefined) return step.wait ? 'wait' : undefined
    gone.add(step.retry)
  }

  return undefined
}

const openOnce = async (
  $: EngineInterface, agent: Pane, title: string, ctl: { over: boolean }, gone: Set<string>,
): Promise<{ wait?: boolean; retry?: string }> => {
  const live = () => !ctl.over && !ending && (agent.asked || !off()) && held.get(agent.id) === agent
  if (!live()) return {}
  const mine = [...held.values()].filter(p => p !== agent && p.pane && !gone.has(p.pane))
  const finished = mine.filter(p => p.doneAt !== undefined && !p.kept).sort((a, b) => (a.doneAt ?? 0) - (b.doneAt ?? 0))
  const slots = finished.filter(p => (p.doneAt ?? 0) < agent.spawnedAt)
  // As they are now: a pane closed by hand while this looks and splits is emptied from its agent.
  const agentPanes = new Set(mine.map(p => p.pane))
  const plan = await agent.terminal.place({
    slots: slots.map(p => p.pane as string),
    open: mine.filter(p => !slots.includes(p)).map(p => p.pane as string),
    later: finished.filter(p => !slots.includes(p)).map(p => p.pane as string),
  })
  if (plan === 'full') {
    // Waits only when some pane has a running subagent, which will finish: else nothing would free room.
    const wait = live() && mine.some(p => p.status === undefined)
    if (!wait) agent.notes.push('no room in the window')

    return { wait }
  }
  if (!plan) agent.notes.push('no place: the terminal did not say where')
  if (!plan || !live()) return {}
  // The viewer script is in the mod's own folder; without it the pane only tails.
  const env = await $.process.hookEnv().catch(() => ({}) as Record<string, string>)
  const script = env.CLAUDE_PLUGIN_ROOT ? env.CLAUDE_PLUGIN_ROOT + '/bin/pane.pl' : ''
  if (!live()) return {}
  // A viewer counts from when it starts, which is wrong for a pane made late: it is told the
  // agent's start where that is known, and to show no time for an agent that has ended.
  const since = agent.status !== undefined ? '?' : agent.since
  if (since !== undefined) await mark($, agent, STATUS, 'since ' + since)
  if (!live()) return {}
  const argv = ['/bin/sh', '-c', PANE_COMMAND, 'sh', script, agent.log, agent.inbox, agent.name]
  const pane = await agent.terminal.split(plan.place, 'agent:' + head(title, 40), argv, { id: agent.id, title, log: agent.log })
  if (!pane) {
    agent.notes.push('the split opened no pane')
    // No answer from an agent pane: it may be gone; plan once more without it. The session's own pane is never an anchor to retry.
    return agentPanes.has(plan.place.anchor) && live() ? { retry: plan.place.anchor } : {}
  }
  if (!live()) {
    await agent.terminal.close(pane)

    return {}
  }
  agent.pane = pane
  heedClosings($, agent.terminal)
  listen($, agent)
  if (!(await save($))) {
    // The mod was reloaded meanwhile: the new copy knows of no pane, and opens one itself.
    agent.pane = undefined
    await agent.terminal.close(pane)

    return {}
  }
  // Not one the person has asked to keep since the place was planned.
  const old = plan.reuse ? [...held.values()].find(p => p.pane === plan.reuse && !p.kept) : undefined
  if (old) {
    old.timer?.cancel()
    held.delete(old.id)
    await removeFiles($, old, agent.terminal.close(plan.reuse as string))
  }
  // An agent that reported before its pane opened gets it, finished, for 20 s.
  armClose($, agent)

  return {}
}

// Forgets the pane, closes it on the terminal and removes its files.
const closeAgent = async ($: EngineInterface, agentId: string) => {
  const agent = held.get(agentId)
  if (!agent) return
  // Closed early (a teammate woken): its timer must not close what is held under its id next.
  agent.timer?.cancel()
  held.delete(agentId)
  await removeFiles($, agent, agent.pane ? agent.terminal.close(agent.pane) : undefined)
  kick($)
}

// The line a log ends in.
const endLine = (status: Status) => '\n' + (status === 'failed' ? '✗ ' : '✓ ') + status

// The agent has finished (or a teammate gone idle, whose `only` this pane is): what is left to
// show of it, how it ended, and its 20 s.
const finish = ($: EngineInterface, agentId: string, status: Status, text: string, only?: Pane) =>
  later(agentId, async () => {
    // An agent the mod does not follow has nothing to show or to close.
    const pane = held.get(agentId)
    if (!pane || (only && pane !== only)) return
    // The last thing it said, so the report below is not shown a second time.
    await pull($, agentId).catch(() => undefined)
    await tokens($, [pane], true).catch(() => undefined)
    // A later copy of the mod writes the rest.
    if (!(await save($))) return
    // What it never read says so, in place of its (queued). An idle teammate may read it yet.
    if (status !== 'idle') for (const typed of pane.queued.splice(0)) if (typed.shown) await mark($, pane, GROUP + typed.id + ' ', UNREAD)
    const said = text.trim()
    const same = pane.lastText !== '' && pane.lastText === said
    await append($, agentId, endLine(status) + (same || said === '' ? '' : '\n\n' + clip(text)))
    // Not where a report came meanwhile: its own line is still to be written.
    if (pane.status === status) pane.told = true
    void save($)
    // Left open long enough to read, then closed (a pane not yet open starts the 20 s when it opens).
    armClose($, pane)
    // A pane that could not be opened leaves no log behind.
    if (pane.gaveUp) giveUp($, pane)
  })

// How an agent the engine lists as ended would have reported.
const ENDED: Partial<Record<Known['status'], Status>> = { completed: 'completed', failed: 'failed', killed: 'stopped', ended: 'ended' }

// When an agent started, for a pane that did not see it: a subagent's start is the engine's to
// say; a teammate's is not that of the turn it is in.
const sinceOf = (info: Pick<Known, 'teammate' | 'startTime'>) => (!info.teammate && info.startTime > 0 ? Math.floor(info.startTime / 1000) : '?')

// The ids /panes open is following afresh, each with how it has reported meanwhile.
const reopening = new Map<string, Status | undefined>()
const ENV_OFF = 'SUBAGENT_PANES=off in the environment keeps subagent panes off.'

// The engine has dropped an agent still held as running: its log ends too.
const endUnheard = ($: EngineInterface, agent: Pane, status: string) => {
  if (agent.status !== undefined || status !== 'ended') return
  agent.status = 'ended'
  finish($, agent.id, 'ended', '')
}

// Gives an agent the person asked for a pane: the one still held, else one followed afresh from
// what is known of it, its log filled from its transcript. No terminal is waited for.
const reopen = async ($: EngineInterface, info: Known): Promise<string> => {
  begin()
  if ((await $.env.get('SUBAGENT_PANES')) === 'off') return ENV_OFF
  const title = info.title || 'subagent'
  const answer = 'Opening a pane for ' + title + '.'
  const teammate = info.teammate
  const since = sinceOf(info)
  const agent = held.get(info.id)
  if (agent) {
    agent.asked = true
    agent.since = since
    endUnheard($, agent, info.status)
    if (agent.status !== undefined) agent.kept = true
    // One that has not given up is in the queue, or waits for room, already.
    if (agent.gaveUp) {
      agent.gaveUp = undefined
      queue($, Promise.resolve(agent))
    } else kick($)
    await openedNow($, agent)
    void save($)

    return answer
  }
  const none = 'There is no terminal to open a pane in.'
  if (reopening.has(info.id)) return answer
  // Its spawn is still setting it up, with a pane to come: that one is the person's now.
  const under = tracking.get(info.id)
  if (under) {
    const found = await under.catch(() => undefined)
    if (!found) return none
    found.asked = true
    await openedNow($, found)
    void save($)

    return answer
  }
  reopening.set(info.id, undefined)
  looked.add(info.id)
  let tracked: (found: Pane | undefined) => void = () => {}
  queue($, new Promise<Pane | undefined>(resolve => {
    tracked = resolve
  }))
  let pane: Pane | undefined
  try {
    pane = await track($, { agentId: info.id, title, model: info.model, prompt: '', name: addressee(info.name) || addressee(info.type), spawnedAt: ++clockSeq, teammate })
    if (!pane) return none
    pane.asked = true
    pane.since = since
    const status = reopening.get(info.id) ?? (info.status === 'idle' && teammate ? 'idle' : ENDED[info.status])
    resting.delete(info.id)
    if (status) {
      pane.status = status
      pane.kept = true
      // A message wakes it into a fresh pane.
      if (status === 'idle') resting.set(info.id, pane)
    }
    void save($)
    const followed = pane
    later(info.id, async () => {
      await pull($, info.id).catch(() => undefined)
      if (!status || !(await save($))) return
      await append($, info.id, endLine(status))
      followed.told = true
      void save($)
    })
  } finally {
    reopening.delete(info.id)
    tracked(pane)
  }
  await openedNow($, pane)

  return answer
}

// Claude Code draws a pane of its own at any width only when it is opened while the command that
// asks for it runs: that one opening is waited for.
const openedNow = async ($: EngineInterface, agent: Pane) => {
  if (agent.terminal.drawn) await within($, OPEN_LIMIT_MS, placing)
}

// Runs /panes and answers with what it says.
const command = async ($: EngineInterface, args: string): Promise<string> => {
  const at = moment()
  const asked = parse(args)
  if (asked.do === 'help') return USAGE
  if (asked.do === 'on' || asked.do === 'off') {
    wanted = asked.do === 'on'
    await within($, LIMIT.timeoutMs, $.state.set(IS_ON, wanted)).catch(() => undefined)
    // Openings that wait for room are dropped now.
    if (!wanted) kick($)
    if (wanted && (await $.env.get('SUBAGENT_PANES')) === 'off') return ENV_OFF

    return 'Subagent panes are ' + asked.do + ' for this session.'
  }
  const agents = await within($, LIMIT.timeoutMs, listAgents($).catch(() => undefined))
  if (!agents) return 'The subagents could not be listed.'
  // Those the engine has dropped keep their place, so the numbers stay as they were.
  const inOrder = inStartOrder(known).map(one => ({ ...one, status: agents.find(info => info.id === one.id)?.status ?? one.status }))
  const rows = inOrder.map((info, i): Row => {
    const agent = held.get(info.id)

    return {
      n: i + 1,
      id: info.id,
      title: info.title || 'subagent',
      name: info.name,
      status: info.status === 'killed' ? 'stopped' : info.status,
      pane: info.own ? 'own' : agent?.pane ? 'open' : agent && !agent.gaveUp ? 'waiting' : 'none',
    }
  })
  if (asked.do === 'list') return listText(rows, !off() && (await $.env.get('SUBAGENT_PANES')) !== 'off')
  const row = pick(rows, asked.which)
  if (row === 'none') return 'No subagent matches "' + asked.which + '".'
  if (row === 'several') return '"' + asked.which + '" matches several subagents: use the number.'
  const agent = held.get(row.id)
  const pane = agent?.pane
  if (agent && pane) {
    endUnheard($, agent, row.status)
    // One in its 20 s is to stay, which cannot wait for the terminal's answer. A failed one stays anyway.
    if (agent.status !== undefined && agent.status !== 'failed' && !agent.kept) {
      agent.asked = true
      agent.kept = true
      agent.timer?.cancel()
      void save($)
    }
    if (await isGone($, agent, pane)) await within($, LIMIT.timeoutMs, paneGone($, pane))
  }
  // As it is now: the pane may have closed, or another opened, while the terminal was asked.
  const shown = held.get(row.id)
  if (shown?.pane) {
    // One Claude Code draws may be waiting undrawn on a narrow terminal: opened again, as asked for, it is drawn.
    if (shown.terminal.drawn) await within($, LIMIT.timeoutMs, $.ui.open({ id: shown.pane, title: shown.title })).catch(() => undefined)

    return 'Its pane is already open.'
  }
  if (row.pane === 'own') return 'It has a terminal pane of its own.'
  if (!isCurrent(at)) return 'The session of that subagent has ended.'

  return reopen($, inOrder[row.n - 1] as Known)
}

// Reads what an earlier copy of the mod kept, and writes it back under this copy's number: from
// then on that copy's own writes are refused, and it leaves the agents to this one.
const claim = async ($: EngineInterface): Promise<StoredPane[]> => {
  let found: StoredPane[] = []
  for (let tries = 0; tries < 3; tries++) {
    const got = await within($, LIMIT.timeoutMs, $.state.get(KEPT))
    // Nothing kept, as in every new session, or no answer.
    if (!got?.value) {
      version = got?.version

      return []
    }
    const before = unwrap(got.value)
    found = before?.panes ?? []
    // Above it even where the clock was set back.
    copy = Math.max(copy, (before?.copy ?? 0) + 1)
    const done = await within($, LIMIT.timeoutMs, $.state.set(KEPT, wrap({ copy, panes: found }), { ifVersion: got.version })).catch(() => undefined)
    version = done?.isSet ? done.version : undefined
    if (!done || done.isSet) break
  }

  return found
}

// Takes up the agents an earlier copy of the mod followed, as they were: each pane is held again,
// or closed where the mod is off now or its agent has gone.
const adopt = async ($: EngineInterface) => {
  // What /panes said, unless it has said something else since this copy started.
  const switched = within($, LIMIT.timeoutMs, $.state.get(IS_ON)).then(
    got => void (wanted ??= got?.value ?? undefined),
    () => undefined,
  )
  const recalled = recall($)
  const stored = (await claim($)).filter(one => !held.has(one.id))
  await switched
  await recalled
  if (stored.length === 0) return
  const { isOff, terminal: detected } = await surroundings($)
  // Where the engine does not say which agents there are, none is taken for gone.
  const agents = await within($, LIMIT.timeoutMs, listAgents($).catch(() => undefined))
  for (const one of stored) clockSeq = Math.max(clockSeq, one.spawnedAt, one.doneAt ?? 0)
  for (const one of stored) {
    // Its next call must not take it up a second time.
    looked.add(one.id)
    const notes: string[] = []
    // A pane Claude Code draws is its own still, whatever is attached to the session now.
    const terminal = one.pane && isNativeId(one.pane) ? native($) : detected(notes)
    const info = agents?.find(agent => agent.id === one.id)
    // The engine drops one that has ended, which the copy before may have heard of and not kept with its pane.
    const last = known.get(one.id)?.status
    const ended = !info && last && isOver(last) ? ENDED[last] : undefined
    const gone = one.status === undefined && agents !== undefined && !info && !ended
    // Turned off by the option, its panes close; /panes off leaves those that are open.
    if ((offByOption && wanted === undefined && !one.asked) || isOff || !terminal || gone) {
      void removeFiles($, one, one.pane ? terminal?.close(one.pane) : undefined)
      continue
    }
    const agent = Object.assign(fromStored(one, terminal), { notes })
    // It had finished and has no pane to come.
    const over = agent.status !== undefined && agent.gaveUp
    // Its report, or the end of a teammate's turn, came to neither copy.
    if (agent.status === undefined && (info || ended)) {
      agent.status = ended ?? (info?.status === 'idle' && agent.spawn.teammate ? 'idle' : info && ENDED[info.status])
      if (agent.status !== undefined && agent.status !== 'failed') agent.doneAt = ++clockSeq
    }
    // The next message wakes it into a fresh pane, whether or not this one is still open then.
    if (agent.status === 'idle') resting.set(agent.id, agent)
    if (over) {
      void removeFiles($, agent)
      continue
    }
    // Its view outlived the reload as it was: lines are added to it from here on.
    if (agent.pane && terminal.drawn) drawn.add(agent.pane)
    held.set(agent.id, agent)
    // The report's text went with the copy that heard it; what the agent said last is read again.
    const untold = agent.status !== undefined && !agent.told
    if (agent.status !== undefined && untold) finish($, agent.id, agent.status, '')
    if (agent.pane) {
      heedClosings($, terminal)
      listen($, agent)
      if (!untold) armClose($, agent)
    } else if (!agent.gaveUp) queue($, Promise.resolve(agent))
  }
  if (held.size) startPoller($)
}

// Whether what a reload left has been taken up, waited for no longer than a terminal call. The
// first event to come starts it: a reload in the middle of an agent's turn may bring a call of
// that agent before the session's start.
let adoption: Promise<void> | undefined
const caughtUp = async ($: EngineInterface) => {
  if (adopted) return true
  adoption ??= adopt($)
    .catch(() => undefined)
    .then(() => {
      adopted = true
      if (held.size || looked.size) void save($)
    })
  await within($, LIMIT.timeoutMs, adoption)

  return adopted
}

// How long an end waits, of what is left of its time: the steps after the waits get the rest.
const END_SPARE_MS = 200
export const endWait = (remainingMs: number) => Math.min(LIMIT.timeoutMs, Math.max(0, remainingMs - END_SPARE_MS))

// The session is ending: closes every pane and forgets every agent. A pane whose agent failed
// stays, save one Claude Code draws, whose view ends with the session; every agent's files go, a
// pane or not.
const letGo = async ($: EngineInterface) => {
  // Panes that close from here on do so with the session, not by hand.
  const unheard = closings?.child?.then(child => child?.close())
  closings = undefined
  const panes = [...held.values()]
  // Panes not yet opened are not opened: the queue finds nothing held, and nothing waits.
  held.clear()
  pending.clear()
  resting.clear()
  looked.clear()
  opening.clear()
  waiting.length = 0
  known.clear()
  rosterVersion = undefined
  // What /panes said was said for this session: a /clear starts another with the same state.
  const unsaid = wanted === undefined ? undefined : within($, LIMIT.timeoutMs, $.state.set(IS_ON, null)).catch(() => undefined)
  wanted = undefined
  await Promise.all([
    unsaid,
    within($, LIMIT.timeoutMs, $.state.set(ROSTER, null)).catch(() => undefined),
    // No agent is left to keep.
    save($),
    unheard && within($, LIMIT.timeoutMs, unheard),
    ...panes.map(pane =>
      // An agent that never reported counts as stopped.
      removeFiles($, pane, pane.pane && (pane.terminal.drawn || pane.kept || (pane.status ?? 'stopped') !== 'failed') ? pane.terminal.close(pane.pane) : undefined),
    ),
  ]).catch(() => undefined)
}

export const register: Register = (on, options) => {
  offByOption = options.panes === 'off'
  const full = options.detail === 'full'
  layout = options.layout === 'float' || options.layout === 'tab' ? options.layout : 'split'

  // Raised again by a reload: the panes that were open are taken up, or closed.
  on('session.start', async ($, e, next) => {
    const started = await next(e)
    await caughtUp($)
    try {
      await $.command.register({
        name: 'panes',
        description: 'List subagents, reopen a pane, or turn panes on or off',
        argumentHint: '[open <number or name> | on | off]',
        immediate: true,
      })
    } catch {
      // Without the command the panes work all the same.
    }

    return started
  })

  on('command.run', { command: 'panes' }, async ($, e) => {
    await caughtUp($)

    return { text: await command($, e.args) }
  })

  on('agent.spawn', async ($, e, next) => {
    const at = moment()
    const startTime = Date.now()
    const started = await next(e)
    // Remembered with panes off too.
    if (isCurrent(at) && 'agentId' in started && started.agentId && !known.has(started.agentId)) {
      const teammate = e.isTeammate === true || started.teammateId !== undefined
      known.set(started.agentId, { id: started.agentId, title: oneLine(e.description ?? ''), name: oneLine(e.name ?? ''), type: e.subagentType ?? '', model: started.model, startTime, teammate, own: hasOwnPane(started), status: 'running' })
      keepKnown($)
    }
    // What /panes said before a reload is known once what it left is taken up.
    if ('agentId' in started && started.agentId) await caughtUp($)
    // One of a session that has ended, or is ending, is let be.
    if (!isCurrent(at)) return started
    if ('agentId' in started && started.agentId) begin()
    if (!off() && 'agentId' in started && started.agentId) {
      // Marked as looked up, so no later event of its takes it up either.
      looked.add(started.agentId)
      if (hasOwnPane(started)) return started
      // The moment of the spawn is taken now, before any wait: a report that comes while this
      // agent's log is being set up must not make that agent's pane a slot for it.
      const input = { agentId: started.agentId, title: e.description || 'subagent', model: started.model, prompt: e.prompt, name: addressee(e.name) || addressee(e.subagentType), spawnedAt: ++clockSeq, startedAt: now(), teammate: e.isTeammate === true }
      await follow($, input, true)
    }

    return started
  })

  on('tool.call', async ($, e, next) => {
    const at = moment()
    const agentId = e.agentId
    const isReady = agentId ? await caughtUp($) : false
    // An agent whose spawn could not be followed is followed from its first call, with this call's $.
    const late = agentId ? pending.get(agentId) : undefined
    if (late && agentId && isCurrent(at)) {
      begin()
      pending.delete(agentId)
      if (!off()) await follow($, late, false, { since: late.startedAt })
    }
    // An agent with no spawn (a forked skill, such as /code-review's reviewer) is followed from
    // its first call, as the engine lists it, headed by the text its turn started with.
    if (isReady && !off() && isCurrent(at) && agentId && !late && !looked.has(agentId) && !held.has(agentId)) {
      looked.add(agentId)
      const info = (await listAgents($).catch(() => [])).find(a => a.id === agentId)
      const prompt = skillText(opening.get(agentId) ?? '')
      if (isCurrent(at)) opening.delete(agentId)
      if (info && isCurrent(at)) {
        begin()
        const input = { agentId, title: info.description || info.name || 'subagent', model: info.model ?? '', prompt, name: addressee(info.name) || addressee(info.type), spawnedAt: ++clockSeq, teammate: info.teammateId !== undefined }
        // Its first call here may come long after its start: with panes turned on again, it ran before.
        await follow($, input, false, { since: sinceOf(knownOf(info)) })
      }
    }
    const tool = String(e.tool)
    const pane = agentId ? held.get(agentId) : undefined
    // The call's own line is written as it starts; the mod's internal tools are not shown.
    const id = String(e.tool_use_id ?? '') || tool + Math.random()
    const shown = agentId && pane && !tool.startsWith('Subagent')
    if (shown && !full) {
      // Summary detail: the call is counted in its group as it starts, and a failure adds to it.
      let group: Group | undefined
      later(agentId, async () => {
        // What the agent said before the call comes first (the step's reply may not be read yet).
        await pull($, agentId)
        const step = held.get(agentId)?.step
        if (step) {
          await within($, STEP_WAIT_MS, step.done)
          await pull($, agentId)
        }
        if (held.get(agentId) === pane) group = await count($, pane, tool)
      })
      const failed = () => later(agentId, async () => (group ? fail($, pane, group) : undefined))
      try {
        const result = (await next(e)) as Record<string, any> | undefined
        if (typeof result?.deny === 'string' || result?.isError) failed()

        return result as never
      } catch (error) {
        failed()
        throw error
      }
    }
    const line = shown ? callLine(e as unknown as Record<string, unknown>, pane) : ''
    let written = false
    let timer: { cancel: () => void } | undefined
    // Writes the call's line (with its result's lines, when given), once. What the agent said
    // before the call comes first, as in Claude Code's own view. The step's reply may not be
    // read yet: the line waits for it, but never longer than STEP_WAIT_MS.
    const emit = async (under: string[] = []) => {
      if (written || !agentId) return
      written = true
      await pull($, agentId)
      const step = held.get(agentId)?.step
      if (step) {
        await within($, STEP_WAIT_MS, step.done)
        await pull($, agentId)
      }
      await append($, agentId, '\n' + line + under.map((row, i) => '\n' + (i === 0 ? '  ⎿  ' : '     ') + row).join(''), id)
    }
    if (shown) {
      const alone = pane.running === 0
      pane.running++
      if (alone) later(agentId, () => emit())
      else {
        // Another call of this agent is running: its line waits to be written with its result,
        // but a call that runs long is shown anyway.
        try {
          timer = $.clock.after(HOLD_MS, () => later(agentId, () => emit()))
        } catch {
          later(agentId, () => emit())
        }
      }
    }
    try {
      const result = await next(e)
      if (shown) {
        timer?.cancel()
        later(agentId, async () => {
          const rows = resultLines(tool, result as Record<string, any>, e as unknown as Record<string, any>, pane)
          if (!written) return emit(rows)
          if (rows.length === 0) return
          // The log only grows: under its call while that is the last line, else named with it.
          if (held.get(agentId)?.tail === id) await append($, agentId, rows.map((row, i) => (i === 0 ? '  ⎿  ' : '     ') + row).join('\n'), id)
          else await append($, agentId, rows.map((row, i) => (i === 0 ? '  ⎿  ' + line.slice(2) + ': ' : '     ') + row).join('\n'))
        })
      }

      return result
    } finally {
      if (shown) pane.running--
    }
  })

  on('agent.report', async ($, e, next) => {
    const report = await next(e)
    const agentId = e.agentId
    const status = e.status
    await caughtUp($)
    heard($, agentId, status === 'stopped' ? 'killed' : status)
    if (reopening.has(agentId)) reopening.set(agentId, status)
    pending.delete(agentId)
    const rested = resting.delete(agentId)
    const mine = held.get(agentId)
    if (mine) {
      mine.status = status
      mine.told = false
      if (status !== 'failed') mine.doneAt = ++clockSeq
      // A finished pane is a slot for the openings that wait.
      if (mine.pane) kick($)
    }
    if (mine || rested) void save($)
    finish($, agentId, status, String(e.text ?? ''))

    return report
  })

  // A message typed in a pane is read when the engine stores the row that hands it to the agent
  // (a queued_command attachment, or a delivery): never the queue's own record of it.
  on('session.append', async ($, e, next) => {
    const stored = await next(e)
    try {
      const agentId = e.agentId
      if (agentId && e.door !== 'queue' && (e.door === 'delivery' || e.message.name === 'queued_command') && (await caughtUp($)) && held.get(agentId)?.queued.length) {
        took($, agentId, e.message.content.map(block => (block.type === 'text' ? block.text : '')).join('\n'))
      }
    } catch {
      // The row is stored whatever the pane makes of it.
    }

    return stored
  })

  // A teammate's turn ends with it idle until a message wakes it (it sends no report then):
  // its pane is finished as a report would finish it, and closes 20 s later.
  on('turn.complete', async ($, e, next) => {
    const done = await next(e)
    const agentId = e.agentId
    if (agentId) await caughtUp($)
    if (agentId) heard($, agentId, 'idle')
    const pane = agentId ? held.get(agentId) : undefined
    if (agentId && pane?.spawn.teammate && pane.status === undefined) {
      resting.set(agentId, pane)
      pane.status = 'idle'
      pane.doneAt = ++clockSeq
      void save($)
      if (pane.pane) kick($)
      finish($, agentId, 'idle', '', pane)
    }

    return done
  })

  // A message woke a teammate: its idle pane, if still open, is closed (its viewer takes no
  // more), and the turn gets a fresh one headed by the message. One never followed yet is too.
  on('turn.start', async ($, e, next) => {
    const at = moment()
    const agentId = e.agentId
    if (agentId) await caughtUp($)
    if (agentId) heard($, agentId, 'running')
    if (!off() && isCurrent(at) && agentId && !looked.has(agentId) && !held.has(agentId)) opening.set(agentId, e.text)
    const was = agentId ? resting.get(agentId) : undefined
    const woken = was?.spawn ?? (agentId ? pending.get(agentId) : undefined)
    if (agentId && woken) {
      // A pane the person asked for is followed by another, panes off or not.
      const asked = was?.asked === true || held.get(agentId)?.asked === true
      // Closing waits for the idle pane's last read, so `after` is where it stopped.
      if (held.get(agentId)?.status === 'idle') await closeAgent($, agentId)
      // With panes off any other stays at rest, to be followed at a later waking.
      if (isCurrent(at) && (asked || !off())) {
        begin()
        resting.delete(agentId)
        pending.delete(agentId)
        await follow($, { ...woken, prompt: woke(e.text), spawnedAt: ++clockSeq, startedAt: now(), after: was?.after }, true, asked ? { asked } : {})
      }
    }

    return next(e)
  })

  // What the agent says is read after each step of its loop, detached like the rest.
  on('turn.step', async function* ($, e, next) {
    const agentId = e.agentId
    if (agentId) await caughtUp($)
    const pane = agentId ? held.get(agentId) : undefined
    let end = () => {}
    if (pane) pane.step = { done: new Promise<void>(resolve => { end = resolve }), end }
    try {
      // Every chunk passes through unchanged; the result is read for its usage and returned as it is.
      const stream = next(e)
      for await (const chunk of stream) yield chunk
      const result = await stream.result
      const output = Number(result?.usage?.output_tokens) || 0
      if (pane && output) {
        pane.out += output
        void save($)
      }
      if (agentId && held.has(agentId)) later(agentId, () => pull($, agentId))

      return result
    } finally {
      if (pane?.step) pane.step = undefined
      end()
    }
  })

  // The person closed a pane Claude Code draws. The mod's own closes are not theirs.
  on('ui.close', async ($, e, next) => {
    const closed = await next(e)
    if (closedByPerson(e)) {
      await caughtUp($)
      if (drawn.has(e.id)) {
        void paneGone($, e.id)
        await forget($, e.id)
      }
    }

    return closed
  })

  on('ui.render', { component: 'Pane' }, async ($, e, next) => {
    if (!isNativeId(e.requestId)) return next(e)
    const view = await read($, memberOf(logs, e))
    if (!view) return next(e)

    return NativePane($.ui.resolve(e), view, { rows: e.props.scroll.bodyRows, columns: e.props.bodyColumns })
  })

  // Awaited, since the mod's $ answers only until this hook returns. Every hook of an end shares
  // one short time (1.5 s by default), so what is open closes at once, all together, and the rest
  // is waited for in what is left of it.
  on('session.end', async ($, e, next) => {
    const wait = endWait(next.budget.remainingMs)
    ends++
    leavingUntil = Date.now() + Math.min(END_LIMIT_MS, next.budget.remainingMs)
    try {
      poller?.cancel()
    } catch {
      // Ending must never fail for the poller.
    }
    poller = undefined
    // No opening starts from here. The one in flight closes its own pane when it lands.
    ending = true
    const isTakenUp = adopted
    await Promise.all([
      letGo($),
      within($, wait, Promise.resolve(current).catch(() => undefined)),
      // Panes a reload left and nothing has taken up yet close with the session too.
      isTakenUp ? undefined : within($, wait, caughtUp($)).then(() => letGo($)),
    ]).catch(() => undefined)
    // The folder of the session that ended goes if nothing is left in it: rmdir leaves one with why.txt.
    const home = await $.env.get('HOME').catch(() => undefined)
    if (home) await sysOf($).run(['/bin/rmdir', home + CACHE + '/' + e.sessionId]).catch(() => undefined)
    // Whether the engine starts the kept values over for the next session is its own affair.
    version = undefined
    leavingUntil = 0

    return next(e)
  })
}
