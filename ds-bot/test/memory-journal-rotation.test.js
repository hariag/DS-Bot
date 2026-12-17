import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'

async function setupTeam(t, config = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-mem-rotate-'))
  const ctx = fakeContext()
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['b1'],
    bots: {
      b1: { id: 'b1', name: 'Writer', sessionId: 'b1', model: 'deepseek/v4' },
      p1: { id: 'p1', name: 'Secret', sessionId: 'p1', private: true, workDir: join(home, 'priv-p1'), model: 'deepseek/v4' },
    },
    privateArchives: [],
    rooms: {},
    agents: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
    prefs: {},
    revision: 0,
  }))

  Object.assign(ctx, {
    llm: {
      listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }],
      listModels: async () => [{ id: 'v4' }],
      resolveModelInfo: async () => ({}),
    },
    sessionController: {
      resolveAgent: async sessionId => ({ agent: { session: { id: sessionId, seq: 1 } } }),
      selectModel: async () => {},
      page: async () => ({ records: [], hasMore: false }),
    },
    sessions: { messageProjections: [], get: () => undefined },
    workspaceRegistry: { archiveSession: async () => {} },
  })

  const rt = createRuntime(ctx, {
    home,
    memoryReview: false,
    memoryJournalMaxActiveBytes: 400,
    memoryJournalKeepTailRows: 2,
    memoryJournalMaxShardRows: 6,
    ...config,
  })
  await rt.load()
  return { home, rt, execute: ctx.listeners.get('tools/execute')[0] }
}

test('memory journal rotates into SQLite shards, supports paginated memoryHistory and memoryRestore across shards', async (t) => {
  const { home, rt } = await setupTeam(t)
  for (let i = 1; i <= 15; i += 1) {
    await rt.memoryAdd({ botId: 'b1', text: `Fact number ${i} with enough detail for rotation testing ${'a'.repeat(40)}` })
  }

  const hotPath = join(home, 'memory', 'journal.jsonl')
  const shardsDir = `${hotPath}.shards`
  const hotLines = readFileSync(hotPath, 'utf8').trim().split('\n').filter(Boolean)
  assert.equal(hotLines.length, 2)
  const shardFiles = readdirSync(shardsDir).filter(name => name.endsWith('.sqlite'))
  assert.ok(shardFiles.length >= 2)

  // Verify sharded SQLite rows have no -wal/-shm sidecars.
  assert.equal(readdirSync(shardsDir).some(n => n.endsWith('-wal') || n.endsWith('-shm')), false)

  // Inspect oldest row in first shard to verify persistence.
  const firstDb = new DatabaseSync(join(shardsDir, shardFiles.sort()[0]), { readOnly: true })
  const count = firstDb.prepare('SELECT count(*) AS n FROM rows').get().n
  firstDb.close()
  assert.ok(count > 0)

  // History lists newest-first across hot tail + shards, even past shard boundaries.
  const page1 = await rt.memoryEndpoint('memory-history', { botId: 'b1' })
  assert.equal(page1.rows.length, 15)
  assert.match(page1.rows[0].text, /^Fact number 15/)
  assert.match(page1.rows.at(-1).text, /^Fact number 1 /)

  // Restore (undo) an entry stored inside the oldest SQLite shard.
  const oldestId = page1.rows.at(-1).id
  await rt.memoryEndpoint('memory-restore', { botId: 'b1', id: oldestId })

  const afterRestore = await rt.memoryEndpoint('memory-history', { botId: 'b1' })
  assert.equal(afterRestore.rows.find(r => r.id === oldestId)?.restored, true)
  await assert.rejects(rt.memoryEndpoint('memory-restore', { botId: 'b1', id: oldestId }), /already restored/)
})

test('history pages cross multiple shards without leaking another owner’s rows', async t => {
  const { home, rt } = await setupTeam(t)
  await rt.memoryAdd({ botId: 'b1', text: 'First live fact' })
  const path = join(home, 'memory', 'journal.jsonl')
  const old = Array.from({ length: 55 }, (_, i) => JSON.stringify({
    id: `older-${i}`, time: new Date(1000 + i).toISOString(), scope: i === 3 ? 'bot:other' : 'bot:b1',
    actor: 'user', op: 'add', file: 'MEMORY.md', after: `- Old fact ${i}`,
  }))
  writeFileSync(path, old.join('\n') + '\n' + readFileSync(path, 'utf8'))
  await rt.memoryAdd({ botId: 'b1', text: 'Second live fact' })
  const page = await rt.memoryEndpoint('memory-history', { botId: 'b1' })
  assert.equal(page.rows.length, 50)
  assert.equal(page.more, page.rows.at(-1).id)
  const next = await rt.memoryEndpoint('memory-history', { botId: 'b1', before: page.more })
  assert.deepEqual(next.rows.map(row => row.id), ['older-6', 'older-5', 'older-4', 'older-2', 'older-1', 'older-0'])
  assert.equal(next.more, null)
  await assert.rejects(rt.memoryEndpoint('memory-restore', { botId: 'b1', id: 'older-3' }), /not in the change log/)
})

for (const interruption of ['staged', 'published', 'trimmed']) {
  test(`a lost writer lease after rotation is ${interruption} leaves each change visible exactly once`, async t => {
    const { home, rt } = await setupTeam(t)
    const hot = join(home, 'memory', 'journal.jsonl')
    const dir = `${hot}.shards`
    const index = join(dir, 'manifest.json')
    const lines = () => readFileSync(hot, 'utf8').trim().split('\n').length
    for (const text of ['First fact', 'Second fact']) await rt.memoryAdd({ botId: 'b1', text })
    const check = rt.assertTeamWriteLease
    rt.assertTeamWriteLease = (...args) => {
      check(...args)
      const reached = interruption === 'staged' ? existsSync(join(dir, 'shard-000001.sqlite'))
        : existsSync(index) && (interruption === 'published' || lines() === 2)
      if (reached) throw Object.assign(new Error('Writer interrupted'), { code: 'ELOCKLOST' })
    }
    await assert.rejects(rt.memoryAdd({ botId: 'b1', text: 'Third fact' }), { code: 'ELOCKLOST' })
    rt.assertTeamWriteLease = check
    const history = async () => (await rt.memoryEndpoint('memory-history', { botId: 'b1' })).rows.map(row => row.text)
    const expected = ['Third fact', 'Second fact', 'First fact']
    const readOnly = rt.readOnly
    rt.readOnly = () => 'Another writer is active'
    assert.deepEqual(await history(), expected)
    assert.equal(lines(), interruption === 'trimmed' ? 2 : 3)
    assert.equal(existsSync(index), interruption !== 'staged')
    rt.readOnly = readOnly
    await rt.memoryAdd({ botId: 'b1', text: 'Fourth fact' })
    assert.deepEqual(await history(), ['Fourth fact', ...expected])
    assert.equal(lines(), 2)
    assert.equal(JSON.parse(readFileSync(index, 'utf8')).pendingTrim, null)
    assert.equal(existsSync(join(home, 'memory', 'pending.json')), false)
  })
}

test('private Bot journal rotates strictly inside its own folder and remains blocked from other Bots by privacy guard', async (t) => {
  const { home, rt, execute } = await setupTeam(t)
  for (let i = 1; i <= 8; i += 1) {
    await rt.memoryAdd({ botId: 'p1', text: `Private secret fact ${i} ${'z'.repeat(60)}` })
  }
  const privShardsDir = join(home, 'memory', 'bots', 'p1', 'journal.jsonl.shards')
  assert.ok(readdirSync(privShardsDir).some(n => n.endsWith('.sqlite')))

  // Non-private Bot b1 cannot read p1's private journal shards or shared journal shards.
  const sharedShard = join(home, 'memory', 'journal.jsonl.shards', 'manifest.json')
  await assert.rejects(
    execute({ name: 'read', agent: { id: 'b1', session: { id: 'b1' } }, arguments: { file_path: join(privShardsDir, 'manifest.json') } }, async () => ({ ran: true })),
    /private Bot/,
  )
  await assert.rejects(
    execute({ name: 'read', agent: { id: 'b1', session: { id: 'b1' } }, arguments: { file_path: sharedShard } }, async () => ({ ran: true })),
    /private Bot/,
  )
})
