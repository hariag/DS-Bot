// A stale DOM copy keeps the marker without retaining the live React anchor.
export const boardPortalOwner = Symbol.for('ds-bot.task-board.owner')

export function pruneDetachedTaskBoardPortals(doc = globalThis.document) {
  for (const portal of doc?.querySelectorAll('[data-bt-board-portal]') ?? []) {
    if (!portal[boardPortalOwner]?.isConnected) portal.remove()
  }
}
