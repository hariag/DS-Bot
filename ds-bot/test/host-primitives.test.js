import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { test } from 'node:test'
import { createSource } from '../src/client/sources.js'

// The client reads DSH's UI primitives at run time. A name DSH drops does not fail
// the build: the call site sees undefined, and a feature gated on it switches off
// with no error (#1616: `projectUserText` went in DSH 0.2.1-alpha.3, and the user
// bubble, with its fold, time and IM tag, stopped mounting). Here every name the
// client reads is checked against what the DSH the tests run on really exports.

// Names the client reads only behind a fallback, for DSH releases on either side of
// a change. Each needs a reason, so a stale entry is easy to spot and drop.
const OPTIONAL = {
  // Releases before 0.2.1-alpha.3 drew user text with it; later ones by the
  // conversation.user.text factory (user-message.js draws with either).
  projectUserText: 'user text before DSH 0.2.1-alpha.3',
}

// Materialize the public client registration with its own registered chunks.
// Minification and chunk names can change independently of the exported UI.
async function hostExports() {
  const { JSDOM } = createRequire(join(process.env.DSH_HARNESS, 'package.json'))('jsdom')
  const { window } = new JSDOM('<!doctype html>')
  const previous = { window: globalThis.window, document: globalThis.document }
  const registrations = []
  window.__ModuleLoader__ = { load: record => registrations.push(record) }
  globalThis.window = window
  globalThis.document = window.document
  try {
    await import('@deepseek-ai/dsh-client-ui-primitives/client')
    const entry = registrations.find(record => !record.chunk && record.id === '@deepseek-ai/dsh-client-ui-primitives')
    assert.ok(entry, 'the public primitives module did not register')
    const require = createRequire(import.meta.url)
    const modules = new Map([
      ['react', require('react')],
      ['react/jsx-runtime', require('react/jsx-runtime')],
      ['react-dom', require('react-dom')],
      ['@deepseek-ai/dsh-client-store', { createSnapshotStore: createSource, notifySubscribers: listeners => {
        for (const listener of listeners) listener()
      } }],
    ])
    const load = name => {
      if (!modules.has(name)) {
        const chunk = registrations.find(item => item.id === entry.id && item.chunk && `./${item.chunk}` === name)
        assert.ok(chunk, `unregistered primitives dependency: ${name}`)
        modules.set(name, chunk.factory(load))
      }
      return modules.get(name)
    }
    const primitives = entry.factory(load)
    return new Set(Object.keys(primitives).filter(name => primitives[name] !== undefined))
  } finally {
    window.close()
    Object.assign(globalThis, previous)
  }
}

// `import * as ui from '…primitives'` then `ui.Name`, and `import { Name } from '…primitives'` or `export { Name } from '…primitives'`.
function clientReads() {
  const dir = new URL('../src/client/', import.meta.url)
  const reads = new Map()
  const note = (name, file) => reads.set(name, [...(reads.get(name) ?? []), file])
  for (const file of readdirSync(dir).filter(name => name.endsWith('.js'))) {
    const source = readFileSync(new URL(file, dir), 'utf8')
    for (const [, ns] of source.matchAll(/import \* as (\w+) from '@deepseek-ai\/dsh-client-ui-primitives'/g)) {
      for (const [, name] of source.matchAll(new RegExp(`\\b${ns}\\.([A-Za-z_$][\\w$]*)`, 'g'))) note(name, file)
    }
    // dsh-primitives.js re-exports them all (`export { … } from`), so the desktop window can put its own in.
    for (const [, list] of source.matchAll(/(?:import|export) \{([^}]*)\} from '@deepseek-ai\/dsh-client-ui-primitives'/g)) {
      for (const part of list.split(',')) {
        const name = part.trim().split(/\s+as\s+/)[0]
        if (name) note(name, file)
      }
    }
  }
  return reads
}

test('every UI primitive the client reads is one the DSH under test exports, or a listed fallback', async () => {
  const exported = await hostExports()
  assert.ok(exported.size > 100, 'the DSH primitives namespace is incomplete')
  const reads = clientReads()
  assert.ok(reads.size > 0)
  const missing = [...reads].filter(([name]) => !exported.has(name) && !(name in OPTIONAL))
  assert.deepEqual(missing.map(([name, files]) => `${name} (${[...new Set(files)].join(', ')})`), [])
  // A fallback the client no longer reads is no longer one. A DSH release older than the
  // change (the matrix still runs 0.2.0-rc.2) exports the name, so that is not checked.
  for (const name of Object.keys(OPTIONAL)) assert.ok(reads.has(name), `${name} is listed as optional but the client does not read it`)
})

// The desktop window's build swaps only dsh-primitives.js for its own module (app/vite.config.js),
// so a module that names the DSH package itself breaks the window's build.
test('only dsh-primitives.js names the DSH primitives package', () => {
  const dirs = [new URL('../src/client/', import.meta.url), new URL('../../app/ui/src/', import.meta.url)]
  const named = dirs.flatMap(dir => readdirSync(dir).filter(name => name.endsWith('.js'))
    .filter(name => /from '@deepseek-ai\/dsh-client-ui-primitives'/.test(readFileSync(new URL(name, dir), 'utf8')))
    .map(name => name))
  assert.deepEqual(named, ['dsh-primitives.js'])
})
