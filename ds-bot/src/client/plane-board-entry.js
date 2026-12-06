import { createElement as h } from 'react'
import { t } from './i18n.js'
import { PlaneBoard, PlaneBoardFrame, PlaneBoardStatus, usePlaneBoardSource } from './plane-board.js'
import { EmptyState, SelectMenu, SettingRow } from './ui/controls.js'

function GroupPicker({ rooms, pick }) {
  return h('div', { className: 'bt-plane-board-content' },
    rooms.length ? h(SettingRow, { label: t('Group'), stack: true },
      h(SelectMenu, {
        'aria-label': t('Choose a group'), value: '', placeholder: t('Choose a group'), menuClassName: 'bt-plane-board-menu',
        options: rooms.map(room => ({ value: room.id, label: room.name })), onChange: pick,
      })) : h(EmptyState, null, t('No group chats yet.')))
}

export function PlaneBoardEntry({ roomId, rooms = [], close, pick, configure, readOnly, request }) {
  const room = rooms.find(entry => entry.id === roomId)
  const scope = room ? { kind: 'room', id: room.id } : undefined
  const { source, error, retry } = usePlaneBoardSource(scope, request)
  const project = source?.kind === 'plane' ? source.project : null
  const unbound = source?.kind === 'local'
  const heading = [t('Plane board'), project?.name || project?.identifier || room?.name].filter(Boolean).join(' · ')
  let content = h(GroupPicker, { rooms, pick })
  if (project) {
    content = h(PlaneBoard, { key: JSON.stringify([room.id, project.id]), scope, project, readOnly, request, sourceChanged: retry })
  } else if (room) {
    content = h(PlaneBoardStatus, {
      error, retry, notice: unbound ? t('Associate a Plane project') : undefined,
      onConfigure: !readOnly && configure && (unbound || error) ? () => configure(room.id) : undefined,
      configureLabel: t('Group settings'),
    })
  }
  return h(PlaneBoardFrame, { title: heading, close, compact: !room }, content)
}
