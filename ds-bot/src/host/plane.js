import { install as installSettings } from './plane-settings.js'
import { install as installSessionContext } from './plane-session-context.js'
import { install as installDispatcher } from './plane-dispatcher.js'
import { install as installBoard } from './plane-board.js'
import { PlaneBoardError } from './plane-board-client.js'

const boardReads = new Set(['plane-board-source', 'plane-board-view', 'plane-board-detail', 'plane-board-cycles'])
const boardEndpoints = new Set([...boardReads, 'plane-board-command'])
const endpoints = new Set(['plane-settings', 'plane-projects', 'plane-settings-save', 'plane-session-context', ...boardEndpoints])
const publicErrors = new Set(['bot/invalid', 'bot/refused', 'bot/not-found'])

export function install(rt) {
  installSettings(rt)
  installSessionContext(rt)
  installDispatcher(rt)
  installBoard(rt)

  rt.planeApi = {
    has: endpoint => endpoints.has(endpoint),
    async call(endpoint, body, { signal, readOnly, ok, fail }) {
      try {
        const read = endpoint === 'plane-settings' || boardReads.has(endpoint)
          || (endpoint === 'plane-session-context' && !Object.hasOwn(body, 'projectId'))
        if (!read && readOnly !== undefined) return fail(readOnly, 'bot/read-only')
        if (boardEndpoints.has(endpoint)) return ok(await rt.planeBoardEndpoint(endpoint, body, signal))
        switch (endpoint) {
          case 'plane-settings': return ok(rt.planeSettings.read())
          case 'plane-projects': return ok(await rt.planeSettings.discover(body, signal))
          case 'plane-settings-save': return ok(await rt.planeSettings.save(body))
          case 'plane-session-context': return ok(await rt.planeSessionContext(body))
        }
      } catch (error) {
        if (publicErrors.has(error?.code)) return fail(error.message, error.code)
        if (error instanceof PlaneBoardError) {
          if (boardReads.has(endpoint) && error.code === 'rate-limited') {
            rt.noteFailure?.({ source: 'api', text: `${endpoint}: Plane rate limited the request.`, code: 'plane/rate-limited' })
          }
          return fail(error.message, 'bot/refused', {
            planeCode: error.code, ...(error.retryAfter === undefined ? {} : { retryAfter: error.retryAfter }),
          })
        }
        rt.noteFailure?.({ source: 'api', text: `${endpoint}: Plane operation failed.`, code: 'bot/internal' })
        return fail('Plane operation failed.', 'bot/internal')
      }
    },
  }
}
