const batchSize = 12
const stateOrder = ['in_review', 'started', 'unstarted', 'backlog']
const priorityOrder = ['urgent', 'high', 'medium', 'low', 'none']

function rank(order, value) {
  const index = order.indexOf(value)
  return index === -1 ? order.length : index
}

export function selectPlanePatrolBatch(snapshot, previousOffset) {
  const candidates = snapshot?.inventory?.reviewItems ?? snapshot?.items ?? []
  const ordered = candidates.filter(item => typeof item?.id === 'string' && item.id !== '')
    .sort((left, right) => rank(stateOrder, left.state) - rank(stateOrder, right.state)
      || rank(priorityOrder, left.priority) - rank(priorityOrder, right.priority)
      || (left.due ?? '9999').localeCompare(right.due ?? '9999')
      || left.id.localeCompare(right.id))
  const offset = Number.isSafeInteger(previousOffset) && previousOffset >= 0 && previousOffset < ordered.length ? previousOffset : 0
  const items = ordered.slice(offset, offset + batchSize).map(({ id, identifier }) => ({ id, identifier }))
  const next = offset + items.length
  return { items, outside: Math.max(0, (snapshot?.open ?? ordered.length) - items.length), nextOffset: next < ordered.length ? next : 0 }
}
