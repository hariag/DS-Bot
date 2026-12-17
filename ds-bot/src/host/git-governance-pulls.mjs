const DIFF_PAGE = 10
const PATCH_LIMIT = 2400
const isSha = value => typeof value === 'string' && /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(value)

function hasNext(headers) {
  return Boolean(headers?.get?.('x-next-page') || /rel="next"/.test(headers?.get?.('link') ?? ''))
}

async function read(request, path, name) {
  const result = await request('GET', path)
  if (!result.ok || !result.body) throw new Error(`Cannot verify ${name} (HTTP ${result.status}).`)
  return result
}

async function readDiff(request, path, github, page) {
  if (!Number.isSafeInteger(page) || page < 1) throw new Error('Invalid diff page.')
  const url = `${path}/${github ? 'files' : 'diffs'}?per_page=${DIFF_PAGE}&page=${page}`
  const { body, headers } = await read(request, url, 'changed files')
  if (!Array.isArray(body)) throw new Error('Invalid changed files response.')
  const files = body.map(file => {
    const patch = github ? file.patch : file.diff
    return {
      path: github ? file.filename : file.new_path,
      previous_path: github ? file.previous_filename : file.old_path,
      status: github ? file.status : file.deleted_file ? 'removed' : file.new_file ? 'added' : file.renamed_file ? 'renamed' : 'modified',
      patch: patch?.slice(0, PATCH_LIMIT),
      incomplete: !patch || patch.length > PATCH_LIMIT || file.too_large === true || file.collapsed === true,
    }
  })
  return { files, page, next_page: hasNext(headers) || files.length === DIFF_PAGE ? page + 1 : null }
}

async function githubChecks(request, path, pull) {
  const sha = pull.head.sha
  const [reviews, statuses, checks] = await Promise.all([
    read(request, `${path}/reviews?per_page=100`, 'reviews'),
    read(request, `/commits/${sha}/status`, 'commit status'),
    read(request, `/commits/${sha}/check-runs?per_page=100`, 'checks'),
  ])
  const blockers = []
  // A subsequent comment does not revoke an approval or a change request.
  const decisions = new Map()
  if (!Array.isArray(reviews.body) || hasNext(reviews.headers)) blockers.push('incomplete reviews')
  else {
    for (const review of reviews.body) {
      const login = review.user?.login
      if (login && ['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(review.state)) decisions.set(login, review)
    }
  }
  const approved = []
  for (const [login, review] of decisions) {
    if (review.state === 'CHANGES_REQUESTED') blockers.push('changes requested')
    if (review.state === 'APPROVED' && review.commit_id === sha && login !== pull.user?.login
      && (!review.author_association || ['OWNER', 'MEMBER', 'COLLABORATOR'].includes(review.author_association))) approved.push(login)
  }
  if (!approved.length) blockers.push('missing approval for this head')

  // GitHub reports a pending combined status even when only Checks are used.
  const status = statuses.body
  const runs = checks.body.check_runs
  if (!Array.isArray(runs) || checks.body.total_count !== runs.length || hasNext(checks.headers)
    || runs.some(run => (run.head_sha && run.head_sha !== sha) || run.status !== 'completed'
      || !['success', 'neutral', 'skipped'].includes(run.conclusion))) blockers.push('incomplete or failing checks')
  if ((status.sha && status.sha !== sha) || !(status.total_count === 0 && status.state === 'pending') && status.state !== 'success') {
    blockers.push('commit status not successful')
  }
  if (!(status.total_count > 0 && status.state === 'success') && !runs?.some(run => run.conclusion === 'success')) blockers.push('no successful CI')
  return { approved, status: status.state, check_count: checks.body.total_count, blockers }
}

async function gitlabChecks(request, path, pull) {
  const { body } = await read(request, `${path}/approvals`, 'approvals')
  const approved = (body.approved_by ?? []).map(item => item.user?.username).filter(login => login && login !== pull.author?.username)
  const blockers = []
  if (!approved.length || body.approved === false || body.approvals_left > 0 || (body.sha && body.sha !== pull.sha)) blockers.push('missing approval')
  return { approved, status: pull.head_pipeline?.status, blockers }
}

function pullInfo(pull, github) {
  const labels = (pull.labels ?? []).map(label => String(label.name ?? label).toLowerCase())
  return {
    number: github ? pull.number : pull.iid,
    head_sha: github ? pull.head?.sha : pull.sha,
    base: github ? pull.base?.ref : pull.target_branch,
    head: github ? pull.head?.ref : pull.source_branch,
    state: pull.merged === true || pull.merged_at ? 'merged' : pull.state,
    draft: pull.draft === true || pull.work_in_progress === true,
    merge_status: github ? pull.mergeable_state : pull.detailed_merge_status,
    updated_at: pull.updated_at,
    labels,
  }
}

function mergeBlockers(info, pull, github, targets) {
  const blockers = []
  if (info.state !== (github ? 'open' : 'opened')) blockers.push('not open')
  if (info.labels.includes('maintainer')) blockers.push('reserved for maintainer')
  if (info.labels.some(label => ['review/changes-requested', 'review/needs-decision', 'review/re-review'].includes(label))) blockers.push('review required')
  if (info.draft || (pull.draft !== false && pull.work_in_progress !== false)) blockers.push('draft or draft state unknown')
  if (!info.base || !targets.includes(info.base)) blockers.push('target is not the default or development branch')
  if (github) {
    if (pull.mergeable !== true || info.merge_status !== 'clean') blockers.push('mergeability not clean')
  } else {
    if (pull.has_conflicts !== false || info.merge_status !== 'mergeable' || pull.blocking_discussions_resolved === false) {
      blockers.push('mergeability not confirmed')
    }
    if (pull.head_pipeline?.sha !== pull.sha || pull.head_pipeline?.status !== 'success') blockers.push('no successful pipeline for this head')
  }
  return blockers
}

async function targetSha(request, pull, github) {
  if (github) return pull.base?.sha
  const branch = encodeURIComponent(pull.target_branch)
  const { body } = await read(request, `/repository/branches/${branch}`, 'target branch')
  return body.commit?.id
}

function requireReviewed(info, args) {
  if (info.labels.includes('maintainer')) throw new Error('Reserved for maintainer.')
  if (info.head_sha !== args.head_sha || !info.base || info.base !== args.base) {
    throw new Error('Pull head or target changed. Inspect again.')
  }
}

export async function governPull({ spec, args, request, replyOnce }) {
  const { action, number, reason } = args
  if (!Number.isSafeInteger(number) || number < 1) throw new Error('Invalid pull number.')
  const github = spec.platform === 'github'
  const path = github ? `/pulls/${number}` : `/merge_requests/${number}`
  const fetchPull = async () => {
    const { body } = await read(request, path, 'pull request')
    const info = pullInfo(body, github)
    if (info.number !== number || !isSha(info.head_sha)) throw new Error('Invalid pull number or head SHA.')
    return { pull: body, info }
  }
  const { pull, info } = await fetchPull()
  const inspect = action === 'inspect_pull'
  const close = action === 'close_pull'
  const openState = github ? 'open' : 'opened'
  if (!inspect) {
    if (!close && action !== 'merge_pull') throw new Error('Unknown pull action.')
    if (typeof reason !== 'string' || !reason.trim()) throw new Error('Review reason is required.')
    requireReviewed(info, args)
    if (info.state === (close ? 'closed' : 'merged')) return { ...info, already_done: true }
    if (info.state !== openState) throw new Error('Pull request is not open.')
  }

  const refresh = async () => {
    const current = await fetchPull()
    requireReviewed(current.info, info)
    if (current.info.state !== openState) throw new Error('Pull request is no longer open.')
    return current.pull
  }
  if (close) {
    const comments = github ? `/issues/${number}/comments` : `${path}/notes`
    await replyOnce(comments, reason.trim(), `<!-- ds-bot:close-pull:${number}:${info.head_sha} -->`)
    // Neither close API accepts a conditional head SHA. Recheck after the comment and after the write.
    await refresh()
    const result = github ? await request('PATCH', path, { state: 'closed' }) : await request('PUT', path, { state_event: 'close' })
    if (!result.ok) throw new Error(`Close failed (HTTP ${result.status}).`)
  } else {
    const [{ body: repo }, baseSha, checks, diff] = await Promise.all([
      read(request, '', 'repository'),
      targetSha(request, pull, github),
      (github ? githubChecks(request, path, pull) : gitlabChecks(request, path, pull))
        .catch(() => ({ blockers: ['cannot verify approvals and CI'] })),
      inspect ? readDiff(request, path, github, args.page ?? 1) : null,
    ])
    const targets = [repo.default_branch, spec.devBranch ?? 'dev']
    const blockers = [...mergeBlockers(info, pull, github, targets), ...checks.blockers]
    if (!isSha(baseSha)) blockers.push('missing target SHA')
    if (inspect) {
      const current = await fetchPull()
      if (current.info.head_sha !== info.head_sha || current.info.base !== info.base || baseSha !== await targetSha(request, current.pull, github)
        || current.info.updated_at !== info.updated_at || current.info.state !== info.state) throw new Error('Pull request changed during inspection. Inspect again.')
      return {
        ...info, base_sha: baseSha, title: pull.title, description: (github ? pull.body : pull.description)?.slice(0, 4000),
        author: github ? pull.user?.login : pull.author?.username, changed_files: pull.changed_files ?? pull.changes_count,
        ...diff, ...checks, mergeable: blockers.length === 0, blockers,
      }
    }
    if (blockers.length) throw new Error(`Merge blocked: ${blockers.join(', ')}.`)
    const current = await refresh()
    if (args.base_sha !== baseSha || baseSha !== await targetSha(request, current, github)
      || current.updated_at !== info.updated_at || mergeBlockers(pullInfo(current, github), current, github, targets).length) {
      throw new Error('Pull request or target SHA changed. Inspect again.')
    }
    const payload = { sha: info.head_sha }
    if (!github) payload.should_remove_source_branch = false
    const result = await request('PUT', `${path}/merge`, payload)
    if (!result.ok || (github && result.body?.merged !== true)) throw new Error(`Merge not confirmed (HTTP ${result.status}). Inspect again.`)
  }
  const after = await fetchPull()
  if (after.info.head_sha !== info.head_sha || after.info.base !== info.base || after.info.state !== (close ? 'closed' : 'merged')) {
    throw new Error('Pull state, head or target not confirmed after write. Inspect before retrying.')
  }
  return { ...after.info, merge_commit_sha: after.pull.merge_commit_sha }
}
