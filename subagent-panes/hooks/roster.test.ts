import { expect, test } from 'claude-code/testing'

import type { Known } from '../types'
import { inStartOrder, takeListed, takeStored, trim } from './roster'

const one = (id: string, over: Partial<Known> = {}): Known => ({ id, title: id, name: '', type: '', model: '', startTime: 1, teammate: false, own: false, status: 'running', ...over })
const roster = (...known: Known[]) => new Map(known.map(each => [each.id, each]))

test('100 are remembered: the oldest that have ended go first', () => {
  const all = roster(...Array.from({ length: 103 }, (_, i) => one('a' + i, { startTime: i, status: i === 0 || i > 99 ? 'running' : 'completed' })))
  trim(all)

  expect(all.size).toBe(100)
  expect(inStartOrder(all).slice(0, 2).map(each => each.id)).toEqual(['a0', 'a4'])
  const running = roster(...Array.from({ length: 101 }, (_, i) => one('a' + i, { startTime: i })))
  trim(running)
  expect([running.size, running.has('a0')]).toEqual([100, false])
})

test('one the engine no longer lists has ended, save one it was not asked about', () => {
  const all = roster(one('a1'), one('a2', { status: 'failed' }), one('a3'))

  expect(takeListed(all, [], ['a1', 'a2'])).toBe(true)
  expect([...all.values()].map(each => each.status)).toEqual(['ended', 'failed', 'running'])
  expect(takeListed(all, [], ['a1', 'a2'])).toBe(false)
})

test('a list from before a report does not undo it, and an empty field takes nothing away', () => {
  const all = roster(one('a1', { title: 'Review', status: 'completed', startTime: 5 }))
  takeListed(all, [one('a1', { title: '', startTime: 0 })], ['a1'])

  expect(all.get('a1')).toEqual(one('a1', { title: 'Review', status: 'completed', startTime: 5 }))
})

test('what another copy kept is added, and an end it heard stands', () => {
  const all = roster(one('a2', { status: 'ended' }), one('a3', { status: 'completed' }))
  takeStored(all, [one('a1'), one('a2', { status: 'failed' }), one('a3')])

  expect([...all.values()].map(each => each.id + ' ' + each.status)).toEqual(['a1 running', 'a2 failed', 'a3 completed'])
})
