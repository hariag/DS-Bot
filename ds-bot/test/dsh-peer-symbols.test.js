import { test } from 'node:test'
import { assertHarnessSymbol } from './fixtures/dsh-peer-contract.js'

// These guards keep imports in parts.js and code-mode.js aligned with the
// actually installed, integrity-pinned host rather than only the range spelling.
const neededSymbols = [
  ['@deepseek-ai/dsh-llm', 'createSystemMessage', '0.1.5-alpha.1'],
  ['@deepseek-ai/dsh-tools', 'ToolBatchExecutionError', '0.2.2-alpha.2'],
]

for (const [pkg, symbol, first] of neededSymbols) {
  test(`${pkg} uses the tested Harness peer and exports ${symbol}`, async () => {
    await assertHarnessSymbol(pkg, symbol, first)
  })
}
