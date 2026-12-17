import { createHash } from 'node:crypto'
import { ensureIssueWork } from './git-governance-work.mjs'

function requireBody(result, label) {
  if (!result.ok || !result.body) throw new Error(`Cannot verify ${label} (HTTP ${result.status}).`)
  return result.body
}

// Check both the marker and the authenticated author. A marker in a reporter's
// comment must not let them impersonate the Bot or suppress a real reply.
export function createReplyOnce(request, currentUser) {
  return async (path, text, marker) => {
    const user = requireBody(await currentUser(), 'forge identity')
    if (!user.id) throw new Error('Missing authenticated forge identity.')
    const matches = comment => (comment.user ?? comment.author)?.id === user.id
      && comment.body?.trimEnd().endsWith('\n' + marker)
    const body = text.trim() + '\n\n' + marker
    for (let page = 1; page <= 20; page++) {
      const response = await request('GET', `${path}?per_page=100&page=${page}`)
      const comments = requireBody(response, 'comments')
      if (!Array.isArray(comments)) throw new Error('Invalid comment history.')
      const found = comments.find(matches)
      if (found?.id) return { id: found.id, created: false }
      if (comments.length < 100) {
        const posted = requireBody(await request('POST', path, { body }), 'reply')
        if (!posted.id || !matches(posted)) throw new Error('Reply not confirmed. Inspect before retrying.')
        return { id: posted.id, created: true }
      }
    }
    throw new Error('Comment history incomplete. Check existing replies manually.')
  }
}

export async function governIssue({ rt, exec, spec, args, request, replyOnce }) {
  const { action, number, updated_at, reason, evidence } = args
  if (!Number.isSafeInteger(number) || number < 1) throw new Error('Invalid issue number.')
  const github = spec.platform === 'github'
  const path = '/issues/' + number
  const comments = path + (github ? '/comments' : '/notes')
  const read = async () => {
    const item = requireBody(await request('GET', path), 'issue')
    if (item.pull_request || (github ? item.number : item.iid) !== number) throw new Error('Expected an issue, not a pull request or a different item.')
    return {
      number, state: item.state, title: item.title, description: (github ? item.body : item.description) ?? '',
      updated_at: item.updated_at, url: spec.origin + '/' + spec.repo + (github ? '' : '/-') + path,
      labels: (item.labels ?? []).map(l => typeof l === 'string' ? l : l.name),
      assignees: (item.assignees ?? []).map(a => a.login ?? a.username), locked: item.locked === true || item.discussion_locked === true,
      comment_count: github ? item.comments : item.user_notes_count,
    }
  }
  const issue = await read()
  if (action === 'inspect_issue') {
    const page = args.page ?? 1
    if (!Number.isSafeInteger(page) || page < 1) throw new Error('Invalid page.')
    const notes = requireBody(await request('GET', `${comments}?per_page=10&page=${page}`), 'issue discussion')
    if (!Array.isArray(notes)) throw new Error('Invalid issue discussion.')
    return {
      ...issue, description: issue.description.slice(0, 12000), truncated: issue.description.length > 12000,
      comments: notes.map(n => ({
        id: n.id, author: n.user?.login ?? n.author?.username, text: n.body?.slice(0, 2000), truncated: n.body?.length > 2000,
      })),
      next_page: notes.length === 10 ? page + 1 : null,
    }
  }
  if (action !== 'close_issue' && action !== 'confirm_issue') throw new Error('Invalid issue action.')
  if (issue.state === 'closed' && action === 'close_issue') return { number, state: issue.state, already_done: true }
  const assertOpen = current => {
    if (current.state !== (github ? 'open' : 'opened') || current.locked || current.labels.some(label => label?.toLowerCase() === 'maintainer')
      || current.assignees.length) throw new Error('Issue closed, locked, assigned or reserved for maintainer.')
    if (!updated_at || issue.updated_at !== updated_at || current.title !== issue.title || current.description !== issue.description
      || JSON.stringify(current.labels) !== JSON.stringify(issue.labels)) throw new Error('Issue changed. Inspect again.')
  }
  assertOpen(issue)
  if (!reason?.trim() || !evidence?.trim()) throw new Error('Give the public decision and verified evidence.')
  let work
  if (action === 'confirm_issue') {
    if (spec.roomId && args.room_id && spec.roomId !== args.room_id) throw new Error('Use the repository’s configured board room.')
    work = await ensureIssueWork(rt, exec, { spec, issue, args })
    const latest = await read()
    assertOpen(latest)
    if (latest.updated_at !== updated_at) throw new Error('Issue changed after board registration. Recheck the existing card before replying.')
  }
  const text = [reason.trim(), evidence.trim(), ...(work ? ['Work item ' + work.identifier] : [])].join('\n\n')
  const fingerprint = work ? encodeURIComponent(work.taskId)
    : createHash('sha256').update(JSON.stringify([issue.title, issue.description, issue.labels])).digest('hex')
  const marker = `<!-- ds-bot:${action}:${number}:${fingerprint} -->`
  const reply = await replyOnce(comments, text, marker)
  if (work) return { number, state: issue.state, work, reply }
  const latest = await read()
  assertOpen(latest)
  if (Number.isInteger(issue.comment_count) && latest.comment_count !== issue.comment_count + Number(reply.created)) {
    throw new Error('Discussion changed. Reinspect before closing.')
  }
  const result = github
    ? await request('PATCH', path, { state: 'closed', state_reason: args.resolution === 'completed' ? 'completed' : 'not_planned' })
    : await request('PUT', path, { state_event: 'close' })
  if (!result.ok || (await read()).state !== 'closed') throw new Error('Cannot confirm issue closure. Inspect before retrying.')
  return { number, state: 'closed', reply }
}
