import { expect, test } from 'claude-code/testing'

import { lines } from './stream'
import { settle, startChild } from './world'

const ARGV = ['tail', '-F', 'x']

// What lines() asks of the engine, for the one child it starts; none starts when it is refused.
const engine = (refused = false) => {
  const { child, read, close } = startChild(ARGV)
  const opened: unknown[] = []
  const $ = {
    process: {
      open: async (request: unknown) => {
        opened.push(request)
        if (refused) throw new Error('no such command')

        return { token: 't' }
      },
      read,
      close: async () => close(),
    },
  } as any

  return { $, child, opened }
}

// Reads the child, keeping its lines and counting its ends.
const read = async ($: any) => {
  const got = { lines: [] as string[], ends: 0 }
  const held = await lines($, ARGV, line => void got.lines.push(line), () => void got.ends++)

  return { got, held }
}

test('a line split over two pieces is read once and whole, and two in one piece in order', async () => {
  const { $, child, opened } = engine()
  const { got } = await read($)

  expect(opened).toEqual([{ argv: ARGV }])
  child.say('on')
  await settle()
  expect(got.lines).toEqual([])
  child.say('e\ntwo\nthree\nfo')
  await settle()

  expect(got.lines).toEqual(['one', 'two', 'three'])
  expect(got.ends).toBe(0)
})

test('what the child says on stderr is no line, nor part of one', async () => {
  const { $, child } = engine()
  const { got } = await read($)

  child.say('on')
  child.say('warning\n', 'stderr')
  child.say('e\n')
  await settle()

  expect(got.lines).toEqual(['one'])
})

test('a last line without a newline is dropped at the exit, which ends the child once', async () => {
  const { $, child } = engine()
  const { got, held } = await read($)

  child.say('one\ntw')
  child.exit()
  await settle()
  expect(got).toEqual({ lines: ['one'], ends: 1 })
  await held?.close()

  expect(got.ends).toBe(1)
})

test('a child that cannot start ends once and answers nothing', async () => {
  const { $ } = engine(true)
  const { got, held } = await read($)

  expect(held).toBe(undefined)
  expect(got).toEqual({ lines: [], ends: 1 })
})

test('a read that fails ends the child, which is not left running', async () => {
  const { $, child } = engine()
  const { got } = await read($)

  child.fail()
  await settle()

  expect(got.ends).toBe(1)
  expect(child.open).toBe(false)
})

test('each line waits for the one before it to be handled, and one whose handling fails stops nothing', async () => {
  const { $, child } = engine()
  const log: string[] = []
  let release = () => {}
  const slow = new Promise<void>(resolve => { release = resolve })
  await lines($, ARGV, async line => {
    log.push(line)
    if (line === 'one') await slow
    if (line === 'two') throw new Error('no')
  }, () => undefined)

  child.say('one\ntwo\nthree\n')
  await settle()
  expect(log).toEqual(['one'])
  release()
  await settle()

  expect(log).toEqual(['one', 'two', 'three'])
})

test('a closed child ends once and hands on no further line, those already read included', async () => {
  const { $, child } = engine()
  const log: string[] = []
  let ends = 0
  const held = await lines($, ARGV, async line => {
    log.push(line)
    await held?.close()
  }, () => void ends++)

  child.say('one\ntwo\n')
  await settle()

  expect(log).toEqual(['one'])
  expect(ends).toBe(1)
  expect(child.open).toBe(false)
})
