import { fileURLToPath } from 'node:url'

// These entries are bundled from the sibling source in the app, not exported by the npm plugin.
export const desktopPlaneSources = {
  'ds-bot/desktop/plane-board': fileURLToPath(new URL('../ds-bot/src/client/plane-board-entry.js', import.meta.url)),
  'ds-bot/desktop/plane-session': fileURLToPath(new URL('../ds-bot/src/client/plane-session.js', import.meta.url)),
  'ds-bot/desktop/plane-session-state': fileURLToPath(new URL('../ds-bot/src/client/plane-session-state.js', import.meta.url)),
  'ds-bot/desktop/plane-settings': fileURLToPath(new URL('../ds-bot/src/client/plane-settings.js', import.meta.url)),
}
