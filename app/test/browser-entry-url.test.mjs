import assert from 'node:assert/strict'
import { test } from 'node:test'
import { authenticatedBrowserEntryUrl } from '../src/browser-entry-url.mjs'

test('falls back to the open browser entry when the legacy connection provides no URL', () => {
  const webServer = { port: 4321 }
  const base = 'http://127.0.0.1:4321'
  const calls = []
  const ctx = {
    connection: { authenticatedUrl(url) { calls.push(url) } },
    emit(server, event, url, entries) {
      assert.equal(server, webServer)
      assert.equal(event, 'webserver/entry-url')
      calls.push(url)
      entries.push({ open: false, url: base }, { open: true, url: base + '/entry' })
    },
  }
  assert.equal(authenticatedBrowserEntryUrl(ctx, webServer), base + '/entry')
  assert.deepEqual(calls, [base, base])
})

test('rejects startup when neither the legacy connection nor the event provides an entry', () => {
  const ctx = { connection: { authenticatedUrl: () => undefined }, emit() {} }
  assert.throws(() => authenticatedBrowserEntryUrl(ctx, { port: 4321 }), /did not provide an authenticated browser entry URL/)
})
