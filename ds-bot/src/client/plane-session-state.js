import { useEffect, useRef, useState } from 'react'
import { call } from './api.js'
import { t } from './i18n.js'

const settingsListeners = new Set()

export function planeSettingsChanged() {
  for (const notify of settingsListeners) notify()
}

export function subscribePlaneProjects(notify) {
  settingsListeners.add(notify)
  return () => settingsListeners.delete(notify)
}

export function usePlaneSessionState(sessionId, readOnly) {
  const [context, setContext] = useState(undefined)
  const [revision, refresh] = useState(0)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const reading = useRef(null)
  const writing = useRef(false)
  useEffect(() => {
    const notify = () => {
      reading.current?.abort()
      refresh(value => value + 1)
    }
    return subscribePlaneProjects(notify)
  }, [])
  useEffect(() => {
    const controller = new AbortController()
    reading.current = controller
    void call('plane-session-context', { sessionId }, controller.signal).then(
      result => { if (!controller.signal.aborted) setContext(result) },
      () => { if (!controller.signal.aborted) setContext(null) },
    )
    return () => controller.abort()
  }, [sessionId, revision])

  const choose = (projectId) => {
    if (writing.current || readOnly) return
    writing.current = true
    reading.current?.abort()
    setSaving(true)
    setError('')
    void call('plane-session-context', { sessionId, projectId: projectId || null }).then(
      result => { setContext(result); planeSettingsChanged() },
      () => setError(t('Could not change the Plane project. Try again.')),
    ).finally(() => { writing.current = false; setSaving(false) })
  }
  return { context, saving, error, choose }
}
