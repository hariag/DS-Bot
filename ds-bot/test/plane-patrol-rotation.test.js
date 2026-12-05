import assert from 'node:assert/strict'
import { test } from 'node:test'
import { selectPlanePatrolBatch } from '../src/host/plane-patrol-rotation.js'

const issue = (index, fields) => ({
  id: 'item-' + String(index).padStart(2, '0'),
  identifier: 'REL-' + index,
  state: 'started',
  priority: 'medium',
  due: '2026-12-31',
  ...fields,
})

test('Plane patrol rotates through 13 and 41 open items and keeps all occurrence batches bounded', () => {
  for (const count of [13, 41]) {
    const reviewItems = Array.from({ length: count }, (_, index) => issue(index + 1))
    const snapshot = { open: count, items: reviewItems.slice(0, 40), inventory: { reviewItems: reviewItems.toReversed() } }
    const visited = []
    let offset = 0
    for (let occurrence = 0; occurrence < Math.ceil(count / 12); occurrence++) {
      const batch = selectPlanePatrolBatch(snapshot, offset)
      assert.deepEqual(selectPlanePatrolBatch(snapshot, offset), batch)
      assert.deepEqual(batch.items, reviewItems.slice(offset, offset + 12).map(({ id, identifier }) => ({ id, identifier })))
      assert.equal(batch.outside, count - batch.items.length)
      visited.push(...batch.items.map(({ id }) => id))
      offset = batch.nextOffset
    }
    assert.equal(offset, 0)
    assert.deepEqual(visited, reviewItems.map(({ id }) => id))
  }
})

test('Plane patrol keeps priority ordering and resets an offset past a shrinking snapshot', () => {
  const items = [
    issue(1, { state: 'unstarted', priority: 'urgent' }),
    issue(2, { priority: 'high', due: null }),
    issue(3, { priority: 'high', due: '2026-12-04' }),
    issue(4, { state: 'in_review', priority: 'none' }),
    issue(5, { state: 'unknown', priority: 'urgent' }),
  ]
  const selected = selectPlanePatrolBatch({ items, open: items.length }, 36)
  assert.deepEqual(selected.items.map(({ identifier }) => identifier), ['REL-4', 'REL-3', 'REL-2', 'REL-1', 'REL-5'])
  assert.equal(selected.outside, 0)
  assert.equal(selected.nextOffset, 0)
  assert.deepEqual(selectPlanePatrolBatch({ items: [], open: 0 }, 12), { items: [], outside: 0, nextOffset: 0 })
})
