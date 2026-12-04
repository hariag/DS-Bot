// The roster request can overlap locale loading. The mounted chat opens its own
// session follow once it knows which conversation to display.
import { call } from '../../../ds-bot/src/client/api.js'

let pendingState = null

export function startInitialStatePrefetch(locale) {
  if (pendingState !== null) return pendingState.promise
  const lang = locale || 'en'
  const promise = call('state', { since: -1, models: '', locale: lang, avatars: 'ref' })
  void promise.catch(() => {})
  pendingState = { locale: lang, promise }
  return promise
}

export function consumeInitialStatePrefetch(locale) {
  const entry = pendingState
  pendingState = null
  return entry?.locale === (locale || 'en') ? entry.promise : null
}
