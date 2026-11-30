import assert from 'node:assert/strict'
import { test } from 'node:test'
import '../src/client/locales/all.js'
import { DICTIONARY } from '../src/client/i18n.js'
import { TASK_BOARD_ZH } from '../src/client/locales/task-board-zh.js'

test('task-board translations preserve capacity placeholders and image limits', () => {
  const capacity = 'Instance task capacity: {count} / {limit}'
  const imageLimits = 'Choose non-interlaced PNG or JPEG: up to 20 per task, 10 per batch, 5 MiB each and 20 MiB per batch.'
  for (const locale of ['zh', 'zh-TW', 'ja', 'ko', 'es', 'fr', 'de']) {
    const dict = DICTIONARY[locale]
    const translated = dict[capacity]
    assert.equal(typeof translated, 'string', locale)
    assert.deepEqual([...translated.matchAll(/\{([^}]+)\}/g)].map(match => match[1]).sort(), ['count', 'limit'], locale)
    const limits = dict[imageLimits]
    assert.equal(typeof limits, 'string', locale)
    for (const required of ['20', '10', '5', 'MiB', 'PNG', 'JPEG']) assert.ok(limits.includes(required), `${locale}: ${required}`)
  }
})

test('zh dictionary retains restored turn-rail, bot-inbox, and task-board keys', () => {
  const zh = DICTIONARY.zh
  assert.equal(zh['Turn navigation'], '轮次导航')
  assert.equal(zh['Jump to turn {turn}'], '跳到第 {turn} 轮')
  assert.equal(zh['Turn {turn}'], '第 {turn} 轮')
  assert.equal(zh['Bot inbox ({n})'], 'Bot 收件箱 {n} 条')
  assert.equal(zh['Task edited'], '任务已编辑')
  assert.equal(zh['Coordinating group'], '协调群')
})

test('all 7 non-English locales translate turn-rail, bot-inbox, and dynamic task-board keys with matching placeholders', () => {
  const required = [
    'Turn navigation',
    'Jump to turn {turn}',
    'Turn {turn}',
    'Bot inbox ({n})',
    'Delivery for {task} needs review',
    'Properties',
    'Reviewer',
    'Due',
    'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun',
    'Comment edited',
    'Comment deleted',
    'Card created',
  ]
  const placeholdersOf = str => [...new Set([...str.matchAll(/\{(\w+)\}/g)].map(m => m[1]))].sort()
  const zhKeys = Object.keys(DICTIONARY.zh)
  const taskBoardKeys = Object.keys(TASK_BOARD_ZH)
  for (const locale of ['zh', 'zh-TW', 'ja', 'ko', 'es', 'fr', 'de']) {
    const dict = DICTIONARY[locale]
    for (const key of required) {
      assert.equal(typeof dict[key], 'string', `${locale} missing required key: ${key}`)
      assert.ok(dict[key].length > 0 && dict[key] !== key, `${locale} did not translate: ${key}`)
    }
    for (const key of zhKeys) {
      assert.ok(Object.hasOwn(dict, key), `${locale} missing dictionary key: ${key}`)
    }
    for (const key of taskBoardKeys) {
      assert.deepEqual(placeholdersOf(dict[key]), placeholdersOf(key), `${locale} placeholder mismatch on key: ${key}`)
    }
  }
})
