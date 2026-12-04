import { createElement as planeElement, useEffect, useId, useRef, useState } from 'react'
import { dateLocale, t } from './i18n.js'
import { EmptyState } from './ui/controls.js'

const DAY_MS = 86_400_000
const PRIORITIES = { urgent: 'Urgent', high: 'High', medium: 'Medium', low: 'Low', none: 'None' }
const STATUS_GROUPS = { backlog: 'Backlog', unstarted: 'To do', started: 'In progress', completed: 'Completed', cancelled: 'Cancelled' }
const isoOfDay = day => new Date(day * DAY_MS).toISOString().slice(0, 10)
function todayDay() {
  const now = new Date()
  return Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()) / DAY_MS
}
const titleOf = item => item.title || item.identifier || t('Untitled')

function dayOfIso(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null
  const day = Date.parse(value + 'T00:00:00Z') / DAY_MS
  return Number.isInteger(day) && isoOfDay(day) === value ? day : null
}

function monthStart(day, offset = 0) {
  const date = new Date(day * DAY_MS)
  date.setUTCDate(1)
  date.setUTCMonth(date.getUTCMonth() + offset)
  return date.getTime() / DAY_MS
}

const weekStart = day => day - (new Date(day * DAY_MS).getUTCDay() + 6) % 7
const dateLabel = (day, options) => new Date(day * DAY_MS).toLocaleDateString(dateLocale(), { ...options, timeZone: 'UTC' })
const monthLabel = day => dateLabel(day, { month: 'long', year: 'numeric' })
const fullDate = day => dateLabel(day, { year: 'numeric', month: 'short', day: 'numeric' })
const dateRange = (start, end) => start === end ? fullDate(start) : `${fullDate(start)} – ${fullDate(end)}`

function schedulesOf(items) {
  const scheduled = []
  const unscheduled = []
  for (const item of items) {
    const start = dayOfIso(item.startDate)
    const end = dayOfIso(item.targetDate)
    if (start === null && end === null) {
      unscheduled.push(item)
    } else {
      scheduled.push({ item, start: Math.min(start ?? end, end ?? start), end: Math.max(start ?? end, end ?? start) })
    }
  }
  scheduled.sort((left, right) => left.start - right.start || left.end - right.end)
  return { scheduled, unscheduled }
}

const priorityOf = item => Object.hasOwn(PRIORITIES, item.priority) ? item.priority : 'none'
const groupLabel = group => t(Object.hasOwn(STATUS_GROUPS, group) ? STATUS_GROUPS[group] : 'Unknown')
const statusOf = (item, byId) => byId.get(item.stateId)?.name || groupLabel(item.statusGroup)

function ItemTitle({ item, onOpen }) {
  return planeElement('button', { type: 'button', className: 'bt-plane-work-link', onClick: () => onOpen(item) }, titleOf(item))
}

function itemMetadata(item, byId, includeStatus = true) {
  return [item.identifier, includeStatus && statusOf(item, byId), t(PRIORITIES[priorityOf(item)])].filter(Boolean).join(' · ')
}

function WorkList({ items, byId, onOpen }) {
  const titlePrefix = useId()
  return planeElement('ul', { className: 'bt-plane-work-list', 'aria-label': t('Work items') },
    items.map((item, index) => {
      const titleId = `${titlePrefix}-${index}`
      return planeElement('li', { key: item.id, className: 'bt-plane-work-list-item' },
        planeElement('div', null, planeElement('strong', { id: titleId }, titleOf(item)), planeElement('small', null, itemMetadata(item, byId))),
        planeElement('button', { type: 'button', className: 'bt-soft bt-soft-sm', 'aria-describedby': titleId, onClick: () => onOpen(item) }, t('Details')))
    }))
}

function WorkBoard({ items, states, byId, onOpen }) {
  const columns = new Map(states.map(state => [`state:${state.id}`, { label: state.name || groupLabel(state.group), items: [] }]))
  for (const item of items) {
    const key = byId.has(item.stateId) ? `state:${item.stateId}` : `group:${item.statusGroup ?? ''}`
    if (!columns.has(key)) columns.set(key, { label: groupLabel(item.statusGroup), items: [] })
    columns.get(key).items.push(item)
  }
  return planeElement('section', { className: 'bt-plane-work-kanban', 'aria-label': t('Board'), tabIndex: 0 },
    [...columns].map(([id, column]) => planeElement('section', { key: id, className: 'bt-plane-work-column', 'aria-label': column.label },
      planeElement('h4', null, column.label, planeElement('span', { className: 'bt-plane-work-count' }, column.items.length)),
      column.items.length === 0 ? planeElement('p', { className: 'bt-plane-work-muted' }, t('No work items.')) :
        column.items.map(item => planeElement('button', { key: item.id, type: 'button', className: 'bt-plane-work-card', onClick: () => onOpen(item) },
          planeElement('strong', null, titleOf(item)),
          planeElement('small', null, itemMetadata(item, byId, false)))))))
}

function WorkTable({ items, byId, onOpen }) {
  const tableDate = value => {
    const day = dayOfIso(value)
    return day === null ? '—' : planeElement('time', { dateTime: value }, fullDate(day))
  }
  return planeElement('div', { className: 'bt-plane-work-scroll', role: 'region', 'aria-label': t('Table'), tabIndex: 0 },
    planeElement('table', { className: 'bt-plane-work-table', 'aria-label': t('Work items') },
      planeElement('thead', null, planeElement('tr', null, ['Title', 'Status', 'Priority', 'Start', 'Due'].map(label =>
        planeElement('th', { key: label, scope: 'col' }, t(label))))),
      planeElement('tbody', null, items.map(item => planeElement('tr', { key: item.id },
        planeElement('td', null, planeElement(ItemTitle, { item, onOpen }), item.identifier ? planeElement('small', null, item.identifier) : null),
        planeElement('td', null, statusOf(item, byId)),
        planeElement('td', null, t(PRIORITIES[priorityOf(item)])),
        planeElement('td', null, tableDate(item.startDate)),
        planeElement('td', null, tableDate(item.targetDate)))))))
}

function Unscheduled({ items, onOpen }) {
  return items.length === 0 ? null : planeElement('section', { className: 'bt-plane-work-unscheduled', 'aria-label': t('Unscheduled') },
    planeElement('h4', null, t('Unscheduled'), planeElement('span', { className: 'bt-plane-work-count' }, items.length)),
    planeElement('div', null, items.map(item => planeElement(ItemTitle, { key: item.id, item, onOpen }))))
}

function DateNavigation({ previous, next, back, forward, today }) {
  return planeElement('div', { className: 'bt-plane-work-actions' },
    planeElement('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: back, 'aria-label': t(previous) }, '‹'),
    planeElement('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: today }, t('Today')),
    planeElement('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: forward, 'aria-label': t(next) }, '›'))
}

function ScheduleButton({ item, start, end, onOpen, style, className }) {
  const dates = dateRange(start, end)
  return planeElement('button', {
    type: 'button', className: `bt-plane-work-event ${className}`, 'data-priority': priorityOf(item), style,
    title: dates, 'aria-label': `${t('Open {title}', { title: titleOf(item) })} · ${dates}`, onClick: () => onOpen(item),
  }, titleOf(item))
}

function CalendarWeek({ week, month, today, scheduled, onOpen }) {
  const finish = week + 6
  const segments = scheduled.filter(entry => entry.start <= finish && entry.end >= week).map(entry => ({
    ...entry, first: Math.max(week, entry.start), last: Math.min(finish, entry.end),
  })).sort((left, right) => left.first - right.first || right.last - left.last)
  const ends = []
  const events = segments.map(({ item, start, end, first, last }) => {
    const free = ends.findIndex(value => value < first)
    const lane = free < 0 ? ends.length : free
    ends[lane] = last
    return planeElement(ScheduleButton, {
      key: item.id, item, start, end, onOpen,
      className: `bt-plane-work-calendar-event${first > start ? ' is-cut-start' : ''}${last < end ? ' is-cut-end' : ''}`,
      style: { gridColumn: `${first - week + 1} / span ${last - first + 1}`, gridRow: lane + 1 },
    })
  })
  return planeElement('div', { className: 'bt-plane-work-week', style: { minHeight: Math.max(66, 34 + 22 * ends.length) } },
    planeElement('div', { className: 'bt-plane-work-days' }, Array.from({ length: 7 }, (_, i) => {
      const day = week + i
      const iso = isoOfDay(day)
      return planeElement('div', { key: iso, className: `bt-plane-work-day${monthStart(day) !== month ? ' is-outside' : ''}` },
        planeElement('time', { dateTime: iso, 'aria-current': day === today ? 'date' : undefined, title: fullDate(day) }, iso.slice(-2).replace(/^0/, '')))
    })),
    planeElement('div', { className: 'bt-plane-work-calendar-events' }, events))
}

function WorkCalendar({ items, onOpen }) {
  const { scheduled, unscheduled } = schedulesOf(items)
  const today = todayDay()
  const [month, setMonth] = useState(() => monthStart(scheduled[0]?.start ?? today))
  const firstWeek = weekStart(month)
  const end = monthStart(month, 1)
  const scheduledCount = scheduled.filter(row => row.start < end && row.end >= month).length
  return planeElement('section', { className: 'bt-plane-work-calendar', 'aria-label': t('Calendar') },
    planeElement('div', { className: 'bt-plane-work-toolbar' },
      planeElement('div', { className: 'bt-plane-work-period' },
        planeElement('strong', { 'aria-live': 'polite' }, monthLabel(month)),
        planeElement('small', null, t('{count} scheduled', { count: scheduledCount }))),
      planeElement(DateNavigation, {
        previous: 'Previous month', next: 'Next month', back: () => setMonth(current => monthStart(current, -1)),
        forward: () => setMonth(current => monthStart(current, 1)), today: () => setMonth(monthStart(today)),
      })),
    planeElement('div', { className: 'bt-plane-work-scroll', role: 'group', 'aria-label': t('Calendar'), tabIndex: 0 },
      planeElement('div', { className: 'bt-plane-work-calendar-grid' },
        planeElement('div', { className: 'bt-plane-work-weekdays' }, Array.from({ length: 7 }, (_, i) =>
          planeElement('span', { key: i }, dateLabel(firstWeek + i, { weekday: 'short' })))),
        Array.from({ length: 6 }, (_, i) =>
          planeElement(CalendarWeek, { key: i, week: firstWeek + i * 7, month, today, scheduled, onOpen })))),
    scheduledCount === 0 ? planeElement(EmptyState, null, t('No scheduled work items.')) : null,
    planeElement(Unscheduled, { items: unscheduled, onOpen }))
}

const SCALES = {
  day: { label: 'Day', pages: 14, step: 1, width: 34 },
  week: { label: 'Week', pages: 8, step: 7, width: 12 },
  month: { label: 'Month', pages: 4, width: 5 },
}

function timelineWindow(anchor, zoom) {
  const scale = SCALES[zoom]
  if (zoom === 'month') {
    const start = monthStart(anchor)
    return {
      start, end: monthStart(start, scale.pages), back: monthStart(start, -scale.pages), width: scale.width,
      ticks: Array.from({ length: scale.pages }, (_, i) => monthStart(start, i)),
    }
  }
  const start = zoom === 'week' ? weekStart(anchor) : anchor
  const length = scale.pages * scale.step
  return {
    start, end: start + length, back: start - length, width: scale.width,
    ticks: Array.from({ length: scale.pages }, (_, i) => start + i * scale.step),
  }
}

function WorkTimeline({ items, onOpen }) {
  const { scheduled, unscheduled } = schedulesOf(items)
  const today = todayDay()
  const [anchor, setAnchor] = useState(() => scheduled[0]?.start ?? today)
  const [zoom, setZoom] = useState('week')
  const scroll = useRef(null)
  const { start, end, back, ticks, width } = timelineWindow(anchor, zoom)
  const visible = scheduled.filter(row => row.start < end && row.end >= start)
  const size = (end - start) * width
  const trackStyle = { backgroundSize: `${width}px 100%` }
  const leftOf = day => (day - start) * width
  useEffect(() => { if (scroll.current) scroll.current.scrollLeft = 0 }, [start, zoom])
  return planeElement('section', { className: 'bt-plane-work-timeline', 'aria-label': t('Timeline') },
    planeElement('div', { className: 'bt-plane-work-toolbar' },
      planeElement('strong', { 'aria-live': 'polite' }, dateRange(start, end - 1)),
      planeElement('div', { className: 'bt-plane-work-actions' },
        planeElement('div', { className: 'bt-plane-work-actions', role: 'group', 'aria-label': t('Timeline scale') },
          Object.entries(SCALES).map(([id, scale]) => planeElement('button', {
            key: id, type: 'button', className: 'bt-soft bt-soft-sm bt-plane-work-scale', 'aria-pressed': zoom === id,
            onClick: () => { setAnchor(start); setZoom(id) },
          }, t(scale.label)))),
        planeElement(DateNavigation, {
          previous: 'Previous period', next: 'Next period', back: () => setAnchor(back),
          forward: () => setAnchor(end), today: () => { if (scroll.current) scroll.current.scrollLeft = 0; setAnchor(today) },
        }))),
    visible.length === 0 ? planeElement(EmptyState, null, t('No scheduled work items.')) :
      planeElement('div', { ref: scroll, className: 'bt-plane-work-scroll', role: 'group', 'aria-label': t('Timeline'), tabIndex: 0 },
        planeElement('div', { className: 'bt-plane-work-timeline-chart', style: { gridTemplateColumns: `190px ${size}px` } },
          planeElement('div', { className: 'bt-plane-work-axis-title' }, t('Work item')),
          planeElement('div', { className: 'bt-plane-work-axis' },
            ticks.map((day, i) => planeElement('span', {
              key: day, style: { left: leftOf(day), width: leftOf(ticks[i + 1] ?? end) - leftOf(day) }, title: fullDate(day),
            }, zoom === 'day' ? dateLabel(day, { day: 'numeric' }) : zoom === 'week' ? dateLabel(day, { month: 'short', day: 'numeric' }) : monthLabel(day)))),
          visible.map(row => {
            const first = Math.max(start, row.start)
            const last = Math.min(end - 1, row.end)
            return planeElement('div', { key: row.item.id, className: 'bt-plane-work-timeline-row' },
              planeElement('div', { className: 'bt-plane-work-timeline-title' }, planeElement(ItemTitle, { item: row.item, onOpen }), planeElement('small', null, dateRange(row.start, row.end))),
              planeElement('div', { className: 'bt-plane-work-track', style: trackStyle },
                today >= start && today < end ? planeElement('span', { className: 'bt-plane-work-today-line', style: { left: leftOf(today) + width / 2 }, 'aria-hidden': true }) : null,
                planeElement(ScheduleButton, {
                  ...row, onOpen, className: 'bt-plane-work-timeline-event',
                  style: { left: leftOf(first), width: Math.max(12, leftOf(last + 1) - leftOf(first) - 1) },
                })))
          }))),
    planeElement(Unscheduled, { items: unscheduled, onOpen }))
}

export function PlaneWorkItems({ layout = 'list', items = [], states = [], onOpen }) {
  const byId = new Map(states.map(state => [state.id, state]))
  const views = { list: WorkList, board: WorkBoard, calendar: WorkCalendar, table: WorkTable, timeline: WorkTimeline }
  const view = Object.hasOwn(views, layout) ? views[layout] : WorkList
  if (items.length === 0 && (view === WorkList || view === WorkTable || (view === WorkBoard && states.length === 0))) {
    return planeElement(EmptyState, null, t('No matching items.'))
  }
  return planeElement('div', { className: 'bt-plane-work-layout' }, planeElement(view, { items, states, byId, onOpen }))
}
