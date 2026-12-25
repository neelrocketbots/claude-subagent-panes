import type { ElementTable } from 'claude-code'

import type { LogRow, LogView } from '../types'

// The pane Claude Code draws itself, for a session in no terminal the mod knows: what is shown
// of an agent's log, and its drawing. register.tsx opens and closes it.

export const EMPTY: LogView = { rows: [], tokens: 0, where: '' }
// A view is session state, so it is kept small: the header's two rows and the newest of the rest.
const MAX_ROWS = 500
const HEADER_ROWS = 2

// The pane id of an agent, as $.ui.open takes one.
export const nativeId = (agentId: string) => ('agent-' + agentId.replace(/[^A-Za-z0-9_-]/gu, '-')).slice(0, 64)
export const isNativeId = (id: string) => /^agent-[A-Za-z0-9_-]*$/.test(id)

// The person's own close of a pane Claude Code draws: not the mod's, nor an unload's.
export const closedByPerson = (e: { id: string; origin: { kind: string } }) => e.origin.kind === 'person' && isNativeId(e.id)

// What a terminal must never be sent: escape sequences (CSI, OSC and the other string
// forms up to BEL or ST, and the two-character ones) and every control character but the
// newline. Tabs become spaces.
export const strip = (text: string) =>
  text
    .replace(/\t/g, '    ')
    .replace(/\x1b[\]P_^X][^\x07\x1b\n]*(?:\x07|\x1b\\)?/g, '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]?/g, '')
    .replace(/\x1b[ -/]*[0-~]?/g, '')
    .replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, '')

// The log as the viewer reads it (bin/pane.pl): a line marked \x01 replaces the row of its id or
// adds one, a line marked \x02 sets the tokens or where the agent works, any other is a row.
export const applyLog = (view: LogView, raw: string): LogView => {
  const rows = [...view.rows]
  let { tokens, where } = view
  const lines = raw.split('\n')
  if (lines[lines.length - 1] === '') lines.pop()
  for (const line of lines) {
    if (line.startsWith('\x02')) {
      const counted = /^\x02tokens (\d+)\s*$/.exec(line)
      if (counted) tokens = Number(counted[1])
      const at = /^\x02where (.*?)\s*$/.exec(line)
      if (at) where = strip(at[1] ?? '') || where
      continue
    }
    const group = /^\x01(\S+) (.*)$/s.exec(line)
    if (!group) {
      rows.push({ text: strip(line) })
      continue
    }
    const row: LogRow = { id: group[1], text: strip(group[2] ?? '') }
    const last = rows.map(one => one.id).lastIndexOf(row.id)
    if (last < 0) rows.push(row)
    else rows[last] = row
  }
  if (rows.length > MAX_ROWS) rows.splice(HEADER_ROWS, rows.length - MAX_ROWS)

  return { rows, tokens, where }
}

type Look = { color?: string; dimColor?: boolean }

// The colour the viewer gives a row. `under`: the row above was a tool result, which this one may go on.
const look = ({ id, text }: LogRow, under: boolean): Look & { isResult?: boolean } => {
  if (id !== undefined || text.startsWith('┃')) return { dimColor: true }
  if (/^  ⎿  (?:[\w-]+(?:\(.*?\))?: )?Error/.test(text)) return { color: 'red', isResult: true }
  if (text.startsWith('  ⎿') || (under && /^     \S/.test(text))) return { dimColor: true, isResult: true }
  if (text.startsWith('✓')) return { color: 'green' }
  if (text.startsWith('✗')) return { color: 'red' }
  if (text.startsWith('> ')) return { color: 'cyan' }

  return /^\s+\(/.test(text) ? { dimColor: true } : {}
}

// The code points that take two columns: wide East Asian characters and emoji.
const WIDE = [
  [0x1100, 0x115f], [0x2e80, 0xa4cf], [0xac00, 0xd7a3], [0xf900, 0xfaff], [0xfe30, 0xfe6f], [0xff00, 0xff60],
  [0xffe0, 0xffe6], [0x1f300, 0x1f64f], [0x1f900, 0x1f9ff], [0x20000, 0x3fffd],
]

// A row cut into the screen rows it takes at this width, so what fits can be counted.
const cut = (text: string, width: number) => {
  const rows: string[] = []
  let row = ''
  let used = 0
  for (const char of text) {
    const code = char.codePointAt(0) as number
    const cells = WIDE.some(([from, to]) => code >= (from as number) && code <= (to as number)) ? 2 : 1
    if (used + cells > width && used > 0) {
      rows.push(row)
      row = ''
      used = 0
    }
    row += char
    used += cells
  }
  // A blank row is still a row.
  rows.push(row || ' ')

  return rows
}

const count = (n: number) => (n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1000 ? (n / 1000).toFixed(1) + 'k' : String(n))

// The pane: the task and model, the newest rows that fit under them, then the tokens and where
// the agent works. No input line: typing needs a terminal pane.
export const NativePane = ({ Box, Text }: Pick<ElementTable, 'Box' | 'Text'>, view: LogView, size: { rows: number; columns: number }) => {
  const header = view.rows.slice(0, HEADER_ROWS)
  const footer = [view.tokens ? count(view.tokens) + ' tokens' : '', view.where].filter(text => text !== '')
  const room = Math.max(1, size.rows - header.length - footer.length)
  const body: Array<Look & { text: string }> = []
  let under = false
  for (const row of view.rows.slice(HEADER_ROWS)) {
    const { isResult, ...style } = look(row, under)
    under = isResult === true
    // A line of the task keeps its bar on every screen row, as in the viewer.
    const bar = row.text.startsWith('┃') ? '┃ ' : ''
    for (const text of cut(bar ? row.text.slice(bar.length) : row.text, size.columns - bar.length)) body.push({ ...style, text: bar + text })
  }

  return (
    <Box flexDirection="column">
      {header.map((row, i) => (
        <Text bold={i === 0} dimColor={i > 0} wrap="truncate-end">{row.text || ' '}</Text>
      ))}
      {body.slice(-room).map(({ text, ...style }) => (
        <Text {...style} wrap="truncate-end">{text}</Text>
      ))}
      {footer.map(text => (
        <Text dimColor wrap="truncate-end">{text}</Text>
      ))}
    </Box>
  )
}
