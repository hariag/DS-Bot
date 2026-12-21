import { createElement as h, Fragment, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { maskSecrets } from '../shared/secret-mask.js'
import { isImeComposing } from './enter-key.js'
import { inboxGroups, keepInboxPageOnRetry, stampInboxGroups } from './inbox-groups.js'
import { t } from './i18n.js'
import { ArrowUpIcon, CheckIcon, ChevronDownIcon, ChevronUpIcon, CloseIcon, PaperclipIcon, PencilIcon, QueueIcon, TrashIcon } from './icons.js'
import { useEscape } from './overlay-hooks.js'

// The queue dock above the composer, drawn by DS Bot in place of the shell's own
// (same slot, same id 'queue'). The session inbox also queues the team's mail —
// requests, replies and reports a delivery sends with agent.followup arrive as
// kind 'bot' — but they are the Bot's incoming messages, not drafts of the user.
// The shell's dock draws every queued row as the user's own: a relay looked
// typed, and one tap on its edit, delete or steer controls rewrote or dropped a
// team's exchange (#663). Bot deliveries are displayed separately as read-only
// items, while only the user's own queued sends have actions.

// Kinds carrying the user's own queued sends: composer submissions, scheduled
// sends and an answer filed through a question card.
export const OWN_QUEUE_KINDS = new Set(['user', 'schedule', 'user-question-reply'])

const EMPTY_QUEUE = []
const QUEUE_TEXT_FACTS = { collapseWhitespace: true, trimWhitespace: true }

export const queueRowText = (content) => (Array.isArray(content)
  ? content.filter(block => block?.type === 'text' && typeof block.text === 'string').map(block => block.text).join('')
  : '')

const textOf = content => (Array.isArray(content) && content.length > 0 && content.every(block => block?.type === 'text')
  ? content.map(block => block.text).join('')
  : null)

// Durable references carried by one queued row. Inbox projections are wire data,
// so a block without a reference is skipped rather than trusted.
function queueAttachments(content) {
  const attachments = []
  for (const block of Array.isArray(content) ? content : []) {
    if (block?.type === 'image' || block?.type === 'file') {
      if (block.attachment !== undefined) attachments.push({ type: block.type, attachment: block.attachment })
    }
  }
  return attachments
}

const fileSizeText = (bytes) => typeof bytes !== 'number' || !Number.isFinite(bytes) ? ''
  : bytes < 1024 ? `${bytes} B`
    : bytes < 1048576 ? `${(bytes / 1024).toFixed(1)} KB`
      : `${(bytes / 1048576).toFixed(1)} MB`

function WithdrawIcon() {
  return h('svg', { width: 15, height: 15, viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
    h('path', { d: 'M7.5 6.5L4 10l3.5 3.5' }),
    h('path', { d: 'M4.5 10h7a4 4 0 0 1 0 8H9' }))
}

function QueueFile({ attachment, label }) {
  const size = fileSizeText(attachment.bytes)
  return h('span', { className: 'bt-queue-file', 'aria-label': label, title: attachment.name },
    h('span', { className: 'bt-queue-fileicon', 'aria-hidden': true }, h(PaperclipIcon)),
    h('span', { className: 'bt-queue-filename' }, attachment.name),
    size !== '' ? h('span', { className: 'bt-queue-filesize' }, size) : null)
}

// One durable queued image as a fixed-size thumbnail; a load failure keeps the
// empty placeholder.
function QueueThumb({ attachment, loadImage, label }) {
  const [url, setUrl] = useState(null)
  useEffect(() => {
    if (typeof loadImage !== 'function') return undefined
    let alive = true
    Promise.resolve(loadImage(attachment)).then((resolved) => { if (alive && resolved) setUrl(resolved) }, () => {})
    return () => { alive = false }
  }, [attachment, loadImage])
  return url === null
    ? h('span', { className: 'bt-queue-thumb', 'aria-hidden': true })
    : h('img', { className: 'bt-queue-thumb', src: url, alt: label })
}

// The row's content in the plain-text preview the dock draws; the user-text
// factory renders it when the shell provides one.
function Preview({ text, renderFactorySlot }) {
  const rendered = renderFactorySlot?.('conversation.user.text', { text, facts: QUEUE_TEXT_FACTS, interactive: false, ellipsis: true })
  return h('span', { className: 'bt-queue-preview', title: rendered ? undefined : (maskSecrets(text) || undefined) }, rendered ?? maskSecrets(text))
}

function EditField({ text, onChange, onSave, onCancel }) {
  const field = useRef(null)
  useEscape(onCancel, true, { priority: 20 })
  useEffect(() => {
    const node = field.current
    if (node === null) return
    node.focus()
    node.style.height = 'auto'
    node.style.height = `${node.scrollHeight}px`
  }, [text])
  return h('textarea', {
    ref: field,
    className: 'bt-queue-edit',
    value: text,
    rows: 1,
    'aria-label': t('Edit queued message'),
    onChange: event => onChange(event.target.value),
    onKeyDown: (event) => {
      if (isImeComposing(event)) return
      if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); onSave() }
    },
  })
}

function RowButton({ label, title, disabled, onClick, children }) {
  return h('button', { type: 'button', className: 'bt-queue-action', 'aria-label': label, title: title ?? label, disabled, onClick }, children)
}

// Host snapshots and the DSH projection are independent reads. Preserve every
// identifiable row, but never turn a changing or unidentifiable snapshot into
// an exact count. Same-part rows match by message ID; different parts by exchange ID.
export function combineRoomPosts(projection, host, sessionId, available) {
  const observed = projection.map(({ row }) => ({ sessionId, messageId: typeof row.id === 'string' && row.id !== '' ? row.id : undefined, exchangeId: typeof row.source?.exchangeId === 'string' && row.source.exchangeId !== '' ? row.source.exchangeId : undefined, row }))
  const hostRows = host?.rows ?? []
  const hostCurrent = hostRows.filter(item => item.sessionId === sessionId)
  const projIds = new Set(observed.map(item => item.messageId).filter(Boolean))
  const hostIds = new Set(hostCurrent.map(item => item.messageId).filter(Boolean))
  let uncertain = !available || host?.unavailable !== false || observed.some(item => !item.messageId) || hostCurrent.some(item => !item.messageId)
  if (projIds.size !== hostIds.size || [...projIds].some(id => !hostIds.has(id))) uncertain = true
  const rows = []
  const identities = new Map()
  const byMessage = new Map()
  // Earliest two distinct Sessions for each exchange suffice to find the
  // earliest match that is not in the incoming Session.
  const byExchange = new Map()
  for (const item of [...observed, ...hostRows]) {
    if (!item.messageId) uncertain = true
    else {
      const key = JSON.stringify([item.sessionId, item.messageId])
      if (identities.has(key) && identities.get(key) !== item.exchangeId) uncertain = true
      else identities.set(key, item.exchangeId)
    }
    const messageKey = item.messageId ? JSON.stringify([item.sessionId, item.messageId]) : undefined
    const ownIndex = messageKey === undefined ? undefined : byMessage.get(messageKey)
    const exchange = item.exchangeId ? byExchange.get(item.exchangeId) : undefined
    const otherIndex = exchange === undefined ? undefined : exchange.first.sessionId === item.sessionId ? exchange.second?.index : exchange.first.index
    // Both indexes refer to retained rows. The smaller index matches the old
    // first-match semantics if both a same-part and a cross-part match exist.
    const sameIndex = ownIndex === undefined ? otherIndex : otherIndex === undefined ? ownIndex : Math.min(ownIndex, otherIndex)
    if (sameIndex !== undefined) continue
    const index = rows.push(item) - 1
    if (messageKey !== undefined) byMessage.set(messageKey, index)
    if (item.exchangeId) {
      const entry = { index, sessionId: item.sessionId }
      if (exchange === undefined) byExchange.set(item.exchangeId, { first: entry })
      else if (exchange.first.sessionId !== item.sessionId && exchange.second === undefined) exchange.second = entry
    }
  }
  const sessions = new Set(rows.map(item => item.sessionId))
  if (sessions.size > 1 && rows.some(item => !item.exchangeId)) uncertain = true
  return { rows, uncertain }
}

const sourceStatusLabel = {
  missing: 'Session not found',
  migration: 'Session needs migration',
  unavailable: 'Could not read this inbox',
  ambiguous: 'Session identity could not be confirmed',
}

function liveMessage({ row, placement }, sessionId) {
  return {
    id: row.id, messageId: row.id, sessionId, exchangeId: row.source?.exchangeId, placement,
    senderName: row.source?.senderName, content: row.content,
  }
}

function InboxMessage({ item, loadImage }) {
  // Only expanded rows need to build text previews and attachment lists.
  const text = item.content ? item.content.filter(block => block.type === 'text').map(block => block.text).join('\n') : item.text
  const files = item.content ? queueAttachments(item.content) : EMPTY_QUEUE
  const placement = item.placement === 'next-step' ? t('Next step') : item.placement === 'next-turn' ? t('Next turn') : ''
  return h('div', {className:'bt-bot-queue-row', 'data-bot-queue-row':'', 'data-bot-queue-placement':item.placement},
    h('div', {className:'bt-bot-queue-meta'},
      h('span', {className:'bt-bot-queue-sender'}, item.senderName || t('Bot')),
      (placement || item.earlier) && h('span', {className:'bt-bot-queue-placement'}, placement || t('Earlier conversation'))),
    files.length > 0 ? h('span', {className:'bt-queue-attachments bt-bot-queue-attachments'},
      files.map(({type, attachment}, index) => type === 'image'
        ? h(QueueThumb, {key:index, attachment, loadImage, label:t('Queued image')})
        : h(QueueFile, {key:index, attachment, label:t('Queued file {name}', {name:attachment.name})})))
      : item.attachments > 0 && h('div', null, t('Attachments: {n}', {n:item.attachments})),
    text && h('div', {className:'bt-bot-queue-text'}, text))
}

function InboxSection({ group, loadImage, roomPendingTitle }) {
  const { name, rows, sources, partial } = group
  const emptyHistory = sources.filter(source => source.earlier && source.status === 'ready' && source.sampledCount === 0).length
  const lastRead = sources.reduce((latest, source) => Math.max(latest, source.readAt || 0), 0)
  return h('section', {className:'bt-inbox-section', 'data-bot-inbox-group':group.key},
    h('h3', {className:'bt-inbox-group-heading'},
      h('span', null, name),
      h('span', {className:'bt-inbox-group-count'}, t(partial ? '{n} seen' : '{n} queued', {n:rows.length}))),
    lastRead > 0 && h('time', {dateTime:new Date(lastRead).toISOString()}, t('Bot inbox snapshot at {time}', {time:new Date(lastRead).toLocaleString()})),
    roomPendingTitle && h('div', null, roomPendingTitle, h('div', null, t('Counts exclude items in transfer and may include control events.'))),
    sources.filter(source => !source.earlier || source.status !== 'ready' || source.sampledCount > 0).map(source =>
      h('div', {key:source.sessionId, className:'bt-inbox-source', title:source.sessionId},
        source.earlier ? t('Earlier conversation') : t('Current conversation'),
        source.earlier && h('code', null, source.sessionId.slice(-8)),
        Number.isFinite(source.endedAt) && h('time', {dateTime:new Date(source.endedAt).toISOString()}, t('Ended {time}', {time:new Date(source.endedAt).toLocaleString()})),
        source.sampledCount === 0 && source.status === 'ready' && h('span', null, t('No Bot messages at the time of this read')),
        source.status !== 'ready' && h('span', null, t(sourceStatusLabel[source.status] ?? 'Could not read this inbox')),
        Number.isFinite(source.rowsReadAt) && h('time', {dateTime:new Date(source.rowsReadAt).toISOString()},
          t('Last successful read: {time}', {time:new Date(source.rowsReadAt).toLocaleString()})))),
    emptyHistory > 0 && h('div', null, t('Earlier inboxes sampled without Bot messages: {n}', {n:emptyHistory})),
    rows.map((item, index) => h(InboxMessage, {key:JSON.stringify([item.sessionId, item.messageId ?? item.id, index]), item, loadImage})))
}

function InboxInspection({ read, getLiveGroups, loadImage, roomPendingTitle }) {
  const [open, setOpen] = useState(false)
  const [pages, setPages] = useState([])
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState(null)
  const committedGroups = useRef(EMPTY_QUEUE)
  const liveGroups = useMemo(() => stampInboxGroups(getLiveGroups(), committedGroups.current), [getLiveGroups])
  useLayoutEffect(() => { committedGroups.current = liveGroups }, [liveGroups])
  const pending = useRef(null)
  const panelId = useId()
  // The parent keys this component by Session. Abort a departing Session's read
  // and ignore late responses even when the transport does not honor cancellation.
  useEffect(() => () => pending.current?.abort(), [])
  async function load(cursor, replaceFrom = null) {
    if (pending.current) return
    const request = new AbortController()
    pending.current = request
    setBusy(true)
    setFailure(null)
    try {
      const page = await read(cursor, request.signal)
      if (!request.signal.aborted) setPages(prior => {
        const sample = {page, cursor, liveGroups}
        if (replaceFrom === null) return cursor ? [...prior, sample] : [sample]
        const original = prior[replaceFrom].page
        const sameRange = page.nextCursor === original.nextCursor && page.total === original.total
        const updated = {page:keepInboxPageOnRetry(original, page), cursor, liveGroups}
        return [...prior.slice(0, replaceFrom), updated, ...(sameRange ? prior.slice(replaceFrom + 1) : [])]
      })
    } catch (error) {
      if (!request.signal.aborted) setFailure({cursor, replaceFrom, restart:error?.code === 'bot/invalid'})
    } finally {
      if (pending.current === request) {
        pending.current = null
        if (!request.signal.aborted) setBusy(false)
      }
    }
  }
  function toggle() {
    if (!open && read) void load(undefined, pages.length ? 0 : null)
    if (open) setFailure(null)
    if (open && pending.current) {
      pending.current.abort()
      pending.current = null
      setBusy(false)
    }
    setOpen(!open)
  }
  const last = pages.at(-1)?.page
  const sourcesRead = pages.reduce((count, sample) => count + sample.page.sources.length, 0)
  const groups = useMemo(() => inboxGroups(liveGroups, pages), [liveGroups, pages])
  const total = groups.reduce((sum, group) => sum + group.rows.length, 0)
  return h('div', {className:'bt-queue-panel bt-inbox-inspection', 'data-inbox-inspection':''},
    h('button', {type:'button', className:'bt-queue-head', 'aria-controls':panelId, 'aria-expanded':open, onClick:toggle},
      h('span', {className:'bt-queue-lead', 'aria-hidden':true}, h(QueueIcon)),
      h('span', {className:'bt-queue-count'}, t('Bot inbox ({n})', {n:total})),
      h('span', {className:'bt-queue-chev', 'aria-hidden':true}, open ? h(ChevronDownIcon) : h(ChevronUpIcon))),
    open && h('div', {id:panelId, className:'bt-inbox-inspection-body', 'data-bot-queue-list':''},
      groups.map(group => h(InboxSection, {key:group.key, group, loadImage, roomPendingTitle})),
      last && h('div', {className:'bt-inbox-sample-count'}, t('Checked {read} of {total} inboxes', {read:sourcesRead, total:last.total})),
      pages.map(({page, cursor}, i) => page.sources.some(source => source.status !== 'ready') && h('div', {key:i, className:'bt-inbox-snapshot'},
        h('time', {dateTime:new Date(page.readAt).toISOString()}, t('Bot inbox snapshot at {time}', {time:new Date(page.readAt).toLocaleString()})),
        h('button', {className:'bt-inbox-retry', type:'button', disabled:busy, onClick:() => load(cursor, i)}, t('Retry this page')))),
      busy && h('div', {role:'status'}, t('Reading inboxes…')),
      failure && h('div', {role:'status'}, t(failure.restart ? 'Inbox scope changed. Start a new read.' : 'Inbox read failed. You can retry.')),
      h('div', {className:'bt-inbox-inspect-actions'},
        failure && h('button', {type:'button', disabled:busy, onClick:() => failure.restart ? load() : load(failure.cursor, failure.replaceFrom)}, t(failure.restart ? 'Read from the start' : 'Retry this read')),
        !failure && last?.nextCursor && h('button', {type:'button', disabled:busy, onClick:() => load(last.nextCursor)}, t('Read next inboxes')),
        last && !failure && h('button', {type:'button', disabled:busy, onClick:() => load()}, t('Refresh inbox snapshots')))))
}

// Shared queue-dock presenter used by both the DSH plugin QueueDock and the desktop
// app's DesktopQueueDock so defaults, labels, keyboard handling, and row states stay aligned.
export function QueueDockPresenter({
  queue,
  pendingQueue = EMPTY_QUEUE,
  running = false,
  canSendIdle = true,
  queueMutable = true,
  updateQueue,
  loadImage,
  renderFactorySlot,
  actions,
  onWithdraw = null,
  className = 'bt-queue-dock',
  actionsClassName = 'bt-queue-actions',
}) {
  const rowCount = queue.length + pendingQueue.length
  const [editing, setEditing] = useState(null)
  const [busy, setBusy] = useState(null)
  const [collapsed, setCollapsed] = useState(true)
  const listId = useId()
  useEffect(() => {
    if (rowCount === 0 && !collapsed) setCollapsed(true)
    if (editing !== null && (!queueMutable || !queue.some(row => row.id === editing.id))) setEditing(null)
  }, [collapsed, editing, queue, queueMutable, rowCount])
  const interactionActive = queueMutable && (editing !== null || busy !== null)
  const expanded = !collapsed || interactionActive
  const listVisible = rowCount === 1 || expanded
  const applyAction = async (itemId, action, failure) => {
    setBusy(itemId)
    try {
      const result = await updateQueue(itemId, action)
      // A row the Agent already claimed converges by itself — it left the queue,
      // or goes with the next turn either way. For explicit idle sends (`kind: 'send'`),
      // surface `steer-unavailable` (e.g., blocked by a part switch or hidden work) so
      // the click never silently does nothing.
      if (result && result.ok === false) {
        const silent = result.error?.code === 'session/queue-item-not-found'
          || (action?.kind !== 'send' && result.error?.code === 'session/steer-unavailable')
        if (!silent) {
          actions?.reportError?.(new Error(failure), 'queue')
        }
        return { settled: silent, accepted: false }
      }
      return { settled: true, accepted: result?.accepted !== false }
    } catch {
      actions?.reportError?.(new Error(failure), 'queue')
      return { settled: false, accepted: false }
    } finally {
      setBusy(current => current === itemId ? null : current)
    }
  }
  const withdrawRow = async (row) => {
    const text = queueRowText(row.content)
    const outcome = await applyAction(row.id, { kind: 'remove' }, t('Couldn’t delete the queued message — it may have started already.'))
    if (outcome.accepted && text !== '') onWithdraw?.(text)
  }
  const saveEdit = async () => {
    if (editing === null || editing.text.trim() === '') return
    const outcome = await applyAction(editing.id, { kind: 'edit', content: [{ type: 'text', text: editing.text }] }, t('Couldn’t edit the queued message — it may have started already.'))
    if (outcome.settled) setEditing(null)
  }
  return h('div', { className, 'data-queue-dock': '' },
    h('div', { className: 'bt-queue-panel' },
      rowCount > 1 && h('button', { type: 'button', className: 'bt-queue-head', 'aria-controls': listId, 'aria-expanded': expanded, disabled: interactionActive, onClick: () => setCollapsed(value => !value) },
        h('span', { className: 'bt-queue-lead', 'aria-hidden': true }, h(QueueIcon)),
        h('span', { className: 'bt-queue-count' }, t('{n} queued messages', { n: rowCount })),
        !listVisible && pendingQueue.length > 0 && h('span', { className: 'bt-queue-status', role: 'status' }, t('Sending…')),
        h('span', { className: 'bt-queue-chev', 'aria-hidden': true }, expanded ? h(ChevronDownIcon) : h(ChevronUpIcon))),
      h('ul', { id: listId, className: 'bt-queue-list', hidden: !listVisible },
        listVisible && queue.map((row) => {
          const attachments = queueAttachments(row.content)
          const text = textOf(row.content)
          const plain = queueRowText(row.content)
          const canWithdraw = plain.trim() !== '' && attachments.length === 0
          return h('li', { key: row.id, className: 'bt-queue-row', 'data-queue-id': row.id },
            rowCount === 1 && h('span', { className: 'bt-queue-lead', 'aria-hidden': true }, h(QueueIcon)),
            editing?.id === row.id
              ? h(EditField, { text: editing.text, onChange: next => setEditing({ id: row.id, text: next }), onSave: saveEdit, onCancel: () => setEditing(null) })
              : h(Fragment, null,
                attachments.length > 0 && h('span', { className: 'bt-queue-attachments' },
                  attachments.map((item, index) => item.type === 'image'
                    ? h(QueueThumb, { key: `${item.attachment.attachmentId ?? index}:${index}`, attachment: item.attachment, loadImage, label: t('Queued image') })
                    : h(QueueFile, { key: `${item.attachment.attachmentId ?? item.attachment.name}:${item.attachment.name}:${index}`, attachment: item.attachment, label: t('Queued file {name}', { name: item.attachment.name }) }))),
                h(Preview, { text: plain, renderFactorySlot })),
            queueMutable && h('div', { className: actionsClassName },
              editing?.id === row.id
                ? h(Fragment, null,
                  h(RowButton, { label: t('Save queued message'), disabled: busy !== null || editing.text.trim() === '', onClick: saveEdit }, h(CheckIcon)),
                  h(RowButton, { label: t('Cancel editing'), disabled: busy !== null, onClick: () => setEditing(null) }, h(CloseIcon)))
                : h(Fragment, null,
                  typeof onWithdraw === 'function' && h(RowButton, { label: t('Withdraw to input'), title: canWithdraw ? t('Withdraw to input') : t('Contains non-text content'), disabled: busy !== null || !canWithdraw, onClick: () => { void withdrawRow(row) } }, h(WithdrawIcon)),
                  h(RowButton, { label: t('Edit queued message'), title: text === null ? t('Contains non-text content, so editing is not supported yet') : undefined, disabled: busy !== null || text === null, onClick: () => { if (text !== null) setEditing({ id: row.id, text }) } }, h(PencilIcon)),
                  h(RowButton, { label: t('Delete queued message'), disabled: busy !== null, onClick: () => { void applyAction(row.id, { kind: 'remove' }, t('Couldn’t delete the queued message — it may have started already.')) } }, h(TrashIcon)),
                  h(RowButton, {
                    label: running || !canSendIdle ? t('Steer queued message') : t('Send queued message'),
                    title: running || canSendIdle ? undefined : t('Only while a turn is running'),
                    disabled: busy !== null || (!running && !canSendIdle),
                    onClick: () => {
                      void applyAction(
                        row.id,
                        { kind: running ? 'steer' : 'send' },
                        running ? t('Couldn’t steer the queued message. Try again.') : t('Couldn’t send the queued message. Try again.'),
                      )
                    },
                  }, h(ArrowUpIcon)))))
        }),
        listVisible && pendingQueue.map(submission => h('li', { key: submission.requestId, className: 'bt-queue-row bt-queue-pending' },
          rowCount === 1 && h('span', { className: 'bt-queue-lead', 'aria-hidden': true }, h(QueueIcon)),
          submission.attachments.length > 0 && h('span', { className: 'bt-queue-attachments' },
            submission.attachments.map((attachment, index) => attachment.type === 'image'
              ? h('img', { key: `${attachment.value.previewUrl}:${index}`, className: 'bt-queue-thumb', src: attachment.value.previewUrl, alt: t('Queued image') })
              : h(QueueFile, { key: `${attachment.value.attachmentId ?? attachment.value.name}:${attachment.value.name}:${index}`, attachment: attachment.value, label: t('Queued file {name}', { name: attachment.value.name }) }))),
          h(Preview, { text: submission.text, renderFactorySlot }),
          h('span', { className: 'bt-queue-status', role: 'status' }, t('Sending…')),
          queueMutable && h('div', { className: actionsClassName },
            typeof onWithdraw === 'function' && h(RowButton, { label: t('Withdraw to input'), title: t('Sending…'), disabled: true }, h(WithdrawIcon)),
            h(RowButton, { label: t('Edit queued message'), title: t('Sending…'), disabled: true }, h(PencilIcon)),
            h(RowButton, { label: t('Delete queued message'), title: t('Sending…'), disabled: true }, h(TrashIcon)),
            h(RowButton, { label: running || !canSendIdle ? t('Steer queued message') : t('Send queued message'), title: t('Sending…'), disabled: true }, h(ArrowUpIcon))))))))
}

// One item renders directly; several default to a collapsible count header; an
// empty queue renders nothing. Rows still in flight show a sending state with
// disabled actions until their queue rows arrive.
export function QueueDock({ sessionId, useSession, useProjection, useRoster, useWork, updateQueue, inspectQueue, loadImage, renderFactorySlot, actions, canSendIdle }) {
  const inbox = useProjection?.('inbox')
  const botId = useRoster?.(roster => roster.byId?.[sessionId]?.id) ?? null
  const primarySession = useRoster?.(roster => roster.byId?.[sessionId]?.sessionId) ?? sessionId
  const roomId = useRoster?.(roster => roster.roomsById?.[sessionId]?.id) ?? null
  const isRoom = roomId !== null
  const roomStateJson = useWork?.(work => JSON.stringify({ posts: work.roomPostQueues?.[roomId] ?? { rows: [], unavailable: true }, pending: work.roomPending?.[roomId] ?? { relay: 0, next: 0 } })) ?? '{}'
  const roomState = useMemo(() => JSON.parse(roomStateJson), [roomStateJson])
  const groupQueueJson = useWork?.(work => JSON.stringify(work.groupQueues?.[botId] ?? [])) ?? '[]'
  const groupQueue = useMemo(() => JSON.parse(groupQueueJson), [groupQueueJson])
  const earlierPrivateJson = useWork?.(work => JSON.stringify(work.earlierPrivateQueues?.[botId] ?? [])) ?? '[]'
  const earlierPrivateItems = useMemo(() => JSON.parse(earlierPrivateJson), [earlierPrivateJson])
  const workAvailable = useWork?.(work => Boolean(work.earlierPrivateQueues && work.groupQueues)) === true
  const roomsJson = useRoster?.(roster => {
    if (isRoom) return JSON.stringify([[roomId, roster.roomsById[sessionId].name ?? roomId]])
    if (!botId || roster.byId[sessionId]?.private) return '[]'
    return JSON.stringify((roster.rooms ?? []).filter(room => room.members?.includes(botId)).map(room => [room.id, room.name]))
  }) ?? '[]'
  const rooms = useMemo(() => JSON.parse(roomsJson), [roomsJson])
  const inboxAvailable = Array.isArray(inbox?.['next-step']) && Array.isArray(inbox?.['next-turn'])
  const pendingSubmissions = useSession?.((s) => s.pendingSubmissions) ?? EMPTY_QUEUE
  const queue = useMemo(() => {
    const rows = (inbox?.['next-turn'] ?? EMPTY_QUEUE).filter(row => OWN_QUEUE_KINDS.has(row.source?.kind))
    const inChat = new Set(pendingSubmissions.filter(item => item.placement === 'transcript').map(item => item.requestId))
    return inChat.size === 0 ? rows : rows.filter(({ source }) => source === null || typeof source !== 'object' || !('rpcId' in source) || !inChat.has(source.rpcId))
  }, [inbox, pendingSubmissions])
  const pendingQueue = useMemo(() => {
    const admitted = new Set(queue.flatMap(({ source }) => (source !== null && typeof source === 'object' && 'rpcId' in source) ? [source.rpcId] : []))
    return pendingSubmissions.filter(submission => submission.placement === 'queued' && !admitted.has(submission.requestId))
  }, [pendingSubmissions, queue])
  const getLiveGroups = () => {
    const allBotQueue = [
      ...(inbox?.['next-step'] ?? EMPTY_QUEUE).filter(row => row.source?.kind === 'bot').map(row => ({ row, placement: 'next-step' })),
      ...(inbox?.['next-turn'] ?? EMPTY_QUEUE).filter(row => row.source?.kind === 'bot').map(row => ({ row, placement: 'next-turn' })),
    ]
    const current = inboxAvailable ? [sessionId] : []
    if (isRoom) {
      const posts = allBotQueue.filter(({ row }) => row.source?.role === 'post')
      const joined = combineRoomPosts(posts, roomState.posts, sessionId, inboxAvailable)
      const rows = joined.rows.map(item => item.row ? liveMessage({ row: item.row }, item.sessionId) : item)
      for (const mail of allBotQueue) {
        if (mail.row.source?.role !== 'post') rows.push(liveMessage(mail, sessionId))
      }
      return [{ key: roomId, name: rooms[0]?.[1] || roomId, rows, partial: joined.uncertain, liveSessionIds: current }]
    }
    const personal = {
      key: 'private', name: t('Bot private inbox'), rows: allBotQueue.map(item => liveMessage(item, sessionId)),
      partial: !inboxAvailable || !workAvailable || primarySession !== sessionId, liveSessionIds: current,
    }
    for (const item of earlierPrivateItems) {
      if (item.unavailable) personal.partial = true
      else personal.rows.push({ ...item, earlier: true })
    }
    const byRoom = new Map(rooms.map(([id, name]) => [id, { key: id, name: name || id, rows: [], partial: !workAvailable }]))
    for (const item of groupQueue) {
      const group = byRoom.get(item.roomId)
      if (!group) continue
      if (item.unavailable) group.partial = true
      else group.rows.push({ ...item, earlier: item.previous })
    }
    return [personal, ...byRoom.values()]
  }
  const roomPendingTitle = [
    roomState.pending?.relay > 0 && t('Relay waiting items: {n}', { n: roomState.pending.relay }),
    roomState.pending?.next > 0 && t('Next-round items: {n}', { n: roomState.pending.next }),
  ].filter(Boolean).join(' · ')
  const running = useSession?.((s) => s.running) === true
  const isSubagent = useSession?.((s) => s.subagent !== null && s.subagent !== undefined) === true
  const queueMutable = useSession?.((s) => s.subagent === null || s.subagent === undefined || s.subagent.address?.mode === 'continuable') ?? true
  const hasInbox = typeof inspectQueue === 'function' && (isRoom || botId !== null)
  const rowCount = queue.length + pendingQueue.length
  if (!hasInbox && rowCount === 0) return null
  if (!hasInbox) {
    return h(QueueDockPresenter, {
      queue,
      pendingQueue,
      running,
      canSendIdle: canSendIdle ?? !isSubagent,
      queueMutable,
      updateQueue,
      loadImage,
      renderFactorySlot,
      actions,
    })
  }
  return h('div', { className: 'bt-queue-dock', 'data-queue-dock': '' },
    h(InboxInspection, { key: JSON.stringify([sessionId, botId, roomId, rooms.map(([id]) => id)]), read: inspectQueue, getLiveGroups, loadImage, roomPendingTitle }),
    rowCount > 0 && h(QueueDockPresenter, {
      queue,
      pendingQueue,
      running,
      canSendIdle: canSendIdle ?? !isSubagent,
      queueMutable,
      updateQueue,
      loadImage,
      renderFactorySlot,
      actions,
      className: 'bt-queue-dock-inner',
    }))
}

function isTaskSession(bot, sessionId) {
  return Boolean(bot?.tasks?.some(task => task.sessionId === sessionId || task.parts?.includes(sessionId)))
}

function isPrivateQueue(roster, sessionId) {
  if (!roster.ready || !sessionId) return false
  if (roster.rooms?.some(room => room.id === sessionId || room.sessionId === sessionId
    || room.ownParts?.includes(sessionId) || room.parts?.includes(sessionId))) return false
  const bot = roster.byId?.[sessionId]
  if (bot?.tasks?.some(task => task.roomId != null
    && (task.sessionId === sessionId || task.parts?.includes(sessionId)))) return false
  return bot !== undefined || roster.agentOf?.[sessionId] !== undefined
}

export function SessionQueueDock(props) {
  const { sessionId, useRoster, useSessionQueues, useSession, updateQueue, loadImage, renderFactorySlot, actions } = props
  const parent = useSession(s => s.subagent?.address?.parentSessionId)
  const privateQueue = useRoster(roster => isPrivateQueue(roster, parent ?? sessionId))
  const canSendIdle = useRoster((roster) => {
    if (parent != null || !roster.ready || !sessionId) return false
    if (roster.agentOf?.[sessionId] !== undefined) return true
    const bot = roster.byId?.[sessionId]
    if (bot === undefined || isTaskSession(bot, sessionId)) return false
    return (bot.sessionId ?? bot.id) === sessionId
  })
  const hostQueue = useSessionQueues(queues => queues?.[sessionId]) ?? EMPTY_QUEUE
  const queue = useMemo(() => hostQueue.filter(row => typeof row?.id === 'string' && OWN_QUEUE_KINDS.has(row.source?.kind)), [hostQueue])
  const running = useSession(s => s.running) === true
  const queueMutable = useSession(s => s.subagent == null || s.subagent.address?.mode === 'continuable')
  if (privateQueue) return h(QueueDock, { ...props, key: sessionId, canSendIdle })
  if (queue.length === 0) return null
  return h(QueueDockPresenter, { key: sessionId, queue, running, canSendIdle: false, queueMutable, updateQueue, loadImage, renderFactorySlot, actions })
}

export const QUEUE_CSS = `
.bt-queue-dock{box-sizing:border-box;width:calc(100% - var(--bt-composer-side,0px) - var(--bt-composer-side,0px) - var(--bt-composer-dock-inset,0px) - var(--bt-composer-dock-inset,0px));max-width:calc(var(--bt-composer-max-w,748px) - var(--bt-composer-dock-inset,0px) - var(--bt-composer-dock-inset,0px));margin:0 auto calc(0px - var(--bt-composer-gap,8px) - 3px);padding:0 var(--bt-composer-dock-inset,0px);flex:none}
.bt-queue-panel{position:relative;isolation:isolate;width:100%;padding:2px 0;border-radius:var(--dsw-radius-lg,14px) var(--dsw-radius-lg,14px) 0 0;overflow:hidden}
.bt-queue-panel:before{z-index:-1;border-radius:inherit;background:var(--dsw-specific-menu,var(--bt-main));backdrop-filter:var(--dsw-menu-backdrop-filter,none);content:"";pointer-events:none;position:absolute;inset:0}
.bt-queue-panel:after{border:.5px solid var(--bt-line-2);border-bottom:none;border-radius:inherit;content:"";pointer-events:none;position:absolute;inset:0}
.bt-queue-head{box-sizing:border-box;width:100%;height:36px;border:0;border-radius:var(--dsw-radius-md,10px);background:none;color:var(--bt-ink);text-align:left;font:inherit;cursor:pointer;display:flex;align-items:center;gap:10px;padding:4px 12px}
.bt-inbox-inspection-body{max-height:clamp(140px,32vh,320px);overflow:auto;padding:5px 12px 10px;line-height:1.5;font-size:12px;color:var(--bt-ink-2)}
.bt-inbox-section+.bt-inbox-section{border-top:1px solid var(--bt-line);margin-top:6px}
.bt-inbox-group-heading{display:flex;align-items:baseline;justify-content:space-between;gap:12px;margin:0;padding:6px 0;font-size:13px;color:var(--bt-ink);overflow-wrap:anywhere}
.bt-inbox-group-count{flex:none;color:var(--bt-ink-2);font-weight:500;font-variant-numeric:tabular-nums}
.bt-inbox-source{display:flex;gap:6px;flex-wrap:wrap}
.bt-inbox-snapshot{margin-top:6px}.bt-inbox-snapshot>time{display:block;color:var(--bt-ink-3)}
.bt-inbox-section .bt-bot-queue-row{padding:6px 0}
.bt-inbox-inspect-actions{display:flex;gap:8px;flex-wrap:wrap;margin-top:6px}
.bt-inbox-inspect-actions button,.bt-inbox-retry{border:1px solid var(--bt-line);border-radius:6px;padding:3px 8px;font:inherit;background:var(--bt-main);color:var(--bt-ink);cursor:pointer}
.bt-queue-head:focus-visible{outline:2px solid var(--bt-accent);outline-offset:-2px}
.bt-queue-head:disabled{cursor:default}
.bt-queue-lead{color:var(--bt-ink-3);flex:none;display:grid;place-items:center}
.bt-queue-count{min-width:0;flex:auto;font-size:13px;font-weight:500;line-height:24px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-queue-chev{width:14px;height:14px;color:var(--bt-ink-3);flex:none;display:grid;place-items:center}
.bt-queue-list{max-height:180px;margin:0;padding:0;list-style:none;overflow-y:auto}
.bt-queue-row{box-sizing:border-box;min-height:36px;width:100%;border-radius:var(--dsw-radius-md,10px);display:flex;align-items:center;gap:10px;padding:4px 5px 4px 12px}
.bt-queue-row+.bt-queue-row{box-shadow:inset 0 1px 0 var(--bt-line)}
.bt-bot-queue-list{max-height:240px}
.bt-bot-queue-row{padding:8px 12px;min-width:0}
.bt-bot-queue-row+.bt-bot-queue-row{box-shadow:inset 0 1px 0 var(--bt-line)}
.bt-bot-queue-meta{display:flex;align-items:baseline;gap:8px;font-size:12px;line-height:18px;color:var(--bt-ink-2)}
.bt-bot-queue-sender{min-width:0;overflow-wrap:anywhere;font-weight:500;color:var(--bt-ink-2)}
.bt-bot-queue-placement{flex:none}
.bt-bot-queue-text{margin-top:4px;min-width:0;max-height:160px;overflow-y:auto;font-size:13px;line-height:20px;color:var(--bt-ink-2);white-space:pre-wrap;overflow-wrap:anywhere}
.bt-queue-attachments.bt-bot-queue-attachments{max-width:100%;margin-top:4px}
.bt-queue-attachments{flex:none;min-width:0;max-width:55%;display:flex;gap:4px;overflow:hidden}
.bt-queue-pending .bt-queue-attachments{flex-shrink:1}
.bt-queue-file{box-sizing:border-box;height:24px;min-width:74px;flex:0 180px;border:.5px solid var(--bt-line);border-radius:var(--dsw-radius-sm,6px);background:var(--bt-main);display:inline-flex;align-items:center;gap:4px;padding:0 6px;overflow:hidden}
.bt-queue-fileicon{flex:none;width:16px;height:16px;color:var(--bt-ink-3);display:inline-flex}
.bt-queue-filename{min-width:0;flex:auto;font-size:13px;line-height:18px;color:var(--bt-ink-2);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-queue-filesize{flex:none;font-size:10px;color:var(--bt-ink-3);white-space:nowrap}
.bt-queue-thumb{width:24px;height:24px;border:.5px solid var(--bt-line);border-radius:var(--dsw-radius-xs,4px);background:var(--bt-main);object-fit:cover}
.bt-queue-preview{min-width:0;flex:auto;font-size:13px;color:var(--bt-ink-2);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-queue-edit{min-width:0;flex:auto;box-sizing:border-box;border:0;outline:none;resize:none;background:none;color:var(--bt-ink);font:inherit;font-size:13px;line-height:20px;max-height:120px;padding:4px 0}
.bt-queue-actions{flex:none;display:flex;align-items:center;gap:10px}
.bt-queue-status{flex:none;font-size:13px;color:var(--bt-ink-3);white-space:nowrap}
.bt-queue-action{width:28px;height:28px;border:0;border-radius:999px;background:none;color:var(--bt-ink-3);cursor:pointer;display:grid;place-items:center;padding:0}
.bt-queue-action:hover:not(:disabled){background:var(--bt-hover);color:var(--bt-ink-2)}
.bt-queue-action:focus-visible{outline:2px solid var(--bt-accent);outline-offset:-2px}
.bt-queue-action:disabled{cursor:default;opacity:.45}
`
