import assert from 'node:assert/strict'
import {test} from 'node:test'
import '../src/client/locales/all.js'
import {DICTIONARY} from '../src/client/i18n.js'
test('snapshot absence and unknown identity remain distinct in both Chinese locales',()=>{
  assert.equal(DICTIONARY.zh['Observed in snapshot'],'快照中已发现')
  assert.equal(DICTIONARY.zh['Not observed in snapshot'],'快照中未发现')
  assert.equal(DICTIONARY['zh-TW']['Observed in snapshot'],'快照中已發現')
  assert.equal(DICTIONARY['zh-TW']['Not observed in snapshot'],'快照中未發現')
  for(const locale of ['zh','zh-TW'])assert.notEqual(DICTIONARY[locale]['Not observed in snapshot'],DICTIONARY[locale]['Not known'])
})
