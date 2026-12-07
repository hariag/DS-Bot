import { createElement as planeElement, useId, useRef, useState } from 'react'
import { dateLocale, t } from './i18n.js'
import { ChevronLeftIcon, ChevronRightIcon } from './icons.js'
import { Choice, EmptyState } from './ui/controls.js'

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
const workItemStatus = (item, byId) => byId.get(item.stateId)?.name || groupLabel(item.statusGroup)

function ItemTitle({ item, onOpen }) {
  return planeElement('button', { type: 'button', className: 'bt-plane-work-link', onClick: () => onOpen(item) }, titleOf(item))
}

export function workItemMetadata(item, byId, includeStatus = true) {
  return [item.identifier, includeStatus && workItemStatus(item, byId), t(PRIORITIES[priorityOf(item)])].filter(Boolean).join(' · ')
}

function WorkList({ items, byId, onOpen }) {
  return planeElement('ul', { className: 'bt-plane-work-list', 'aria-label': t('Work items') },
    items.map(item => planeElement(WorkListRow, { key: item.id, item, byId, onOpen })))
}

function WorkListRow({ item, byId, onOpen }) {
  const titleId = useId()
  return planeElement('li', { className: 'bt-plane-work-list-item' },
    planeElement('div', { className: 'bt-plane-work-list-copy' },
      planeElement('strong', { id: titleId }, titleOf(item)),
      planeElement('small', null, workItemMetadata(item, byId))),
    planeElement('button', { type: 'button', className: 'bt-soft bt-soft-sm bt-plane-work-action', 'aria-describedby': titleId, onClick: () => onOpen(item) }, t('Details')))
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
      planeElement('h4', { className: 'bt-plane-work-heading' },
        planeElement('span', null, column.label),
        planeElement('span', { className: 'bt-plane-work-count' }, column.items.length)),
      column.items.length === 0 ? planeElement('p', { className: 'bt-plane-work-muted' }, t('No work items.')) :
        column.items.map(item => planeElement('button', { key: item.id, type: 'button', className: 'bt-plane-work-card', onClick: () => onOpen(item) },
          planeElement('strong', null, titleOf(item)),
          planeElement('small', null, workItemMetadata(item, byId, false)))))))
}

function WorkTable({ items, byId, onOpen }) {
  const tableDate = value => {
    const day = dayOfIso(value)
    return day === null ? '—' : planeElement('time', { dateTime: value }, fullDate(day))
  }
  return planeElement('div', { className: 'bt-plane-work-scroll bt-plane-work-table-scroll', role: 'region', 'aria-label': t('Table'), tabIndex: 0 },
    planeElement('div', { className: 'bt-plane-work-table-surface' },
      planeElement('table', { className: 'bt-plane-work-table', 'aria-label': t('Work items') },
        planeElement('thead', null, planeElement('tr', null, ['Title', 'Status', 'Priority', 'Start', 'Due'].map(label =>
          planeElement('th', { key: label, scope: 'col' }, t(label))))),
        planeElement('tbody', null, items.map(item => planeElement('tr', { key: item.id },
          planeElement('td', null, planeElement(ItemTitle, { item, onOpen }), item.identifier ? planeElement('small', null, item.identifier) : null),
          planeElement('td', null, workItemStatus(item, byId)),
          planeElement('td', null, t(PRIORITIES[priorityOf(item)])),
          planeElement('td', null, tableDate(item.startDate)),
          planeElement('td', null, tableDate(item.targetDate))))))))
}

function Unscheduled({ items, onOpen }) {
  return items.length === 0 ? null : planeElement('section', { className: 'bt-plane-work-unscheduled', 'aria-label': t('Unscheduled') },
    planeElement('h4', { className: 'bt-plane-work-heading' },
      planeElement('span', null, t('Unscheduled')),
      planeElement('span', { className: 'bt-plane-work-count' }, items.length)),
    planeElement('ul', { className: 'bt-plane-work-unscheduled-items' },
      items.map(item => planeElement('li', { key: item.id }, planeElement(ItemTitle, { item, onOpen })))))
}

function DateNavigation({ previous, next, back, forward, today }) {
  const className = 'bt-soft bt-soft-sm bt-plane-work-action'
  return planeElement('div', { className: 'bt-plane-work-actions' },
    planeElement('button', { type: 'button', className, onClick: back }, planeElement(ChevronLeftIcon), t(previous)),
    planeElement('button', { type: 'button', className, onClick: today }, t('Today')),
    planeElement('button', { type: 'button', className, onClick: forward }, t(next), planeElement(ChevronRightIcon)))
}

function ScheduleButton({ item, start, end, onOpen, style, className }) {
  const dates = dateRange(start, end)
  return planeElement('button', {
    type: 'button', className: `bt-plane-work-event ${className}`, 'data-priority': priorityOf(item), style,
    'aria-label': `${t('Open {title}', { title: titleOf(item) })} · ${dates}`, onClick: () => onOpen(item),
  }, planeElement('span', { className: 'bt-plane-work-event-label' },
    planeElement('span', { className: 'bt-plane-work-event-copy' }, titleOf(item))))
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
      style: { '--bt-plane-day-column': first - week + 1, '--bt-plane-day-span': last - first + 1, '--bt-plane-event-lane': lane + 1 },
    })
  })
  return planeElement('div', { className: 'bt-plane-work-week' },
    planeElement('div', { className: 'bt-plane-work-days' }, Array.from({ length: 7 }, (_, i) => {
      const day = week + i
      const iso = isoOfDay(day)
      return planeElement('div', { key: iso, className: `bt-plane-work-day${monthStart(day) !== month ? ' is-outside' : ''}` },
        planeElement('time', { dateTime: iso, 'aria-label': fullDate(day), 'aria-current': day === today ? 'date' : undefined }, dateLabel(day, { day: 'numeric' })))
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
        planeElement('strong', { className: 'bt-plane-work-period-title', 'aria-live': 'polite' }, monthLabel(month)),
        planeElement('small', null, t('{count} scheduled', { count: scheduledCount }))),
      planeElement(DateNavigation, {
        previous: 'Previous month', next: 'Next month', back: () => setMonth(current => monthStart(current, -1)),
        forward: () => setMonth(current => monthStart(current, 1)), today: () => setMonth(monthStart(today)),
      })),
    planeElement('div', { className: 'bt-plane-work-calendar-grid' },
      planeElement('div', { className: 'bt-plane-work-weekdays' }, Array.from({ length: 7 }, (_, i) => {
        const day = firstWeek + i
        return planeElement('span', { key: day, className: 'bt-plane-work-weekday' }, dateLabel(day, { weekday: 'short' }))
      })),
      Array.from({ length: 6 }, (_, i) => {
        const week = firstWeek + i * 7
        return planeElement(CalendarWeek, { key: week, week, month, today, scheduled, onOpen })
      })),
    scheduledCount === 0 ? planeElement(EmptyState, null, t('No scheduled work items.')) : null,
    planeElement(Unscheduled, { items: unscheduled, onOpen }))
}

const SCALES = {
  day: { label: 'Day', pages: 14, step: 1 },
  week: { label: 'Week', pages: 8, step: 7 },
  month: { label: 'Month', pages: 4 },
}
const SCALE_OPTIONS = Object.entries(SCALES).map(([value, { label }]) => [value, label])

function timelineWindow(anchor, zoom) {
  const scale = SCALES[zoom]
  if (zoom === 'month') {
    const start = monthStart(anchor)
    return {
      start, end: monthStart(start, scale.pages), back: monthStart(start, -scale.pages),
      ticks: Array.from({ length: scale.pages }, (_, i) => monthStart(start, i)),
    }
  }
  const start = zoom === 'week' ? weekStart(anchor) : anchor
  const length = scale.pages * scale.step
  return {
    start, end: start + length, back: start - length,
    ticks: Array.from({ length: scale.pages }, (_, i) => start + i * scale.step),
  }
}

function WorkTimeline({ items, onOpen }) {
  const { scheduled, unscheduled } = schedulesOf(items)
  const today = todayDay()
  const [anchor, setAnchor] = useState(() => scheduled[0]?.start ?? today)
  const [zoom, setZoom] = useState('week')
  const scroll = useRef(null)
  const { start, end, back, ticks } = timelineWindow(anchor, zoom)
  const visible = scheduled.filter(row => row.start < end && row.end >= start)
  const moveTo = day => {
    if (scroll.current) scroll.current.scrollLeft = 0
    setAnchor(day)
  }
  return planeElement('section', { className: 'bt-plane-work-timeline', 'aria-label': t('Timeline') },
    planeElement('div', { className: 'bt-plane-work-toolbar' },
      planeElement('strong', { className: 'bt-plane-work-period-title', 'aria-live': 'polite' }, dateRange(start, end - 1)),
      planeElement('div', { className: 'bt-plane-work-actions' },
        planeElement(Choice, { className: 'bt-plane-work-scale', label: t('Timeline scale'), value: zoom, options: SCALE_OPTIONS,
          pick: value => { moveTo(anchor); setZoom(value) },
        }),
        planeElement(DateNavigation, {
          previous: 'Previous period', next: 'Next period', back: () => moveTo(back),
          forward: () => moveTo(end), today: () => moveTo(today),
        }))),
    visible.length === 0 ? planeElement(EmptyState, null, t('No scheduled work items.')) :
      planeElement('div', { ref: scroll, className: 'bt-plane-work-scroll', role: 'region', 'aria-label': t('Timeline'), tabIndex: 0 },
        planeElement('div', { className: 'bt-plane-work-timeline-chart', 'data-scale': zoom, style: { '--bt-plane-track-days': end - start } },
          planeElement('div', { className: 'bt-plane-work-axis-title' }, t('Work item')),
          planeElement('div', { className: 'bt-plane-work-axis' },
            ticks.map((day, i) => planeElement('time', {
              key: day, className: 'bt-plane-work-axis-tick', dateTime: isoOfDay(day), 'aria-label': fullDate(day),
              style: { '--bt-plane-tick-start': day - start, '--bt-plane-tick-days': (ticks[i + 1] ?? end) - day },
            }, zoom === 'day' ? dateLabel(day, { day: 'numeric' }) : zoom === 'week' ? dateLabel(day, { month: 'short', day: 'numeric' }) : monthLabel(day)))),
          visible.map(row => {
            const first = Math.max(start, row.start)
            const last = Math.min(end - 1, row.end)
            return planeElement('div', { key: row.item.id, className: 'bt-plane-work-timeline-row' },
              planeElement('div', { className: 'bt-plane-work-timeline-title' }, planeElement(ItemTitle, { item: row.item, onOpen }), planeElement('small', null, dateRange(row.start, row.end))),
              planeElement('div', { className: 'bt-plane-work-track' },
                today >= start && today < end ? planeElement('span', { className: 'bt-plane-work-today-line', style: { '--bt-plane-today-day': today - start + .5 }, 'aria-hidden': true }) : null,
                planeElement(ScheduleButton, {
                  ...row, onOpen, className: 'bt-plane-work-timeline-event',
                  style: { '--bt-plane-event-start': first - start, '--bt-plane-event-days': last - first + 1 },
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
