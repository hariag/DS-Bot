import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import '../src/client/locales/all.js'
import { DICTIONARY } from '../src/client/i18n.js'

const locales = ['zh', 'zh-TW', 'ja', 'ko', 'es', 'fr', 'de']
const placeholdersOf = text => [...text.matchAll(/\{(\w+)\}/g)].map(match => match[1]).sort()

function checkEntries(keys) {
  for (const locale of locales) {
    for (const key of keys) {
      const translated = DICTIONARY[locale][key]
      assert.ok(translated, `${locale} missing: ${key}`)
      assert.deepEqual(placeholdersOf(translated), placeholdersOf(key), `${locale} placeholder mismatch: ${key}`)
    }
  }
}

test('all seven locales cover Plane board text and dynamic controls', () => {
  const keys = new Set([
    "Some work item changes may already be saved. Review the updated board, then reopen the item before saving again.",
    "Plane did not confirm the saved work item. Refresh the board before retrying.",
    'Open Plane task board', 'Plane board', 'Work items', 'Cycles', 'Releases',
    'List', 'Board', 'Calendar', 'Table', 'Timeline', 'Day', 'Week', 'Month',
    'Previous month', 'Next month', 'Previous period', 'Next period',
    'Urgent', 'High', 'Medium', 'Low', 'None', 'Unknown', 'To do',
    'Backlog', 'Planned', 'In progress', 'Paused', 'Completed', 'Cancelled',
    'Title', 'Status', 'Priority', 'Start', 'Due', 'New work item', 'New cycle', 'New release', 'Create cycle',
  ])
  for (const file of ['plane-board.js', 'plane-board-entry.js', 'plane-board-layouts.js']) {
    const source = readFileSync(new URL(`../src/client/${file}`, import.meta.url), 'utf8')
    for (const match of source.matchAll(/\bt\(\s*(['"])((?:\\.|(?!\1).)*)\1/g)) keys.add(match[2].replace(/\\'/g, "'"))
  }
  checkEntries(keys)
})

test('turn navigation and Inbox delivery notifications retain translated placeholders', () => {
  const zh = DICTIONARY.zh
  assert.equal(zh['Turn navigation'], '轮次导航')
  assert.equal(zh['Jump to turn {turn}'], '跳到第 {turn} 轮')
  assert.equal(zh['Turn {turn}'], '第 {turn} 轮')
  assert.equal(zh['Bot inbox ({n})'], 'Bot 收件箱 {n} 条')
  checkEntries(['Turn navigation', 'Jump to turn {turn}', 'Turn {turn}', 'Bot inbox ({n})', 'Delivery for {task} needs review'])
})
