// A dropped fork test should stop validation instead of making the default globs greener.
import { readFile } from 'node:fs/promises'

const required = {
  'ds-bot/test/fork-plane-stdio.test.js': '',
  'ds-bot/test/fork-plane-mcp.test.js': 'the Plane custom MCP path can discover tools',
  'ds-bot/test/plane-client.test.js': 'a late Plane summary for the previous group',
  'ds-bot/test/plane-board-sync.test.js': 'Plane board lazily reads and changes cycles',
  'ds-bot/test/plane-dispatcher.live.test.js': 'managed dispatch checks native blockers',
  'app/test/composer-classic-parity.test.mjs': 'DesktopQueueDock scopes the presenter by conversation',
  'ds-bot/test/browser/fork-queue-layout.test.js': 'bottom queue stays above input',
  'app/test/chat.test.mjs': 'Transcript TurnRail uses committed DM messages',
  'app/test/turn-rail.test.mjs': 'the rail invokes navigation for a committed turn outside the currently mounted rows',
  'ds-bot/test/board-host/board-service.test.mjs': 'no private Bot is needed to block direct board path reads',
  'ds-bot/test/room-schedule-delivery.test.js': '',
  'ds-bot/test/memory-journal-rotation.test.js': '',
  'ds-bot/test/legacy-review-service.test.mjs': '',
  'ds-bot/test/remote-change-watch.test.mjs': 'commit relevant events and cursor atomically',
  'ds-bot/test/group-restart-replay.test.js': 'upgrade from v0.4.9 legacy ledger',
}

const missing = []
for (const [path, marker] of Object.entries(required)) {
  try {
    const source = await readFile(new URL(`../${path}`, import.meta.url), 'utf8')
    if (source.trim() === '' || (marker && !source.includes(`test('${marker}`))) missing.push(`${path}: missing required case`)
  } catch (error) {
    missing.push(`${path}: ${error.code ?? 'unreadable'}`)
  }
}

if (missing.length > 0) {
  console.error(missing.join('\n'))
  process.exitCode = 1
} else {
  console.log(`Found all ${Object.keys(required).length} fork regression anchors. Run their tests; presence is not a pass.`)
}
