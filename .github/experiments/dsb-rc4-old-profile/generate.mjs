import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
const [input, output] = process.argv.slice(2)
if (process.env.GITHUB_ACTIONS !== 'true' || process.platform !== 'win32') throw new Error('isolated Windows Actions only')
const bytes = Buffer.from(readFileSync(input, 'utf8').replace(/\r\n/g, '\n'), 'utf8')
const identity = createHash('sha1').update('blob ' + bytes.length + '\0').update(bytes).digest('hex')
if (identity !== '225b91a77fd4a2f84351c3a733f489dec772ac95') throw new Error('upstream check-packed blob differs: ' + identity)
let harness = bytes.toString('utf8')
const substitutions = [
  [
    "const work = realpathSync.native(mkdtempSync(join(realpathSync.native(tmpdir()), 'ds-bot-packed-')))\nmkdirSync(join(work, 'home'))\nmkdirSync(join(work, 'shell'))\n",
    "const phase = process.env.DS_BOT_UPGRADE_PROBE_PHASE\nconst expectedHarness = phase === 'seed' ? '0.3.0-rc.3' : phase === 'readback' ? '0.3.0-rc.4' : null\nif (expectedHarness === null || process.platform !== 'win32' || process.env.GITHUB_ACTIONS !== 'true' || !process.env.RUNNER_TEMP || !process.env.DS_BOT_UPGRADE_PROBE_DIR) throw new Error('Windows hosted CI upgrade probe only')\nconst work = realpathSync.native(process.env.DS_BOT_UPGRADE_PROBE_DIR)\nconst tempRel = relative(realpathSync.native(process.env.RUNNER_TEMP), work)\nif (isAbsolute(tempRel) || !/^dsbot-rc4-upgrade-[0-9]+-[0-9]+$/u.test(tempRel)) throw new Error('probe needs its own exact runner temporary directory')\nconst seeded = join(work, 'seeded.json')\nif (phase === 'seed') {\n  if (existsSync(seeded) || existsSync(join(work, 'home')) || existsSync(join(work, 'shell'))) throw new Error('seed directory is not fresh')\n  mkdirSync(join(work, 'home'))\n  mkdirSync(join(work, 'shell'))\n} else if (!existsSync(seeded) || !existsSync(join(work, 'home')) || !existsSync(join(work, 'shell'))) {\n  throw new Error('the old app did not leave an upgrade profile')\n}\n"
  ],
  [
    "    const required = harness.engines.node\n",
    "    assert.equal(harness.version, ${JSON.stringify(expectedHarness)}, 'the installed app must contain the pinned Harness')\n    const required = harness.engines.node\n"
  ],
  [
    "  await until(\"document.querySelector('.bt-model-choice .bt-q-opt[aria-label]')\", 'the model choice')\n",
    "  if (phase === 'readback') {\n    const seed = JSON.parse(readFileSync(seeded, 'utf8'))\n    if (main !== seed.main || seed.reply !== '收到：packaged app check') throw new Error('the original team identity was not preserved')\n    await until(text(seed.reply), 'the original RC.3 conversation reply in the installed RC.4 GUI', 90_000)\n    console.log('DSBOT_RC4_OLD_GUI_REPLY_READBACK_OK')\n    return\n  }\n  await until(\"document.querySelector('.bt-model-choice .bt-q-opt[aria-label]')\", 'the model choice')\n"
  ],
  [
    "  if (process.platform === 'darwin') await checkComputerHelper(evaluate, until)\n",
    "  writeFileSync(seeded, JSON.stringify({ main, reply: '收到：packaged app check' }))\n  console.log('DSBOT_RC3_OLD_GUI_REPLY_SEEDED')\n"
  ],
  [
    "  checkAsarCopy(packedApp)\n  checkHostNode(packedApp)\n  checkSharp(packedApp)\n  checkOffice(packedApp)\n  checkPlaywright(packedApp)\n  if (process.platform === 'win32') checkComputerUse(packedApp)\n",
    "  checkHostNode(packedApp)\n"
  ],
  [
    "rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 })",
    "// The same isolated profile must survive seed and readback; the ephemeral runner owns its cleanup."
  ]
]
for (const [before, after] of substitutions) {
  if (harness.split(before).length !== 2) throw new Error('check-packed anchor mismatch')
  harness = harness.replace(before, after)
}
writeFileSync(output, harness, { flag: 'wx' })
