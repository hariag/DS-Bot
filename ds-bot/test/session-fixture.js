import { checkSessionLog } from '@deepseek-ai/dsh-session'
import { ArraySessionData } from '@deepseek-ai/dsh-session-data'
import { Session } from '@deepseek-ai/dsh-session-store'

export function createSessionFixture(id, seed, header) {
  const log = checkSessionLog(id, header, seed, undefined, 'snapshot')
  return Session.fromData(new ArraySessionData(log), { mode: 'create' })
}
