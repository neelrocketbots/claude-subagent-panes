import type { EngineInterface } from 'claude-code'

// A child held open and read line by line, until it exits or is closed.
export type Lines = { close: () => Promise<void> }

// Starts a child and hands on each whole line of its stdout, in order, each one waiting for the
// one before to be handled. onEnd is told once, however it ends: its exit, a failed read, a close,
// or a start that failed, which answers nothing. What follows the last newline is no line, and
// stderr is left out. No line is handed on once it is closed, and nothing here ever throws.
// A function declaration, unlike the rest here: past an import, the loader follows $ into no other kind.
export async function lines(
  $: EngineInterface, argv: string[], onLine: (line: string) => unknown, onEnd: () => void,
): Promise<Lines | undefined> {
  let over = false
  const end = () => {
    if (over) return
    over = true
    try {
      onEnd()
    } catch {
      // The child is over whatever its owner makes of it.
    }
  }
  const started = await (async () => $.process.open({ argv }))().catch(() => undefined)
  if (!started) {
    end()

    return undefined
  }
  const { token } = started
  const close = async () => {
    // Told first: a close that never answers must not keep its owner from starting another.
    end()
    try {
      await $.process.close({ token })
    } catch {
      // It had exited.
    }
  }
  const read = async () => {
    let rest = ''
    while (!over) {
      const piece = await $.process.read({ token })
      if ('exit' in piece) return end()
      if (piece.stream !== 'stdout' || !('text' in piece)) continue
      const rows = (rest + piece.text).split('\n')
      rest = rows.pop() ?? ''
      for (const row of rows) {
        if (over) return
        try {
          await onLine(row)
        } catch {
          // One line that could not be handled stops none of the next.
        }
      }
    }
  }
  // A read that fails leaves the child running with nobody listening: it is closed.
  void read().catch(close)

  return { close }
}
