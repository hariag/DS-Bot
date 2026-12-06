import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

const source = readFileSync(new URL('../src/client/details-drawer.js', import.meta.url), 'utf8')

test('group details open the shared Plane board for the current group', () => {
  assert.match(source, /onClick: \(\) => actions\.openPlaneBoard\?\.\(room\.id\)/)
  assert.doesNotMatch(source, /from ['"]\.\/(?:group-task|task)-board\.js['"]/)
})
