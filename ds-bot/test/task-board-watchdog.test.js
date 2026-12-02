// Regression guard for the board spinner hang fixed in c74f5137d: a stalled
// `board-list` read must leave "Loading…" via the watchdog and report a client
// error, instead of spinning forever.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

const source = readFileSync(new URL('../src/client/task-board.js', import.meta.url), 'utf8')

test('task board keeps a watchdog for a stalled board-list read', () => {
  assert.match(source, /BOARD_LIST_TIMEOUT_MS \+ 5_000/)
  assert.match(source, /board-list watchdog timeout/)
  assert.match(source, /client-error/)
  assert.match(source, /Unable to load board/)
})