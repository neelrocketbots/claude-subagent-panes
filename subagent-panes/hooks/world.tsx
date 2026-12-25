import { mock as engine } from 'claude-code/testing'

// How far the test's clock has been moved: the engine drops an ended agent by it.
let time = 0
export const mock = {
  ...engine,
  clock: (on: any) => {
    const clock = engine.clock(on)
    time = 0

    return {
      ...clock,
      advance: (ms: number) => {
        time += ms

        return clock.advance(ms)
      },
    }
  },
}

// A child held open by $.process.open: what the test has it print, and how it ends.
type Child = { argv: string[]; open: boolean; say: (text: string, stream?: 'stdout' | 'stderr') => void; exit: () => void; fail: () => void }

// A child as its owner reads and closes it: a read waits for the next piece, and a close ends it.
export const startChild = (argv: string[]) => {
  const pieces: any[] = []
  let wake = () => {}
  const push = (piece: unknown) => {
    pieces.push(piece)
    wake()
  }
  const child: Child = {
    argv,
    open: true,
    say: (text, stream = 'stdout') => push({ stream, text }),
    exit: () => push({ exit: { code: 0, signal: null } }),
    fail: () => push(undefined),
  }

  return {
    child,
    read: async () => {
      while (pieces.length === 0) await new Promise<void>(resolve => { wake = resolve })
      const piece = pieces.shift()
      if (piece === undefined) throw new Error('the stream failed')
      if ('exit' in piece) child.open = false

      return piece
    },
    close: () => {
      child.open = false
      child.exit()
    },
  }
}

type Mode = { failsOn?: string; fails?: string; stuck?: string; noOpen?: boolean; undrawn?: boolean; hangOn?: string; noRoot?: boolean; cwd?: string; broken?: boolean; gone?: boolean; throws?: boolean | 'append'; hang?: boolean; sent?: unknown; tmuxPanes?: string; noCommands?: boolean; surfaces?: string[]; refused?: boolean; narrow?: boolean }

// A world beneath the mod: the environment, a Rex that keeps the window's layout, a tmux and
// an iTerm2 that answer what the mod runs, the log files, the inboxes people typed into, and
// every process run in order with the time limit it carried.
export const world = (
  on: any,
  env: Record<string, string>,
  size = { columns: 200, rows: 50, cell_width_px: 8, cell_height_px: 16 },
  mode: Mode = {},
) => {
  const seen = {
    runs: [] as string[][],
    // what was run, written and asked of the session, as one list in order
    calls: [] as string[],
    limits: [] as Array<number | undefined>,
    logs: new Map<string, string>(),
    inboxes: new Map<string, string>(),
    sent: [] as Array<{ to: unknown; text: string }>,
    // what the subagent's transcript holds, oldest first
    messages: [] as Array<Record<string, unknown>>,
    asked: [] as unknown[],
    answer: undefined as undefined | ((e: any) => unknown),
    // anchors whose next split fails once (the pane is gone)
    failAnchors: new Set<string>(),
    // while set, reading the session's layout answers only once it settles
    layoutGate: undefined as undefined | Promise<void>,
    // while set, the size call answers only once it settles
    sizeGate: undefined as undefined | Promise<void>,
    // while set, a turn step ends only once it settles
    stepGate: undefined as undefined | Promise<void>,
    // while set, a split in Rex answers only once it settles
    splitGate: undefined as undefined | Promise<void>,
    // while set, a Rex pane's close answers only once it settles
    closeGate: undefined as undefined | Promise<void>,
    // while set, osascript answers only once it settles
    gate: undefined as undefined | Promise<void>,
    // while set, writing the log of this agent answers only once it settles
    writeGate: undefined as undefined | { path: string; wait: Promise<void> },
    down: false,
    // while set, every process run is aborted, as the engine aborts a teammate's spawn's $.process.run
    aborting: false,
    // while set, each turn step reports this many output tokens
    stepOutput: undefined as undefined | number,
    // how many of the next Rex size calls are refused before they run
    sizeRefusals: 0,
    // each log's footer as last sent (kept apart from the log, so the log reads as the pane's lines), and every one sent
    where: new Map<string, string>(),
    wheres: [] as string[],
    // what each log's viewer was last told of when its agent started
    since: new Map<string, string>(),
    // what git status answers: its output, or 'fail' for a folder that is no repository
    git: '' as string,
    // what each spawn's answer carries beside its model and id
    spawned: {} as Record<string, unknown>,
    // the session's agents as $.agent.list() answers them: a spawn adds one, its end marks it, and
    // the engine drops it 30 s later
    agents: [] as Array<Record<string, unknown>>,
    // while set, it answers with what stood when asked, only once it settles
    listGate: undefined as undefined | Promise<void>,
    // while set, it cannot say
    noList: false,
    // the slash commands registered, and what $.state holds of /panes on and off
    commands: [] as Array<Record<string, unknown>>,
    isOn: undefined as undefined | boolean | null,
    // and of the subagents it remembers
    roster: { value: undefined as any, version: 0 },
    // what $.state holds under the mod's key, as a reload finds it, and what its reads and writes do
    state: { value: undefined as any, version: 0 },
    stateMode: 'ok' as 'ok' | 'throw' | 'hang',
    // what $.state holds for each pane Claude Code draws, the panes it was asked to open, and those closed
    views: new Map<string, { value: any; version: number }>(),
    opened: [] as Array<Record<string, unknown>>,
    shut: [] as string[],
    // while set, an append to a log lands only once it settles
    appendGate: undefined as undefined | Promise<void>,
    // while set, a read of it answers only once it settles
    stateGate: undefined as undefined | Promise<void>,
    // while set, a write to it lands only once it settles; and what comes between a read and its answer
    setGate: undefined as undefined | Promise<void>,
    afterRead: undefined as undefined | (() => void),
    // what happened to a typed line, in order: the count kept, the line sent
    order: [] as string[],
    // every child held open so far, in the order they were started
    children: [] as Child[],
    // the panes open in tmux and in iTerm2, and those Claude Code draws
    shells: new Set<string>(),
    framed: new Set<string>(),
    // how the terminal answers when it is asked which panes are open: 'partial' leaves out the session's own
    look: 'ok' as 'ok' | 'fail' | 'hang' | 'partial',
    // inboxes removed with their child still following them
    unheeded: [] as string[],
    // the person enters a line in the pane of that inbox, which its child prints at once
    type: (text: string, inbox = INBOX) => {
      seen.inboxes.set(inbox, (seen.inboxes.get(inbox) ?? '') + text)
      for (const child of following(inbox)) child.say(text)
    },
    // the person closes a Rex pane: its room goes to its neighbour, and Rex says so
    closeByHand: (block: string) => {
      layout = without(layout, block)
      tellClosed(block)
    },
    // the person closes a pane and nothing tells the mod
    vanish: (pane: string) => {
      layout = without(layout, pane)
      seen.shells.delete(pane)
      seen.framed.delete(pane)
    },
  }
  const looked = (session: string, answer: () => string) => {
    if (seen.look === 'hang') return new Promise(() => undefined)
    if (seen.look === 'fail') return { value: { exitCode: 1, stdout: '', stderr: 'no answer' } }

    return { value: { exitCode: 0, stdout: answer().split('\n').filter(row => seen.look !== 'partial' || row !== session).join('\n'), stderr: '' } }
  }
  const following = (inbox: string) => seen.children.filter(child => child.open && inboxOf(child.argv) === inbox)
  let made = 0
  let layout: any = { rect: [0, 0, 1, 1], block_id: 'block:me' }
  const split = (node: any, block: string, dir: string, fresh: string): any => {
    if (node.block_id === block) {
      const [x, y, w, h] = node.rect
      const before = { rect: dir === 'right' ? [x, y, w / 2, h] : [x, y, w, h / 2], block_id: block }
      const after = { rect: dir === 'right' ? [x + w / 2, y, w / 2, h] : [x, y + h / 2, w, h / 2], block_id: fresh }

      return { rect: node.rect, split: { before, after } }
    }
    if (!node.split) return node

    return { rect: node.rect, split: { before: split(node.split.before, block, dir, fresh), after: split(node.split.after, block, dir, fresh) } }
  }
  const without = (node: any, block: string): any => {
    if (!node.split) return node
    const { before, after } = node.split
    if (before.block_id === block || after.block_id === block) return spread(before.block_id === block ? after : before, node.rect)

    return { rect: node.rect, split: { before: without(before, block), after: without(after, block) } }
  }
  // a node drawn over the whole of a rect, its halves with it
  const spread = (node: any, rect: number[]): any => {
    if (!node.split) return { ...node, rect }
    const [x, y, w, h] = rect as [number, number, number, number]
    const beside = node.split.before.rect[1] === node.split.after.rect[1]

    return {
      rect,
      split: {
        before: spread(node.split.before, beside ? [x, y, w / 2, h] : [x, y, w, h / 2]),
        after: spread(node.split.after, beside ? [x + w / 2, y, w / 2, h] : [x, y + h / 2, w, h / 2]),
      },
    }
  }
  // floating layers over the session's window, and the windows made for agents
  const floats: any[] = []
  const tabs: any[] = []
  const tellClosed = (block: string) => {
    for (const child of seen.children) if (child.open && child.argv[1] === 'events') child.say(closedLine(block) + '\n')
  }
  const find = (node: any, block: string): any =>
    node.block_id === block ? node.rect : node.split ? find(node.split.before, block) ?? find(node.split.after, block) : undefined
  on('env.get', (_: unknown, e: any) => ({ value: e.name in env ? env[e.name] : undefined }))
  on('session.id', () => ({ value: 's1' }))
  on('session.cwd', () => {
    seen.calls.push('cwd')

    return { value: mode.cwd ?? '/work/proj' }
  })
  on('process.hookEnv', () => ({ value: mode.noRoot ? {} : { CLAUDE_PLUGIN_ROOT: ROOT } }))
  on('session.messages', (_: unknown, e: any) => {
    seen.asked.push({ agentId: e.agentId, after: e.after, last: e.last })
    const from = e.after ? seen.messages.findIndex(m => m.uuid === e.after) + 1 : 0

    return { value: seen.messages.slice(from) }
  })
  on('turn.step', async function* (_: unknown, e: any) {
    if (seen.stepGate) await seen.stepGate
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn', usage: seen.stepOutput === undefined ? null : { model: 'm', input_tokens: 9, output_tokens: seen.stepOutput } }
  })
  on('session.end', () => ({ sessionId: 's1' }))
  on('session.start', (_: unknown, e: any) => ({ cwd: e.cwd }))
  on('command.register', (_: unknown, e: any) => {
    if (mode.noCommands) throw new Error('refused')
    seen.commands.push({ ...e })

    return { value: { command: e.name } }
  })
  on('state.get', async (_: unknown, e: any) => {
    if (seen.stateMode === 'throw') throw new Error('no state')
    if (seen.stateMode === 'hang') return new Promise(() => undefined)
    if (seen.stateGate) await seen.stateGate

    if (e.key === 'isOn') return { value: { value: seen.isOn, version: 0 } }
    if (e.key === 'roster') return { value: { ...seen.roster } }
    if (e.key === 'logs') return { value: { ...(seen.views.get(e.id) ?? { value: undefined, version: 0 }) } }
    const value = { ...seen.state }
    seen.afterRead?.()

    return { value }
  })
  on('state.set', async (_: unknown, e: any) => {
    if (seen.stateMode === 'throw') throw new Error('no state')
    if (seen.stateMode === 'hang') return new Promise(() => undefined)
    if (e.key === 'isOn') {
      seen.isOn = e.value

      return { value: { isSet: true, version: 1 } }
    }
    if (e.key === 'logs') {
      const at = seen.views.get(e.id)?.version ?? 0
      if (e.ifVersion !== undefined && e.ifVersion !== at) return { value: { isSet: false, version: at } }
      seen.views.set(e.id, { value: JSON.parse(JSON.stringify(e.value)), version: at + 1 })

      return { value: { isSet: true, version: at + 1 } }
    }
    if (e.key === 'roster') {
      if (e.ifVersion !== undefined && e.ifVersion !== seen.roster.version) return { value: { isSet: false, version: seen.roster.version } }
      seen.roster = { value: JSON.parse(JSON.stringify(e.value)), version: seen.roster.version + 1 }

      return { value: { isSet: true, version: seen.roster.version } }
    }
    if (seen.setGate) await seen.setGate
    if (e.ifVersion !== undefined && e.ifVersion !== seen.state.version) return { value: { isSet: false, version: seen.state.version } }
    seen.state = { value: JSON.parse(JSON.stringify(e.value)), version: seen.state.version + 1 }
    seen.order.push('kept ' + e.value.value.panes.map((one: any) => one.handled).join())

    return { value: { isSet: true, version: seen.state.version } }
  })
  on('fs.write', (_: unknown, e: any) => {
    seen.logs.set(e.path, e.text)
    seen.calls.push('write ' + e.path)

    const gate = seen.writeGate

    return gate && gate.path === e.path ? gate.wait.then(() => ({ value: undefined })) : { value: undefined }
  })
  on('fs.read', (_: unknown, e: any) => {
    const text = seen.inboxes.get(e.path) ?? seen.logs.get(e.path)
    if (text === undefined) throw new Error('ENOENT')

    return { value: text }
  })
  on('session.surfaces', () => ({ value: mode.surfaces ?? ['terminal'] }))
  on('ui.open', (_: unknown, e: any) => {
    if (mode.refused) throw new Error('that pane is held')
    seen.opened.push({ id: e.id, title: e.title, focus: e.focus })
    seen.framed.add(e.id)

    return { value: mode.narrow ? { isPlaced: false, reason: 'under 144 columns' } : { isPlaced: true } }
  })
  on('ui.close', (_: unknown, e: any) => {
    seen.shut.push(e.id)
    seen.framed.delete(e.id)

    return { value: undefined }
  })
  on('ui.panes', () => {
    if (seen.look === 'hang') return new Promise(() => undefined)
    if (seen.look === 'fail') throw new Error('no answer')

    return { value: [...seen.framed].map(id => ({ id, title: id, isShown: true, isFocused: false, isPlaced: !mode.narrow })) }
  })
  on('session.send', (_: unknown, e: any) => {
    seen.sent.push({ to: e.to, text: e.text })
    seen.order.push('sent')

    if (e.text === 'stall') return new Promise(() => undefined)
    if (mode.sent === 'throw') throw new Error('gone')

    return mode.sent ?? { isDelivered: true }
  })
  const byToken = new Map<string, ReturnType<typeof startChild>>()
  const begun: Array<ReturnType<typeof startChild>> = []
  on('process.open', (_: unknown, e: any) => {
    if (mode.noOpen) throw new Error('no such command')
    const started = startChild([...e.argv])
    seen.children.push(started.child)
    begun.push(started)
    const inbox = inboxOf(started.child.argv)
    if (inbox) {
      // made where it is missing, then printed from the line asked for
      seen.inboxes.set(inbox, seen.inboxes.get(inbox) ?? '')
      const text = (seen.inboxes.get(inbox) ?? '').split('\n').slice(Number(e.argv.at(-1)) - 1).join('\n')
      if (text) started.child.say(text)
    }

    return { value: {} }
  })
  // the engine makes the token: the first read or close with a new one is of the oldest child not yet met
  const met = (e: any) => {
    const known = byToken.get(e.token) ?? begun.shift()
    if (!known) throw new Error('no such child')
    byToken.set(e.token, known)

    return known
  }
  on('process.read', async (_: unknown, e: any) => ({ value: await met(e).read() }))
  on('process.close', (_: unknown, e: any) => {
    met(e).close()

    return { value: undefined }
  })
  on('process.run', (_: unknown, e: any) => {
    const argv: string[] = [...e.argv]
    seen.runs.push(argv)
    seen.calls.push(argv.join(' '))
    seen.limits.push(e.init?.timeoutMs)
    if (seen.down) throw new Error('host down')
    if (seen.aborting) throw new Error('subagent-panes: $.process.run(' + argv[0] + ') aborted')
    if (mode.throws === true || (mode.throws === 'append' && argv[0] === '/bin/sh' && argv[1] === '-c' && argv[2]?.startsWith('cat'))) throw new Error('host down')
    if (mode.hangOn && argv[0] === mode.hangOn) return new Promise(() => undefined)
    if (argv[0] === mode.fails) throw new Error('host down')
    if (mode.failsOn && argv[2]?.includes(mode.failsOn)) throw new Error('host down')
    // a script that never answers, by what it is given to run
    if (mode.stuck && argv[2]?.includes(mode.stuck)) return new Promise(() => undefined)
    // an append that never answers
    if (mode.hang && argv[0] === '/bin/sh' && argv[2]?.startsWith('cat')) return new Promise(() => undefined)
    if (argv[0] === '/bin/sh' && argv[2]?.includes('for f in *.log *.in')) {
      const dir = String(argv[4])
      const keep = argv.slice(5)
      for (const path of [...seen.logs.keys()]) if (path.startsWith(dir + '/') && !keep.some(id => path.startsWith(dir + '/' + id + '.'))) seen.logs.delete(path)
    }
    if (argv[0] === '/bin/rm') {
      for (const path of argv.slice(2)) {
        seen.logs.delete(path)
        seen.inboxes.delete(path)
        if (following(path).length) seen.unheeded.push(path)
      }
    }
    if (argv[0] === '/bin/sh' && argv[2]?.startsWith('cat')) {
      const path = String(argv.at(-1))
      const text = String(e.init?.stdin ?? '')
      if (text.startsWith('\x02where ')) {
        seen.where.set(path, text.slice(7, -1))
        seen.wheres.push(text.slice(7, -1))
      } else if (text.startsWith('\x02since ')) seen.since.set(path, text.slice(7, -1))
      else if (seen.appendGate) return seen.appendGate.then(() => {
        seen.logs.set(path, (seen.logs.get(path) ?? '') + text)

        return { value: { exitCode: 0, stdout: '', stderr: '' } }
      })
      else seen.logs.set(path, (seen.logs.get(path) ?? '') + text)
    }
    const ok = (stdout = '') => ({ value: { exitCode: 0, stdout, stderr: '' } })
    if (argv[0] === 'git') return seen.git === 'fail' ? { value: { exitCode: 128, stdout: '', stderr: 'not a git repository' } } : ok(seen.git)
    if (argv[0] === 'tmux') {
      if (mode.broken) return { value: { exitCode: 1, stdout: '', stderr: 'no server' } }
      if (argv[1] === 'list-panes' && argv[2] === '-a') return looked('%1', () => ['%1', ...seen.shells].join('\n') + '\n')
      if (argv[1] === 'kill-pane') seen.shells.delete(String(argv[3]))
      if (argv[1] === 'split-window') {
        const fresh = '%' + (2 + made++)
        seen.shells.add(fresh)

        return ok(fresh + '\n')
      }

      return ok(argv[1] === 'list-panes' ? (mode.tmuxPanes ?? '%1 200 50\n') : '')
    }
    if (argv[0] === '/usr/bin/osascript') {
      if (mode.broken) return { value: { exitCode: 1, stdout: '', stderr: 'not allowed' } }

      if (String(argv[2]).includes('return found')) return looked('GUID-1', () => ['GUID-1', ...seen.shells].join('\n') + '\n')
      const answer = ok(String(argv[2]).includes('split ') ? 'GUID-' + (2 + made++) + '\n' : '')

      const anchor = /unique id of target is "([^"]*)"/.exec(String(argv[2]))?.[1] ?? ''
      if (String(argv[2]).includes('close target')) seen.shells.delete(anchor)
      else seen.shells.add('GUID-' + (1 + made))
      if (String(argv[2]).includes('split ') && seen.failAnchors.delete(anchor)) return { value: { exitCode: 1, stdout: '', stderr: 'no such session' } }

      return seen.gate ? seen.gate.then(() => answer) : answer
    }
    if (argv[0] !== 'rex') return ok()
    if (mode.broken || (mode.gone && argv[2] === 'close')) return { value: { exitCode: 1, stdout: '', stderr: 'no such block' } }
    // an opening reads the session's view, and sizes the pane in the split itself
    if (['block ls', 'window inspect', 'block move'].includes(argv[1] + ' ' + argv[2])) return { value: { exitCode: 1, stdout: '', stderr: 'not asked of Rex' } }
    let out: unknown = null
    // the session's own pane shrinks as the window is split
    if (argv[1] === 'block' && argv[2] === 'call' && seen.sizeRefusals > 0) {
      seen.sizeRefusals--
      throw new Error('subagent-panes: $.process.run(rex) refused')
    }
    if (argv[1] === 'block' && argv[2] === 'call') {
      const [, , w, h] = find(layout, 'block:me') as [number, number, number, number]
      out = { ...size, columns: size.columns * w, rows: size.rows * h }
      if (seen.sizeGate) return seen.sizeGate.then(() => ok(JSON.stringify(out)))
    }
    if (argv[1] === 'api' && argv.includes('session.new_layer')) {
      const { bounds } = JSON.parse(String(argv.at(-1)))
      const fresh = 'block:n' + ++made
      floats.push({ rect: bounds, block_id: fresh })

      return ok(JSON.stringify({ layer_id: 'layer:' + fresh, block_ids: [fresh] }))
    }
    if (argv[1] === 'window' && argv[2] === 'new') {
      const fresh = 'block:n' + ++made
      tabs.push({ window_id: 'window:' + fresh, layers: [{ kind: 'tiled', layout: { rect: [0, 0, 1, 1], block_id: fresh } }] })

      return ok(JSON.stringify({ window_id: 'window:' + fresh, block_ids: [fresh] }))
    }
    if (argv[1] === 'api') {
      // the session has a second window, which does not draw the session's pane
      const other = { window_id: 'window:other', layers: [{ layout: { rect: [0, 0, 1, 1], block_id: 'block:other' } }] }
      const layers = [{ kind: 'tiled', layout }, ...floats.map(float => ({ kind: 'floating', layout: float }))]
      if (seen.look === 'hang') return new Promise(() => undefined)
      if (seen.look === 'fail') return { value: { exitCode: 1, stdout: '', stderr: 'no answer' } }
      if (seen.look === 'partial') return ok(JSON.stringify({ windows: [other] }))
      out = { windows: mode.undrawn ? [other] : [other, { window_id: 'window:w', layers }, ...tabs] }
      if (seen.layoutGate) return seen.layoutGate.then(() => ok(JSON.stringify(out)))
    }
    // Rex tells of a pane the mod closes as it does of one the person closes
    if (argv[1] === 'block' && argv[2] === 'close') {
      tellClosed(String(argv[3]))
      if (seen.closeGate) return seen.closeGate.then(() => ok('null'))
    }
    if (argv[1] === 'split' && seen.failAnchors.delete(String(argv[3]))) return { value: { exitCode: 0, stdout: 'null', stderr: '' } }
    if (argv[1] === 'split') {
      const fresh = 'block:n' + ++made
      // halves whatever --ratio says: the tests that read places are about which pane is split
      const dir = String(argv[4]).replace('--split=', '')
      layout = split(layout, String(argv[3]), dir, fresh)
      floats.forEach((float, i) => (floats[i] = split(float, String(argv[3]), dir, fresh)))
      out = { block_ids: [fresh] }
      if (seen.splitGate) return seen.splitGate.then(() => ok(JSON.stringify({ block_ids: [fresh] })))
    }

    return ok(JSON.stringify(out))
  })
  let agents = 0
  const setStatus = (id: string, status: string) => {
    seen.agents = seen.agents.map(one => (one.id === id ? { ...one, status } : one))
  }
  // when each was first found ended
  const endedAt = new Map<unknown, number>()
  const hasEnded = (one: Record<string, unknown>) => ['completed', 'failed', 'killed'].includes(String(one.status))
  const drop = () => {
    for (const one of seen.agents) if (hasEnded(one) && !endedAt.has(one.id)) endedAt.set(one.id, time)
    seen.agents = seen.agents.filter(one => !hasEnded(one) || time - (endedAt.get(one.id) ?? time) < 30000)
  }
  on('agent.spawn', (_: unknown, e: any) => {
    const started: Record<string, unknown> = { model: 'claude-haiku-5-5', agentId: 'a' + ++agents, ...seen.spawned }
    const teammateId = started.teammateId ?? (e.isTeammate ? started.agentId + '@team' : undefined)
    seen.agents = [...seen.agents, {
      id: started.agentId, status: 'running', description: e.description, type: e.subagentType, model: started.model, startTime: Date.now(),
      ...(e.name ? { name: e.name } : {}), ...(teammateId ? { teammateId } : {}),
    }]

    return started
  })
  on('tool.call', async (_: unknown, e: any) => (await seen.answer?.(e)) ?? { result: {} })
  on('agent.report', (_: unknown, e: any) => {
    setStatus(e.agentId, e.status === 'stopped' ? 'killed' : e.status)
    drop()

    return { text: e.text }
  })
  on('turn.start', (_: unknown, e: any) => {
    if (e.agentId) setStatus(e.agentId, 'running')

    return { turnId: e.turnId }
  })
  on('agent.list', () => {
    if (seen.noList) throw new Error('no list')
    drop()
    const value = seen.agents

    return seen.listGate ? seen.listGate.then(() => ({ value })) : { value }
  })
  on('turn.complete', (_: unknown, e: any) => {
    if (seen.agents.some(one => one.id === e.agentId && one.teammateId)) setStatus(e.agentId, 'idle')

    return { text: e.answer }
  })

  return seen
}

// The inbox a held child follows, when it is one that does.
export const inboxOf = (argv: string[]) => (argv[0] === '/bin/sh' ? argv.at(-2) : undefined)

// The line `rex events --json` prints when a block closes.
export const closedLine = (block: string, reason = 'request') =>
  JSON.stringify({
    type: 'session_event',
    payload: { session_id: 'session:s', event: { type: 'block_closed', payload: { block_id: block, creator_name: 'com.superlogical.terminal', label: 'shell', reason } } },
  })

export const ROOT = '/plugins/sp'
export const HOME = { HOME: '/home/u' }
export const REX = { ...HOME, REX_BLOCK: 'block:me', PATH: '/usr/bin:/bin' }
export const TMUX = { ...HOME, TMUX: '/x/tmux-1/default,1,0', TMUX_PANE: '%1' }
export const ITERM = { ...HOME, TERM_PROGRAM: 'iTerm.app', ITERM_SESSION_ID: 'w0t0p0:GUID-1' }
// Panes open detached, in the queue: a test lets that run out before it looks.
export const settle = async () => {
  for (let i = 0; i < 25; i++) await new Promise(resolve => (globalThis as any).setTimeout(resolve, 0))
}
export const spawnOnly = ($: any, description: string) => $.agent.spawn({ prompt: '', description } as never)
export const spawn = async ($: any, description: string) => {
  const started = await spawnOnly($, description)
  await settle()

  return started
}
export const report = ($: any, agentId: string, status: string, text = 'x') =>
  $.agent.report({ agentId, subagentType: 'general-purpose', status, text } as never)
export const DIR = '/home/u/.cache/claude-subagent-panes/s1/'
export const LOG = DIR + 'a1.log'
export const INBOX = DIR + 'a1.in'
export const splits = (runs: string[][]) => runs.filter(argv => argv[0] === 'rex' && argv[1] === 'split').map(argv => argv[3] + ' ' + argv[4])
// The files the agents left: why.txt, which outlives them on purpose, is not one.
export const agentFiles = (logs: Map<string, string>) => [...logs.keys()].filter(path => !path.endsWith('/why.txt'))
export const closed = (runs: string[][], argv0: string) => runs.filter(argv => argv.join(' ') === argv0).length
