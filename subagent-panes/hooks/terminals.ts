import { choosePlace, plan, rectsOf, type Cells, type PanesFull, type PanesOpen, type PanesPlace, type PanesPlan } from './layout'

// What the terminals need from the engine: a process run with the 3000 ms limit every
// terminal call carries.
export type Sys = {
  run: (argv: string[], stdin?: string) => Promise<{ exitCode: number; stdout: string }>
  // Told what went wrong in a terminal call, in a few words, so a pane that does not open can say why.
  note?: (line: string) => void
}

// Where a subagent's panes go in Rex: split off the session's pane, in a layer floating over
// its window, or each in a tab of its own. The other terminals always split.
export type PanesLayout = 'split' | 'float' | 'tab'

// The agent a pane is opened for, for a terminal that draws the log itself.
export type Followed = { id: string; title: string; log: string }

// A terminal answers where the next pane goes (the slot of a finished pane, the share of
// the session's pane for the first, else half the largest open pane), opens it, and
// closes it. Every method swallows its failures: no place, no pane, or nothing.
export type Terminal = {
  place: (req: PanesOpen) => Promise<PanesPlan | PanesFull | undefined>
  split: (place: PanesPlace, label: string, argv: string[], agent: Followed) => Promise<string | undefined>
  close: (pane: string) => Promise<void>
  // The ids of the panes open now, or nothing where the terminal does not say: a pane is never
  // taken for closed because a call failed.
  list: () => Promise<string[] | undefined>
  // How the terminal tells of panes that close, where it does: a command that prints a line for
  // each event for as long as it runs, and the pane a line says has closed, if it says so.
  closings?: { argv: string[]; closed: (line: string) => string | undefined }
  // Set where Claude Code draws the panes itself: no viewer runs in them, so none takes typed lines.
  drawn?: true
}

type Pane = { id: string; width: number; height: number }

// A list of open panes that lacks the session's own, which is always open, is not to be believed.
const whole = (ids: string[], session: string) => (ids.includes(session) ? ids : undefined)

const parse = (stdout: string): Pane[] =>
  stdout
    .split('\n')
    .map(row => row.trim().split(/\s+/))
    .filter(cols => cols.length === 3 && /^%\d+$/.test(String(cols[0])))
    .map(cols => ({ id: String(cols[0]), width: Number(cols[1]), height: Number(cols[2]) }))

const tmux = (sys: Sys, session: string): Terminal => ({
  place: async req => {
    try {
      const listed = await sys.run(['tmux', 'list-panes', '-t', session, '-F', '#{pane_id} #{pane_width} #{pane_height}'])
      if (listed.exitCode !== 0) return undefined
      const panes = new Map<string, Cells>()
      for (const p of parse(listed.stdout)) panes.set(p.id, { c: p.width, r: p.height })

      // A cell is about twice as tall as wide.
      return plan(panes, 2, session, req)
    } catch {
      return undefined
    }
  },
  split: async (place, _label, argv) => {
    if (!('split' in place)) return undefined
    try {
      const made = await sys.run([
        'tmux', 'split-window', '-d', place.split === 'right' ? '-h' : '-v', '-t', place.anchor,
        ...(place.share ? ['-l', place.share + '%'] : []), '-P', '-F', '#{pane_id}', ...argv,
      ])
      const pane = made.stdout.trim()

      return made.exitCode === 0 && pane ? pane : undefined
    } catch {
      return undefined
    }
  },
  close: async pane => {
    await sys.run(['tmux', 'kill-pane', '-t', pane]).catch(() => undefined)
  },
  // Of every window: the person may have moved a pane to another.
  list: async () => {
    try {
      const listed = await sys.run(['tmux', 'list-panes', '-a', '-F', '#{pane_id}'])

      return listed.exitCode === 0 ? whole(listed.stdout.trim().split('\n'), session) : undefined
    } catch {
      return undefined
    }
  },
})

// A word for sh: single-quoted, so nothing in it is read by the shell.
const shWord = (word: string) => "'" + word.replace(/'/g, "'\\''") + "'"

// A string for AppleScript: only the backslash and the double quote are special.
const asString = (text: string) => '"' + text.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"'

// Finds the session whose unique id is id and runs body with it as target.
const inSession = (id: string, body: string) =>
  [
    'tell application "iTerm2"',
    '  repeat with w in windows',
    '    repeat with t in tabs of w',
    '      repeat with target in sessions of t',
    '        if unique id of target is ' + asString(id) + ' then',
    body,
    '        end if',
    '      end repeat',
    '    end repeat',
    '  end repeat',
    'end tell',
  ].join('\n')

// Prints the unique id of every session, one a line.
const EVERY_SESSION = [
  'set found to ""',
  'tell application "iTerm2"',
  '  repeat with w in windows',
  '    repeat with t in tabs of w',
  '      repeat with target in sessions of t',
  '        set found to found & (unique id of target) & linefeed',
  '      end repeat',
  '    end repeat',
  '  end repeat',
  'end tell',
  'return found',
].join('\n')

// The session id is what follows the colon in ITERM_SESSION_ID (w0t0p0:GUID).
const guid = (session: string) => session.slice(session.indexOf(':') + 1)

// iTerm2 reports no cell sizes this way, so the answer is by count alone: a finished pane's
// slot first, else the first pane goes below the session and each later one beside the last
// pane opened. It cannot size a pane.
const iterm = (sys: Sys, session: string): Terminal => ({
  place: async req => {
    if (req.slots[0]) return { place: { anchor: req.slots[0], split: 'right' }, reuse: req.slots[0] }
    const last = req.open[req.open.length - 1]

    return { place: { anchor: last ?? guid(session), split: last ? 'right' : 'below' } }
  },
  split: async (place, label, argv) => {
    if (!('split' in place)) return undefined
    const splitAt = async (anchor: string) => {
      const script = inSession(
        anchor,
        [
          '          tell target',
          '            set made to (split ' + (place.split === 'right' ? 'vertically' : 'horizontally') +
            ' with default profile command ' + asString(argv.map(shWord).join(' ')) + ')',
          '          end tell',
          '          set name of made to ' + asString(label),
          '          return unique id of made',
        ].join('\n'),
      )
      const made = await sys.run(['/usr/bin/osascript', '-e', script])

      return made.exitCode === 0 ? made.stdout.trim() : ''
    }
    try {
      // An anchor session the person closed answers nothing: the opening is planned again, and
      // never falls back to the session's pane while an agent pane is open.
      return (await splitAt(place.anchor)) || undefined
    } catch {
      return undefined
    }
  },
  close: async pane => {
    await sys.run(['/usr/bin/osascript', '-e', inSession(pane, '          close target\n          return')]).catch(() => undefined)
  },
  list: async () => {
    try {
      const listed = await sys.run(['/usr/bin/osascript', '-e', EVERY_SESSION])

      return listed.exitCode === 0 ? whole(listed.stdout.trim().split('\n'), guid(session)) : undefined
    } catch {
      return undefined
    }
  },
})

// The session pane's size when Rex will not say it: the opening goes on rather than give up.
const ASSUMED_SIZE = { columns: 160, rows: 48, cell_width_px: 7, cell_height_px: 14 }

// The window of `rex api call session.view` that draws the block: a session has several, and
// one call reads them all.
const windowOf = (view: any, block: string) =>
  (view?.windows ?? []).find((w: any) => rectsOf(w).has(block))

// The block an event line of Rex says has closed, whatever the reason: a person's close, its
// program's exit. The stream carries much else, at times fast: only a line with the word is parsed.
const closedBlock = (line: string): string | undefined => {
  if (!line.includes('block_closed')) return undefined
  try {
    const event = JSON.parse(line)?.payload?.event
    const block = event?.type === 'block_closed' ? event.payload?.block_id : undefined

    return typeof block === 'string' ? block : undefined
  } catch {
    return undefined
  }
}

// Each Rex command answers null when it fails or prints nothing; a failure is noted.
const rex = (sys: Sys, session: string, viewerEnv: Record<string, string>, layout: PanesLayout): Terminal => {
  // The window that draws the session's pane, as last read: a floating layer is made in it.
  let windowId: string | undefined
  // The viewer is started without a shell, so with the Rex server's environment: --env NAME
  // copies a variable of this process, such as the PATH where perl, git and the clipboard
  // tools are found.
  const envFlags = Object.keys(viewerEnv).flatMap(name => ['--env', name])
  const call = async (...argv: string[]): Promise<any> => {
    // An api call is told by its method, such as session.view.
    const what = 'rex ' + (argv[0] === 'api' ? argv.find(word => /^\w+\.\w+$/.test(word)) : argv.slice(0, 2).join(' '))
    try {
      const out = await sys.run(['rex', ...argv])
      if (out.exitCode !== 0) sys.note?.(what + ' exited ' + out.exitCode)

      return JSON.parse(out.stdout || 'null')
    } catch (error) {
      sys.note?.(what + ': ' + String((error as Error)?.message ?? error))

      return null
    }
  }

  return {
    place: async req => {
      // A tab always has room, so there is nothing to measure.
      if (layout === 'tab') return { place: { anchor: session, tab: true }, ...(req.slots[0] ? { reuse: req.slots[0] } : {}) }
      // Asked twice: a refusal or a hiccup must not cost the pane.
      const askSize = async () => (await call('block', 'call', '-b', session, 'size')) ?? (await call('block', 'call', '-b', session, 'size'))
      // Neither waits for the other: the opening has a time limit. The view takes the block for -s,
      // and with it finds a session other than the caller's own.
      let [size, view] = await Promise.all([askSize(), call('api', 'call', '-s', session, 'session.view')])
      if (!size?.columns || !size.rows) {
        sys.note?.('size assumed ' + ASSUMED_SIZE.columns + 'x' + ASSUMED_SIZE.rows)
        size = ASSUMED_SIZE
      }
      if (!view) return undefined

      // No window draws the block: choosePlace finds no place in none, and the note says so.
      const drawn = windowOf(view, session)
      windowId = drawn?.window_id
      const place = choosePlace(drawn, size, session, req, layout === 'float')
      // No place: say how big the session pane was, and whether any Rex window draws it.
      if (!place || place === 'full') sys.note?.('session pane ' + size.columns + 'x' + size.rows + (size.owner === null ? ', not drawn by any Rex window' : ''))

      return place
    },
    split: async (place, label, argv) => {
      let made: any
      if ('layer' in place) {
        // This call takes the variables by value, not by name.
        const env = Object.keys(viewerEnv).length ? { env: viewerEnv } : {}
        const block = { flavor: 'com.superlogical.terminal.shell', label, options: { shell: 'none', command: argv, ...env } }
        const args = { window_id: windowId, bounds: place.layer, focus: false, layout: { block } }
        made = await call('api', 'call', '-s', place.anchor, 'session.new_layer', JSON.stringify(args))
      } else if ('tab' in place) {
        made = await call('window', 'new', '-s', place.anchor, label, '--focus=false', '--shell=none', ...envFlags, '--json', '--', ...argv)
      } else {
        made = await call(
          'split', '-b', place.anchor, '--split=' + place.split, ...(place.share ? ['--ratio', String(place.share)] : []),
          '--label', label, '--focus=false', '--shell=none', ...envFlags, '--json', '--', ...argv,
        )
      }

      return (made?.block_ids ?? [])[0] || undefined
    },
    close: async pane => {
      await call('block', 'close', pane)
    },
    list: async () => {
      const view = await call('api', 'call', '-s', session, 'session.view')

      return whole((view?.windows ?? []).flatMap((w: any) => [...rectsOf(w).keys()]), session)
    },
    closings: { argv: ['rex', 'events', '-s', session, '--json'], closed: closedBlock },
  }
}

export type TerminalEnv = {
  TMUX_PANE?: string
  ITERM_SESSION_ID?: string
  TERM_PROGRAM?: string
  REX_BLOCK?: string
  // The variables a Rex viewer is handed, those of them that are set.
  viewerEnv?: Record<string, string>
}

// The terminal the session runs in, innermost first: tmux, then iTerm2, then Rex.
// Outside all three: nothing.
export const detect = (env: TerminalEnv, sys: Sys, layout: PanesLayout): Terminal | undefined => {
  if (env.TMUX_PANE) return tmux(sys, env.TMUX_PANE)
  if (env.ITERM_SESSION_ID && env.TERM_PROGRAM === 'iTerm.app') return iterm(sys, env.ITERM_SESSION_ID)
  if (env.REX_BLOCK) return rex(sys, env.REX_BLOCK, env.viewerEnv ?? {}, layout)

  return undefined
}
