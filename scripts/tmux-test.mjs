// Drives the tmux side of terminals.ts against a real tmux server of its own, started for this
// run and killed on the way out. Exits 1 on a failure. Without tmux it says so and exits 0, unless
// REQUIRE_TMUX=1 (CI), where a skip would look like a pass.
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import module from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const skip = why => {
  console.log('tmux: skipped (needs ' + why + ')')
  process.exit(process.env.REQUIRE_TMUX === '1' ? 1 : 0)
}
if (spawnSync('tmux', ['-V']).error) skip('tmux')
// terminals.ts is imported as it is, which takes type stripping (no flag from 22.18) and
// registerHooks (from 22.15).
if (!process.features.typescript || !module.registerHooks) skip('node 22.18')

// The mod's imports name no extension, as its engine wants them.
module.registerHooks({
  resolve: (specifier, context, next) =>
    next(/^\.\.?\/[\w-]+$/.test(specifier) && context.parentURL?.endsWith('.ts') ? specifier + '.ts' : specifier, context),
})
const { detect } = await import('../subagent-panes/hooks/terminals.ts')

const root = fileURLToPath(new URL('..', import.meta.url))
const server = 'subagent-panes-test-' + process.pid
const env = { ...process.env }
// The last call that failed, by the test or by terminals.ts, which swallows it: CI has only this output.
let failed = ''
const exec = (argv, input) => {
  const out = spawnSync(argv[0], argv.slice(1), { env, input, encoding: 'utf8', timeout: 3000 })
  if (out.status !== 0) failed = '; last failing call: ' + JSON.stringify(argv) + ': ' + (out.stderr?.trim() || out.error?.message || 'exit ' + out.status)

  return out
}
// Every call of the test's own names the private server, so none can reach another one.
const tmux = (...args) => {
  const out = exec(['tmux', '-L', server, ...args])
  if (out.status !== 0) throw new Error('tmux ' + args[0] + ' failed')

  return out.stdout.replace(/\n$/, '')
}

let dir, socket
process.on('exit', () => {
  exec(['tmux', '-L', server, 'kill-server'])
  if (socket) rmSync(socket, { force: true })
  if (dir) rmSync(dir, { recursive: true, force: true })
})
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => process.exit(1))

const check = (ok, what) => {
  if (!ok) throw new Error(what)
  // What failed before this went well is not why the next one fails.
  failed = ''
}
// A pane's program starts and draws in its own time.
const until = async (ok, what) => {
  for (let tries = 0; tries < 100; tries++) {
    if (ok()) return check(true)
    await sleep(50)
  }
  throw new Error(what)
}

const run = async () => {
  dir = mkdtempSync(join(tmpdir(), 'tmux-test.'))
  const [session, path, pid] = tmux(
    '-f', '/dev/null', 'new-session', '-d', '-x', '200', '-y', '50', '-P', '-F', '#{pane_id}|#{socket_path}|#{pid}',
  ).split('|')
  socket = path
  // What a session in that pane would have: the plain `tmux` of terminals.ts then reaches this server.
  env.TMUX = path + ',' + pid + ',0'
  env.TMUX_PANE = session
  const sys = {
    run: async (argv, stdin) => {
      const out = exec(argv, stdin)

      return { exitCode: out.status ?? 1, stdout: out.stdout ?? '' }
    },
  }
  const terminal = detect({ TMUX_PANE: session }, sys, 'split')

  const panes = () => tmux('list-panes', '-t', session, '-F', '#{pane_id}').split('\n')
  const show = (pane, format) => tmux('display-message', '-p', '-t', pane, format)
  const isActive = () => show(session, '#{pane_active}') === '1'

  // The command a pane runs, read from register.tsx: the line after its name.
  const source = readFileSync(join(root, 'subagent-panes/hooks/register.tsx'), 'utf8')
  const command = /^const PANE_COMMAND =\n\s*'(.*)'$/m.exec(source)?.[1]
  check(command, 'no PANE_COMMAND in register.tsx')
  const script = join(root, 'subagent-panes/bin/pane.pl')
  const open = async (req, name) => {
    const log = join(dir, name + '.log')
    const inbox = join(dir, name + '.in')
    writeFileSync(log, 'Inspect ' + name + '.js\nhaiku-5-5\n\n')
    const plan = await terminal.place(req)
    check(plan && plan !== 'full', name + ': no place (' + plan + ')')
    const argv = ['/bin/sh', '-c', command, 'sh', script, log, inbox, name]
    const pane = await terminal.split(plan.place, 'agent:' + name, argv, { id: name, title: name, log })
    check(pane && panes().includes(pane), name + ': the split opened no pane')
    check(isActive(), name + ": the session's pane lost the focus")
    await until(() => tmux('capture-pane', '-p', '-t', pane).includes('Inspect ' + name + '.js'), name + ': the pane does not show its log')

    return { pane, plan, inbox }
  }

  const first = await open({ slots: [], open: [], later: [] }, 'first')
  const width = Number(show(first.pane, '#{pane_width}'))
  check(width >= 79 && width <= 80, 'the first pane is ' + width + ' columns of 200, not 40%')
  check(Number(show(first.pane, '#{pane_left}')) > Number(show(session, '#{pane_width}')) - 1, "the first pane is not right of the session's")
  check(show(first.pane, '#{pane_start_command}').includes('bin/pane.pl'), 'the pane was not started with bin/pane.pl')
  check(show(first.pane, '#{pane_current_command}').startsWith('perl'), 'the pane does not run the viewer') // perl5.34 on macOS

  const sessionSize = show(session, '#{pane_width}x#{pane_height}')
  const second = await open({ slots: [], open: [first.pane], later: [] }, 'second')
  check(second.plan.place.anchor === first.pane, 'the second pane did not split the first')
  check(show(session, '#{pane_width}x#{pane_height}') === sessionSize, "the session's pane was split again")

  tmux('send-keys', '-t', first.pane, '-l', 'stop after this file')
  tmux('send-keys', '-t', first.pane, 'Enter')
  await until(() => existsSync(first.inbox) && readFileSync(first.inbox, 'utf8') === 'stop after this file\n', 'the typed line did not reach the inbox')

  // The first agent has finished: its slot is split, then it is closed.
  const third = await open({ slots: [first.pane], open: [second.pane], later: [] }, 'third')
  check(third.plan.reuse === first.pane && third.plan.place.anchor === first.pane, "the finished pane's slot was not taken")
  await terminal.close(first.pane)
  check(!panes().includes(first.pane) && panes().length === 3, 'the finished pane did not close')
  check(isActive(), "closing a pane moved the focus")
  const listed = await terminal.list()
  check(listed?.sort().join() === panes().sort().join(), 'the panes listed are ' + listed)
  tmux('break-pane', '-d', '-s', second.pane)
  check((await terminal.list())?.includes(second.pane), 'a pane moved to another window is not listed')

  await terminal.close(second.pane)
  await terminal.close(third.pane)
  check(panes().join() === session, 'close left a pane: ' + panes().join())

  tmux('resize-window', '-t', session, '-x', '60', '-y', '12')
  const small = await terminal.place({ slots: [], open: [], later: [] })
  check(small === 'full', 'a 60x12 window answered ' + JSON.stringify(small) + ', not full')
}

try {
  await run()
  console.log('tmux: ok')
} catch (error) {
  console.log('tmux: FAILED (' + error.message + failed + ')')
  process.exit(1)
}
