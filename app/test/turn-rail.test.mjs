import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { act, createElement as h } from 'react'
import { conversationTurnMarks, turnMarkTarget, TurnRail } from '../ui/src/turn-rail.js'
import { findMessageRow } from '../../ds-bot/src/client/message-jump.js'

const require = createRequire(new URL('../../ds-bot/dev/harness/package.json', import.meta.url))
const { JSDOM } = require('jsdom')

test('committed prompt marks exclude queued rows and distinguish equal turns across group parts', () => {
  const group = [
    { kind: 'post', sessionId: 'old', messageId: 'reply-first', turn: 2 },
    { kind: 'user', sessionId: 'old', seq: 12, turn: 2 },
    { kind: 'user', sessionId: 'live', seq: 12, turn: 2 },
    { kind: 'user', sessionId: 'live', seq: 14, pendingClaimed: true, turn: 3 },
  ]
  const result = conversationTurnMarks(group, 'live', { group: true })
  assert.deepEqual(result.map(({ anchorSessionId, messageId }) => [anchorSessionId, messageId]), [['old', 'event:12'], ['live', 'event:12']])
  const target = turnMarkTarget(result[0], 'live', 'current-view')
  const dom = new JSDOM('<section><p data-bt-message-session="live" data-bt-message-id="event:12" data-bt-message-role="prompt">Wrong part</p><p data-bt-message-session="old" data-bt-message-id="event:12" data-bt-message-role="prompt">Wanted part</p></section>')
  try { assert.equal(findMessageRow(dom.window.document, target).textContent, 'Wanted part') } finally { dom.window.close() }
})

test('the rail invokes navigation for a committed turn outside the currently mounted rows', async t => {
  const dom = new JSDOM('<div id="root"></div><div id="scroll"><div data-bt-flow><p data-bt-message-session="chat" data-bt-message-id="event:128" data-bt-message-role="prompt"><span data-text-interaction-source>Rendered tail</span></p></div></div>', { pretendToBeVisual: true })
  const saved = { window: globalThis.window, document: globalThis.document, IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT }
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true })
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(document.getElementById('root'))
  t.after(async () => {
    await act(() => root.unmount())
    dom.window.close()
    Object.assign(globalThis, saved)
  })
  const model = Array.from({ length: 128 }, (_, i) => ({ kind: 'user', turn: i + 1, seq: i + 1 }))
  const marks = conversationTurnMarks(model, 'chat')
  const targets = []
  const scroller = { current: document.getElementById('scroll') }
  await act(() => root.render(h(TurnRail, { scroller, marks, jump: mark => targets.push(turnMarkTarget(mark, 'chat', 'display')) })))
  const nav = document.querySelector('nav[aria-label="Turn navigation"]')
  assert.equal(nav.querySelectorAll('button').length, 128)
  assert.equal(nav.querySelectorAll('[aria-current=true]').length, 1)
  assert.equal(scroller.current.querySelector('[data-bt-message-id="event:1"]'), null)
  const oldest = nav.querySelector('[data-turn="1"]')
  await act(() => oldest.click())
  assert.deepEqual(targets.map(({ sessionId, anchorSessionId, messageId, turn }) => [sessionId, anchorSessionId, messageId, turn]), [['chat', 'chat', 'event:1', 1]])
  const tail = nav.querySelector('[data-turn="128"]')
  await act(() => tail.dispatchEvent(new dom.window.MouseEvent('mouseover', { bubbles: true })))
  assert.equal(nav.querySelector('[role=tooltip]')?.textContent, 'Rendered tail')
  await act(() => root.render(h(TurnRail, { key: 'another', scroller, marks: conversationTurnMarks([{ kind: 'user', turn: 1, seq: 1 }], 'another'), jump: () => assert.fail('old route remained mounted') })))
  assert.equal(document.querySelector('nav[aria-label="Turn navigation"]'), null)
})
