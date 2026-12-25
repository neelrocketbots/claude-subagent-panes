// What /panes is asked and what it answers with, apart from doing it.

export type Asked = { do: 'list' } | { do: 'on' } | { do: 'off' } | { do: 'open'; which: string } | { do: 'help' }

// A subagent as the command lists it, numbered in start order.
export type Row = { n: number; id: string; title: string; name: string; status: string; pane: 'open' | 'waiting' | 'none' | 'own' }

export const USAGE = '/panes open <number or name> reopens one; /panes on or off.'

export const parse = (args: string): Asked => {
  const [first = '', ...rest] = args.trim().split(/\s+/)
  const word = first.toLowerCase()
  const which = rest.join(' ')
  if (word === '') return { do: 'list' }
  if ((word === 'on' || word === 'off') && !which) return { do: word }
  if (word === 'open' && which) return { do: 'open', which }

  return { do: 'help' }
}

// The row a number of the list names, else the one of that name or title, else the one a name or title starts so.
export const pick = (rows: Row[], which: string): Row | 'none' | 'several' => {
  const numbered = rows.find(row => String(row.n) === which)
  if (numbered) return numbered
  const want = which.toLowerCase()
  const called = (test: (text: string) => boolean) => rows.filter(row => test(row.name.toLowerCase()) || test(row.title.toLowerCase()))
  const exact = called(text => text === want)
  const found = exact.length ? exact : called(text => text.startsWith(want))

  return found.length > 1 ? 'several' : (found[0] ?? 'none')
}

const PANE = { open: 'pane open', waiting: 'waiting for room', none: 'no pane', own: 'its own terminal pane' }

export const listText = (rows: Row[], isOn: boolean) =>
  [
    'Subagent panes are ' + (isOn ? 'on' : 'off') + '.',
    // The answer is drawn as markdown: without the empty line the usage would be part of the last item.
    ...(rows.length ? [...rows.map(row => row.n + '. ' + row.title + ' (' + row.status + ', ' + PANE[row.pane] + ')'), ''] : ['No subagents yet.']),
    USAGE,
  ].join('\n')
