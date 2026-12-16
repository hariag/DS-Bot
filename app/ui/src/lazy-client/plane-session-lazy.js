// Read the conversation's scope with a lightweight controller. Only a
// configured or unavailable association needs the rich project controls.
import { createElement as h, Suspense } from 'react'
import { t } from '../../../../ds-bot/src/client/i18n.js'
import { usePlaneSessionState } from 'ds-bot/desktop/plane-session-state'
import { createChunkLoader, createRetryableLazy } from '../retryable-lazy.js'

const loadPicker = createChunkLoader(
  () => import('ds-bot/desktop/plane-session'),
  /\/plane-session(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)
const Picker = createRetryableLazy(loadPicker, mod => mod.PlaneSessionPickerView)

export function PlaneSessionPicker({ sessionId, ...props }) {
  return sessionId ? h(DesktopSessionPicker, { key: sessionId, sessionId, ...props }) : null
}

function DesktopSessionPicker({ sessionId, readOnly, openSettings, label }) {
  const state = usePlaneSessionState(sessionId, readOnly)
  const { context } = state
  if (!context?.projects?.length && !context?.unavailable && !openSettings) return null
  return h(Suspense, {
    fallback: h('span', { className: 'bt-plane-session', role: 'status' }, t('Loading…')),
  }, h(Picker, { state, readOnly, openSettings, label }))
}
