const isSha = value => typeof value === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value) && !/^0+$/.test(value)
const ref = name => 'refs/heads/' + name

async function checkRemote(spec, remote, git) {
  const path = spec.host + '/' + spec.repo
  const urls = ['https://' + path, 'ssh://git@' + path, 'git@' + spec.host + ':' + spec.repo]
  if (spec.origin === 'http://' + spec.host) urls.push('http://' + path)
  // A remote can fetch from one project and push to several others.
  for (const flags of [[], ['--push']]) {
    const result = await git(['remote', 'get-url', ...flags, '--all', remote])
    const url = result.stdout.trimEnd().replace(/\/$/, '').replace(/\.git$/i, '')
    if (result.code !== 0 || !urls.some(candidate => candidate.toLowerCase() === url.toLowerCase())) {
      throw new Error('Branch cleanup needs a single verified fetch and push destination for this repository.')
    }
  }
}

async function mergedTarget(git, remote, branch, headSha, defaultBranch, devBranch) {
  const targets = [defaultBranch, ...(devBranch ? [devBranch] : ['dev', 'develop'])]
  const result = await git(['ls-remote', '--heads', '--exit-code', '--', remote, ref(branch), ...targets.map(ref)])
  if (result.code !== 0) throw new Error('Could not verify current remote branch heads.')
  const heads = new Map(result.stdout.trimEnd().split(/\r?\n/).map(line => {
    const [sha, name] = line.split('\t')
    return [name, sha]
  }))
  if (heads.get(ref(branch)) !== headSha) throw new Error('Branch head changed or disappeared. Refresh the snapshot.')
  if (!isSha(heads.get(ref(defaultBranch)))) throw new Error('The default branch could not be verified on the remote.')
  for (const target of targets) {
    const tip = heads.get(ref(target))
    if (!isSha(tip)) continue
    const check = await git(['--no-replace-objects', 'merge-base', '--is-ancestor', headSha, tip])
    if (check.code === 0) return target
  }
  throw new Error('No verified merge into the default or development branch. Refresh local history and check again.')
}

function repositoryName(meta, github) {
  const name = github ? meta?.full_name : meta?.path_with_namespace
  if (typeof name !== 'string' || !/^[\w.-]+(?:\/[\w.-]+)+$/.test(name)
      || name.split('/').some(part => part === '.' || part === '..')) {
    throw new Error('Could not verify the repository identity.')
  }
  return name
}

async function checkOpenRequests({ meta, github, branch, request }) {
  const name = encodeURIComponent(branch)
  const owner = repositoryName(meta, github).split('/')[0]
  const source = github ? '/pulls?state=open&head=' + owner + '%3A' + name : '/merge_requests?state=opened&source_branch=' + name
  const target = github ? '/pulls?state=open&base=' + name : '/merge_requests?state=opened&target_branch=' + name
  const check = async (query, parent) => {
    const result = await request('GET', query + '&per_page=1', undefined, parent)
    if (!result.ok || !Array.isArray(result.body)) throw new Error('Could not verify open pull or merge requests.')
    if (result.body.length) throw new Error('An open pull or merge request uses this branch.')
  }
  await Promise.all([check(source), check(target)])
  // A fork's own list omits outgoing requests targeting its upstream project.
  if (github ? meta.fork : meta.forked_from_project) {
    const parent = repositoryName(github ? meta.parent : meta.forked_from_project, github)
    const upstream = await request('GET', '', undefined, parent)
    if (!upstream.ok || repositoryName(upstream.body, github) !== parent
        || (github ? upstream.body.fork : upstream.body.forked_from_project)) {
      throw new Error('Could not verify the upstream project for this fork.')
    }
    await check(source, parent)
  }
}

/** Compare and delete one verified remote head. A forge's unconditional DELETE cannot guard against new commits. */
export async function pruneMergedBranch({ spec, args, request, runGit }) {
  const { branch, head_sha: headSha, reason } = args
  const remote = spec.remote ?? 'origin'
  const github = spec.platform === 'github'
  if (!spec.localPath || !/^[\w][\w.-]*$/.test(remote) || (!github && spec.platform !== 'gitlab')) {
    throw new Error('Branch cleanup requires a local Git checkout with a verifiable GitHub or GitLab remote.')
  }
  const git = argv => runGit(spec.localPath, argv)
  if (typeof branch !== 'string' || !branch || branch.startsWith('-') || branch.includes('\0')
      || !isSha(headSha) || typeof reason !== 'string' || !reason.trim()
      || (await git(['check-ref-format', ref(branch)])).code !== 0) {
    throw new Error('Provide a valid branch, its full observed head_sha and a cleanup reason.')
  }
  const root = await request('GET', '')
  const meta = root.body
  if (!root.ok || repositoryName(meta, github).toLowerCase() !== spec.repo.toLowerCase()
      || typeof meta.default_branch !== 'string' || !meta.default_branch || meta.archived || meta.disabled) {
    throw new Error('Could not verify an active repository and its current default branch.')
  }
  const keep = ['HEAD', 'main', 'master', 'dev', 'develop', spec.defaultBranch, spec.devBranch, meta.default_branch]
  if (keep.includes(branch) || /^work\/[^/]+$/.test(branch)) throw new Error('Default and development branches must be retained.')
  await checkOpenRequests({ meta, github, branch, request })
  const current = await request('GET', (github ? '/branches/' : '/repository/branches/') + encodeURIComponent(branch))
  const info = current.body
  if (!current.ok || info?.name !== branch || info.protected !== false || info.default
      || (github ? info.commit?.sha : info.commit?.id) !== headSha) {
    throw new Error('The branch is protected, changed, absent or could not be verified.')
  }
  await checkRemote(spec, remote, git)
  const mergedInto = await mergedTarget(git, remote, branch, headSha, meta.default_branch, spec.devBranch)
  const name = ref(branch)
  const pushed = await git([
    '-c', 'remote.' + remote + '.mirror=false', '-c', 'push.pushOption=', '-c', 'http.followRedirects=false',
    'push', '--porcelain', '--no-follow-tags', '--recurse-submodules=no',
    '--force-with-lease=' + name + ':' + headSha, '--', remote, ':' + name,
  ])
  if (pushed.code !== 0) throw new Error('Conditional branch deletion failed. Refresh remote state before retrying.')
  const verify = await git(['ls-remote', '--heads', '--exit-code', '--', remote, name])
  if (verify.code !== 2 || verify.stdout.trim()) throw new Error('Deletion was sent but remote branch absence could not be verified.')
  return { branch, headSha, mergedInto, deleted: true, verified: true }
}
