import { expect, test } from 'claude-code/testing'

import { listText, parse, pick, type Row } from './command'

const row = (n: number, title: string, over: Partial<Row> = {}): Row => ({ n, id: 'a' + n, title, name: '', status: 'running', pane: 'none', ...over })

test('the arguments say what is asked', () => {
  expect(parse('')).toEqual({ do: 'list' })
  expect(parse('  ')).toEqual({ do: 'list' })
  expect(parse('on')).toEqual({ do: 'on' })
  expect(parse(' OFF ')).toEqual({ do: 'off' })
  expect(parse('open 2')).toEqual({ do: 'open', which: '2' })
  expect(parse('open  Review totals.js ')).toEqual({ do: 'open', which: 'Review totals.js' })
  for (const other of ['open', 'close 1', 'on now']) expect(parse(other)).toEqual({ do: 'help' })
})

test('a subagent is picked by number, else by name or title, exact before prefix', () => {
  const rows = [row(1, 'Review totals', { name: 'rev' }), row(2, 'Review', { name: 'other' }), row(3, 'Fix the build', { name: 'fixer' })]

  expect(pick(rows, '3')).toBe(rows[2])
  expect(pick(rows, 'review')).toBe(rows[1])
  expect(pick(rows, 'REV')).toBe(rows[0])
  expect(pick(rows, 'fix')).toBe(rows[2])
  expect(pick(rows, 'review t')).toBe(rows[0])
  expect(pick(rows, 'Re')).toBe('several')
  expect(pick(rows, '9')).toBe('none')
  expect(pick(rows, 'nobody')).toBe('none')
})

test('two subagents of one name take a number', () => {
  const rows = [row(1, 'one', { name: 'worker' }), row(2, 'two', { name: 'worker' })]

  expect(pick(rows, 'worker')).toBe('several')
  expect(pick(rows, '2')).toBe(rows[1])
})

test('the list says whether panes are on, then each subagent, then what else can be typed', () => {
  const last = '/panes open <number or name> reopens one; /panes on or off.'
  const rows = [row(1, 'one', { pane: 'open' }), row(2, 'two', { pane: 'waiting' }), row(3, 'three', { status: 'stopped' }), row(4, 'four', { pane: 'own', status: 'idle' })]

  expect(listText(rows, true)).toBe(
    ['Subagent panes are on.', '1. one (running, pane open)', '2. two (running, waiting for room)', '3. three (stopped, no pane)', '4. four (idle, its own terminal pane)', '', last].join('\n'),
  )
  expect(listText([], false)).toBe(['Subagent panes are off.', 'No subagents yet.', last].join('\n'))
})
