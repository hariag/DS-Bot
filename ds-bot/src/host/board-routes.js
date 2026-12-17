// Only the authenticated owner route reaches these handlers. Keep the public list
// explicit: the backing services also handle operations outside the channel.
function serviceRoutes(endpoints, call) {
  return Object.fromEntries(endpoints.map(endpoint => [
    endpoint, { handler: ({ body }) => call(endpoint, body) },
  ]))
}

export function boardRoutes(rt) {
  const routes = serviceRoutes([
    'board-project', 'board-project-bind', 'board-project-decide', 'board-list',
    'board-release-list', 'board-release-create', 'board-release-plan', 'board-release-configure-team',
    'board-release-update', 'board-release-assign', 'board-release-remove', 'board-release-queue',
    'board-release-start', 'board-release-cancel', 'board-release-gate', 'board-release-check', 'board-release-report',
    'board-proposal-list', 'board-proposal-decide', 'board-history', 'board-redo-preview', 'board-redo-confirm',
    'board-operation', 'board-command', 'board-held-decision', 'board-queued-delivery-decision',
    'board-operation-cancel', 'board-image',
  ], (endpoint, body) => rt.boardCall(endpoint, body))
  routes['board-upload'] = {
    handler: () => {
      throw Object.assign(new Error('Use the streaming image upload route.'), { code: 'bot/invalid' })
    },
  }
  return routes
}

export function legacyReviewRoutes(rt) {
  return serviceRoutes([
    'legacy-review-list', 'legacy-review-get', 'legacy-review-prepare', 'legacy-review-operation',
    'legacy-review-create', 'legacy-review-finding', 'legacy-review-decision',
  ], (endpoint, body) => rt.legacyReviewCall(endpoint, body))
}
