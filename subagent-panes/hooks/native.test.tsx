import { expect, test } from 'claude-code/testing'

import type { LogView } from '../types'
import { applyLog, closedByPerson, EMPTY, nativeId } from './native'
import { agentFiles, HOME, INBOX, LOG, mock, report, settle, spawn, TMUX, world } from './world'

const texts = (view: LogView) => view.rows.map(row => row.text)
const PANE = 'agent-a1'
const mount = ($: any, rows = 30, columns = 80) =>
  $.ui.mount({
    plugin: 'subagent-panes',
    surface: 'terminal',
    component: 'Pane',
    requestId: PANE,
    props: { title: 'one', isFocused: false, bodyColumns: columns, placement: 'dock', scroll: { offset: 0, bodyRows: rows }, view: {} },
  })
const shown = async (ui: any): Promise<string[]> => (await ui.findAll({ type: 'Text' })).map((one: any) => one.text)
const viewOf = (seen: ReturnType<typeof world>, id = PANE): LogView | null | undefined => seen.views.get(id)?.value.value
const panes = async ($: any, args: string) => {
  const ran = await $.command.run({ command: 'panes', args })

  return ran.text as string
}

test('a log line is appended, and a line with an id replaces its last version', () => {
  const view = applyLog(applyLog(EMPTY, 'one\nhaiku\n'), '\n\x01g1   Ran 1 shell command\nsaid\n')
  expect(texts(view)).toEqual(['one', 'haiku', '', '  Ran 1 shell command', 'said'])
  expect(texts(applyLog(view, '\x01g1   Ran 2 shell commands\n'))).toEqual(['one', 'haiku', '', '  Ran 2 shell commands', 'said'])
})

test('tokens and where are set from their lines, and other control lines are no row', () => {
  const view = applyLog(EMPTY, '\x02tokens 1200\n\x02where proj  ⎇ main\n\x02since 17\n')
  expect(view).toEqual({ rows: [], tokens: 1200, where: 'proj  ⎇ main' })
})

test('control characters are stripped from a row', () => {
  expect(texts(applyLog(EMPTY, 'a\x1b[31mred\x07\tb\n'))).toEqual(['ared    b'])
})

test('500 rows are kept: the two of the header and the newest', () => {
  const lines = Array.from({ length: 600 }, (_, i) => 'l' + i)
  const view = applyLog(EMPTY, lines.join('\n') + '\n')
  expect(view.rows.length).toBe(500)
  expect(texts(view).slice(0, 3)).toEqual(['l0', 'l1', 'l102'])
  expect(texts(view).at(-1)).toBe('l599')
})

test('a native pane id is made from the agent id', () => {
  expect(nativeId('rev@team')).toBe('agent-rev-team')
  expect(nativeId('x'.repeat(100))).toBe('agent-' + 'x'.repeat(58))
})

test('outside a terminal the log is shown in a Claude Code pane', async ($, on) => {
  const clock = mock.clock(on)
  const seen = world(on, HOME)
  await spawn($, 'one')
  await $.tool.call({ tool: 'Bash', command: 'ls', agentId: 'a1' })
  await clock.advance(1000)
  await settle()

  expect(seen.opened).toEqual([{ id: PANE, title: 'one', focus: undefined }])
  const ui = await mount($)
  expect((await ui.find({ type: 'Text', text: /^one$/ }))?.text).toBe('one')
  expect(await ui.find({ type: 'Text', text: /Ran 1 shell command/ })).toBeDefined()
  await ui.unmount()
  // no input line, so no child for one, at the opening or at a poll
  expect(seen.children).toEqual([])
})

test('the rows that fit are drawn, newest last, between the header and the footer', async ($, on) => {
  const clock = mock.clock(on)
  const seen = world(on, HOME)
  seen.messages = [{ uuid: 'u1', role: 'assistant', text: 'first\nsecond\nthird ' + 'z'.repeat(30) }]
  await spawn($, 'one')
  seen.stepOutput = 1500
  for await (const _ of $.turn.step({ agentId: 'a1', turnId: 't', index: 0, model: 'm' } as never)) void _
  await clock.advance(1000)
  await settle()

  const ui = await mount($, 7, 20)
  const rows = await shown(ui)
  expect(rows.slice(0, 2)).toEqual(['one', 'haiku-5-5'])
  expect(rows.at(-2)).toBe('1.5k tokens')
  expect(rows.at(-1)).toBe('/work/proj')
  expect(rows.slice(2, -2)).toEqual(['  second', '  third ' + 'z'.repeat(12), 'z'.repeat(18)])
  await ui.unmount()
})

test('a task line too long for the pane goes on behind its bar', async ($, on) => {
  world(on, HOME)
  await $.agent.spawn({ prompt: 'a'.repeat(30), description: 'one' } as never)
  await settle()

  const ui = await mount($, 30, 20)
  expect((await shown(ui)).filter(row => row.startsWith('┃'))).toEqual(['┃ ' + 'a'.repeat(18), '┃ ' + 'a'.repeat(12)])
  await ui.unmount()
})

test('two writes at once both land, in order', { options: { detail: 'full' } }, async ($, on) => {
  const clock = mock.clock(on)
  const seen = world(on, HOME)
  await spawn($, 'one')
  let release = () => {}
  seen.appendGate = new Promise<void>(resolve => { release = resolve })
  await $.tool.call({ tool: 'Bash', command: 'ls', agentId: 'a1' })
  await report($, 'a1', 'completed')
  await clock.advance(1000)
  await settle()
  release()
  await settle()

  const rows = texts(viewOf(seen) as LogView)
  expect(rows.indexOf('⏺ Bash(ls)')).toBeGreaterThan(0)
  expect(rows.indexOf('✓ completed')).toBeGreaterThan(rows.indexOf('⏺ Bash(ls)'))
})

test('the native pane closes 20 s after the report, and its rows are emptied', async ($, on) => {
  const clock = mock.clock(on)
  const seen = world(on, HOME)
  await spawn($, 'one')
  await report($, 'a1', 'completed')
  await settle()
  await clock.advance(19999)
  await settle()
  expect(seen.shut).toEqual([])
  await clock.advance(1)
  await settle()

  expect(seen.shut).toEqual([PANE])
  expect(viewOf(seen)).toBeNull()
  expect(agentFiles(seen.logs)).toEqual([])
})

test('a finished native pane is closed for the next one', async ($, on) => {
  mock.clock(on)
  const seen = world(on, HOME)
  await spawn($, 'one')
  await report($, 'a1', 'completed')
  await settle()
  await spawn($, 'two')

  expect(seen.opened.map(one => one.id)).toEqual([PANE, 'agent-a2'])
  expect(seen.shut).toEqual([PANE])
})

// The kit raises no close of the person's (the engine alone stamps one), so what counts as one is
// checked here; what follows from it is paneGone, which the Rex tests drive.
test('only a person\'s close of a pane of an agent counts as closed by hand', () => {
  expect(closedByPerson({ id: PANE, origin: { kind: 'person' } })).toBe(true)
  expect(closedByPerson({ id: PANE, origin: { kind: 'plugin' } })).toBe(false)
  expect(closedByPerson({ id: PANE, origin: { kind: 'unload' } })).toBe(false)
  expect(closedByPerson({ id: 'notes', origin: { kind: 'person' } })).toBe(false)
})

test('/panes open draws a waiting native pane, by opening it again', async ($, on) => {
  mock.clock(on)
  const seen = world(on, HOME, undefined, { narrow: true })
  await spawn($, 'one')
  seen.agents = [{ id: 'a1', status: 'running', description: 'one', type: 'general-purpose', startTime: 1 }]

  expect(await panes($, 'open 1')).toBe('Its pane is already open.')
  expect(seen.opened.map(one => one.id)).toEqual([PANE, PANE])
})

test('/panes open brings back a native pane closed with no word of it', async ($, on) => {
  mock.clock(on)
  const seen = world(on, HOME)
  await spawn($, 'one')
  seen.agents = [{ id: 'a1', status: 'running', description: 'one', type: 'general-purpose', startTime: 1 }]
  seen.look = 'fail'
  expect(await panes($, 'open 1')).toBe('Its pane is already open.')
  seen.look = 'ok'
  seen.vanish(PANE)

  expect(await panes($, 'open 1')).toBe('Opening a pane for one.')
  await settle()
  expect([...seen.framed]).toEqual([PANE])
  expect(texts(viewOf(seen) as LogView)[0]).toBe('one')
})

test('/panes open opens a native pane before the command answers', async ($, on) => {
  mock.clock(on)
  const seen = world(on, HOME)
  seen.messages = [{ uuid: 'u1', role: 'assistant', text: 'Sixteen lines.' }]
  seen.agents = [{ id: 'a1', status: 'completed', description: 'one', type: 'general-purpose', startTime: 1 }]

  expect(await panes($, 'open 1')).toBe('Opening a pane for one.')
  // at any width only while the command runs: nothing is waited for between its answer and this
  expect(seen.opened.map(one => one.id)).toEqual([PANE])
  await settle()
  expect(texts(viewOf(seen) as LogView)).toContain('⏺ Sixteen lines.')
})

test('with no surface nothing is opened or written', async ($, on) => {
  const seen = world(on, HOME, undefined, { surfaces: [] })
  await spawn($, 'one')
  await $.tool.call({ tool: 'Bash', command: 'ls', agentId: 'a1' })
  await report($, 'a1', 'completed')
  await settle()

  expect(seen.opened).toEqual([])
  expect(seen.runs).toEqual([])
  expect(seen.logs.size).toBe(0)
  expect(seen.views.size).toBe(0)
})

test('an open that is refused fails nothing', async ($, on) => {
  const clock = mock.clock(on)
  const seen = world(on, HOME, undefined, { refused: true })
  await spawn($, 'one')
  expect(await $.tool.call({ tool: 'Bash', command: 'ls', agentId: 'a1' })).toEqual({ result: {} })
  await report($, 'a1', 'completed')
  await clock.advance(20000)
  await settle()

  expect(agentFiles(seen.logs)).toEqual([])
  expect(viewOf(seen)).toBeNull()
})

test('a failed native pane closes at the session end, and its rows are emptied', async ($, on) => {
  mock.clock(on)
  const seen = world(on, HOME)
  await spawn($, 'one')
  await report($, 'a1', 'failed')
  await settle()
  await $.session.end({ reason: 'clear' } as never)

  expect(seen.shut).toEqual([PANE])
  expect(viewOf(seen)).toBeNull()
})

test('a terminal is preferred to a pane of Claude Code\'s own', async ($, on) => {
  const seen = world(on, TMUX)
  await spawn($, 'one')

  expect(seen.opened).toEqual([])
})

const kept = (over: Record<string, unknown> = {}) => ({
  id: 'a1', title: 'one', pane: PANE, spawnedAt: 1, log: LOG, inbox: INBOX, handled: 0, root: '/work/proj', home: '/home/u',
  lastText: '', groups: 0, tokens: 0, out: 0, name: '', queued: [], typed: 0, images: [],
  spawn: { agentId: 'a1', title: 'one', model: 'haiku', prompt: '', name: '', spawnedAt: 1 },
  ...over,
})

for (const surfaces of [['terminal'], []]) {
  test('after a reload a native pane goes on, its rows added once' + (surfaces.length ? '' : ', with no surface attached'), { options: { detail: 'full' } }, async ($, on) => {
    const clock = mock.clock(on)
    const seen = world(on, HOME, undefined, { surfaces })
    seen.state = { value: { shape: 'panes-1', value: { copy: 1, panes: [kept()] } }, version: 7 }
    seen.views.set(PANE, { value: { shape: 'log-1', value: { rows: [{ text: 'one' }, { text: '' }], tokens: 0, where: '' } }, version: 3 })
    seen.logs.set(LOG, 'one\n\n')
    seen.agents = [{ id: 'a1', status: 'running', description: 'one' }]
    await $.session.start({ cwd: '/work/proj', surface: 'terminal', isInteractive: true } as never)
    await settle()
    await $.tool.call({ tool: 'Bash', command: 'ls', agentId: 'a1' })
    await clock.advance(1000)
    await settle()

    expect(texts(viewOf(seen) as LogView)).toEqual(['one', '', '', '⏺ Bash(ls)'])
    expect(seen.opened).toEqual([])
    expect(seen.children).toEqual([])
    await report($, 'a1', 'completed')
    await settle()
    await clock.advance(20000)
    await settle()
    expect(seen.shut).toEqual([PANE])
  })
}
