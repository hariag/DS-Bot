export const OPEN = ['active', 'review', 'blocked']
const URGENCY = ['blocked', 'review', 'active']
export const taskUrgency = status => URGENCY.includes(status) ? URGENCY.indexOf(status) : URGENCY.length
export const STATUS_KEY = { active: 'In progress', review: 'Awaiting review', blocked: 'Blocked', done: 'Done', cancelled: 'Cancelled' }
