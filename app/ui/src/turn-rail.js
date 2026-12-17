import { createElement as h, useEffect, useMemo, useState } from 'react'
import { t } from '../../../ds-bot/src/client/i18n.js'
import { sessionEventMessageId } from '../../../ds-bot/src/client/message-jump.js'

export const TURN_RAIL_HIGHLIGHT_EVENT = 'ds-bot:turn-rail-highlight'

const identity = (session, message, role) => JSON.stringify([session, message, role])

/** Select navigable, committed model rows, not the subset mounted in the viewport. */
export function conversationTurnMarks(rows, sessionId, { group = false } = {}) {
  if (!Array.isArray(rows) || typeof sessionId !== 'string' || sessionId === '') return []
  const marks = new Map()
  for (const row of rows) {
    if (row?.kind !== 'user' && (!group || row?.kind !== 'post')) continue
    if (row.pendingSteering || row.pendingClaimed) continue
    const anchorSessionId = group ? (row.sessionId ?? sessionId) : sessionId
    const messageId = row.kind === 'user' ? sessionEventMessageId(row.seq) : row.messageId
    if (typeof anchorSessionId !== 'string' || anchorSessionId === '' || typeof messageId !== 'string' || messageId === '') continue
    const turn = Number.isInteger(row.turn) && row.turn >= 0 ? row.turn : undefined
    if (!group && turn === undefined) continue
    const role = row.kind === 'user' ? 'prompt' : 'response'
    const id = identity(anchorSessionId, messageId, role)
    const round = turn === undefined ? id : JSON.stringify([anchorSessionId, turn])
    const existing = marks.get(round)
    if (existing && (existing.role === 'prompt' || role !== 'prompt')) continue
    marks.set(round, { id, anchorSessionId, messageId, role, turn, group })
  }
  return [...marks.values()].map((mark, index) => ({ ...mark, label: mark.turn ?? index + 1 }))
}

export function turnMarkTarget(mark, sessionId, owner) {
  if (!mark?.messageId || !mark?.anchorSessionId || !sessionId) return null
  return {
    sessionId, anchorSessionId: mark.anchorSessionId, messageId: mark.messageId,
    role: mark.role, turn: mark.turn, group: mark.group, railOwner: owner,
  }
}

function anchorOf(node) {
  return identity(node.getAttribute('data-bt-message-session'), node.getAttribute('data-bt-message-id'), node.getAttribute('data-bt-message-role'))
}

export function TurnRail({ scroller, marks, jump }) {
  const [active, setActive] = useState(null)
  const [preview, setPreview] = useState(null)
  const byId = useMemo(() => new Map(marks.map(mark => [mark.id, mark])), [marks])
  useEffect(() => {
    const element = scroller.current
    if (!element || typeof element.querySelectorAll !== 'function' || typeof element.getBoundingClientRect !== 'function' || marks.length < 2) return undefined
    let frame
    const update = () => {
      frame = undefined
      const top = element.getBoundingClientRect().top + 96
      const highlighted = element.querySelector?.('[data-bt-message-id].bt-message-jump')
      const pinned = highlighted && anchorOf(highlighted)
      if (pinned && byId.has(pinned)) { setActive(pinned); return }
      let nearby = null
      for (const row of element.querySelectorAll('[data-bt-message-id]')) {
        const id = anchorOf(row)
        if (!byId.has(id) || typeof row.getBoundingClientRect !== 'function') continue
        const below = row.getBoundingClientRect().top > top
        if (below && nearby !== null) break
        nearby = id
        if (below) break
      }
      setActive(current => nearby ?? (byId.has(current) ? current : null))
    }
    const schedule = () => {
      if (frame !== undefined) return
      if (typeof requestAnimationFrame === 'function') frame = requestAnimationFrame(update)
      else update()
    }
    schedule()
    element.addEventListener('scroll', schedule, { passive: true })
    element.addEventListener(TURN_RAIL_HIGHLIGHT_EVENT, schedule)
    const flow = element.querySelector?.('[data-bt-flow]')
    const size = flow && typeof ResizeObserver === 'function' ? new ResizeObserver(schedule) : null
    size?.observe(flow)
    return () => {
      element.removeEventListener('scroll', schedule)
      element.removeEventListener(TURN_RAIL_HIGHLIGHT_EVENT, schedule)
      size?.disconnect()
      if (frame !== undefined) cancelAnimationFrame(frame)
    }
  }, [scroller, byId, marks.length])

  if (marks.length < 2) return null
  const showPreview = mark => {
    // Preview rendered text only: never duplicate unmounted raw content or reveal a hidden secret.
    const rows = scroller.current?.querySelectorAll?.('[data-bt-message-id]') ?? []
    let text = ''
    for (const row of rows) {
      if (anchorOf(row) !== mark.id) continue
      const source = row.querySelector?.('[data-text-interaction-source]')
      text = String(source?.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 160)
      break
    }
    setPreview({ id: mark.id, text })
  }
  const shown = preview && byId.get(preview.id)
  return h('nav', { className: 'dsb-turn-rail', 'aria-label': t('Turn navigation') },
    h('div', { className: 'dsb-turn-rail-marks' }, marks.map(mark => h('button', {
      key: mark.id, type: 'button', className: 'dsb-turn-mark', 'data-turn': mark.label,
      'aria-label': t('Jump to turn {turn}', { turn: mark.label }),
      'aria-current': active === mark.id ? 'true' : undefined,
      onMouseEnter: () => showPreview(mark),
      onMouseLeave: () => setPreview(current => current?.id === mark.id ? null : current),
      onFocus: () => showPreview(mark),
      onBlur: () => setPreview(null),
      onClick: () => jump(mark),
    }))),
    shown ? h('div', { className: 'dsb-turn-preview', role: 'tooltip' },
      h('strong', null, preview.text || t('Turn {turn}', { turn: shown.label }))) : null)
}
