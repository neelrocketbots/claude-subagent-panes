import { expect, test } from 'claude-code/testing'

import type { StoredPane } from '../types'
import { fromStored, toStored } from './stored'

const terminal = { place: async () => undefined, split: async () => undefined, close: async () => {}, list: async () => undefined }
const full: StoredPane = {
  id: 'a1', title: 'one', pane: 'block:n1', spawnedAt: 3, status: 'idle', gaveUp: true, told: true, log: '/d/a1.log', inbox: '/d/a1.in', handled: 2,
  root: '/work/proj', home: '/home/u', after: 'u7', lastText: 'done', doneAt: 4, groups: 5, tokens: 6, out: 7, name: 'probe',
  spawn: { agentId: 'a1', title: 'one', model: 'm', prompt: '', name: 'probe', spawnedAt: 3, teammate: true },
  queued: [{ id: 'm1', text: 'hi', shown: true }], typed: 1, images: ['/d/a1.img1.png'], where: 'src',
}

test('a stored pane comes back as it was, and is plain JSON', () => {
  const { pane, status, gaveUp, after, doneAt, where, ...least } = full
  for (const stored of [full, least]) {
    expect(toStored(fromStored(stored, terminal))).toEqual(stored)
    expect(Object.keys(toStored(fromStored(stored, terminal))).sort()).toEqual(Object.keys(stored).sort())
    expect(JSON.parse(JSON.stringify(stored))).toEqual(stored)
  }
})

test('a stored pane leaves out what is under way, and the prompt, which its log has', () => {
  const live = { ...fromStored(full, terminal), running: 2, step: { done: Promise.resolve(), end: () => {} }, spawn: { ...full.spawn, prompt: 'a long task' } }

  expect(toStored(live)).toEqual(full)
})

test('what is stored is a copy: a message queued later does not reach it', () => {
  const live = fromStored(full, terminal)
  const stored = toStored(live)
  live.queued.push({ id: 'm2', text: 'more' })

  expect(stored.queued.length).toBe(1)
  expect(full.queued.length).toBe(1)
})
