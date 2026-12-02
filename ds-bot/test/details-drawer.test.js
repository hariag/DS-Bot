// Regression guard for the v0.4.5 merge seam that crashed group details:
// `TaskBoard` requires `scope.kind`, but details-drawer passed only `room`,
// so opening a group's details threw and OverlayBoundary closed the panel.
// The compact `GroupTaskBoard` is the correct inline component there.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

const source = readFileSync(new URL('../src/client/details-drawer.js', import.meta.url), 'utf8')

test('group details embed the compact GroupTaskBoard, not the full-screen TaskBoard', () => {
  assert.match(source, /import \{ GroupTaskBoard \} from '\.\/group-task-board\.js'/)
  assert.doesNotMatch(source, /h\(TaskBoard, \{ room, roster, actions \}\)/)
})